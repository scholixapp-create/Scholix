import assert from "node:assert/strict";
import test from "node:test";
import {
  assertCanRespondToBatch,
  deriveAwaitingRole,
  deriveProposalStatus,
  resolveCounterProposalPricing,
  snapshotOrdinaryHourlyRateCents,
} from "./batchNegotiation";
import { BookingError } from "./scheduling";

const future = new Date("2027-01-10T10:00:00.000Z");
const now = new Date("2027-01-09T10:00:00.000Z");
const past = new Date("2027-01-08T10:00:00.000Z");

test("turn-taking enforces explicit mutual agreement for parent requests and tutor offers", () => {
  // Parent created v1 -> tutor can accept, decline, or counter
  assert.equal(
    assertCanRespondToBatch({
      batchStatus: "negotiating",
      actorRole: "tutor",
      activeProposalProposerRole: "parent",
      activeProposalVersion: 1,
      expectedProposalVersion: 1,
      action: "accept",
      expiresAt: future,
      now,
    }),
    "accepted",
  );
  assert.equal(
    assertCanRespondToBatch({
      batchStatus: "negotiating",
      actorRole: "tutor",
      activeProposalProposerRole: "parent",
      activeProposalVersion: 1,
      expectedProposalVersion: 1,
      action: "counter",
      expiresAt: future,
      now,
    }),
    "countered",
  );
  assert.equal(
    assertCanRespondToBatch({
      batchStatus: "negotiating",
      actorRole: "tutor",
      activeProposalProposerRole: "parent",
      activeProposalVersion: 1,
      expectedProposalVersion: 1,
      action: "decline",
      expiresAt: future,
      now,
    }),
    "declined",
  );

  // Proposer cannot accept or counter their own active proposal, but can withdraw
  assert.throws(
    () =>
      assertCanRespondToBatch({
        batchStatus: "negotiating",
        actorRole: "parent",
        activeProposalProposerRole: "parent",
        activeProposalVersion: 1,
        expectedProposalVersion: 1,
        action: "accept",
        expiresAt: future,
        now,
      }),
    (err: unknown) => err instanceof BookingError && err.statusCode === 403,
  );
  assert.throws(
    () =>
      assertCanRespondToBatch({
        batchStatus: "negotiating",
        actorRole: "tutor",
        activeProposalProposerRole: "tutor",
        activeProposalVersion: 2,
        expectedProposalVersion: 2,
        action: "counter",
        expiresAt: future,
        now,
      }),
    (err: unknown) => err instanceof BookingError && err.statusCode === 403,
  );
  assert.equal(
    assertCanRespondToBatch({
      batchStatus: "negotiating",
      actorRole: "parent",
      activeProposalProposerRole: "parent",
      activeProposalVersion: 3,
      expectedProposalVersion: 3,
      action: "decline",
      expiresAt: future,
      now,
    }),
    "withdrawn",
  );
});

test("stale proposal versions, expired batches, and closed batches are rejected", () => {
  assert.throws(
    () =>
      assertCanRespondToBatch({
        batchStatus: "negotiating",
        actorRole: "parent",
        activeProposalProposerRole: "tutor",
        activeProposalVersion: 2,
        expectedProposalVersion: 1,
        action: "accept",
        expiresAt: future,
        now,
      }),
    (err: unknown) => err instanceof BookingError && err.statusCode === 409,
  );

  assert.throws(
    () =>
      assertCanRespondToBatch({
        batchStatus: "negotiating",
        actorRole: "parent",
        activeProposalProposerRole: "tutor",
        activeProposalVersion: 1,
        expectedProposalVersion: 1,
        action: "accept",
        expiresAt: past,
        now,
      }),
    (err: unknown) => err instanceof BookingError && err.statusCode === 409,
  );

  assert.throws(
    () =>
      assertCanRespondToBatch({
        batchStatus: "confirmed",
        actorRole: "parent",
        activeProposalProposerRole: "tutor",
        activeProposalVersion: 2,
        expectedProposalVersion: 2,
        action: "decline",
        expiresAt: future,
        now,
      }),
    (err: unknown) => err instanceof BookingError && err.statusCode === 409,
  );
});

test("immutable proposal history derives statuses, response timestamps, and awaiting role", () => {
  const t1 = new Date("2027-01-09T09:00:00.000Z");
  const t2 = new Date("2027-01-09T09:30:00.000Z");
  const t3 = new Date("2027-01-09T10:00:00.000Z");
  const events = [
    { proposalVersion: 1, eventType: "proposal_submitted", createdAt: t1 },
    { proposalVersion: 1, eventType: "proposal_superseded", createdAt: t2 },
    { proposalVersion: 2, eventType: "proposal_submitted", createdAt: t2 },
    { proposalVersion: 2, eventType: "proposal_accepted", createdAt: t3 },
  ];

  assert.deepEqual(deriveProposalStatus("confirmed", 2, 1, events), {
    status: "superseded",
    respondedAt: t2.toISOString(),
  });
  assert.deepEqual(deriveProposalStatus("confirmed", 2, 2, events), {
    status: "accepted",
    respondedAt: t3.toISOString(),
  });
  assert.equal(deriveAwaitingRole("negotiating", "parent"), "tutor");
  assert.equal(deriveAwaitingRole("negotiating", "tutor"), "parent");
  assert.equal(deriveAwaitingRole("confirmed", "tutor"), null);
  assert.equal(deriveAwaitingRole("expired", "parent"), null);
});

