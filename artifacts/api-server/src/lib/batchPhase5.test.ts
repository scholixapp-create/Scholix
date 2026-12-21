import assert from "node:assert/strict";
import test from "node:test";
import {
  prepareFortnightlyPayoutAllocation,
  reconcileBatchFinancials,
  summarizeTutorEarnings,
  type Phase5SessionRow,
  type Phase5SnapshotRow,
  type Phase5TutorLedgerEntry,
} from "./batchPhase5Accounting";

const makeSnapshot = (
  sessionId: number,
  batchPosition: number,
  opts?: { bulkPriceCents?: number; commissionCents?: number; tutorCents?: number; exempt?: boolean },
): Phase5SnapshotRow => {
  const bulkPriceCents = opts?.bulkPriceCents ?? 6000;
  const scholixCommissionCents = opts?.commissionCents ?? 900;
  const tutorEarningsCents = opts?.tutorCents ?? (bulkPriceCents - scholixCommissionCents);
  return {
    sessionId,
    batchId: 10,
    batchPosition,
    ordinaryPriceCents: 7000,
    parentSavingsCents: 7000 - bulkPriceCents,
    bulkPriceCents,
    normalCommissionRateBps: 3000,
    effectiveCommissionRateBps: opts?.exempt ? 0 : 1500,
    commissionTier: opts?.exempt ? "first_session_free" : "standard",
    commissionExempt: Boolean(opts?.exempt),
    scholixCommissionCents,
    tutorEarningsCents,
  };
};

test("tutor earnings accrue per lesson and distinguish pending, earned, transferred, and paid to bank", () => {
  const snapshots: Phase5SnapshotRow[] = [
    makeSnapshot(1, 1, { bulkPriceCents: 6000, commissionCents: 0, tutorCents: 6000, exempt: true }), // completed, exempt
    makeSnapshot(2, 2, { bulkPriceCents: 6000, commissionCents: 900, tutorCents: 5100 }), // late cancel
    makeSnapshot(3, 3, { bulkPriceCents: 6000, commissionCents: 900, tutorCents: 5100 }), // no-show
    makeSnapshot(4, 4, { bulkPriceCents: 6000, commissionCents: 900, tutorCents: 5100 }), // future scheduled (pending!)
  ];
  const sessions: Phase5SessionRow[] = [
    { id: 1, batchId: 10, status: "completed", cancellationReason: null },
    { id: 2, batchId: 10, status: "cancelled", cancellationReason: "parent_late_cancel" },
    { id: 3, batchId: 10, status: "cancelled", cancellationReason: "no_show" },
    { id: 4, batchId: 10, status: "scheduled", cancellationReason: null },
  ];
  const ledgerEntries: Phase5TutorLedgerEntry[] = [
    { id: 101, tutorId: 5, batchId: 10, sessionId: 1, entryType: "lesson_earned", amountCents: 6000, createdAt: new Date("2027-03-02T10:00:00Z") },
    { id: 102, tutorId: 5, batchId: 10, sessionId: 2, entryType: "late_cancel_earned", amountCents: 5100, createdAt: new Date("2027-03-05T10:00:00Z") },
    { id: 103, tutorId: 5, batchId: 10, sessionId: 3, entryType: "no_show_earned", amountCents: 5100, createdAt: new Date("2027-03-08T10:00:00Z") },
    { id: 104, tutorId: 5, batchId: null, sessionId: null, entryType: "transfer_debit", amountCents: -6000, createdAt: new Date("2027-03-09T10:00:00Z") },
    { id: 105, tutorId: 5, batchId: null, sessionId: null, entryType: "transfer_debit", amountCents: -5100, createdAt: new Date("2027-03-10T10:00:00Z") },
  ];

  const summary = summarizeTutorEarnings({
    snapshots,
    sessions,
    ledgerEntries,
    transfers: [
      { id: 1, tutorId: 5, amountCents: 6000, status: "succeeded", bankPayoutStatus: "paid" },
      { id: 2, tutorId: 5, amountCents: 5100, status: "succeeded", bankPayoutStatus: "pending" },
    ],
    receivables: [],
  });

  assert.equal(summary.pendingCents, 5100); // lesson #4 is future scheduled
  assert.equal(summary.earnedNotTransferredCents, 5100); // lesson #3 earned, not yet transferred
  assert.equal(summary.transferredNotPaidToBankCents, 5100); // transfer #2 succeeded, bank pending
  assert.equal(summary.paidToBankCents, 6000); // transfer #1 paid to bank
  assert.equal(summary.commissionDeductedCents, 1800); // 0 + 900 + 900 (future lesson #4 excluded!)
  assert.equal(summary.completedLessonEarningsCents, 6000);
  assert.equal(summary.lateCancelEarningsCents, 5100);
  assert.equal(summary.noShowEarningsCents, 5100);
  assert.equal(summary.negativeBalanceCents, 0);
});

