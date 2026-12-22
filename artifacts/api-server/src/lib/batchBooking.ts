import { and, asc, eq, inArray, lte } from "drizzle-orm";
import {
  db,
  bookingBatchesTable,
  bookingBatchEventsTable,
  bookingBatchProposalsTable,
  batchPaymentsTable,
  batchPaymentEventsTable,
  sessionFinancialSnapshotsTable,
  sessionsTable,
  studentsTable,
  tutorsTable,
  usersTable,
} from "@workspace/db";
import { calculateBatchPricing } from "@workspace/db/batch-pricing";
import { lockBookableStudent } from "./accountRemoval";
import { lockBookableTutor } from "./bookableTutor";
import { canBookForStudent } from "./sessionAccess";
import { BookingError, localDate, localTime, type LessonMode } from "./scheduling";
import { assertBatchRangeDoesNotConflict, parseBatchStart } from "./batchSchedule";
import { tutorSlots } from "./schedulingStore";
import { createNotification } from "./notify";
import { bookingStatusEmailHtml, sendEmail } from "./email";
import { config } from "./config";
import { logger } from "./logger";
import {
  AcceptBookingBatchBody,
  CounterProposeBookingBatchBody,
  CreateBookingBatchBody,
  DeclineBookingBatchBody,
} from "@workspace/api-zod";
import {
  assertCanRespondToBatch,
  deriveAwaitingRole,
  deriveProposalStatus,
  resolveCounterProposalPricing,
  snapshotOrdinaryHourlyRateCents,
  type BatchNegotiationEvent,
} from "./batchNegotiation";
import { allocateBatchCreditFunding } from "./batchPhase4Policy";
import {
  lockParentCreditAccountInTx,
  redeemParentCreditsInTx,
  releaseParentCreditReservationInTx,
  reserveParentCreditsInTx,
} from "./batchCredits";
import { isStripeTestModeConfigured } from "./stripeClient";
import {
  authorizeStripeBatchPayment,
  cancelStripePaymentIntentSafe,
  captureStripeBatchPayment,
  recordBatchCaptureFailure,
} from "./stripeConnectService";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Actor = { id: number; role: string; parentApproved?: boolean };
type Input = typeof CreateBookingBatchBody._output;
type AcceptInput = typeof AcceptBookingBatchBody._output;
type DeclineInput = typeof DeclineBookingBatchBody._output;
type CounterInput = typeof CounterProposeBookingBatchBody._output;
type BatchRow = typeof bookingBatchesTable.$inferSelect;
type ProposalRow = typeof bookingBatchProposalsTable.$inferSelect;

const BATCH_EXPIRY_MS = 24 * 60 * 60_000;

type CreatedBatch = {
  batch: BatchRow;
  proposals: ProposalRow[];
  events: BatchNegotiationEvent[];
  paymentStatus: string | null;
  notifyUserId: number;
  notifyRole: "parent" | "tutor";
  notifyEmail: string;
  studentUserId: number | null;
  studentContactEmail: string | null;
  parentEmail: string;
  lessonCount: number;
  studentName: string;
  firstLessonAt: Date;
};

function currentCommissionTier(completedPayingSessions: number) {
  if (completedPayingSessions >= 50) return { tier: "expert" as const, rateBps: 500 };
  if (completedPayingSessions >= 25) return { tier: "established" as const, rateBps: 1500 };
  if (completedPayingSessions >= 10) return { tier: "growth" as const, rateBps: 2400 };
  return { tier: "standard" as const, rateBps: 3000 };
}

function serializeProposal(
  proposal: ProposalRow,
  batchStatus: string,
  activeProposalVersion: number,
  events: readonly BatchNegotiationEvent[],
) {
  const { status, respondedAt } = deriveProposalStatus(
    batchStatus,
    activeProposalVersion,
    proposal.version,
    events,
  );
  return {
    version: proposal.version,
    proposerRole: proposal.proposerRole as "parent" | "tutor",
    status,
    schedule: proposal.schedule,
    priceBreakdown: proposal.priceBreakdown,
    totalAmountCents: proposal.totalAmountCents,
    expiresAt: proposal.expiresAt.toISOString(),
    createdAt: proposal.createdAt.toISOString(),
    respondedAt,
  };
}

function serializeBatch(params: {
  batch: BatchRow;
  proposals: ProposalRow[];
  events: readonly BatchNegotiationEvent[];
  paymentStatus: string | null;
}) {
  const activeVersion = params.batch.activeProposalVersion ?? 1;
  const sortedProposals = [...params.proposals].sort((a, b) => a.version - b.version);
  const serializedProposals = sortedProposals.map((proposal) =>
    serializeProposal(proposal, params.batch.status, activeVersion, params.events),
  );
  const activeProposal = serializedProposals.find((proposal) => proposal.version === activeVersion)
    ?? serializedProposals[serializedProposals.length - 1];
  if (!activeProposal) {
    throw new BookingError("Batch proposal history is incomplete", 409);
  }
  return {
    id: params.batch.id,
    parentUserId: params.batch.parentUserId,
    studentId: params.batch.studentId,
    tutorId: params.batch.tutorId,
    createdByRole: params.batch.createdByRole as "parent" | "tutor",
    status: params.batch.status as "negotiating" | "confirmed" | "declined" | "withdrawn" | "expired" | "cancelled",
    activeProposalVersion: activeVersion,
    awaitingRole: deriveAwaitingRole(params.batch.status, activeProposal.proposerRole),
    currency: params.batch.currency,
    expiresAt: params.batch.expiresAt?.toISOString() ?? activeProposal.expiresAt,
    createdAt: params.batch.createdAt.toISOString(),
    paymentStatus: params.paymentStatus,
    creditAppliedCents: params.batch.creditAppliedCents ?? 0,
    cardAmountCents: Math.max(0, activeProposal.totalAmountCents - (params.batch.creditAppliedCents ?? 0)),
    proposal: activeProposal,
    proposals: serializedProposals,
  };
}

async function loadSerializedBatch(store: Pick<typeof db, "select">, batch: BatchRow) {
  const proposals = await store
    .select()
    .from(bookingBatchProposalsTable)
    .where(eq(bookingBatchProposalsTable.batchId, batch.id))
    .orderBy(asc(bookingBatchProposalsTable.version));
  const events = await store
    .select({
      proposalVersion: bookingBatchEventsTable.proposalVersion,
      eventType: bookingBatchEventsTable.eventType,
      createdAt: bookingBatchEventsTable.createdAt,
    })
    .from(bookingBatchEventsTable)
    .where(eq(bookingBatchEventsTable.batchId, batch.id))
    .orderBy(asc(bookingBatchEventsTable.createdAt), asc(bookingBatchEventsTable.id));
  const [payment] = await store
    .select({ status: batchPaymentsTable.status })
    .from(batchPaymentsTable)
    .where(eq(batchPaymentsTable.batchId, batch.id))
    .limit(1);
  return serializeBatch({
    batch,
    proposals,
    events,
    paymentStatus: payment?.status ?? null,
  });
}

async function notifySafely(task: () => Promise<void>, context: Record<string, unknown>) {
  try {
    await task();
  } catch (err) {
    logger.error({ err, ...context }, "Batch action saved, but notification delivery failed");
  }
}

