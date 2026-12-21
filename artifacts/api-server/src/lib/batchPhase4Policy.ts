import { BookingError } from "./scheduling";

export const EARLY_CANCELLATION_WINDOW_MS = 24 * 60 * 60 * 1000;

export type CreditLedgerEntryLike = {
  entryType: string;
  amountCents: number;
  expiresAt?: Date | null;
};

export type SnapshotAllocation = {
  bulkPriceCents: number;
  tutorEarningsCents: number;
  scholixCommissionCents: number;
};

export function classifyParentCancellation(scheduledAt: Date, now: Date): "early" | "late" {
  const msUntilStart = scheduledAt.getTime() - now.getTime();
  // Exactly 24 hours before lesson start qualifies for full parent credit.
  return msUntilStart >= EARLY_CANCELLATION_WINDOW_MS ? "early" : "late";
}

export function calculateCreditBalance(
  entries: readonly CreditLedgerEntryLike[],
  now = new Date(),
): {
  availableCents: number;
  reservedCents: number;
  totalNetCents: number;
} {
  let availableCents = 0;
  let reservedOutCents = 0;
  let reservationReleasedCents = 0;

  for (const entry of entries) {
    if (entry.expiresAt && entry.expiresAt <= now && entry.amountCents > 0) {
      continue;
    }
    availableCents += entry.amountCents;
    if (entry.entryType === "reserved") {
      reservedOutCents += Math.abs(entry.amountCents);
    } else if (entry.entryType === "reservation_released") {
      reservationReleasedCents += entry.amountCents;
    }
  }

  const reservedCents = Math.max(0, reservedOutCents - reservationReleasedCents);
  return {
    availableCents: Math.max(0, availableCents),
    reservedCents,
    totalNetCents: availableCents,
  };
}

export function allocateBatchCreditFunding(params: {
  totalCents: number;
  availableCreditCents: number;
  requestedCreditCents?: number | null;
}): {
  creditAppliedCents: number;
  cardPayableCents: number;
  fullyCreditFunded: boolean;
} {
  const { totalCents, availableCreditCents, requestedCreditCents } = params;
  if (!Number.isSafeInteger(totalCents) || totalCents < 0) {
    throw new BookingError("Batch total must be a non-negative integer", 400);
  }
  if (!Number.isSafeInteger(availableCreditCents) || availableCreditCents < 0) {
    throw new BookingError("Available credit balance is invalid", 400);
  }
  if (requestedCreditCents == null || requestedCreditCents === 0) {
    return {
      creditAppliedCents: 0,
      cardPayableCents: totalCents,
      fullyCreditFunded: totalCents === 0,
    };
  }
  if (!Number.isSafeInteger(requestedCreditCents) || requestedCreditCents < 0) {
    throw new BookingError("Requested credit amount must be a non-negative integer in cents", 400);
  }
  if (requestedCreditCents > availableCreditCents) {
    throw new BookingError("Requested credit exceeds your available parent credit balance", 409);
  }
  const creditAppliedCents = Math.min(totalCents, availableCreditCents, requestedCreditCents);
  const cardPayableCents = totalCents - creditAppliedCents;
  return {
    creditAppliedCents,
    cardPayableCents,
    fullyCreditFunded: cardPayableCents === 0,
  };
}

