export type Phase5SnapshotRow = {
  sessionId: number;
  batchId: number;
  batchPosition: number;
  ordinaryPriceCents: number;
  parentSavingsCents: number;
  bulkPriceCents: number;
  normalCommissionRateBps: number;
  effectiveCommissionRateBps: number;
  commissionTier: string;
  commissionExempt: boolean;
  scholixCommissionCents: number;
  tutorEarningsCents: number;
};

export type Phase5SessionRow = {
  id: number;
  batchId: number | null;
  status: string;
  cancellationReason: string | null;
};

export type Phase5TutorLedgerEntry = {
  id: number;
  tutorId: number;
  batchId: number | null;
  sessionId: number | null;
  entryType: string;
  amountCents: number;
  createdAt: Date;
};

export type Phase5TransferRow = {
  id: number;
  tutorId: number;
  amountCents: number;
  status: string;
  bankPayoutStatus: string;
};

export type Phase5ReceivableRow = {
  id: number;
  tutorId: number;
  originalAmountCents: number;
  remainingAmountCents: number;
  status: string;
};

export type ReconciliationDiscrepancy = {
  code:
    | "FUNDING_SNAPSHOT_MISMATCH"
    | "TUTOR_EARNINGS_MISMATCH"
    | "CREDIT_ISSUANCE_MISMATCH"
    | "TUTOR_REFUND_MISMATCH"
    | "OVER_REFUND";
  message: string;
  differenceCents: number;
};

export function isLessonEarnedState(session: Phase5SessionRow): boolean {
  if (session.status === "completed") return true;
  if (session.status === "cancelled" && (session.cancellationReason === "parent_late_cancel" || session.cancellationReason === "no_show")) {
    return true;
  }
  return false;
}

export function summarizeTutorEarnings(params: {
  snapshots: readonly Phase5SnapshotRow[];
  sessions: readonly Phase5SessionRow[];
  ledgerEntries: readonly Phase5TutorLedgerEntry[];
  transfers: readonly Phase5TransferRow[];
  receivables: readonly Phase5ReceivableRow[];
}) {
  const sessionById = new Map(params.sessions.map((s) => [s.id, s]));

  let pendingCents = 0;
  let commissionDeductedCents = 0;

  for (const snap of params.snapshots) {
    const session = sessionById.get(snap.sessionId);
    if (!session) continue;
    if (session.status === "scheduled") {
      // Captured future lesson payment is an obligation; tutor earnings are pending until lesson is earned.
      pendingCents += snap.tutorEarningsCents;
    } else if (isLessonEarnedState(session)) {
      commissionDeductedCents += snap.scholixCommissionCents;
    }
  }

  let completedLessonEarningsCents = 0;
  let lateCancelEarningsCents = 0;
  let noShowEarningsCents = 0;
  let adjustmentsCents = 0;
  let transferDebitsCents = 0;
  let transferReversalsCents = 0;
  let netLedgerCents = 0;

  for (const entry of params.ledgerEntries) {
    netLedgerCents += entry.amountCents;
    switch (entry.entryType) {
      case "lesson_earned":
        completedLessonEarningsCents += entry.amountCents;
        break;
      case "late_cancel_earned":
        lateCancelEarningsCents += entry.amountCents;
        break;
      case "no_show_earned":
        noShowEarningsCents += entry.amountCents;
        break;
      case "admin_adjustment":
        adjustmentsCents += entry.amountCents;
        break;
      case "transfer_debit":
        transferDebitsCents += Math.abs(entry.amountCents);
        break;
      case "transfer_reversal":
        transferReversalsCents += entry.amountCents;
        break;
    }
  }

  let transferredNotPaidToBankCents = 0;
  let paidToBankCents = 0;
  for (const transfer of params.transfers) {
    if (transfer.status === "succeeded") {
      if (transfer.bankPayoutStatus === "paid") {
        paidToBankCents += transfer.amountCents;
      } else {
        transferredNotPaidToBankCents += transfer.amountCents;
      }
    }
  }

  const openReceivablesCents = params.receivables
    .filter((row) => row.status === "open" || row.status === "partially_offset")
    .reduce((sum, row) => sum + row.remainingAmountCents, 0);

  const negativeLedgerCents = netLedgerCents < 0 ? Math.abs(netLedgerCents) : 0;
  const negativeBalanceCents = openReceivablesCents + negativeLedgerCents;
  const earnedNotTransferredCents = Math.max(0, netLedgerCents - openReceivablesCents);

  return {
    pendingCents,
    earnedNotTransferredCents,
    transferredNotPaidToBankCents,
    paidToBankCents,
    negativeBalanceCents,
    commissionDeductedCents,
    completedLessonEarningsCents,
    lateCancelEarningsCents,
    noShowEarningsCents,
    adjustmentsCents,
    transferDebitsCents,
    transferReversalsCents,
  };
}

