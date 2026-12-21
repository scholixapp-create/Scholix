import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const root = new URL("../../", import.meta.url);

test("batch endpoints require shared authentication and use server-side role checks", async () => {
  const routes = await readFile(new URL("src/routes/bookingBatches.ts", root), "utf8");
  assert.match(routes, /router\.get\("\/booking-batches",\s*requireAuth/);
  assert.match(routes, /router\.post\("\/booking-batches",\s*requireAuth/);

  const service = await readFile(new URL("./batchBooking.ts", import.meta.url), "utf8");
  assert.match(service, /actor\.role === "parent"/);
  assert.match(service, /actor\.role === "tutor"/);
  assert.match(service, /Only parents and tutors can create batches/);
  assert.match(service, /Only parents, tutors, and admins can view batch bookings/);
  assert.match(service, /existing\.createdByUserId !== actor\.id/);
});

test("batch creation keeps validation, locks, and every reservation write in one transaction", async () => {
  const service = await readFile(new URL("./batchBooking.ts", import.meta.url), "utf8");
  assert.match(service, /const result = await db\.transaction\(async \(tx\) =>/);
  assert.match(service, /lockBookableStudent\(tx, input\.studentId\)/);
  assert.match(service, /lockBookableTutor\(tx, tutorId\)/);
  assert.match(service, /createBatchInTransaction\(tx, actor, input, tutorId\)/);
  assert.match(service, /tx\.insert\(bookingBatchesTable\)/);
  assert.match(service, /tx\.insert\(bookingBatchProposalsTable\)/);
  assert.match(service, /tx\.insert\(sessionsTable\)\.values/);
  assert.match(service, /tx\.insert\(batchPaymentsTable\)/);
  assert.match(service, /idempotencyKey: input\.idempotencyKey/);
  assert.match(service, /assertBatchRangeDoesNotConflict\(range, ranges\)/);
});

test("batch expiry releases all pending lesson slots and simulated authorizations together", async () => {
  const service = await readFile(new URL("./batchBooking.ts", import.meta.url), "utf8");
  const expiry = service.slice(service.indexOf("export async function expireBookingBatches"));
  assert.match(expiry, /return db\.transaction\(async \(tx\) =>/);
  assert.match(expiry, /set\(\{ status: "expired"/);
  assert.match(expiry, /eq\(sessionsTable\.batchId, batch\.id\)/);
  assert.match(expiry, /set\(\{ status: "cancelled", isPaid: false/);
  assert.match(expiry, /set\(\{ status: "released"/);
  assert.match(expiry, /eventType: "payment_released"/);
  assert.match(expiry, /eventType: "expired"/);
});

test("single-session payment and decision paths reject batch lessons without blocking normal sessions", async () => {
  const requests = await readFile(new URL("src/lib/bookingRequests.ts", root), "utf8");
  assert.ok((requests.match(/if \(initial\.batchId\)/g) ?? []).length >= 3);
  assert.match(requests, /isNull\(sessionsTable\.batchId\)/);
  assert.match(requests, /if \(initial\.batchId\) throw new BookingError/);
});

test("Phase 3 negotiation routes require authentication and preserve immutable proposal history", async () => {
  const routes = await readFile(new URL("src/routes/bookingBatches.ts", root), "utf8");
  assert.match(routes, /router\.get\("\/booking-batches\/:batchId",\s*requireAuth/);
  assert.match(routes, /router\.post\("\/booking-batches\/:batchId\/accept",\s*requireAuth/);
  assert.match(routes, /router\.post\("\/booking-batches\/:batchId\/decline",\s*requireAuth/);
  assert.match(routes, /router\.post\("\/booking-batches\/:batchId\/counter-proposals",\s*requireAuth/);

  const service = await readFile(new URL("./batchBooking.ts", import.meta.url), "utf8");
  // Proposals are strictly append-only; never update or delete bookingBatchProposalsTable.
  assert.doesNotMatch(service, /update\(bookingBatchProposalsTable\)/);
  assert.doesNotMatch(service, /delete\(bookingBatchProposalsTable\)/);
  assert.match(service, /excludeBatchId: batch\.id/);
  assert.match(service, /eventType: "proposal_superseded"/);
  assert.match(service, /eventType: "proposal_accepted"/);
  assert.match(service, /"proposal_declined"/);
  assert.match(service, /tx\.insert\(sessionFinancialSnapshotsTable\)/);
});

test("Phase 4 post-confirmation lifecycle, credits, rescheduling, disputes, and admin controls preserve immutability", async () => {
  const batchRoutes = await readFile(new URL("src/routes/bookingBatches.ts", root), "utf8");
  assert.match(batchRoutes, /router\.get\("\/parent\/credits",\s*requireAuth/);
  assert.match(batchRoutes, /router\.get\("\/booking-batches\/:batchId\/lessons",\s*requireAuth/);
  assert.match(batchRoutes, /router\.post\("\/booking-batches\/:batchId\/sessions\/:sessionId\/cancel",\s*requireAuth/);
  assert.match(batchRoutes, /router\.post\("\/booking-batches\/:batchId\/sessions\/:sessionId\/no-show",\s*requireAuth/);
  assert.match(batchRoutes, /router\.post\("\/booking-batches\/:batchId\/sessions\/:sessionId\/dispute-no-show",\s*requireAuth/);
  assert.match(batchRoutes, /router\.post\("\/booking-batches\/:batchId\/sessions\/:sessionId\/reschedule-requests",\s*requireAuth/);
  assert.match(batchRoutes, /router\.post\("\/booking-batches\/:batchId\/reschedule-requests\/:requestId\/respond",\s*requireAuth/);

  const adminRoutes = await readFile(new URL("src/routes/admin.ts", root), "utf8");
  assert.match(adminRoutes, /router\.get\("\/admin\/batch-controls"/);
  assert.match(adminRoutes, /router\.post\("\/admin\/parent-credits\/adjust"/);
  assert.match(adminRoutes, /router\.post\("\/admin\/booking-batches\/:batchId\/refund"/);
  assert.match(adminRoutes, /router\.post\("\/admin\/disputes\/:disputeId\/resolve"/);
  assert.match(adminRoutes, /router\.post\("\/admin\/booking-batches\/:batchId\/adjustments"/);

  const credits = await readFile(new URL("./batchCredits.ts", import.meta.url), "utf8");
  // Serializes credit writes with row lock on parent user; never mutates or deletes ledger rows.
  assert.match(credits, /\.for\("update"\)/);
  assert.doesNotMatch(credits, /update\(parentCreditLedgerTable\)/);
  assert.doesNotMatch(credits, /delete\(parentCreditLedgerTable\)/);

  const postConfirm = await readFile(new URL("./batchPostConfirmation.ts", import.meta.url), "utf8");
  // Never edits historical ledger rows or financial snapshots; uses compensating entries and snapshot values.
  assert.doesNotMatch(postConfirm, /update\(parentCreditLedgerTable\)/);
  assert.doesNotMatch(postConfirm, /update\(tutorEarningsLedgerTable\)/);
  assert.doesNotMatch(postConfirm, /update\(sessionFinancialSnapshotsTable\)/);
  assert.match(postConfirm, /excludeSessionId: session\.id/);
  assert.match(postConfirm, /entryType: "late_cancel_earned"/);
  assert.match(postConfirm, /entryType: "no_show_earned"/);

  const sessionRoutes = await readFile(new URL("src/routes/sessions.ts", root), "utf8");
  assert.match(sessionRoutes, /sessionFinancialSnapshotsTable/);
  assert.match(sessionRoutes, /entryType: "lesson_earned"/);
});

test("Phase 5 tutor earnings, reconciliation, fortnightly payout preparation, and receivables preserve idempotency and immutability", async () => {
  const batchRoutes = await readFile(new URL("src/routes/bookingBatches.ts", root), "utf8");
  assert.match(batchRoutes, /router\.get\("\/tutor\/earnings-ledger",\s*requireAuth/);

  const adminRoutes = await readFile(new URL("src/routes/admin.ts", root), "utf8");
  assert.match(adminRoutes, /router\.get\("\/admin\/financial-overview"/);
  assert.match(adminRoutes, /router\.post\("\/admin\/payout-batches\/prepare"/);
  assert.match(adminRoutes, /router\.post\("\/admin\/payout-transfers\/:transferId\/simulate-state"/);
  assert.match(adminRoutes, /router\.post\("\/admin\/booking-batches\/:batchId\/chargebacks"/);

  const phase5Service = await readFile(new URL("./batchPhase5Service.ts", import.meta.url), "utf8");
  // Never updates or deletes historical tutor earnings ledger rows
  assert.doesNotMatch(phase5Service, /update\(tutorEarningsLedgerTable\)/);
  assert.doesNotMatch(phase5Service, /delete\(tutorEarningsLedgerTable\)/);
  // Prevents duplicate fortnightly payout preparation and keeps transfer & bank payout states separate
  assert.match(phase5Service, /A fortnightly payout batch has already been prepared for this period/);
  assert.match(phase5Service, /bankPayoutStatus/);
  assert.match(phase5Service, /tutorReceivablesTable/);
});