test("fortnightly payout preparation excludes future lessons, offsets negative-balance receivables, and never overpays", () => {
  const periodEnd = new Date("2027-03-14T23:59:59.999Z");
  const allocation = prepareFortnightlyPayoutAllocation({
    tutorId: 5,
    periodEnd,
    untransferredLedgerEntries: [
      { id: 201, tutorId: 5, batchId: 10, sessionId: 1, entryType: "lesson_earned", amountCents: 5100, createdAt: new Date("2027-03-10T10:00:00Z") },
      { id: 202, tutorId: 5, batchId: 10, sessionId: 2, entryType: "late_cancel_earned", amountCents: 5100, createdAt: new Date("2027-03-12T10:00:00Z") },
      // Entry after periodEnd must be excluded
      { id: 203, tutorId: 5, batchId: 10, sessionId: 3, entryType: "lesson_earned", amountCents: 5100, createdAt: new Date("2027-03-16T10:00:00Z") },
    ],
    openReceivables: [
      { id: 1, tutorId: 5, originalAmountCents: 4000, remainingAmountCents: 4000, status: "open" },
    ],
  });

  assert.equal(allocation.grossEligibleCents, 10200);
  assert.equal(allocation.receivableOffsetCents, 4000);
  assert.equal(allocation.netTransferCents, 6200);
  assert.equal(allocation.eligibleItems.length, 2);
  assert.deepEqual(allocation.receivableOffsets, [
    { receivableId: 1, offsetCents: 4000, newRemainingCents: 0, newStatus: "settled" },
  ]);

  // If receivable exceeds gross earnings, net transfer is 0 and receivable is partially offset (no unapproved bank debit)
  const partialOffset = prepareFortnightlyPayoutAllocation({
    tutorId: 5,
    periodEnd,
    untransferredLedgerEntries: [
      { id: 204, tutorId: 5, batchId: 10, sessionId: 4, entryType: "lesson_earned", amountCents: 3000, createdAt: new Date("2027-03-11T10:00:00Z") },
    ],
    openReceivables: [
      { id: 2, tutorId: 5, originalAmountCents: 5000, remainingAmountCents: 5000, status: "open" },
    ],
  });
  assert.equal(partialOffset.netTransferCents, 0);
  assert.equal(partialOffset.receivableOffsetCents, 3000);
  assert.deepEqual(partialOffset.receivableOffsets, [
    { receivableId: 2, offsetCents: 3000, newRemainingCents: 2000, newStatus: "partially_offset" },
  ]);
});

test("reconciliation balances mixed card+credit batch with obligations, earnings, early credit, and tutor refund", () => {
  const snapshots: Phase5SnapshotRow[] = [
    makeSnapshot(1, 1), // completed -> earned
    makeSnapshot(2, 2), // parent early cancel -> credit issued
    makeSnapshot(3, 3), // tutor cancel -> refunded + credit restored
    makeSnapshot(4, 4), // scheduled -> unearned obligation
  ];
  const sessions: Phase5SessionRow[] = [
    { id: 1, batchId: 10, status: "completed", cancellationReason: null },
    { id: 2, batchId: 10, status: "cancelled", cancellationReason: "parent_early_cancel" },
    { id: 3, batchId: 10, status: "cancelled", cancellationReason: "tutor_cancel" },
    { id: 4, batchId: 10, status: "scheduled", cancellationReason: null },
  ];

  // Total $240 = $180 card + $60 credit
  const report = reconcileBatchFinancials({
    batchId: 10,
    capturedCardCents: 18000,
    creditAppliedCents: 6000,
    processingFeeCents: 345,
    snapshots,
    sessions,
    refundedCardCents: 4500,
    creditIssuedCents: 6000,
    creditRestoredCents: 1500,
    tutorLedgerEntries: [
      { id: 1, tutorId: 5, batchId: 10, sessionId: 1, entryType: "lesson_earned", amountCents: 5100, createdAt: new Date() },
    ],
    adjustmentsCents: 0,
    chargebacksCents: 0,
  });

  assert.equal(report.isReconciled, true);
  assert.equal(report.discrepancies.length, 0);
  assert.equal(report.unearnedObligationCents, 6000);
  assert.equal(report.earnedTutorCents, 5100);
  assert.equal(report.earnedCommissionCents, 900);
  assert.equal(report.processingFeeCents, 345);
});

test("reconciliation detects duplicate tutor earnings, funding mismatches, and over-refunds", () => {
  const snapshots: Phase5SnapshotRow[] = [makeSnapshot(1, 1), makeSnapshot(2, 2)];
  const sessions: Phase5SessionRow[] = [
    { id: 1, batchId: 10, status: "completed", cancellationReason: null },
    { id: 2, batchId: 10, status: "scheduled", cancellationReason: null },
  ];

  const report = reconcileBatchFinancials({
    batchId: 10,
    capturedCardCents: 10000, // mismatch: snapshots sum to 12000
    creditAppliedCents: 0,
    processingFeeCents: 0,
    snapshots,
    sessions,
    refundedCardCents: 11000, // over-refund!
    creditIssuedCents: 0,
    creditRestoredCents: 0,
    tutorLedgerEntries: [
      // Duplicate earning!
      { id: 1, tutorId: 5, batchId: 10, sessionId: 1, entryType: "lesson_earned", amountCents: 5100, createdAt: new Date() },
      { id: 2, tutorId: 5, batchId: 10, sessionId: 1, entryType: "lesson_earned", amountCents: 5100, createdAt: new Date() },
    ],
    adjustmentsCents: 0,
    chargebacksCents: 0,
  });

  assert.equal(report.isReconciled, false);
  const codes = report.discrepancies.map((d) => d.code);
  assert.ok(codes.includes("FUNDING_SNAPSHOT_MISMATCH"));
  assert.ok(codes.includes("TUTOR_EARNINGS_MISMATCH"));
  assert.ok(codes.includes("OVER_REFUND"));
});