export function prepareFortnightlyPayoutAllocation(params: {
  tutorId: number;
  periodEnd: Date;
  untransferredLedgerEntries: readonly Phase5TutorLedgerEntry[];
  openReceivables: readonly Phase5ReceivableRow[];
}): {
  tutorId: number;
  grossEligibleCents: number;
  negativeAdjustmentCents: number;
  receivableOffsetCents: number;
  netTransferCents: number;
  eligibleItems: Array<{ earningsLedgerId: number; amountCents: number }>;
  receivableOffsets: Array<{ receivableId: number; offsetCents: number; newRemainingCents: number; newStatus: "open" | "partially_offset" | "settled" }>;
} {
  const cutoffMs = params.periodEnd.getTime();
  const eligibleItems: Array<{ earningsLedgerId: number; amountCents: number }> = [];
  let grossEligibleCents = 0;
  let negativeAdjustmentCents = 0;

  for (const entry of params.untransferredLedgerEntries) {
    if (entry.createdAt.getTime() > cutoffMs) continue;
    if (
      (entry.entryType === "lesson_earned"
        || entry.entryType === "late_cancel_earned"
        || entry.entryType === "no_show_earned"
        || entry.entryType === "admin_adjustment")
      && entry.amountCents > 0
    ) {
      grossEligibleCents += entry.amountCents;
      eligibleItems.push({ earningsLedgerId: entry.id, amountCents: entry.amountCents });
    } else if (entry.entryType === "admin_adjustment" && entry.amountCents < 0) {
      negativeAdjustmentCents += Math.abs(entry.amountCents);
    }
  }

  let availableForPayout = Math.max(0, grossEligibleCents - negativeAdjustmentCents);
  let receivableOffsetCents = 0;
  const receivableOffsets: Array<{
    receivableId: number;
    offsetCents: number;
    newRemainingCents: number;
    newStatus: "open" | "partially_offset" | "settled";
  }> = [];

  for (const rec of params.openReceivables) {
    if (availableForPayout <= 0) break;
    if (rec.remainingAmountCents <= 0 || rec.status === "settled") continue;
    const offset = Math.min(availableForPayout, rec.remainingAmountCents);
    const newRemainingCents = rec.remainingAmountCents - offset;
    availableForPayout -= offset;
    receivableOffsetCents += offset;
    receivableOffsets.push({
      receivableId: rec.id,
      offsetCents: offset,
      newRemainingCents,
      newStatus: newRemainingCents === 0 ? "settled" : "partially_offset",
    });
  }

  return {
    tutorId: params.tutorId,
    grossEligibleCents,
    negativeAdjustmentCents,
    receivableOffsetCents,
    netTransferCents: availableForPayout,
    eligibleItems,
    receivableOffsets,
  };
}