async function createBatchInTransaction(tx: Tx, actor: Actor, input: Input, tutorId: number): Promise<CreatedBatch> {
  if (!await lockBookableStudent(tx, input.studentId) || !await lockBookableTutor(tx, tutorId)) {
    throw new BookingError("This family or tutor is inactive or no longer approved", 403);
  }

  const [student] = await tx.select().from(studentsTable).where(eq(studentsTable.id, input.studentId)).limit(1);
  const [tutor] = await tx.select().from(tutorsTable).where(eq(tutorsTable.id, tutorId)).limit(1);
  if (!student || !tutor || !student.parentId) throw new BookingError("Tutor or student not found", 404);

  const [parent] = await tx.select().from(usersTable).where(eq(usersTable.id, student.parentId)).limit(1);
  if (!parent || parent.role !== "parent" || !parent.isActive || parent.archivedAt || !parent.parentApproved) {
    throw new BookingError("The student's parent must have an active approved account", 403);
  }
  if (actor.role === "parent" && !canBookForStudent(actor, student.parentId)) {
    throw new BookingError("Only the owning approved parent can create this batch", 403);
  }
  if (actor.role === "tutor") {
    if (tutor.userId !== actor.id) throw new BookingError("Only the owning tutor can create this batch offer", 403);
    if (input.tutorId != null && input.tutorId !== tutorId) throw new BookingError("Tutor ID does not match the authenticated tutor", 403);
    const [relationship] = await tx.select({ id: sessionsTable.id }).from(sessionsTable)
      .where(and(eq(sessionsTable.tutorId, tutorId), eq(sessionsTable.studentId, student.id))).limit(1);
    if (!relationship) throw new BookingError("Batch offers can only be sent to students in your existing tutor relationship", 403);
  } else if (actor.role !== "parent") {
    throw new BookingError("Only parents and tutors can create batches", 403);
  }
  if (actor.role === "parent" && input.tutorId !== tutorId) {
    throw new BookingError("Tutor ID is required for a parent request", 400);
  }
  if (student.archivedAt) throw new BookingError("This student profile is inactive", 403);

  const priorCompleted = await tx.select({
    studentId: sessionsTable.studentId,
    isCommissionFree: sessionsTable.isCommissionFree,
  }).from(sessionsTable)
    .where(and(eq(sessionsTable.tutorId, tutorId), eq(sessionsTable.status, "completed")));
  const existingReservations = await tx.select({
    studentId: sessionsTable.studentId,
  }).from(sessionsTable)
    .where(and(
      eq(sessionsTable.tutorId, tutorId),
      inArray(sessionsTable.status, ["pending_payment", "pending_confirmation", "scheduled", "completed"]),
    ))
    .orderBy(sessionsTable.createdAt, sessionsTable.id)
    .limit(1);
  const completedPayingCount = priorCompleted.filter((session) => !session.isCommissionFree).length;
  const { tier, rateBps } = currentCommissionTier(completedPayingCount);
  const firstStudentFree = tutor.firstStudentId === student.id
    || (!tutor.firstStudentId && priorCompleted.length === 0
      && (!existingReservations[0] || existingReservations[0].studentId === student.id));
  const firstSessionFree = !firstStudentFree
    && !priorCompleted.some((session) => session.studentId === student.id)
    && !(await tx.select({ id: sessionsTable.id }).from(sessionsTable).where(and(
      eq(sessionsTable.tutorId, tutorId),
      eq(sessionsTable.studentId, student.id),
      inArray(sessionsTable.status, ["pending_payment", "pending_confirmation", "scheduled"]),
    )).limit(1)).length;
  const globallyExempt = tutor.commissionWaived || firstStudentFree;
  const usesBulkPricing = input.lessons.length >= 4;
  if (usesBulkPricing && tutor.bulkHourlyRateCents == null) {
    throw new BookingError("This tutor has not set a bulk price yet. Ask them to add one before requesting four or more lessons.", 409);
  }
  if (usesBulkPricing && rateBps % 2 !== 0 && !globallyExempt) {
    throw new BookingError("The tutor's commission rate cannot be split evenly for bulk pricing", 409);
  }

  const now = new Date();
  const lessonDrafts = [];
  const ranges: Array<{ scheduledAt: Date; durationMinutes: number; lessonMode: LessonMode; travelBufferMinutes: number }> = [];
  const orderedInput = [...input.lessons].sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt));

  for (const [index, lesson] of orderedInput.entries()) {
    const start = parseBatchStart(lesson.scheduledAt, now);
    const subject = lesson.subject.trim();
    if (!subject || subject.length > 200) throw new BookingError("Enter a valid subject for every lesson", 400);
    if (lesson.lessonMode === "in_person" && !student.address?.trim()) {
      throw new BookingError("Add the student's lesson address before requesting in-person sessions", 409);
    }

    const slots = await tutorSlots(tx, tutor, student.parentId, localDate(start), lesson.durationMinutes, lesson.lessonMode, now);
    if (slots.slotInstants[localTime(start)] !== start.toISOString()) {
      throw new BookingError("At least one requested time is no longer available. No lessons were reserved.", 409);
    }
    const range = {
      scheduledAt: start,
      durationMinutes: lesson.durationMinutes,
      lessonMode: slots.lessonMode,
      travelBufferMinutes: slots.buffer,
    };
    assertBatchRangeDoesNotConflict(range, ranges);
    ranges.push(range);

    const ordinaryPriceCents = Math.round(Math.round(tutor.hourlyRate * 100) * lesson.durationMinutes / 60);
    const bulkPriceCents = usesBulkPricing
      ? Math.round(tutor.bulkHourlyRateCents! * lesson.durationMinutes / 60)
      : ordinaryPriceCents;
    lessonDrafts.push({
      position: index + 1,
      subject,
      scheduledAt: start.toISOString(),
      durationMinutes: lesson.durationMinutes,
      lessonMode: slots.lessonMode,
      location: lesson.lessonMode === "in_person" ? student.address : null,
      ordinaryPriceCents,
      bulkPriceCents,
      lessonCommissionTier: firstStudentFree ? "first_student_free" as const
        : firstSessionFree && index === 0 ? "first_session_free" as const
        : tier,
      lessonCommissionExempt: globallyExempt || (firstSessionFree && index === 0),
      travelBufferMinutes: slots.buffer,
    });
  }

  let pricing;
  try {
    pricing = calculateBatchPricing({
      normalCommissionRateBps: rateBps,
      commissionTier: firstStudentFree ? "first_student_free" : tier,
      commissionExempt: globallyExempt,
      lessons: lessonDrafts.map((lesson) => ({
        position: lesson.position,
        ordinaryPriceCents: lesson.ordinaryPriceCents,
        bulkPriceCents: lesson.bulkPriceCents,
        lessonCommissionTier: lesson.lessonCommissionTier,
        lessonCommissionExempt: lesson.lessonCommissionExempt,
      })),
    });
  } catch (error) {
    if (error instanceof RangeError) throw new BookingError(error.message, 400);
    throw error;
  }
  const expiresAt = new Date(Math.min(now.getTime() + BATCH_EXPIRY_MS, ranges[0]!.scheduledAt.getTime()));

  let creditAppliedCents = 0;
  let cardPayableCents = pricing.totalCents;
  if (actor.role === "parent" && input.applyCreditsCents && input.applyCreditsCents > 0) {
    const balance = await lockParentCreditAccountInTx(tx, student.parentId, now);
    const allocation = allocateBatchCreditFunding({
      totalCents: pricing.totalCents,
      availableCreditCents: balance.availableCents,
      requestedCreditCents: input.applyCreditsCents,
    });
    creditAppliedCents = allocation.creditAppliedCents;
    cardPayableCents = allocation.cardPayableCents;
  }

  const [batch] = await tx.insert(bookingBatchesTable).values({
    parentUserId: student.parentId,
    studentId: student.id,
    tutorId,
    createdByUserId: actor.id,
    createdByRole: actor.role,
    idempotencyKey: input.idempotencyKey,
    status: "negotiating",
    activeProposalVersion: 1,
    creditAppliedCents,
    currency: "AUD",
    expiresAt,
  }).returning();
  const [proposal] = await tx.insert(bookingBatchProposalsTable).values({
    batchId: batch.id,
    version: 1,
    proposerUserId: actor.id,
    proposerRole: actor.role as "parent" | "tutor",
    schedule: lessonDrafts.map(({ position, subject, scheduledAt, durationMinutes, lessonMode, location }) => ({
      position, subject, scheduledAt, durationMinutes, lessonMode, location,
    })),
    priceBreakdown: pricing,
    totalAmountCents: pricing.totalCents,
    currency: "AUD",
    normalCommissionRateBps: pricing.normalCommissionRateBps,
    effectiveCommissionRateBps: pricing.effectiveCommissionRateBps,
    commissionTier: pricing.commissionTier,
    commissionExempt: pricing.commissionExempt,
    expiresAt,
  }).returning();
  await tx.update(bookingBatchesTable).set({ activeProposalVersion: proposal.version })
    .where(eq(bookingBatchesTable.id, batch.id));

  for (const lesson of lessonDrafts) {
    await tx.insert(sessionsTable).values({
      tutorId,
      studentId: student.id,
      subject: lesson.subject,
      scheduledAt: new Date(lesson.scheduledAt),
      durationMinutes: lesson.durationMinutes,
      status: actor.role === "parent" ? "pending_confirmation" : "pending_payment",
      isPaid: false,
      totalAmount: lesson.bulkPriceCents / 100,
      lessonMode: lesson.lessonMode,
      travelBufferMinutes: lesson.travelBufferMinutes,
      requestExpiresAt: expiresAt,
      tutorConfirmedAt: actor.role === "tutor" ? now : null,
      batchId: batch.id,
      batchPosition: lesson.position,
    });
  }

  const insertedEvents = await tx.insert(bookingBatchEventsTable).values([
    { batchId: batch.id, proposalVersion: 1, actorUserId: actor.id, actorRole: actor.role, eventType: "batch_created" },
    { batchId: batch.id, proposalVersion: 1, actorUserId: actor.id, actorRole: actor.role, eventType: "proposal_submitted" },
  ]).returning({
    proposalVersion: bookingBatchEventsTable.proposalVersion,
    eventType: bookingBatchEventsTable.eventType,
    createdAt: bookingBatchEventsTable.createdAt,
  });

  let paymentStatus: string | null = null;
  if (actor.role === "parent") {
    if (creditAppliedCents > 0) {
      await reserveParentCreditsInTx(tx, {
        parentUserId: student.parentId,
        batchId: batch.id,
        amountCents: creditAppliedCents,
        actorUserId: actor.id,
        reason: "Parent credits reserved for pending batch request",
        idempotencyKey: `batch-${batch.id}-v1-credit-reserve`,
        currency: "AUD",
      });
    }
    const idempotencyKey = `batch-${batch.id}-beta-authorization`;
    const authRes = await authorizeStripeBatchPayment({
      batchId: batch.id,
      parentUserId: student.parentId,
      proposalVersion: 1,
      cardPayableCents,
      creditAppliedCents,
      currency: "AUD",
      idempotencyKey,
    });
    const [payment] = await tx.insert(batchPaymentsTable).values({
      batchId: batch.id,
      payerUserId: student.parentId,
      provider: cardPayableCents === 0 ? "credit" : authRes.provider,
      providerReference: cardPayableCents === 0
        ? `credit-funded-${batch.id}`
        : (authRes.stripePaymentIntentId ?? `beta-simulated-${batch.id}`),
      stripePaymentIntentId: authRes.stripePaymentIntentId,
      stripeClientSecret: authRes.stripeClientSecret,
      authorizationExpiresAt: authRes.authorizationExpiresAt,
      idempotencyKey,
      status: authRes.status,
      amountCents: cardPayableCents,
      authorizedAmountCents: authRes.authorizedAmountCents,
      capturedAmountCents: 0,
      creditAppliedCents,
      currency: "AUD",
    }).returning();
    await tx.insert(batchPaymentEventsTable).values([
      { paymentId: payment.id, eventType: "authorization_pending", amountCents: cardPayableCents, currency: "AUD", providerReference: authRes.stripePaymentIntentId, idempotencyKey: `${idempotencyKey}-pending` },
      ...(authRes.status === "authorized"
        ? [{ paymentId: payment.id, eventType: "authorized", amountCents: cardPayableCents, currency: "AUD", providerReference: authRes.stripePaymentIntentId, idempotencyKey: `${idempotencyKey}-authorized` }]
        : []),
    ]);
    await tx.insert(bookingBatchEventsTable).values({
      batchId: batch.id, proposalVersion: 1, actorUserId: actor.id, actorRole: actor.role, eventType: "payment_authorized",
    });
    paymentStatus = authRes.status;
  }

  const firstLessonAt = ranges[0]!.scheduledAt;
  const recipient = actor.role === "parent"
    ? { id: tutor.userId, role: "tutor" as const, email: (await tx.select({ email: usersTable.email }).from(usersTable).where(eq(usersTable.id, tutor.userId)).limit(1))[0]?.email ?? "" }
    : { id: student.parentId, role: "parent" as const, email: parent.email };
  return {
    batch,
    proposals: [proposal],
    events: insertedEvents,
    paymentStatus,
    notifyUserId: recipient.id,
    notifyRole: recipient.role,
    notifyEmail: recipient.email,
    studentUserId: student.userId,
    studentContactEmail: student.email,
    parentEmail: parent.email,
    lessonCount: lessonDrafts.length,
    studentName: `${student.firstName} ${student.lastName ?? ""}`.trim(),
    firstLessonAt,
  };
}