test("counter-proposal pricing prevents adding or removing lessons during negotiation", () => {
  assert.throws(
    () =>
      resolveCounterProposalPricing({
        lessons: [
          { position: 1, durationMinutes: 60 },
          { position: 2, durationMinutes: 60 },
          { position: 3, durationMinutes: 60 },
        ],
        expectedLessonCount: 4,
        ordinaryHourlyRateCents: 7000,
        tutorBulkHourlyRateCents: 6000,
        normalCommissionRateBps: 3000,
        commissionTier: "standard",
        commissionExempt: false,
        firstLessonCommissionFree: false,
      }),
    (err: unknown) => err instanceof BookingError && err.statusCode === 400 && /cannot be added or removed/i.test(err.message),
  );
});

test("counter-proposal recalculates 4+ lesson bulk pricing, $5 minimum saving, and half commission from v1 snapshot", () => {
  const pricing = resolveCounterProposalPricing({
    lessons: [
      { position: 1, durationMinutes: 60, priceCents: 6500 },
      { position: 2, durationMinutes: 60, priceCents: 6500 },
      { position: 3, durationMinutes: 90, priceCents: 9500 },
      { position: 4, durationMinutes: 60, priceCents: 6000 },
    ],
    expectedLessonCount: 4,
    ordinaryHourlyRateCents: 7000,
    tutorBulkHourlyRateCents: 6500,
    normalCommissionRateBps: 3000,
    commissionTier: "standard",
    commissionExempt: false,
    firstLessonCommissionFree: true,
  });

  // Ordinary: 7000 + 7000 + 10500 + 7000 = 31500
  // Bulk: 6500 + 6500 + 9500 + 6000 = 28500
  // Savings: 3000 (>= 500 per lesson: 500, 500, 1000, 1000)
  assert.equal(pricing.ordinarySubtotalCents, 31500);
  assert.equal(pricing.totalCents, 28500);
  assert.equal(pricing.parentSavingsCents, 3000);
  assert.equal(pricing.effectiveCommissionRateBps, 1500);
  // Lesson 1 is first_session_free (0 commission), lessons 2-4 are 15%
  assert.equal(pricing.lessons[0]!.scholixCommissionCents, 0);
  assert.equal(pricing.lessons[0]!.commissionExempt, true);
  assert.equal(pricing.lessons[1]!.effectiveCommissionRateBps, 1500);
  assert.equal(pricing.totalCents, pricing.tutorEarningsCents + pricing.scholixCommissionCents);

  // Reject saving below $5 on any lesson
  assert.throws(
    () =>
      resolveCounterProposalPricing({
        lessons: [
          { position: 1, durationMinutes: 60, priceCents: 6600 },
          { position: 2, durationMinutes: 60, priceCents: 6000 },
          { position: 3, durationMinutes: 60, priceCents: 6000 },
          { position: 4, durationMinutes: 60, priceCents: 6000 },
        ],
        expectedLessonCount: 4,
        ordinaryHourlyRateCents: 7000,
        tutorBulkHourlyRateCents: 6000,
        normalCommissionRateBps: 3000,
        commissionTier: "standard",
        commissionExempt: false,
        firstLessonCommissionFree: false,
      }),
    (err: unknown) => err instanceof BookingError && err.statusCode === 400 && /save at least \$5/i.test(err.message),
  );
});

test("counter-proposal allows revising individual lesson prices on 2-3 lesson batches without bulk commission halving", () => {
  const pricing = resolveCounterProposalPricing({
    lessons: [
      { position: 1, durationMinutes: 60, priceCents: 6200 },
      { position: 2, durationMinutes: 90, priceCents: 9300 },
    ],
    expectedLessonCount: 2,
    ordinaryHourlyRateCents: 7000,
    tutorBulkHourlyRateCents: null,
    normalCommissionRateBps: 2400,
    commissionTier: "growth",
    commissionExempt: false,
    firstLessonCommissionFree: false,
  });

  assert.equal(pricing.totalCents, 15500);
  assert.equal(pricing.parentSavingsCents, 0);
  assert.equal(pricing.effectiveCommissionRateBps, 2400);
  assert.equal(pricing.totalCents, pricing.tutorEarningsCents + pricing.scholixCommissionCents);
});

test("ordinary hourly rate snapshot stays anchored to proposal v1 regardless of later tutor profile edits", () => {
  const rateCents = snapshotOrdinaryHourlyRateCents(
    [{ durationMinutes: 90 }],
    {
      ordinarySubtotalCents: 10500,
      parentSavingsCents: 0,
      totalCents: 10500,
      normalCommissionRateBps: 3000,
      effectiveCommissionRateBps: 3000,
      commissionTier: "standard",
      commissionExempt: false,
      tutorEarningsCents: 7350,
      scholixCommissionCents: 3150,
      lessons: [{
        position: 1,
        ordinaryPriceCents: 10500,
        bulkPriceCents: 10500,
        parentSavingsCents: 0,
        normalCommissionRateBps: 3000,
        effectiveCommissionRateBps: 3000,
        commissionTier: "standard",
        commissionExempt: false,
        tutorEarningsCents: 7350,
        scholixCommissionCents: 3150,
      }],
    },
    95, // Tutor later raised profile rate to $95/hr
  );
  assert.equal(rateCents, 7000);
});
