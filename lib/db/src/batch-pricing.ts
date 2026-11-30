import type {
  BatchBaseCommissionTier,
  BatchCommissionTier,
  BatchProposalPricing,
} from "./schema/booking-batches";

export type BatchPricingLessonInput = {
  position: number;
  ordinaryPriceCents: number;
  bulkPriceCents: number;
  lessonCommissionExempt?: boolean;
  lessonCommissionTier?: BatchCommissionTier;
};

export type BatchPricingInput = {
  normalCommissionRateBps: number;
  commissionTier: BatchBaseCommissionTier;
  commissionExempt: boolean;
  lessons: BatchPricingLessonInput[];
};

const MIN_BULK_SAVING_CENTS_PER_LESSON = 500;
const MAX_POSTGRES_INTEGER = 2_147_483_647;

function assertNonNegativeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_POSTGRES_INTEGER) {
    throw new RangeError(`${label} must be a non-negative PostgreSQL integer`);
  }
}

export function calculateBatchPricing(input: BatchPricingInput): BatchProposalPricing {
  if (!Array.isArray(input.lessons) || input.lessons.length < 2) {
    throw new RangeError("A batch must contain at least two lessons");
  }

  assertNonNegativeInteger(input.normalCommissionRateBps, "Normal commission rate");
  if (input.normalCommissionRateBps > 10_000) {
    throw new RangeError("Normal commission rate cannot exceed 10000 basis points");
  }
  const globallyCommissionExempt =
    input.commissionExempt || input.commissionTier === "first_student_free";
  if (input.normalCommissionRateBps % 2 !== 0 && !globallyCommissionExempt && input.lessons.length >= 4) {
    throw new RangeError("Normal commission rate must have an exact half-basis-point representation");
  }

  const usesBulkPricing = input.lessons.length >= 4;
  let ordinarySubtotalCents = 0;
  let parentSavingsCents = 0;
  let totalCents = 0;
  let tutorEarningsCents = 0;
  let scholixCommissionCents = 0;
  const positions = new Set<number>();

  const lessons = input.lessons.map((lesson) => {
    assertNonNegativeInteger(lesson.position, "Lesson position");
    if (lesson.position < 1) {
      throw new RangeError("Lesson position must be positive");
    }
    if (positions.has(lesson.position)) {
      throw new RangeError("Lesson positions must be unique");
    }
    positions.add(lesson.position);
    assertNonNegativeInteger(lesson.ordinaryPriceCents, "Ordinary lesson price");
    assertNonNegativeInteger(lesson.bulkPriceCents, "Bulk lesson price");
    if (lesson.bulkPriceCents > lesson.ordinaryPriceCents) {
      throw new RangeError("Bulk price cannot exceed the ordinary lesson price");
    }

    const saving = lesson.ordinaryPriceCents - lesson.bulkPriceCents;
    if (!usesBulkPricing && saving !== 0) {
      throw new RangeError("Batches of two or three lessons cannot receive bulk pricing");
    }
    if (usesBulkPricing && saving < MIN_BULK_SAVING_CENTS_PER_LESSON) {
      throw new RangeError("Each lesson in a bulk-priced batch must save at least $5");
    }

    const commissionTier = lesson.lessonCommissionTier ?? input.commissionTier;
    const lessonCommissionExempt =
      globallyCommissionExempt
      || lesson.lessonCommissionExempt === true
      || commissionTier === "first_student_free"
      || commissionTier === "first_session_free";
    const effectiveCommissionRateBps = lessonCommissionExempt
      ? 0
      : usesBulkPricing
        ? input.normalCommissionRateBps / 2
        : input.normalCommissionRateBps;
    const lessonCommissionCents = Math.round(
      (lesson.bulkPriceCents * effectiveCommissionRateBps) / 10_000,
    );
    const lessonTutorEarningsCents = lesson.bulkPriceCents - lessonCommissionCents;

    ordinarySubtotalCents += lesson.ordinaryPriceCents;
    parentSavingsCents += saving;
    totalCents += lesson.bulkPriceCents;
    tutorEarningsCents += lessonTutorEarningsCents;
    scholixCommissionCents += lessonCommissionCents;
    for (const [amount, label] of [
      [ordinarySubtotalCents, "Ordinary subtotal"],
      [parentSavingsCents, "Parent savings total"],
      [totalCents, "Bulk price total"],
      [tutorEarningsCents, "Tutor earnings total"],
      [scholixCommissionCents, "Scholix commission total"],
    ] as const) {
      assertNonNegativeInteger(amount, label);
    }

    return {
      position: lesson.position,
      ordinaryPriceCents: lesson.ordinaryPriceCents,
      bulkPriceCents: lesson.bulkPriceCents,
      parentSavingsCents: saving,
      normalCommissionRateBps: input.normalCommissionRateBps,
      effectiveCommissionRateBps,
      commissionTier,
      commissionExempt: lessonCommissionExempt,
      tutorEarningsCents: lessonTutorEarningsCents,
      scholixCommissionCents: lessonCommissionCents,
    };
  });
  if (positions.size !== lessons.length || lessons.some((lesson, index) => !positions.has(index + 1))) {
    throw new RangeError("Lesson positions must be sequential from one");
  }
  lessons.sort((left, right) => left.position - right.position);

  const effectiveCommissionRateBps = globallyCommissionExempt
    ? 0
    : usesBulkPricing
      ? input.normalCommissionRateBps / 2
      : input.normalCommissionRateBps;

  return {
    ordinarySubtotalCents,
    parentSavingsCents,
    totalCents,
    normalCommissionRateBps: input.normalCommissionRateBps,
    effectiveCommissionRateBps,
    commissionTier: input.commissionTier,
    commissionExempt: globallyCommissionExempt,
    tutorEarningsCents,
    scholixCommissionCents,
    lessons,
  };
}