export async function createBookingBatch(actor: Actor, input: Input) {
  await expireBookingBatches();
  if (!Number.isSafeInteger(input.studentId) || input.studentId <= 0) throw new BookingError("Choose a valid student", 400);
  if (input.lessons.length < 2 || input.lessons.length > 20) throw new BookingError("A batch must contain between 2 and 20 lessons", 400);
  if (typeof input.idempotencyKey !== "string" || input.idempotencyKey.length < 16 || input.idempotencyKey.length > 128) {
    throw new BookingError("A valid idempotency key is required", 400);
  }
  let tutorId: number;
  if (actor.role === "parent") {
    if (!Number.isSafeInteger(input.tutorId) || !input.tutorId || input.tutorId <= 0) {
      throw new BookingError("Choose a tutor for this batch", 400);
    }
    tutorId = input.tutorId;
  } else if (actor.role === "tutor") {
    const [tutor] = await db.select({ id: tutorsTable.id }).from(tutorsTable).where(eq(tutorsTable.userId, actor.id)).limit(1);
    if (!tutor) throw new BookingError("Tutor profile not found", 404);
    tutorId = tutor.id;
  } else {
    throw new BookingError("Only parents and tutors can create batches", 403);
  }

  const result = await db.transaction(async (tx) => {
    if (!await lockBookableStudent(tx, input.studentId) || !await lockBookableTutor(tx, tutorId)) {
      throw new BookingError("This family or tutor is inactive or no longer approved", 403);
    }
    const [existing] = await tx.select().from(bookingBatchesTable)
      .where(eq(bookingBatchesTable.idempotencyKey, input.idempotencyKey)).limit(1);
    if (existing) {
      if (existing.createdByUserId !== actor.id) throw new BookingError("Idempotency key has already been used", 409);
      const proposals = await tx.select().from(bookingBatchProposalsTable)
        .where(eq(bookingBatchProposalsTable.batchId, existing.id))
        .orderBy(asc(bookingBatchProposalsTable.version));
      const events = await tx.select({
        proposalVersion: bookingBatchEventsTable.proposalVersion,
        eventType: bookingBatchEventsTable.eventType,
        createdAt: bookingBatchEventsTable.createdAt,
      }).from(bookingBatchEventsTable)
        .where(eq(bookingBatchEventsTable.batchId, existing.id))
        .orderBy(asc(bookingBatchEventsTable.createdAt), asc(bookingBatchEventsTable.id));
      const [payment] = await tx.select({ status: batchPaymentsTable.status }).from(batchPaymentsTable)
        .where(eq(batchPaymentsTable.batchId, existing.id)).limit(1);
      if (!proposals.length) throw new BookingError("The original batch request is incomplete", 409);
      return {
        batch: existing,
        proposals,
        events,
        paymentStatus: payment?.status ?? null,
        notifyUserId: actor.id,
        notifyRole: actor.role === "parent" ? "tutor" as const : "parent" as const,
        notifyEmail: "",
        studentUserId: null,
        studentContactEmail: null,
        parentEmail: "",
        lessonCount: proposals[proposals.length - 1]!.schedule.length,
        studentName: "",
        firstLessonAt: new Date(proposals[proposals.length - 1]!.schedule[0]!.scheduledAt),
        duplicate: true,
      };
    }
    const created = await createBatchInTransaction(tx, actor, input, tutorId);
    return { ...created, duplicate: false };
  });

  if (!result.duplicate && result.notifyEmail) {
    await notifySafely(async () => {
      const expiry = result.batch.expiresAt!.toLocaleString("en-AU", { timeZone: "Australia/Melbourne" });
      const title = result.notifyRole === "tutor" ? "New batch booking request" : "Your tutor sent a batch lesson offer";
      const message = result.notifyRole === "tutor"
        ? `A parent requested ${result.lessonCount} lessons for ${result.studentName}. Review the complete schedule and pricing in your tutor sessions page to accept, decline, or counter-propose. All requested times are held until ${expiry}. The beta authorization is simulated; no money has been taken.`
        : `Your tutor offered ${result.lessonCount} lessons for ${result.studentName}. Review the complete schedule and pricing in your parent dashboard to accept, decline, or counter-propose. The times are held until ${expiry}. Payment is simulated and only captured once both parties agree.`;
      await createNotification({
        userId: result.notifyUserId,
        type: "action_confirm_session",
        title,
        message,
        actionUrl: result.notifyRole === "tutor" ? "/tutor/sessions" : "/parent/dashboard",
        actionLabel: "Review batch",
        emailSubject: title,
        emailHtml: bookingStatusEmailHtml({
          title,
          message,
          actionUrl: new URL(result.notifyRole === "tutor" ? "/tutor/sessions" : "/parent/dashboard", config.frontendUrl).toString(),
        }),
      });
      if (result.studentUserId) {
        const [studentUser] = await db.select({
          role: usersTable.role,
          isActive: usersTable.isActive,
          email: usersTable.email,
        })
          .from(usersTable).where(eq(usersTable.id, result.studentUserId)).limit(1);
        if (studentUser?.role === "student" && studentUser.isActive) {
          await createNotification({
            userId: result.studentUserId,
            type: "action_confirm_session",
            title: "A batch lesson request was sent",
            message: `${result.lessonCount} lessons are being arranged for you. Ask your parent or guardian to review the schedule in their Scholix dashboard.`,
            actionUrl: "/student/dashboard",
            actionLabel: "View sessions",
            emailSubject: "A batch lesson request was sent",
            emailHtml: bookingStatusEmailHtml({
              title: "A batch lesson request was sent",
              message: `${result.lessonCount} lessons are being arranged for you. Ask your parent or guardian to review the schedule in their Scholix dashboard.`,
              actionUrl: new URL("/student/dashboard", config.frontendUrl).toString(),
            }),
          });
        }
        if (result.studentContactEmail
          && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(result.studentContactEmail)
          && result.studentContactEmail.toLowerCase() !== result.parentEmail.toLowerCase()
          && result.studentContactEmail.toLowerCase() !== studentUser?.email?.toLowerCase()) {
          const studentMessage = `${result.lessonCount} lessons are being arranged for ${result.studentName}. Ask your parent or guardian to review the schedule in their Scholix dashboard.`;
          await sendEmail({
            to: result.studentContactEmail,
            subject: "A batch lesson request was sent",
            html: bookingStatusEmailHtml({
              title: "A batch lesson request was sent",
              message: studentMessage,
              actionUrl: new URL("/parent/dashboard", config.frontendUrl).toString(),
            }),
          });
        }
      }
    }, { batchId: result.batch.id, event: "batch_created" });
  }
  return serializeBatch({
    batch: result.batch,
    proposals: result.proposals,
    events: result.events,
    paymentStatus: result.paymentStatus,
  });
}

