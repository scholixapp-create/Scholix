import { and, eq, inArray, lte } from "drizzle-orm";
import {
  db,
  bookingBatchesTable,
  bookingBatchEventsTable,
  bookingBatchProposalsTable,
  batchPaymentsTable,
  batchPaymentEventsTable,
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
import { CreateBookingBatchBody } from "@workspace/api-zod";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Actor = { id: number; role: string; parentApproved?: boolean };
type Input = typeof CreateBookingBatchBody._output;

type CreatedBatch = {
  batch: typeof bookingBatchesTable.$inferSelect;
  proposal: typeof bookingBatchProposalsTable.$inferSelect;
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

function serializeCreateResult(result: CreatedBatch) {
  return {
    id: result.batch.id,
    parentUserId: result.batch.parentUserId,
    studentId: result.batch.studentId,
    tutorId: result.batch.tutorId,
    createdByRole: result.batch.createdByRole,
    status: result.batch.status,
    activeProposalVersion: result.batch.activeProposalVersion ?? 1,
    currency: result.batch.currency,
    expiresAt: result.batch.expiresAt!.toISOString(),
    createdAt: result.batch.createdAt.toISOString(),
    paymentStatus: result.paymentStatus,
    proposal: {
      version: result.proposal.version,
      proposerRole: result.proposal.proposerRole,
      schedule: result.proposal.schedule,
      priceBreakdown: result.proposal.priceBreakdown,
      totalAmountCents: result.proposal.totalAmountCents,
      expiresAt: result.proposal.expiresAt.toISOString(),
      createdAt: result.proposal.createdAt.toISOString(),
    },
  };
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

  const pricing = calculateBatchPricing({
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
  const expiresAt = new Date(Math.min(now.getTime() + 24 * 60 * 60_000, ranges[0]!.scheduledAt.getTime()));

  const [batch] = await tx.insert(bookingBatchesTable).values({
    parentUserId: student.parentId,
    studentId: student.id,
    tutorId,
    createdByUserId: actor.id,
    createdByRole: actor.role,
    idempotencyKey: input.idempotencyKey,
    status: "negotiating",
    activeProposalVersion: 1,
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

  await tx.insert(bookingBatchEventsTable).values([
    { batchId: batch.id, proposalVersion: 1, actorUserId: actor.id, actorRole: actor.role, eventType: "batch_created" },
    { batchId: batch.id, proposalVersion: 1, actorUserId: actor.id, actorRole: actor.role, eventType: "proposal_submitted" },
  ]);

  let paymentStatus: string | null = null;
  if (actor.role === "parent") {
    const idempotencyKey = `batch-${batch.id}-beta-authorization`;
    const [payment] = await tx.insert(batchPaymentsTable).values({
      batchId: batch.id,
      payerUserId: student.parentId,
      provider: "beta",
      providerReference: `beta-simulated-${batch.id}`,
      idempotencyKey,
      status: "authorized",
      amountCents: pricing.totalCents,
      authorizedAmountCents: pricing.totalCents,
      capturedAmountCents: 0,
      currency: "AUD",
    }).returning();
    await tx.insert(batchPaymentEventsTable).values([
      { paymentId: payment.id, eventType: "authorization_pending", amountCents: pricing.totalCents, currency: "AUD", idempotencyKey: `${idempotencyKey}-pending` },
      { paymentId: payment.id, eventType: "authorized", amountCents: pricing.totalCents, currency: "AUD", idempotencyKey: `${idempotencyKey}-authorized` },
    ]);
    await tx.insert(bookingBatchEventsTable).values({
      batchId: batch.id, proposalVersion: 1, actorUserId: actor.id, actorRole: actor.role, eventType: "payment_authorized",
    });
    paymentStatus = "authorized";
  }

  const firstLessonAt = ranges[0]!.scheduledAt;
  const recipient = actor.role === "parent"
    ? { id: tutor.userId, role: "tutor" as const, email: (await tx.select({ email: usersTable.email }).from(usersTable).where(eq(usersTable.id, tutor.userId)).limit(1))[0]?.email ?? "" }
    : { id: student.parentId, role: "parent" as const, email: parent.email };
  return {
    batch,
    proposal,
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
      const [proposal] = await tx.select().from(bookingBatchProposalsTable)
        .where(and(eq(bookingBatchProposalsTable.batchId, existing.id), eq(bookingBatchProposalsTable.version, existing.activeProposalVersion ?? 1))).limit(1);
      const [payment] = await tx.select({ status: batchPaymentsTable.status }).from(batchPaymentsTable)
        .where(eq(batchPaymentsTable.batchId, existing.id)).limit(1);
      if (!proposal) throw new BookingError("The original batch request is incomplete", 409);
      return {
        batch: existing,
        proposal,
        paymentStatus: payment?.status ?? null,
        notifyUserId: actor.id,
        notifyRole: actor.role === "parent" ? "tutor" as const : "parent" as const,
        notifyEmail: "",
        studentUserId: null,
        studentContactEmail: null,
        parentEmail: "",
        lessonCount: proposal.schedule.length,
        studentName: "",
        firstLessonAt: new Date(proposal.schedule[0]!.scheduledAt),
        duplicate: true,
      };
    }
    const created = await createBatchInTransaction(tx, actor, input, tutorId);
    return { ...created, duplicate: false };
  });

  if (!result.duplicate && result.notifyEmail) {
    const expiry = result.batch.expiresAt!.toLocaleString("en-AU", { timeZone: "Australia/Melbourne" });
    const title = result.notifyRole === "tutor" ? "New batch booking request" : "Your tutor sent a batch lesson offer";
    const message = result.notifyRole === "tutor"
      ? `A parent requested ${result.lessonCount} lessons for ${result.studentName}. Review the complete schedule and pricing in your tutor sessions page. All requested times are held until ${expiry}. The beta authorization is simulated; no money has been taken.`
      : `Your tutor offered ${result.lessonCount} lessons for ${result.studentName}. Review the complete schedule and pricing in your parent dashboard. The times are held until ${expiry}. No payment is taken for a tutor-created offer until you accept it in a later workflow.`;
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
          title: "A tutor sent a batch lesson request",
          message: `${result.lessonCount} lessons are being arranged for you. Ask your parent or guardian to review the schedule in their Scholix dashboard.`,
          actionUrl: "/student/dashboard",
          actionLabel: "View sessions",
          emailSubject: "A tutor sent a batch lesson request",
          emailHtml: bookingStatusEmailHtml({
            title: "A tutor sent a batch lesson request",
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
          subject: "A tutor sent a batch lesson request",
          html: bookingStatusEmailHtml({
            title: "A tutor sent a batch lesson request",
            message: studentMessage,
            actionUrl: new URL("/parent/dashboard", config.frontendUrl).toString(),
          }),
        });
      }
    }
  }
  return serializeCreateResult(result);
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
        .set({ status: "released", updatedAt: now })
        .where(and(eq(batchPaymentsTable.batchId, batch.id), eq(batchPaymentsTable.status, "authorized")))
        .returning();
      if (payment) {
        await tx.insert(batchPaymentEventsTable).values({
          paymentId: payment.id, eventType: "released", amountCents: payment.authorizedAmountCents,
          currency: payment.currency, idempotencyKey: `batch-${batch.id}-expired-release`,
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
      await tx.update(sessionsTable).set({ requestExpiresAt: null })
        .where(and(eq(sessionsTable.batchId, batch.id), inArray(sessionsTable.id, released.map((row) => row.id))));
    }
    return expired;
  }).then(async (expired) => {
    for (const batch of expired) {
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
    }
    return expired.length;
  });
}

export async function listBookingBatches(actor: Actor) {
  await expireBookingBatches();
  if (actor.role !== "parent" && actor.role !== "tutor" && actor.role !== "admin") {
    throw new BookingError("Only parents, tutors, and admins can view batch bookings", 403);
  }
  let batches: (typeof bookingBatchesTable.$inferSelect)[];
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
  const proposals = await db.select().from(bookingBatchProposalsTable).where(inArray(bookingBatchProposalsTable.batchId, ids));
  const payments = await db.select({ batchId: batchPaymentsTable.batchId, status: batchPaymentsTable.status })
    .from(batchPaymentsTable).where(inArray(batchPaymentsTable.batchId, ids));
  const proposalByBatch = new Map(proposals.map((proposal) => [`${proposal.batchId}:${proposal.version}`, proposal]));
  const paymentByBatch = new Map(payments.map((payment) => [payment.batchId, payment.status]));
  return batches.map((batch) => {
    const proposal = proposalByBatch.get(`${batch.id}:${batch.activeProposalVersion ?? 1}`);
    if (!proposal) return null;
    return {
      id: batch.id,
      parentUserId: batch.parentUserId,
      studentId: batch.studentId,
      tutorId: batch.tutorId,
      createdByRole: batch.createdByRole,
      status: batch.status,
      activeProposalVersion: batch.activeProposalVersion ?? 1,
      currency: batch.currency,
      expiresAt: batch.expiresAt?.toISOString() ?? proposal.expiresAt.toISOString(),
      createdAt: batch.createdAt.toISOString(),
      paymentStatus: paymentByBatch.get(batch.id) ?? null,
      proposal: {
        version: proposal.version,
        proposerRole: proposal.proposerRole,
        schedule: proposal.schedule,
        priceBreakdown: proposal.priceBreakdown,
        totalAmountCents: proposal.totalAmountCents,
        expiresAt: proposal.expiresAt.toISOString(),
        createdAt: proposal.createdAt.toISOString(),
      },
    };
  }).filter((batch): batch is NonNullable<typeof batch> => batch !== null);
}
