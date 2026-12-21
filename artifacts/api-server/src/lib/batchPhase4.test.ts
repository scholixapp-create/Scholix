import assert from "node:assert/strict";
import test from "node:test";
import {
  EARLY_CANCELLATION_WINDOW_MS,
  allocateBatchCreditFunding,
  calculateCreditBalance,
  calculatePostConfirmOutcome,
  classifyParentCancellation,
  splitTutorCancellationRefund,
} from "./batchPhase4Policy";
import { BookingError } from "./scheduling";

const baseSnapshot = {
  bulkPriceCents: 6000,
  tutorEarningsCents: 5100, // 85% (15% half-normal bulk commission)
  scholixCommissionCents: 900,
};

test("exactly 24 hours before lesson start qualifies for early cancellation; 1ms less is late", () => {
  const start = new Date("2027-03-10T10:00:00.000Z");
  const exactly24hBefore = new Date(start.getTime() - EARLY_CANCELLATION_WINDOW_MS);
  const oneMsInside24h = new Date(start.getTime() - EARLY_CANCELLATION_WINDOW_MS + 1);
  const moreThan24hBefore = new Date(start.getTime() - EARLY_CANCELLATION_WINDOW_MS - 60_000);

  assert.equal(classifyParentCancellation(start, exactly24hBefore), "early");
  assert.equal(classifyParentCancellation(start, moreThan24hBefore), "early");
  assert.equal(classifyParentCancellation(start, oneMsInside24h), "late");
});

test("parent early cancellation issues full parent account credit (including credit-funded amount) with no cash refund", () => {
  const start = new Date("2027-03-10T10:00:00.000Z");
  const now = new Date(start.getTime() - EARLY_CANCELLATION_WINDOW_MS);

  const outcome = calculatePostConfirmOutcome({
    kind: "parent_cancel",
    scheduledAt: start,
    now,
    snapshot: baseSnapshot,
    batchTotalCents: 24000,
    batchCreditAppliedCents: 10000,
    alreadyRefundedCardCents: 0,
    alreadyRestoredCreditCents: 0,
  });

  assert.equal(outcome.classification, "parent_early_cancel");
  assert.equal(outcome.creditIssueCents, 6000);
  assert.equal(outcome.cardRefundCents, 0);
  assert.equal(outcome.creditRestoreCents, 0);
  assert.equal(outcome.tutorEarningsCents, 0);
  assert.equal(outcome.scholixCommissionCents, 0);
});

test("parent late cancellation (<24h) gives no refund/credit and preserves normal tutor earnings and Scholix commission", () => {
  const start = new Date("2027-03-10T10:00:00.000Z");
  const now = new Date(start.getTime() - EARLY_CANCELLATION_WINDOW_MS + 60_000);

  const outcome = calculatePostConfirmOutcome({
    kind: "parent_cancel",
    scheduledAt: start,
    now,
    snapshot: baseSnapshot,
    batchTotalCents: 24000,
    batchCreditAppliedCents: 0,
    alreadyRefundedCardCents: 0,
    alreadyRestoredCreditCents: 0,
  });

  assert.equal(outcome.classification, "parent_late_cancel");
  assert.equal(outcome.creditIssueCents, 0);
  assert.equal(outcome.cardRefundCents, 0);
  assert.equal(outcome.tutorEarningsCents, 5100);
  assert.equal(outcome.scholixCommissionCents, 900);
  assert.equal(outcome.processingFeeBearer, "scholix");
});

test("recorded parent/student no-show gives no refund/credit and pays tutor & Scholix from financial snapshot", () => {
  const start = new Date("2027-03-10T10:00:00.000Z");
  const outcome = calculatePostConfirmOutcome({
    kind: "no_show",
    scheduledAt: start,
    now: new Date("2027-03-10T10:20:00.000Z"),
    snapshot: baseSnapshot,
    batchTotalCents: 24000,
    batchCreditAppliedCents: 0,
    alreadyRefundedCardCents: 0,
    alreadyRestoredCreditCents: 0,
  });

  assert.equal(outcome.classification, "no_show");
  assert.equal(outcome.creditIssueCents, 0);
  assert.equal(outcome.cardRefundCents, 0);
  assert.equal(outcome.tutorEarningsCents, 5100);
  assert.equal(outcome.scholixCommissionCents, 900);
  assert.equal(outcome.processingFeeBearer, "scholix");
});