export async function getBookingBatch(actor: Actor, batchId: number) {
  await expireBookingBatches();
  if (!Number.isSafeInteger(batchId) || batchId <= 0) {
    throw new BookingError("Invalid batch ID", 400);
  }
  if (actor.role !== "parent" && actor.role !== "tutor" && actor.role !== "admin") {
    throw new BookingError("Only parents, tutors, and admins can view batch bookings", 403);
  }
  const [batch] = await db.select().from(bookingBatchesTable).where(eq(bookingBatchesTable.id, batchId)).limit(1);
  if (!batch) throw new BookingError("Batch not found", 404);

  if (actor.role === "parent" && batch.parentUserId !== actor.id) {
    throw new BookingError("You do not have access to this batch", 403);
  }
  if (actor.role === "tutor") {
    const [tutor] = await db.select({ id: tutorsTable.id }).from(tutorsTable).where(eq(tutorsTable.userId, actor.id)).limit(1);
    if (!tutor || batch.tutorId !== tutor.id) {
      throw new BookingError("You do not have access to this batch", 403);
    }
  }
  return loadSerializedBatch(db, batch);
}

export async function acceptBookingBatch(actor: Actor, batchId: number, input: AcceptInput) {
  await expireBookingBatches();
  if (!Number.isSafeInteger(batchId) || batchId <= 0) throw new BookingError("Invalid batch ID", 400);
  if (actor.role !== "parent" && actor.role !== "tutor") {
    throw new BookingError("Only the owning parent or tutor can accept a batch proposal", 403);
  }

  const outcome = await db.transaction(async (tx) => {
    const [initial] = await tx.select().from(bookingBatchesTable)
      .where(eq(bookingBatchesTable.id, batchId)).limit(1);
    if (!initial) throw new BookingError("Batch not found", 404);

    if (!await lockBookableStudent(tx, initial.studentId) || !await lockBookableTutor(tx, initial.tutorId)) {
      throw new BookingError("This family or tutor is inactive or no longer approved", 403);
    }
    const [batch] = await tx.select().from(bookingBatchesTable)
      .where(eq(bookingBatchesTable.id, batchId)).for("update");
    if (!batch) throw new BookingError("Batch not found", 404);

    const [tutor] = await tx.select().from(tutorsTable).where(eq(tutorsTable.id, batch.tutorId)).limit(1);
    const [student] = await tx.select().from(studentsTable).where(eq(studentsTable.id, batch.studentId)).limit(1);
    const [parent] = await tx.select().from(usersTable).where(eq(usersTable.id, batch.parentUserId)).limit(1);
    if (!tutor || !student || !parent) throw new BookingError("Batch records not found", 404);

    if (actor.role === "parent") {
      if (batch.parentUserId !== actor.id || !parent.isActive || parent.archivedAt || !parent.parentApproved) {
        throw new BookingError("Only the owning approved parent can accept this batch", 403);
      }
    } else if (tutor.userId !== actor.id) {
      throw new BookingError("Only the owning tutor can accept this batch", 403);
    }

    const activeVersion = batch.activeProposalVersion ?? 1;
    const [activeProposal] = await tx.select().from(bookingBatchProposalsTable)
      .where(and(
        eq(bookingBatchProposalsTable.batchId, batch.id),
        eq(bookingBatchProposalsTable.version, activeVersion),
      ))
      .limit(1);
    if (!activeProposal) throw new BookingError("Active batch proposal not found", 404);

    const now = new Date();
    const actorRole = actor.role as "parent" | "tutor";
    assertCanRespondToBatch({
      batchStatus: batch.status,
      actorRole,
      activeProposalProposerRole: activeProposal.proposerRole as "parent" | "tutor",
      activeProposalVersion: activeVersion,
      expectedProposalVersion: input.expectedProposalVersion,
      action: "accept",
      expiresAt: batch.expiresAt ?? activeProposal.expiresAt,
      now,
    });

    const pendingSessions = await tx.select().from(sessionsTable)
      .where(eq(sessionsTable.batchId, batch.id))
      .orderBy(asc(sessionsTable.batchPosition))
      .for("update");
    if (
      pendingSessions.length !== activeProposal.schedule.length
      || pendingSessions.some((session) => !["pending_payment", "pending_confirmation"].includes(session.status))
    ) {
      throw new BookingError("Reserved lesson slots for this batch are no longer pending. Refresh to inspect the current state.", 409);
    }

    const [existingPayment] = await tx.select().from(batchPaymentsTable)
      .where(eq(batchPaymentsTable.batchId, batch.id))
      .for("update");

    let finalCreditAppliedCents = batch.creditAppliedCents ?? 0;

    if (actor.role === "tutor") {
      const expectedCardCents = Math.max(0, activeProposal.totalAmountCents - finalCreditAppliedCents);
      if (
        !existingPayment
        || !["authorized", "capture_pending"].includes(existingPayment.status)
        || existingPayment.authorizedAmountCents < expectedCardCents
      ) {
        throw new BookingError("Parent authorization for this proposal amount is missing or no longer valid", 409);
      }

      let capturedAmountCents = expectedCardCents;
      let stripeChargeId = existingPayment.stripeChargeId ?? null;
      let processingFeeCents = existingPayment.processingFeeCents ?? 0;

      if (expectedCardCents > 0 && existingPayment.provider === "stripe" && existingPayment.stripePaymentIntentId) {
        try {
          const cap = await captureStripeBatchPayment({
            batchId: batch.id,
            stripePaymentIntentId: existingPayment.stripePaymentIntentId,
            finalCardPayableCents: expectedCardCents,
            proposalVersion: activeVersion,
            idempotencyKey: `tutor-accept-v${activeVersion}`,
          });
          capturedAmountCents = cap.capturedAmountCents;
          stripeChargeId = cap.stripeChargeId;
          processingFeeCents = cap.processingFeeCents;
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Stripe capture failed";
          // Record failure asynchronously outside the rolled-back transaction so batch stays unconfirmed for safe retry.
          setImmediate(() => {
            void recordBatchCaptureFailure(batch.id, existingPayment.id, activeVersion, msg);
          });
          throw new BookingError(`Stripe payment capture failed: ${msg}. Batch remains unconfirmed; retry safely.`, 409);
        }
      }

      if (finalCreditAppliedCents > 0) {
        await redeemParentCreditsInTx(tx, {
          parentUserId: batch.parentUserId,
          batchId: batch.id,
          paymentId: existingPayment.id,
          reservedCents: finalCreditAppliedCents,
          directCents: 0,
          actorUserId: actor.id,
          reason: `Parent credits redeemed on confirmation of batch #${batch.id}`,
          idempotencyKeyPrefix: `batch-${batch.id}-v${activeVersion}-credit`,
          currency: batch.currency,
        });
      }
      await tx.update(batchPaymentsTable).set({
        status: "captured",
        capturedAmountCents,
        creditAppliedCents: finalCreditAppliedCents,
        stripeChargeId,
        stripeClientSecret: null,
        processingFeeCents,
        lastErrorMessage: null,
        updatedAt: now,
      }).where(eq(batchPaymentsTable.id, existingPayment.id));
      await tx.insert(batchPaymentEventsTable).values([
        {
          paymentId: existingPayment.id,
          eventType: "capture_pending",
          amountCents: capturedAmountCents,
          currency: batch.currency,
          providerReference: existingPayment.stripePaymentIntentId,
          idempotencyKey: `batch-${batch.id}-v${activeVersion}-capture-pending`,
        },
        {
          paymentId: existingPayment.id,
          eventType: "captured",
          amountCents: capturedAmountCents,
          currency: batch.currency,
          providerReference: existingPayment.stripePaymentIntentId,
          idempotencyKey: `batch-${batch.id}-v${activeVersion}-captured`,
        },
      ]);
      await tx.insert(bookingBatchEventsTable).values({
        batchId: batch.id,
        proposalVersion: activeVersion,
        actorUserId: actor.id,
        actorRole: actor.role,
        eventType: "payment_captured",
      });
    } else {
      // Parent explicitly accepting tutor's offer or counter-proposal: apply optional credits + simulated capture.
      let cardPayableCents = activeProposal.totalAmountCents;
      if (input.applyCreditsCents && input.applyCreditsCents > 0) {
        const balance = await lockParentCreditAccountInTx(tx, batch.parentUserId, now);
        const allocation = allocateBatchCreditFunding({
          totalCents: activeProposal.totalAmountCents,
          availableCreditCents: balance.availableCents,
          requestedCreditCents: input.applyCreditsCents,
        });
        finalCreditAppliedCents = allocation.creditAppliedCents;
        cardPayableCents = allocation.cardPayableCents;
      } else {
        finalCreditAppliedCents = 0;
      }

      let paymentId: number;
      if (!existingPayment) {
        const baseKey = `batch-${batch.id}-beta-authorization`;
        const [createdPayment] = await tx.insert(batchPaymentsTable).values({
          batchId: batch.id,
          payerUserId: batch.parentUserId,
          provider: cardPayableCents === 0 ? "credit" : "beta",
          providerReference: cardPayableCents === 0 ? `credit-funded-${batch.id}` : `beta-simulated-${batch.id}`,
          idempotencyKey: baseKey,
          status: "captured",
          amountCents: cardPayableCents,
          authorizedAmountCents: cardPayableCents,
          capturedAmountCents: cardPayableCents,
          creditAppliedCents: finalCreditAppliedCents,
          currency: batch.currency,
        }).returning();
        paymentId = createdPayment.id;
      } else {
        await tx.update(batchPaymentsTable).set({
          provider: cardPayableCents === 0 ? "credit" : "beta",
          status: "captured",
          amountCents: cardPayableCents,
          authorizedAmountCents: cardPayableCents,
          capturedAmountCents: cardPayableCents,
          creditAppliedCents: finalCreditAppliedCents,
          updatedAt: now,
        }).where(eq(batchPaymentsTable.id, existingPayment.id));
        paymentId = existingPayment.id;
      }
      if (finalCreditAppliedCents > 0) {
        await redeemParentCreditsInTx(tx, {
          parentUserId: batch.parentUserId,
          batchId: batch.id,
          paymentId,
          reservedCents: 0,
          directCents: finalCreditAppliedCents,
          actorUserId: actor.id,
          reason: `Parent credits redeemed on acceptance of batch #${batch.id}`,
          idempotencyKeyPrefix: `batch-${batch.id}-v${activeVersion}-credit`,
          currency: batch.currency,
        });
      }
      await tx.insert(batchPaymentEventsTable).values([
        {
          paymentId,
          eventType: "authorization_pending",
          amountCents: cardPayableCents,
          currency: batch.currency,
          idempotencyKey: `batch-${batch.id}-v${activeVersion}-auth-pending`,
        },
        {
          paymentId,
          eventType: "authorized",
          amountCents: cardPayableCents,
          currency: batch.currency,
          idempotencyKey: `batch-${batch.id}-v${activeVersion}-authorized`,
        },
        {
          paymentId,
          eventType: "capture_pending",
          amountCents: cardPayableCents,
          currency: batch.currency,
          idempotencyKey: `batch-${batch.id}-v${activeVersion}-capture-pending`,
        },
        {
          paymentId,
          eventType: "captured",
          amountCents: cardPayableCents,
          currency: batch.currency,
          idempotencyKey: `batch-${batch.id}-v${activeVersion}-captured`,
        },
      ]);
      await tx.insert(bookingBatchEventsTable).values([
        {
          batchId: batch.id,
          proposalVersion: activeVersion,
          actorUserId: actor.id,
          actorRole: actor.role,
          eventType: "payment_authorized",
        },
        {
          batchId: batch.id,
          proposalVersion: activeVersion,
          actorUserId: actor.id,
          actorRole: actor.role,
          eventType: "payment_captured",
        },
      ]);
    }

    const priceByPosition = new Map(
      activeProposal.priceBreakdown.lessons.map((lesson) => [lesson.position, lesson]),
    );
    for (const session of pendingSessions) {
      const position = session.batchPosition!;
      const priceLesson = priceByPosition.get(position);
      if (!priceLesson) throw new BookingError("Proposal pricing breakdown is incomplete", 409);
      await tx.update(sessionsTable).set({
        status: "scheduled",
        isPaid: true,
        requestExpiresAt: null,
        tutorConfirmedAt: now,
        isCommissionFree: priceLesson.commissionExempt,
        totalAmount: priceLesson.bulkPriceCents / 100,
      }).where(eq(sessionsTable.id, session.id));

      await tx.insert(sessionFinancialSnapshotsTable).values({
        sessionId: session.id,
        batchId: batch.id,
        batchPosition: position,
        proposalVersion: activeVersion,
        currency: batch.currency,
        ordinaryPriceCents: priceLesson.ordinaryPriceCents,
        parentSavingsCents: priceLesson.parentSavingsCents,
        bulkPriceCents: priceLesson.bulkPriceCents,
        normalCommissionRateBps: priceLesson.normalCommissionRateBps,
        effectiveCommissionRateBps: priceLesson.effectiveCommissionRateBps,
        commissionTier: priceLesson.commissionTier,
        commissionExempt: priceLesson.commissionExempt,
        scholixCommissionCents: priceLesson.scholixCommissionCents,
        tutorEarningsCents: priceLesson.tutorEarningsCents,
      });
    }

    const [updatedBatch] = await tx.update(bookingBatchesTable).set({
      status: "confirmed",
      creditAppliedCents: finalCreditAppliedCents,
      updatedAt: now,
    }).where(eq(bookingBatchesTable.id, batch.id)).returning();

    await tx.insert(bookingBatchEventsTable).values([
      {
        batchId: batch.id,
        proposalVersion: activeVersion,
        actorUserId: actor.id,
        actorRole: actor.role,
        eventType: "proposal_accepted",
      },
      {
        batchId: batch.id,
        proposalVersion: activeVersion,
        actorUserId: actor.id,
        actorRole: actor.role,
        eventType: "confirmed",
      },
    ]);

    const serialized = await loadSerializedBatch(tx, updatedBatch);
    return {
      serialized,
      notifyUserId: actor.role === "parent" ? tutor.userId : batch.parentUserId,
      notifyRole: actor.role === "parent" ? "tutor" as const : "parent" as const,
      lessonCount: activeProposal.schedule.length,
      studentName: `${student.firstName} ${student.lastName ?? ""}`.trim(),
    };
  });

  await notifySafely(async () => {
    const title = "Batch booking confirmed";
    const actionUrl = outcome.notifyRole === "tutor" ? "/tutor/sessions" : "/parent/dashboard";
    const message = `All ${outcome.lessonCount} lessons for ${outcome.studentName} have been mutually agreed and scheduled. Simulated beta payment capture is recorded (no real card charged).`;
    await createNotification({
      userId: outcome.notifyUserId,
      type: "session_booked",
      title,
      message,
      actionUrl,
      actionLabel: "View sessions",
      emailSubject: title,
      emailHtml: bookingStatusEmailHtml({
        title,
        message,
        actionUrl: new URL(actionUrl, config.frontendUrl).toString(),
      }),
    });
  }, { batchId, event: "batch_confirmed" });

  return outcome.serialized;
}

