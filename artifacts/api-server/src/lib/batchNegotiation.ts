import { calculateBatchPricing } from "@workspace/db/batch-pricing";
import type { BatchBaseCommissionTier, BatchProposalPricing } from "@workspace/db";
import { BookingError } from "./scheduling";

export type BatchProposalStatus =
  | "pending"
  | "accepted"
  | "declined"
  | "superseded"
  | "expired"
  | "withdrawn";

export type BatchNegotiationEvent = {
  proposalVersion: number | null;
  eventType: string;
  createdAt: Date;
};

export function deriveAwaitingRole(
  batchStatus: string,
  activeProposalProposerRole: "parent" | "tutor",
): "parent" | "tutor" | null {
  if (batchStatus !== "negotiating") return null;
  return activeProposalProposerRole === "parent" ? "tutor" : "parent";
}

export function deriveProposalStatus(
  batchStatus: string,
  activeProposalVersion: number,
  proposalVersion: number,
  events: readonly BatchNegotiationEvent[],
): { status: BatchProposalStatus; respondedAt: string | null } {
  const versionEvents = events
    .filter((event) => event.proposalVersion === proposalVersion)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

  for (let index = versionEvents.length - 1; index >= 0; index -= 1) {
    const event = versionEvents[index]!;
    if (event.eventType === "proposal_superseded") {
      return { status: "superseded", respondedAt: event.createdAt.toISOString() };
    }
    if (event.eventType === "proposal_accepted") {
      return { status: "accepted", respondedAt: event.createdAt.toISOString() };
    }
    if (event.eventType === "proposal_declined") {
      return { status: "declined", respondedAt: event.createdAt.toISOString() };
    }
    if (event.eventType === "withdrawn") {
      return { status: "withdrawn", respondedAt: event.createdAt.toISOString() };
    }
    if (event.eventType === "expired") {
      return { status: "expired", respondedAt: event.createdAt.toISOString() };
    }
  }

  if (proposalVersion < activeProposalVersion) {
    return { status: "superseded", respondedAt: null };
  }
  if (batchStatus === "confirmed") return { status: "accepted", respondedAt: null };
  if (batchStatus === "declined") return { status: "declined", respondedAt: null };
  if (batchStatus === "withdrawn") return { status: "withdrawn", respondedAt: null };
  if (batchStatus === "expired") return { status: "expired", respondedAt: null };
  return { status: "pending", respondedAt: null };
}

export function assertCanRespondToBatch(params: {
  batchStatus: string;
  actorRole: "parent" | "tutor";
  activeProposalProposerRole: "parent" | "tutor";
  activeProposalVersion: number;
  expectedProposalVersion: number;
  action: "accept" | "decline" | "counter";
  expiresAt: Date;
  now: Date;
}): "accepted" | "declined" | "withdrawn" | "countered" {
  if (params.batchStatus === "expired" || params.expiresAt <= params.now) {
    throw new BookingError("This batch proposal has expired and can no longer be changed.", 409);
  }
  if (params.batchStatus !== "negotiating") {
    throw new BookingError(`This batch is already ${params.batchStatus} and cannot be changed.`, 409);
  }
  if (params.expectedProposalVersion !== params.activeProposalVersion) {
    throw new BookingError("A newer proposal version is active. Refresh to review the latest proposal.", 409);
  }

  if (params.action === "decline") {
    return params.actorRole === params.activeProposalProposerRole ? "withdrawn" : "declined";
  }

  if (params.actorRole === params.activeProposalProposerRole) {
    throw new BookingError(
      params.action === "accept"
        ? "You cannot accept your own proposal. The other party must explicitly accept it."
        : "Wait for the other party to respond before submitting another counter-proposal.",
      403,
    );
  }

  return params.action === "accept" ? "accepted" : "countered";
}