export function splitTutorCancellationRefund(params: {
  lessonPaidCents: number;
  batchTotalCents: number;
  batchCreditAppliedCents: number;
  alreadyRefundedCardCents: number;
  alreadyRestoredCreditCents: number;
}): {
  cardRefundCents: number;
  creditRestoreCents: number;
} {
  const {
    lessonPaidCents,
    batchTotalCents,
    batchCreditAppliedCents,
    alreadyRefundedCardCents,
    alreadyRestoredCreditCents,
  } = params;

  if (lessonPaidCents <= 0) {
    return { cardRefundCents: 0, creditRestoreCents: 0 };
  }
  if (batchCreditAppliedCents <= 0 || batchTotalCents <= 0) {
    return { cardRefundCents: lessonPaidCents, creditRestoreCents: 0 };
  }
  if (batchCreditAppliedCents >= batchTotalCents) {
    return { cardRefundCents: 0, creditRestoreCents: lessonPaidCents };
  }

  const batchCardPaidCents = Math.max(0, batchTotalCents - batchCreditAppliedCents);
  const remainingCardCents = Math.max(0, batchCardPaidCents - alreadyRefundedCardCents);
  const remainingCreditCents = Math.max(0, batchCreditAppliedCents - alreadyRestoredCreditCents);

  const proportionalCreditCents = Math.round((lessonPaidCents * batchCreditAppliedCents) / batchTotalCents);
  let creditRestoreCents = Math.min(lessonPaidCents, remainingCreditCents, proportionalCreditCents);
  let cardRefundCents = lessonPaidCents - creditRestoreCents;

  if (cardRefundCents > remainingCardCents) {
    const overflow = cardRefundCents - remainingCardCents;
    cardRefundCents = remainingCardCents;
    creditRestoreCents = Math.min(remainingCreditCents, creditRestoreCents + overflow);
  }

  return { cardRefundCents, creditRestoreCents };
}

export function calculatePostConfirmOutcome(params: {
  kind: "parent_cancel" | "tutor_cancel" | "no_show";
  scheduledAt: Date;
  now: Date;
  snapshot: SnapshotAllocation;
  batchTotalCents: number;
  batchCreditAppliedCents: number;
  alreadyRefundedCardCents: number;
  alreadyRestoredCreditCents: number;
}): {
  classification: "parent_early_cancel" | "parent_late_cancel" | "tutor_cancel" | "no_show";
  creditIssueCents: number;
  creditRestoreCents: number;
  cardRefundCents: number;
  tutorEarningsCents: number;
  scholixCommissionCents: number;
  processingFeeBearer: "scholix";
} {
  const { kind, scheduledAt, now, snapshot } = params;

  if (kind === "parent_cancel") {
    const timing = classifyParentCancellation(scheduledAt, now);
    if (timing === "early") {
      return {
        classification: "parent_early_cancel",
        creditIssueCents: snapshot.bulkPriceCents,
        creditRestoreCents: 0,
        cardRefundCents: 0,
        tutorEarningsCents: 0,
        scholixCommissionCents: 0,
        processingFeeBearer: "scholix",
      };
    }
    return {
      classification: "parent_late_cancel",
      creditIssueCents: 0,
      creditRestoreCents: 0,
      cardRefundCents: 0,
      tutorEarningsCents: snapshot.tutorEarningsCents,
      scholixCommissionCents: snapshot.scholixCommissionCents,
      processingFeeBearer: "scholix",
    };
  }

  if (kind === "no_show") {
    return {
      classification: "no_show",
      creditIssueCents: 0,
      creditRestoreCents: 0,
      cardRefundCents: 0,
      tutorEarningsCents: snapshot.tutorEarningsCents,
      scholixCommissionCents: snapshot.scholixCommissionCents,
      processingFeeBearer: "scholix",
    };
  }

  const { cardRefundCents, creditRestoreCents } = splitTutorCancellationRefund({
    lessonPaidCents: snapshot.bulkPriceCents,
    batchTotalCents: params.batchTotalCents,
    batchCreditAppliedCents: params.batchCreditAppliedCents,
    alreadyRefundedCardCents: params.alreadyRefundedCardCents,
    alreadyRestoredCreditCents: params.alreadyRestoredCreditCents,
  });

  return {
    classification: "tutor_cancel",
    creditIssueCents: 0,
    creditRestoreCents,
    cardRefundCents,
    tutorEarningsCents: 0,
    scholixCommissionCents: 0,
    processingFeeBearer: "scholix",
  };
}