export async function declineBookingBatch(actor: Actor, batchId: number, input: DeclineInput) {
  await expireBookingBatches();
  if (!Number.isSafeInteger(batchId) || batchId <= 0) throw new BookingError("Invalid batch ID", 400);
  if (actor.role !== "parent" && actor.role !== "tutor") {
    throw new BookingError("Only the owning parent or tutor can decline or withdraw a batch", 403);
  }

  const outcome = await db.transaction(async (tx) => {
    const [batch] = await tx.select().from(bookingBatchesTable)
      .where(eq(bookingBatchesTable.id, batchId)).for("update");
    if (!batch) throw new BookingError("Batch not found", 404);

    const [tutor] = await tx.select().from(tutorsTable).where(eq(tutorsTable.id, batch.tutorId)).limit(1);
    const [student] = await tx.select().from(studentsTable).where(eq(studentsTable.id, batch.studentId)).limit(1);
    if (!tutor || !student) throw new BookingError("Batch records not found", 404);

    if (actor.role === "parent" && batch.parentUserId !== actor.id) {
      throw new BookingError("Only the owning parent can decline or withdraw this batch", 403);
    }
    if (actor.role === "tutor" && tutor.userId !== actor.id) {
      throw new BookingError("Only the owning tutor can decline or withdraw this batch", 403);
    }

    const activeVersion = batch.activeProposalVersion ?? 1;
    const [activeProposal] = await tx.select().from(bookingBatchProposalsTable)
      .where(and(
        eq(bookingBatchProposalsTable.batchId, batch.id),
        eq(bookingBatchProposalsTable.version, activeVersion),
      ))
      .limit(1);
    if (!activeProposal) throw new BookingError("Active batch proposal not found", 404);

    const now = new Date();
    const actorRole = actor.role as "parent" | "tutor";
    const decision = assertCanRespondToBatch({
      batchStatus: batch.status,
      actorRole,
      activeProposalProposerRole: activeProposal.proposerRole as "parent" | "tutor",
      activeProposalVersion: activeVersion,
      expectedProposalVersion: input.expectedProposalVersion,
      action: "decline",
      expiresAt: batch.expiresAt ?? activeProposal.expiresAt,
      now,
    });
    const nextStatus = decision === "withdrawn" ? "withdrawn" : "declined";
    const reason = input.reason?.trim() || null;

    await tx.update(sessionsTable).set({
      status: "cancelled",
      isPaid: false,
      requestExpiresAt: null,
      cancellationReason: nextStatus === "withdrawn" ? "batch_withdrawn" : "batch_declined",
    }).where(and(
      eq(sessionsTable.batchId, batch.id),
      inArray(sessionsTable.status, ["pending_payment", "pending_confirmation"]),
    ));

    const [payment] = await tx.update(batchPaymentsTable).set({
      status: "released",
      updatedAt: now,
    }).where(and(
      eq(batchPaymentsTable.batchId, batch.id),
      eq(batchPaymentsTable.status, "authorized"),
    )).returning();

    if (payment) {
      if (payment.stripePaymentIntentId) {
        await cancelStripePaymentIntentSafe(payment.stripePaymentIntentId, `${nextStatus}-v${activeVersion}`);
      }
      await tx.insert(batchPaymentEventsTable).values({
        paymentId: payment.id,
        eventType: "released",
        amountCents: payment.authorizedAmountCents,
        currency: payment.currency,
        providerReference: payment.stripePaymentIntentId,
        idempotencyKey: `batch-${batch.id}-v${activeVersion}-${nextStatus}-release`,
      });
      await tx.insert(bookingBatchEventsTable).values({
        batchId: batch.id,
        proposalVersion: activeVersion,
        actorUserId: actor.id,
        actorRole: actor.role,
        eventType: "payment_released",
      });
    }

    if ((batch.creditAppliedCents ?? 0) > 0) {
      await releaseParentCreditReservationInTx(tx, {
        parentUserId: batch.parentUserId,
        batchId: batch.id,
        amountCents: batch.creditAppliedCents,
        actorUserId: actor.id,
        reason: `Released reserved credits after batch ${nextStatus}`,
        idempotencyKey: `batch-${batch.id}-v${activeVersion}-${nextStatus}-credit-release`,
        currency: batch.currency,
      });
    }

    const [updatedBatch] = await tx.update(bookingBatchesTable).set({
      status: nextStatus,
      creditAppliedCents: 0,
      updatedAt: now,
    }).where(eq(bookingBatchesTable.id, batch.id)).returning();

    await tx.insert(bookingBatchEventsTable).values({
      batchId: batch.id,
      proposalVersion: activeVersion,
      actorUserId: actor.id,
      actorRole: actor.role,
      eventType: nextStatus === "withdrawn" ? "withdrawn" : "proposal_declined",
      reason,
    });

    const serialized = await loadSerializedBatch(tx, updatedBatch);
    return {
      serialized,
      nextStatus,
      notifyUserId: actor.role === "parent" ? tutor.userId : batch.parentUserId,
      notifyRole: actor.role === "parent" ? "tutor" as const : "parent" as const,
      lessonCount: activeProposal.schedule.length,
      studentName: `${student.firstName} ${student.lastName ?? ""}`.trim(),
    };
  });

  await notifySafely(async () => {
    const title = outcome.nextStatus === "withdrawn" ? "Batch proposal withdrawn" : "Batch proposal declined";
    const actionUrl = outcome.notifyRole === "tutor" ? "/tutor/sessions" : "/parent/dashboard";
    const message = `The ${outcome.lessonCount}-lesson batch for ${outcome.studentName} was ${outcome.nextStatus}. All temporary time reservations and any simulated authorization have been released.`;
    await createNotification({
      userId: outcome.notifyUserId,
      type: "action_confirm_session",
      title,
      message,
      actionUrl,
      actionLabel: "View batches",
      emailSubject: title,
      emailHtml: bookingStatusEmailHtml({
        title,
        message,
        actionUrl: new URL(actionUrl, config.frontendUrl).toString(),
      }),
    });
  }, { batchId, event: outcome.nextStatus });

  return outcome.serialized;
}