export function reconcileBatchFinancials(params: {
  batchId: number;
  capturedCardCents: number;
  creditAppliedCents: number;
  processingFeeCents: number;
  snapshots: readonly Phase5SnapshotRow[];
  sessions: readonly Phase5SessionRow[];
  refundedCardCents: number;
  creditIssuedCents: number;
  creditRestoredCents: number;
  tutorLedgerEntries: readonly Phase5TutorLedgerEntry[];
  adjustmentsCents: number;
  chargebacksCents: number;
}) {
  const sessionById = new Map(params.sessions.map((s) => [s.id, s]));
  const totalFundedCents = params.capturedCardCents + params.creditAppliedCents;
  const snapshotTotalCents = params.snapshots.reduce((sum, snap) => sum + snap.bulkPriceCents, 0);

  let unearnedObligationCents = 0;
  let expectedTutorEarnedCents = 0;
  let expectedScholixCommissionCents = 0;
  let expectedEarlyCancelCreditCents = 0;
  let expectedTutorCancelRefundCents = 0;

  for (const snap of params.snapshots) {
    const session = sessionById.get(snap.sessionId);
    if (!session) continue;
    if (session.status === "scheduled") {
      unearnedObligationCents += snap.bulkPriceCents;
    } else if (isLessonEarnedState(session)) {
      expectedTutorEarnedCents += snap.tutorEarningsCents;
      expectedScholixCommissionCents += snap.scholixCommissionCents;
    } else if (session.status === "cancelled" && session.cancellationReason === "parent_early_cancel") {
      expectedEarlyCancelCreditCents += snap.bulkPriceCents;
    } else if (session.status === "cancelled" && session.cancellationReason === "tutor_cancel") {
      expectedTutorCancelRefundCents += snap.bulkPriceCents;
    }
  }

  const actualTutorEarnedCents = params.tutorLedgerEntries
    .filter((entry) =>
      entry.entryType === "lesson_earned"
      || entry.entryType === "late_cancel_earned"
      || entry.entryType === "no_show_earned"
      || entry.entryType === "admin_adjustment",
    )
    .reduce((sum, entry) => sum + entry.amountCents, 0);

  const discrepancies: ReconciliationDiscrepancy[] = [];

  if (totalFundedCents !== snapshotTotalCents) {
    discrepancies.push({
      code: "FUNDING_SNAPSHOT_MISMATCH",
      message: `Batch funding (${totalFundedCents}c) does not match snapshot total (${snapshotTotalCents}c)`,
      differenceCents: totalFundedCents - snapshotTotalCents,
    });
  }

  if (actualTutorEarnedCents !== expectedTutorEarnedCents) {
    discrepancies.push({
      code: "TUTOR_EARNINGS_MISMATCH",
      message: `Tutor ledger earnings (${actualTutorEarnedCents}c) differ from expected earned snapshots (${expectedTutorEarnedCents}c)`,
      differenceCents: actualTutorEarnedCents - expectedTutorEarnedCents,
    });
  }

  if (params.creditIssuedCents < expectedEarlyCancelCreditCents) {
    discrepancies.push({
      code: "CREDIT_ISSUANCE_MISMATCH",
      message: `Issued parent credits (${params.creditIssuedCents}c) are less than early-cancelled lesson total (${expectedEarlyCancelCreditCents}c)`,
      differenceCents: params.creditIssuedCents - expectedEarlyCancelCreditCents,
    });
  }

  const actualTutorCancelRestitution = params.refundedCardCents + params.creditRestoredCents;
  if (actualTutorCancelRestitution < expectedTutorCancelRefundCents) {
    discrepancies.push({
      code: "TUTOR_REFUND_MISMATCH",
      message: `Card refunds + restored credits (${actualTutorCancelRestitution}c) are less than tutor-cancelled lesson total (${expectedTutorCancelRefundCents}c)`,
      differenceCents: actualTutorCancelRestitution - expectedTutorCancelRefundCents,
    });
  }

  if (params.refundedCardCents > params.capturedCardCents) {
    discrepancies.push({
      code: "OVER_REFUND",
      message: `Refunded card amount (${params.refundedCardCents}c) exceeds captured card payment (${params.capturedCardCents}c)`,
      differenceCents: params.refundedCardCents - params.capturedCardCents,
    });
  }

  return {
    batchId: params.batchId,
    capturedCardCents: params.capturedCardCents,
    creditAppliedCents: params.creditAppliedCents,
    totalFundedCents,
    processingFeeCents: params.processingFeeCents,
    unearnedObligationCents,
    earnedTutorCents: actualTutorEarnedCents,
    earnedCommissionCents: expectedScholixCommissionCents,
    refundedCardCents: params.refundedCardCents,
    creditIssuedCents: params.creditIssuedCents,
    creditRestoredCents: params.creditRestoredCents,
    chargebacksCents: params.chargebacksCents,
    adjustmentsCents: params.adjustmentsCents,
    isReconciled: discrepancies.length === 0,
    discrepancies,
  };
}
