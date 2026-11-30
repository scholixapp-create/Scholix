import assert from "node:assert/strict";
import test from "node:test";
import { calculateBatchPricing } from "@workspace/db/batch-pricing";

const lesson = (
  position: number,
  ordinaryPriceCents: number,
  bulkPriceCents: number,
  extra: Partial<{
    lessonCommissionExempt: boolean;
    lessonCommissionTier:
      | "first_student_free"
      | "first_session_free"
      | "standard"
      | "growth"
      | "established"
      | "expert";
  }> = {},
) => ({
  position,
  ordinaryPriceCents,
  bulkPriceCents,
  ...extra,
});

const fourLessonBulkInput = (
  extra: Partial<{
    normalCommissionRateBps: number;
    commissionTier: "first_student_free" | "standard" | "growth" | "established" | "expert";
    commissionExempt: boolean;
    lessons: ReturnType<typeof lesson>[];
  }> = {},
) => ({
  normalCommissionRateBps: 3000,
  commissionTier: "standard" as const,
  commissionExempt: false,
  lessons: [
    lesson(1, 6500, 6000),
    lesson(2, 6500, 6000),
    lesson(3, 6500, 6000),
    lesson(4, 6500, 6000),
  ],
  ...extra,
});

test("two and three lessons use ordinary prices and full normal commission", () => {
  for (const count of [2, 3]) {
    const result = calculateBatchPricing({
      normalCommissionRateBps: 2400,
      commissionTier: "growth",
      commissionExempt: false,
      lessons: Array.from({ length: count }, (_, index) =>
        lesson(index + 1, 6500, 6500),
      ),
    });

    assert.equal(result.parentSavingsCents, 0);
    assert.equal(result.effectiveCommissionRateBps, 2400);
    assert.equal(result.totalCents, result.tutorEarningsCents + result.scholixCommissionCents);
  }
});

test("four lessons require $5 per lesson savings and halve commission", () => {
  const result = calculateBatchPricing(fourLessonBulkInput());

  assert.equal(result.ordinarySubtotalCents, 26000);
  assert.equal(result.parentSavingsCents, 2000);
  assert.equal(result.totalCents, 24000);
  assert.equal(result.effectiveCommissionRateBps, 1500);
  assert.equal(result.scholixCommissionCents, 3600);
  assert.equal(result.tutorEarningsCents, 20400);
  assert.equal(result.totalCents, result.tutorEarningsCents + result.scholixCommissionCents);
});

test("bulk pricing rejects a saving below $5 per lesson", () => {
  const input = fourLessonBulkInput();
  input.lessons[2].bulkPriceCents = 6001;
  assert.throws(() => calculateBatchPricing(input), /save at least \$5/);
});

test("the existing first-completed-session exemption remains zero in a bulk batch", () => {
  const input = fourLessonBulkInput();
  input.lessons[0].lessonCommissionExempt = true;
  input.lessons[0].lessonCommissionTier = "first_session_free";

  const result = calculateBatchPricing(input);

  assert.equal(result.lessons[0].effectiveCommissionRateBps, 0);
  assert.equal(result.lessons[0].scholixCommissionCents, 0);
  assert.equal(result.lessons[0].tutorEarningsCents, 6000);
  assert.equal(result.scholixCommissionCents, 2700);
  assert.equal(result.totalCents, result.tutorEarningsCents + result.scholixCommissionCents);
});

test("a first-student exemption remains zero without removing parent savings", () => {
  const result = calculateBatchPricing(fourLessonBulkInput({
    commissionExempt: false,
    commissionTier: "first_student_free",
  }));

  assert.equal(result.parentSavingsCents, 2000);
  assert.equal(result.commissionExempt, true);
  assert.equal(result.effectiveCommissionRateBps, 0);
  assert.equal(result.scholixCommissionCents, 0);
  assert.equal(result.tutorEarningsCents, result.totalCents);
});

test("commission is rounded to the nearest cent and tutor receives the remainder", () => {
  const result = calculateBatchPricing(fourLessonBulkInput({
    lessons: [
      lesson(1, 1734, 1234),
      lesson(2, 1734, 1234),
      lesson(3, 1734, 1234),
      lesson(4, 1734, 1234),
    ],
  }));

  assert.equal(result.lessons[0].scholixCommissionCents, 185);
  assert.equal(result.lessons[0].tutorEarningsCents, 1049);
  assert.equal(
    result.lessons[0].tutorEarningsCents + result.lessons[0].scholixCommissionCents,
    1234,
  );
});

test("batch pricing rejects fewer than two lessons and duplicate positions", () => {
  assert.throws(
    () => calculateBatchPricing({
      normalCommissionRateBps: 3000,
      commissionTier: "standard",
      commissionExempt: false,
      lessons: [lesson(1, 6500, 6500)],
    }),
    /at least two/,
  );

  const input = fourLessonBulkInput();
  input.lessons[1].position = 1;
  assert.throws(() => calculateBatchPricing(input), /positions must be unique/);
});