export async function counterProposeBookingBatch(actor: Actor, batchId: number, input: CounterInput) {
  await expireBookingBatches();
  if (!Number.isSafeInteger(batchId) || batchId <= 0) throw new BookingError("Invalid batch ID", 400);
  if (actor.role !== "parent" && actor.role !== "tutor") {
    throw new BookingError("Only the owning parent or tutor can counter-propose a batch", 403);
  }
  if (input.lessons.length < 2 || input.lessons.length > 20) {
    throw new BookingError("A batch must contain between 2 and 20 lessons", 400);
  }

  const outcome = await db.transaction(async (tx) => {
    const [initial] = await tx.select().from(bookingBatchesTable)
      .where(eq(bookingBatchesTable.id, batchId)).limit(1);
    if (!initial) throw new BookingError("Batch not found", 404);

    if (!await lockBookableStudent(tx, initial.studentId) || !await lockBookableTutor(tx, initial.tutorId)) {
      throw new BookingError("This family or tutor is inactive or no longer approved", 403);
    }
    const [batch] = await tx.select().from(bookingBatchesTable)
      .where(eq(bookingBatchesTable.id, batchId)).for("update");
    if (!batch) throw new BookingError("Batch not found", 404);

    const [tutor] = await tx.select().from(tutorsTable).where(eq(tutorsTable.id, batch.tutorId)).limit(1);
    const [student] = await tx.select().from(studentsTable).where(eq(studentsTable.id, batch.studentId)).limit(1);
    const [parent] = await tx.select().from(usersTable).where(eq(usersTable.id, batch.parentUserId)).limit(1);
    if (!tutor || !student || !parent) throw new BookingError("Batch records not found", 404);

    if (actor.role === "parent") {
      if (batch.parentUserId !== actor.id || !parent.isActive || parent.archivedAt || !parent.parentApproved) {
        throw new BookingError("Only the owning approved parent can counter-propose this batch", 403);
      }
    } else if (tutor.userId !== actor.id) {
      throw new BookingError("Only the owning tutor can counter-propose this batch", 403);
    }

    const allProposals = await tx.select().from(bookingBatchProposalsTable)
      .where(eq(bookingBatchProposalsTable.batchId, batch.id))
      .orderBy(asc(bookingBatchProposalsTable.version));
    const initialProposal = allProposals[0];
    const activeVersion = batch.activeProposalVersion ?? 1;
    const activeProposal = allProposals.find((proposal) => proposal.version === activeVersion);
    if (!initialProposal || !activeProposal) {
      throw new BookingError("Active batch proposal not found", 404);
    }

    const now = new Date();
    const actorRole = actor.role as "parent" | "tutor";
    assertCanRespondToBatch({
      batchStatus: batch.status,
      actorRole,
      activeProposalProposerRole: activeProposal.proposerRole as "parent" | "tutor",
      activeProposalVersion: activeVersion,
      expectedProposalVersion: input.expectedProposalVersion,
      action: "counter",
      expiresAt: batch.expiresAt ?? activeProposal.expiresAt,
      now,
    });

    if (input.lessons.length !== activeProposal.schedule.length) {
      throw new BookingError(
        "Individual lessons cannot be added or removed during negotiation. Decline or withdraw this batch and create a new one to change batch size.",
        400,
      );
    }

    const pendingSessions = await tx.select().from(sessionsTable)
      .where(eq(sessionsTable.batchId, batch.id))
      .orderBy(asc(sessionsTable.batchPosition))
      .for("update");
    if (
      pendingSessions.length !== activeProposal.schedule.length
      || pendingSessions.some((session) => !["pending_payment", "pending_confirmation"].includes(session.status))
    ) {
      throw new BookingError("Existing batch reservations are no longer pending.", 409);
    }

    const orderedInput = [...input.lessons].sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt));
    const ranges: Array<{ scheduledAt: Date; durationMinutes: number; lessonMode: LessonMode; travelBufferMinutes: number }> = [];
    const scheduleDrafts = [];

    for (const [index, lesson] of orderedInput.entries()) {
      const start = parseBatchStart(lesson.scheduledAt, now);
      const subject = lesson.subject.trim();
      if (!subject || subject.length > 200) throw new BookingError("Enter a valid subject for every lesson", 400);
      if (lesson.lessonMode === "in_person" && !student.address?.trim()) {
        throw new BookingError("Add the student's lesson address before requesting in-person sessions", 409);
      }

      const slots = await tutorSlots(
        tx,
        tutor,
        batch.parentUserId,
        localDate(start),
        lesson.durationMinutes,
        lesson.lessonMode,
        now,
        { excludeBatchId: batch.id },
      );
      if (slots.slotInstants[localTime(start)] !== start.toISOString()) {
        throw new BookingError("At least one revised time is unavailable. The previous batch reservation was kept.", 409);
      }
      const range = {
        scheduledAt: start,
        durationMinutes: lesson.durationMinutes,
        lessonMode: slots.lessonMode,
        travelBufferMinutes: slots.buffer,
      };
      assertBatchRangeDoesNotConflict(range, ranges);
      ranges.push(range);

      scheduleDrafts.push({
        position: index + 1,
        subject,
        scheduledAt: start.toISOString(),
        durationMinutes: lesson.durationMinutes,
        lessonMode: slots.lessonMode,
        location: lesson.lessonMode === "in_person" ? student.address : null,
        travelBufferMinutes: slots.buffer,
        priceCents: lesson.priceCents ?? null,
      });
    }

    const ordinaryHourlyRateCents = snapshotOrdinaryHourlyRateCents(
      initialProposal.schedule,
      initialProposal.priceBreakdown,
      tutor.hourlyRate,
    );
    const firstLessonWasFirstSessionFree =
      initialProposal.priceBreakdown.lessons[0]?.commissionTier === "first_session_free";

    const pricing = resolveCounterProposalPricing({
      lessons: scheduleDrafts.map((lesson) => ({
        position: lesson.position,
        durationMinutes: lesson.durationMinutes,
        priceCents: lesson.priceCents,
      })),
      expectedLessonCount: activeProposal.schedule.length,
      ordinaryHourlyRateCents,
      tutorBulkHourlyRateCents: tutor.bulkHourlyRateCents,
      proposedBulkHourlyRateCents: input.bulkHourlyRateCents ?? null,
      normalCommissionRateBps: initialProposal.normalCommissionRateBps,
      commissionTier: initialProposal.commissionTier,
      commissionExempt: initialProposal.commissionExempt,
      firstLessonCommissionFree: firstLessonWasFirstSessionFree,
    });

    const nextVersion = activeVersion + 1;
    const newExpiresAt = new Date(Math.min(now.getTime() + BATCH_EXPIRY_MS, ranges[0]!.scheduledAt.getTime()));

    await tx.insert(bookingBatchProposalsTable).values({
      batchId: batch.id,
      version: nextVersion,
      proposerUserId: actor.id,
      proposerRole: actor.role as "parent" | "tutor",
      schedule: scheduleDrafts.map(({ position, subject, scheduledAt, durationMinutes, lessonMode, location }) => ({
        position, subject, scheduledAt, durationMinutes, lessonMode, location,
      })),
      priceBreakdown: pricing,
      totalAmountCents: pricing.totalCents,
      currency: batch.currency,
      normalCommissionRateBps: pricing.normalCommissionRateBps,
      effectiveCommissionRateBps: pricing.effectiveCommissionRateBps,
      commissionTier: pricing.commissionTier,
      commissionExempt: pricing.commissionExempt,
      expiresAt: newExpiresAt,
    });

    const priceByPosition = new Map(pricing.lessons.map((lesson) => [lesson.position, lesson]));
    for (const draft of scheduleDrafts) {
      const sessionRow = pendingSessions.find((session) => session.batchPosition === draft.position);
      const priceLesson = priceByPosition.get(draft.position);
      if (!sessionRow || !priceLesson) throw new BookingError("Could not update reserved lesson slots", 409);
      await tx.update(sessionsTable).set({
        subject: draft.subject,
        scheduledAt: new Date(draft.scheduledAt),
        durationMinutes: draft.durationMinutes,
        lessonMode: draft.lessonMode,
        travelBufferMinutes: draft.travelBufferMinutes,
        status: actor.role === "parent" ? "pending_confirmation" : "pending_payment",
        isPaid: false,
        totalAmount: priceLesson.bulkPriceCents / 100,
        requestExpiresAt: newExpiresAt,
        tutorConfirmedAt: actor.role === "tutor" ? now : null,
      }).where(eq(sessionsTable.id, sessionRow.id));
    }

    if ((batch.creditAppliedCents ?? 0) > 0) {
      await releaseParentCreditReservationInTx(tx, {
        parentUserId: batch.parentUserId,
        batchId: batch.id,
        amountCents: batch.creditAppliedCents,
        actorUserId: actor.id,
        reason: `Released prior credit reservation for counter-proposal v${nextVersion}`,
        idempotencyKey: `batch-${batch.id}-v${nextVersion}-prior-credit-release`,
        currency: batch.currency,
      });
    }

    let nextCreditAppliedCents = 0;
    let nextCardPayableCents = pricing.totalCents;
    if (actor.role === "parent" && input.applyCreditsCents && input.applyCreditsCents > 0) {
      const balance = await lockParentCreditAccountInTx(tx, batch.parentUserId, now);
      const allocation = allocateBatchCreditFunding({
        totalCents: pricing.totalCents,
        availableCreditCents: balance.availableCents,
        requestedCreditCents: input.applyCreditsCents,
      });
      nextCreditAppliedCents = allocation.creditAppliedCents;
      nextCardPayableCents = allocation.cardPayableCents;
      if (nextCreditAppliedCents > 0) {
        await reserveParentCreditsInTx(tx, {
          parentUserId: batch.parentUserId,
          batchId: batch.id,
          amountCents: nextCreditAppliedCents,
          actorUserId: actor.id,
          reason: `Parent credits reserved for counter-proposal v${nextVersion}`,
          idempotencyKey: `batch-${batch.id}-v${nextVersion}-credit-reserve`,
          currency: batch.currency,
        });
      }
    }

    const [updatedBatch] = await tx.update(bookingBatchesTable).set({
      activeProposalVersion: nextVersion,
      creditAppliedCents: nextCreditAppliedCents,
      expiresAt: newExpiresAt,
      updatedAt: now,
    }).where(eq(bookingBatchesTable.id, batch.id)).returning();

    await tx.insert(bookingBatchEventsTable).values([
      {
        batchId: batch.id,
        proposalVersion: activeVersion,
        actorUserId: actor.id,
        actorRole: actor.role,
        eventType: "proposal_superseded",
      },
      {
        batchId: batch.id,
        proposalVersion: nextVersion,
        actorUserId: actor.id,
        actorRole: actor.role,
        eventType: "proposal_submitted",
      },
    ]);

    const [existingPayment] = await tx.select().from(batchPaymentsTable)
      .where(eq(batchPaymentsTable.batchId, batch.id))
      .for("update");

    if (actor.role === "parent") {
      const authRes = await authorizeStripeBatchPayment({
        batchId: batch.id,
        parentUserId: batch.parentUserId,
        proposalVersion: nextVersion,
        cardPayableCents: nextCardPayableCents,
        creditAppliedCents: nextCreditAppliedCents,
        currency: batch.currency,
        idempotencyKey: `counter-v${nextVersion}`,
        existingPayment: existingPayment ?? null,
      });

      if (!existingPayment) {
        const baseKey = `batch-${batch.id}-beta-authorization`;
        const [createdPayment] = await tx.insert(batchPaymentsTable).values({
          batchId: batch.id,
          payerUserId: batch.parentUserId,
          provider: nextCardPayableCents === 0 ? "credit" : authRes.provider,
          providerReference: nextCardPayableCents === 0
            ? `credit-funded-${batch.id}`
            : (authRes.stripePaymentIntentId ?? `beta-simulated-${batch.id}`),
          stripePaymentIntentId: authRes.stripePaymentIntentId,
          stripeClientSecret: authRes.stripeClientSecret,
          authorizationExpiresAt: authRes.authorizationExpiresAt,
          idempotencyKey: baseKey,
          status: authRes.status,
          amountCents: nextCardPayableCents,
          authorizedAmountCents: authRes.authorizedAmountCents,
          capturedAmountCents: 0,
          creditAppliedCents: nextCreditAppliedCents,
          currency: batch.currency,
        }).returning();
        await tx.insert(batchPaymentEventsTable).values([
          {
            paymentId: createdPayment.id,
            eventType: "authorization_pending",
            amountCents: nextCardPayableCents,
            currency: batch.currency,
            providerReference: authRes.stripePaymentIntentId,
            idempotencyKey: `batch-${batch.id}-v${nextVersion}-auth-pending`,
          },
          ...(authRes.status === "authorized"
            ? [{
                paymentId: createdPayment.id,
                eventType: "authorized",
                amountCents: nextCardPayableCents,
                currency: batch.currency,
                providerReference: authRes.stripePaymentIntentId,
                idempotencyKey: `batch-${batch.id}-v${nextVersion}-authorized`,
              }]
            : []),
        ]);
      } else {
        await tx.update(batchPaymentsTable).set({
          provider: nextCardPayableCents === 0 ? "credit" : authRes.provider,
          providerReference: nextCardPayableCents === 0
            ? `credit-funded-${batch.id}`
            : (authRes.stripePaymentIntentId ?? existingPayment.providerReference),
          stripePaymentIntentId: authRes.stripePaymentIntentId,
          stripeClientSecret: authRes.stripeClientSecret,
          authorizationExpiresAt: authRes.authorizationExpiresAt,
          status: authRes.status,
          amountCents: nextCardPayableCents,
          authorizedAmountCents: authRes.authorizedAmountCents,
          creditAppliedCents: nextCreditAppliedCents,
          updatedAt: now,
        }).where(eq(batchPaymentsTable.id, existingPayment.id));
        await tx.insert(batchPaymentEventsTable).values({
          paymentId: existingPayment.id,
          eventType: authRes.status === "authorized" ? "authorized" : "authorization_pending",
          amountCents: nextCardPayableCents,
          currency: batch.currency,
          providerReference: authRes.stripePaymentIntentId,
          idempotencyKey: `batch-${batch.id}-v${nextVersion}-authorized`,
        });
      }
      await tx.insert(bookingBatchEventsTable).values({
        batchId: batch.id,
        proposalVersion: nextVersion,
        actorUserId: actor.id,
        actorRole: actor.role,
        eventType: "payment_authorized",
      });
    } else if (existingPayment && (existingPayment.status === "authorized" || existingPayment.status === "authorization_pending")) {
      // Tutor counter-proposed new terms: release prior parent authorization until parent explicitly accepts.
      if (existingPayment.stripePaymentIntentId) {
        await cancelStripePaymentIntentSafe(existingPayment.stripePaymentIntentId, `tutor-counter-v${nextVersion}`);
      }
      await tx.update(batchPaymentsTable).set({
        status: "released",
        creditAppliedCents: 0,
        stripeClientSecret: null,
        updatedAt: now,
      }).where(eq(batchPaymentsTable.id, existingPayment.id));
      await tx.insert(batchPaymentEventsTable).values({
        paymentId: existingPayment.id,
        eventType: "released",
        amountCents: existingPayment.authorizedAmountCents,
        currency: existingPayment.currency,
        idempotencyKey: `batch-${batch.id}-v${nextVersion}-tutor-counter-release`,
      });
      await tx.insert(bookingBatchEventsTable).values({
        batchId: batch.id,
        proposalVersion: activeVersion,
        actorUserId: actor.id,
        actorRole: actor.role,
        eventType: "payment_released",
      });
    }

    const serialized = await loadSerializedBatch(tx, updatedBatch);
    return {
      serialized,
      nextVersion,
      notifyUserId: actor.role === "parent" ? tutor.userId : batch.parentUserId,
      notifyRole: actor.role === "parent" ? "tutor" as const : "parent" as const,
      lessonCount: scheduleDrafts.length,
      studentName: `${student.firstName} ${student.lastName ?? ""}`.trim(),
      expiresAt: newExpiresAt,
    };
  });

  await notifySafely(async () => {
    const expiry = outcome.expiresAt.toLocaleString("en-AU", { timeZone: "Australia/Melbourne" });
    const title = outcome.notifyRole === "tutor"
      ? "Parent sent a revised batch proposal"
      : "Tutor sent a revised batch proposal";
    const actionUrl = outcome.notifyRole === "tutor" ? "/tutor/sessions" : "/parent/dashboard";
    const message = `Proposal v${outcome.nextVersion} (${outcome.lessonCount} lessons for ${outcome.studentName}) is awaiting your review. All revised slots are held until ${expiry}.`;
    await createNotification({
      userId: outcome.notifyUserId,
      type: "action_confirm_session",
      title,
      message,
      actionUrl,
      actionLabel: "Review proposal",
      emailSubject: title,
      emailHtml: bookingStatusEmailHtml({
        title,
        message,
        actionUrl: new URL(actionUrl, config.frontendUrl).toString(),
      }),
    });
  }, { batchId, event: "counter_proposal", version: outcome.nextVersion });

  return outcome.serialized;
}