export function snapshotOrdinaryHourlyRateCents(
  initialSchedule: ReadonlyArray<{ durationMinutes: number }>,
  initialPricing: BatchProposalPricing,
  fallbackTutorHourlyRate: number,
): number {
  const firstSchedule = initialSchedule[0];
  const firstPrice = initialPricing.lessons[0];
  if (firstSchedule && firstPrice && firstSchedule.durationMinutes > 0 && firstPrice.ordinaryPriceCents > 0) {
    return Math.round((firstPrice.ordinaryPriceCents * 60) / firstSchedule.durationMinutes);
  }
  return Math.round(fallbackTutorHourlyRate * 100);
}

export function resolveCounterProposalPricing(params: {
  lessons: ReadonlyArray<{
    position: number;
    durationMinutes: number;
    priceCents?: number | null;
  }>;
  expectedLessonCount: number;
  ordinaryHourlyRateCents: number;
  tutorBulkHourlyRateCents: number | null;
  proposedBulkHourlyRateCents?: number | null;
  normalCommissionRateBps: number;
  commissionTier: BatchBaseCommissionTier;
  commissionExempt: boolean;
  firstLessonCommissionFree: boolean;
}): BatchProposalPricing {
  if (params.lessons.length !== params.expectedLessonCount) {
    throw new BookingError(
      "Individual lessons cannot be added or removed during negotiation. Decline or withdraw this batch and create a new one to change batch size.",
      400,
    );
  }

  const usesBulkPricing = params.lessons.length >= 4;
  if (usesBulkPricing && params.normalCommissionRateBps % 2 !== 0 && !params.commissionExempt) {
    throw new BookingError("The tutor's commission rate cannot be split evenly for bulk pricing", 409);
  }

  const pricingLessons = params.lessons.map((lesson, index) => {
    const baseOrdinaryPriceCents = Math.round((params.ordinaryHourlyRateCents * lesson.durationMinutes) / 60);
    if (lesson.priceCents != null) {
      if (!Number.isSafeInteger(lesson.priceCents) || lesson.priceCents < 100 || lesson.priceCents > 1_000_000) {
        throw new BookingError("Each lesson price must be between $1.00 and $10,000.00.", 400);
      }
    }
    if (params.proposedBulkHourlyRateCents != null) {
      if (!Number.isSafeInteger(params.proposedBulkHourlyRateCents) || params.proposedBulkHourlyRateCents < 100 || params.proposedBulkHourlyRateCents > 1_000_000) {
        throw new BookingError("Bulk hourly rate must be between $1.00 and $10,000.00.", 400);
      }
    }

    let ordinaryPriceCents = baseOrdinaryPriceCents;
    let bulkPriceCents: number;

    if (!usesBulkPricing) {
      const agreedCents = lesson.priceCents ?? baseOrdinaryPriceCents;
      ordinaryPriceCents = agreedCents;
      bulkPriceCents = agreedCents;
    } else if (lesson.priceCents != null) {
      bulkPriceCents = lesson.priceCents;
    } else if (params.proposedBulkHourlyRateCents != null) {
      bulkPriceCents = Math.round((params.proposedBulkHourlyRateCents * lesson.durationMinutes) / 60);
    } else if (params.tutorBulkHourlyRateCents != null) {
      bulkPriceCents = Math.round((params.tutorBulkHourlyRateCents * lesson.durationMinutes) / 60);
    } else {
      throw new BookingError("Provide a bulk hourly rate or per-lesson bulk prices for four or more lessons.", 400);
    }

    const isFirstSessionFree = !params.commissionExempt && params.firstLessonCommissionFree && index === 0;
    return {
      position: lesson.position,
      ordinaryPriceCents,
      bulkPriceCents,
      lessonCommissionTier: params.commissionTier === "first_student_free"
        ? "first_student_free" as const
        : isFirstSessionFree
          ? "first_session_free" as const
          : params.commissionTier,
      lessonCommissionExempt: params.commissionExempt || isFirstSessionFree,
    };
  });

  try {
    return calculateBatchPricing({
      normalCommissionRateBps: params.normalCommissionRateBps,
      commissionTier: params.commissionTier,
      commissionExempt: params.commissionExempt,
      lessons: pricingLessons,
    });
  } catch (error) {
    if (error instanceof RangeError) {
      throw new BookingError(error.message, 400);
    }
    throw error;
  }
}