test("tutor cancellation refunds full lesson across card-only, fully credit-funded, and mixed batches with 0 tutor earnings", () => {
  const start = new Date("2027-03-10T10:00:00.000Z");
  const now = new Date("2027-03-10T08:00:00.000Z");

  // Card-only batch
  const cardOnly = calculatePostConfirmOutcome({
    kind: "tutor_cancel",
    scheduledAt: start,
    now,
    snapshot: baseSnapshot,
    batchTotalCents: 24000,
    batchCreditAppliedCents: 0,
    alreadyRefundedCardCents: 0,
    alreadyRestoredCreditCents: 0,
  });
  assert.equal(cardOnly.cardRefundCents, 6000);
  assert.equal(cardOnly.creditRestoreCents, 0);
  assert.equal(cardOnly.tutorEarningsCents, 0);

  // Fully credit-funded batch
  const creditOnly = calculatePostConfirmOutcome({
    kind: "tutor_cancel",
    scheduledAt: start,
    now,
    snapshot: baseSnapshot,
    batchTotalCents: 24000,
    batchCreditAppliedCents: 24000,
    alreadyRefundedCardCents: 0,
    alreadyRestoredCreditCents: 0,
  });
  assert.equal(creditOnly.cardRefundCents, 0);
  assert.equal(creditOnly.creditRestoreCents, 6000);
  assert.equal(creditOnly.tutorEarningsCents, 0);

  // Mixed batch: $240 total = $60 credit + $180 card (25% credit / 75% card)
  const mixed = splitTutorCancellationRefund({
    lessonPaidCents: 6000,
    batchTotalCents: 24000,
    batchCreditAppliedCents: 6000,
    alreadyRefundedCardCents: 0,
    alreadyRestoredCreditCents: 0,
  });
  assert.equal(mixed.creditRestoreCents, 1500);
  assert.equal(mixed.cardRefundCents, 4500);
  assert.equal(mixed.creditRestoreCents + mixed.cardRefundCents, 6000);

  // Subsequent lesson cancellations never exceed original card or credit totals
  const capped = splitTutorCancellationRefund({
    lessonPaidCents: 6000,
    batchTotalCents: 24000,
    batchCreditAppliedCents: 6000,
    alreadyRefundedCardCents: 18000,
    alreadyRestoredCreditCents: 0,
  });
  assert.equal(capped.cardRefundCents, 0);
  assert.equal(capped.creditRestoreCents, 6000);
});

test("partial and fully credit-funded batch funding applies credits after bulk discount and rejects overspending", () => {
  // Partial credit funding: $240 bulk total, $100 available credits
  const partial = allocateBatchCreditFunding({
    totalCents: 24000,
    availableCreditCents: 10000,
    requestedCreditCents: 10000,
  });
  assert.equal(partial.creditAppliedCents, 10000);
  assert.equal(partial.cardPayableCents, 14000);
  assert.equal(partial.fullyCreditFunded, false);

  // Fully credit-funded without card payment: $240 bulk total, $300 available credits
  const full = allocateBatchCreditFunding({
    totalCents: 24000,
    availableCreditCents: 30000,
    requestedCreditCents: 30000,
  });
  assert.equal(full.creditAppliedCents, 24000);
  assert.equal(full.cardPayableCents, 0);
  assert.equal(full.fullyCreditFunded, true);

  // Rejects requesting more than available balance
  assert.throws(
    () =>
      allocateBatchCreditFunding({
        totalCents: 24000,
        availableCreditCents: 5000,
        requestedCreditCents: 6000,
      }),
    (err: unknown) => err instanceof BookingError && err.statusCode === 409,
  );
});

test("immutable credit ledger reconciles issuance, reservation, release, redemption, restoration, and admin adjustments", () => {
  // 1. Issued $100 (no expiry)
  const afterIssue = calculateCreditBalance([
    { entryType: "issued", amountCents: 10000, expiresAt: null },
  ]);
  assert.deepEqual(afterIssue, { availableCents: 10000, reservedCents: 0, totalNetCents: 10000 });

  // 2. Reserved $60 for pending batch A -> concurrent batch B only sees $40 available!
  const afterReserve = calculateCreditBalance([
    { entryType: "issued", amountCents: 10000, expiresAt: null },
    { entryType: "reserved", amountCents: -6000, expiresAt: null },
  ]);
  assert.deepEqual(afterReserve, { availableCents: 4000, reservedCents: 6000, totalNetCents: 4000 });

  // Concurrent attempt to spend $50 from remaining $40 is blocked
  assert.throws(
    () => allocateBatchCreditFunding({ totalCents: 12000, availableCreditCents: afterReserve.availableCents, requestedCreditCents: 5000 }),
    (err: unknown) => err instanceof BookingError && err.statusCode === 409,
  );

  // 3. Batch A declined/expired -> reservation released back to $100
  const afterRelease = calculateCreditBalance([
    { entryType: "issued", amountCents: 10000, expiresAt: null },
    { entryType: "reserved", amountCents: -6000, expiresAt: null },
    { entryType: "reservation_released", amountCents: 6000, expiresAt: null },
  ]);
  assert.deepEqual(afterRelease, { availableCents: 10000, reservedCents: 0, totalNetCents: 10000 });

  // 4. Batch C confirmed -> reserved (-6000) converted via release (+6000) + redeemed (-6000), then tutor cancels one lesson -> restored (+3000), plus admin adjustment (+500)
  const afterConfirmAndRestore = calculateCreditBalance([
    { entryType: "issued", amountCents: 10000, expiresAt: null },
    { entryType: "reserved", amountCents: -6000, expiresAt: null },
    { entryType: "reservation_released", amountCents: 6000, expiresAt: null },
    { entryType: "redeemed", amountCents: -6000, expiresAt: null },
    { entryType: "restored", amountCents: 3000, expiresAt: null },
    { entryType: "admin_adjustment", amountCents: 500, expiresAt: null },
  ]);
  assert.deepEqual(afterConfirmAndRestore, { availableCents: 7500, reservedCents: 0, totalNetCents: 7500 });
});