export async function expireBookingBatches(now = new Date()) {
  return db.transaction(async (tx) => {
    const expired = await tx.update(bookingBatchesTable)
      .set({ status: "expired", updatedAt: now })
      .where(and(eq(bookingBatchesTable.status, "negotiating"), lte(bookingBatchesTable.expiresAt, now)))
      .returning();
    for (const batch of expired) {
      const released = await tx.update(sessionsTable)
        .set({ status: "cancelled", isPaid: false, requestExpiresAt: null, cancellationReason: "batch_expired" })
        .where(and(eq(sessionsTable.batchId, batch.id), inArray(sessionsTable.status, ["pending_payment", "pending_confirmation"])))
        .returning({ id: sessionsTable.id });
      const [payment] = await tx.update(batchPaymentsTable)
        .set({ status: "released", creditAppliedCents: 0, updatedAt: now })
        .where(and(eq(batchPaymentsTable.batchId, batch.id), eq(batchPaymentsTable.status, "authorized")))
        .returning();
      if ((batch.creditAppliedCents ?? 0) > 0) {
        await releaseParentCreditReservationInTx(tx, {
          parentUserId: batch.parentUserId,
          batchId: batch.id,
          amountCents: batch.creditAppliedCents,
          actorUserId: null,
          reason: "Released reserved credits after batch expired",
          idempotencyKey: `batch-${batch.id}-v${batch.activeProposalVersion ?? 1}-expired-credit-release`,
          currency: batch.currency,
        });
        await tx.update(bookingBatchesTable).set({ creditAppliedCents: 0 })
          .where(eq(bookingBatchesTable.id, batch.id));
      }
      if (payment) {
        if (payment.stripePaymentIntentId) {
          await cancelStripePaymentIntentSafe(payment.stripePaymentIntentId, `expired-batch-${batch.id}`);
        }
        await tx.insert(batchPaymentEventsTable).values({
          paymentId: payment.id, eventType: "released", amountCents: payment.authorizedAmountCents,
          currency: payment.currency, providerReference: payment.stripePaymentIntentId, idempotencyKey: `batch-${batch.id}-v${batch.activeProposalVersion ?? 1}-expired-release`,
        });
        await tx.insert(bookingBatchEventsTable).values({
          batchId: batch.id, proposalVersion: batch.activeProposalVersion,
          actorUserId: null, actorRole: "system", eventType: "payment_released",
        });
      }
      await tx.insert(bookingBatchEventsTable).values({
        batchId: batch.id, proposalVersion: batch.activeProposalVersion,
        actorUserId: null, actorRole: "system", eventType: "expired",
      });
      if (released.length) {
        await tx.update(sessionsTable).set({ requestExpiresAt: null })
          .where(and(eq(sessionsTable.batchId, batch.id), inArray(sessionsTable.id, released.map((row) => row.id))));
      }
    }
    return expired;
  }).then(async (expired) => {
    for (const batch of expired) {
      await notifySafely(async () => {
        const [proposal] = await db.select().from(bookingBatchProposalsTable)
          .where(and(eq(bookingBatchProposalsTable.batchId, batch.id), eq(bookingBatchProposalsTable.version, batch.activeProposalVersion ?? 1))).limit(1);
        const [student] = await db.select({ firstName: studentsTable.firstName }).from(studentsTable)
          .where(eq(studentsTable.id, batch.studentId)).limit(1);
        const tutor = await db.select({ userId: tutorsTable.userId }).from(tutorsTable)
          .where(eq(tutorsTable.id, batch.tutorId)).limit(1);
        const message = `The ${proposal?.schedule.length ?? "multi-lesson"}-lesson batch request for ${student?.firstName ?? "your student"} expired. Its temporary time reservations have been released.`;
        for (const userId of [batch.parentUserId, tutor[0]?.userId].filter((id): id is number => typeof id === "number")) {
          await createNotification({
            userId, type: "action_confirm_session", title: "Batch request expired", message,
            actionUrl: userId === batch.parentUserId ? "/parent/dashboard" : "/tutor/sessions",
            actionLabel: "View dashboard",
          });
        }
      }, { batchId: batch.id, event: "batch_expired" });
    }
    return expired.length;
  });
}

export async function listBookingBatches(actor: Actor) {
  await expireBookingBatches();
  if (actor.role !== "parent" && actor.role !== "tutor" && actor.role !== "admin") {
    throw new BookingError("Only parents, tutors, and admins can view batch bookings", 403);
  }
  let batches: BatchRow[];
  if (actor.role === "parent") {
    batches = await db.select().from(bookingBatchesTable).where(eq(bookingBatchesTable.parentUserId, actor.id));
  } else if (actor.role === "tutor") {
    const [tutor] = await db.select({ id: tutorsTable.id }).from(tutorsTable).where(eq(tutorsTable.userId, actor.id)).limit(1);
    batches = tutor ? await db.select().from(bookingBatchesTable).where(eq(bookingBatchesTable.tutorId, tutor.id)) : [];
  } else {
    batches = await db.select().from(bookingBatchesTable);
  }
  if (!batches.length) return [];
  const ids = batches.map((batch) => batch.id);
  const proposals = await db.select().from(bookingBatchProposalsTable)
    .where(inArray(bookingBatchProposalsTable.batchId, ids))
    .orderBy(asc(bookingBatchProposalsTable.version));
  const events = await db.select({
    batchId: bookingBatchEventsTable.batchId,
    proposalVersion: bookingBatchEventsTable.proposalVersion,
    eventType: bookingBatchEventsTable.eventType,
    createdAt: bookingBatchEventsTable.createdAt,
  }).from(bookingBatchEventsTable)
    .where(inArray(bookingBatchEventsTable.batchId, ids))
    .orderBy(asc(bookingBatchEventsTable.createdAt), asc(bookingBatchEventsTable.id));
  const payments = await db.select({ batchId: batchPaymentsTable.batchId, status: batchPaymentsTable.status })
    .from(batchPaymentsTable).where(inArray(batchPaymentsTable.batchId, ids));

  const proposalsByBatch = new Map<number, ProposalRow[]>();
  for (const proposal of proposals) {
    const list = proposalsByBatch.get(proposal.batchId) ?? [];
    list.push(proposal);
    proposalsByBatch.set(proposal.batchId, list);
  }
  const eventsByBatch = new Map<number, BatchNegotiationEvent[]>();
  for (const event of events) {
    const list = eventsByBatch.get(event.batchId) ?? [];
    list.push(event);
    eventsByBatch.set(event.batchId, list);
  }
  const paymentByBatch = new Map(payments.map((payment) => [payment.batchId, payment.status]));

  return batches.map((batch) => {
    const batchProposals = proposalsByBatch.get(batch.id) ?? [];
    if (!batchProposals.length) return null;
    return serializeBatch({
      batch,
      proposals: batchProposals,
      events: eventsByBatch.get(batch.id) ?? [],
      paymentStatus: paymentByBatch.get(batch.id) ?? null,
    });
  }).filter((batch): batch is NonNullable<typeof batch> => batch !== null);
}
