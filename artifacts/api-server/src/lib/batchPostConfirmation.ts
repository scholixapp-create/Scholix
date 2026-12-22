import { and, asc, desc, eq, inArray } from "drizzle-orm";
import {
  adminUserActionsTable,
  batchFinancialAdjustmentsTable,
  batchPaymentEventsTable,
  batchPaymentsTable,
  batchRefundsTable,
  bookingBatchEventsTable,
  bookingBatchesTable,
  db,
  parentCreditLedgerTable,
  sessionFinancialSnapshotsTable,
  sessionNoShowDisputesTable,
  sessionRescheduleRequestsTable,
  sessionsTable,
  studentsTable,
  tutorEarningsLedgerTable,
  tutorsTable,
  usersTable,
} from "@workspace/db";
import { lockBookableStudent } from "./accountRemoval";
import { lockBookableTutor } from "./bookableTutor";
import { recordParentCreditEntryInTx } from "./batchCredits";
import { calculatePostConfirmOutcome } from "./batchPhase4Policy";
import { parseBatchStart } from "./batchSchedule";
import { BookingError, localDate, localTime, type LessonMode } from "./scheduling";
import { tutorSlots } from "./schedulingStore";
import { createNotification } from "./notify";
import { bookingStatusEmailHtml } from "./email";
import { config } from "./config";
import { logger } from "./logger";
import { isStripeTestModeConfigured } from "./stripeClient";
import { createStripeBatchRefund } from "./stripeConnectService";

type Actor = { id: number; role: string; parentApproved?: boolean };

async function notifySafely(task: () => Promise<void>, context: Record<string, unknown>) {
  try {
    await task();
  } catch (err) {
    logger.error({ err, ...context }, "Post-confirmation batch action saved, but notification delivery failed");
  }
}

function serializeDispute(row: typeof sessionNoShowDisputesTable.$inferSelect) {
  return {
    id: row.id,
    sessionId: row.sessionId,
    batchId: row.batchId,
    parentUserId: row.parentUserId,
    status: row.status as "open" | "upheld_no_show" | "overturned_credit" | "overturned_refund",
    parentReason: row.parentReason,
    adminResolutionNotes: row.adminResolutionNotes ?? null,
    resolvedByUserId: row.resolvedByUserId ?? null,
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function serializeReschedule(row: typeof sessionRescheduleRequestsTable.$inferSelect) {
  return {
    id: row.id,
    sessionId: row.sessionId,
    batchId: row.batchId,
    proposerRole: row.proposerRole as "parent" | "tutor",
    previousScheduledAt: row.previousScheduledAt.toISOString(),
    proposedScheduledAt: row.proposedScheduledAt.toISOString(),
    durationMinutes: row.durationMinutes,
    status: row.status as "pending" | "accepted" | "declined" | "cancelled",
    reason: row.reason ?? null,
    respondedAt: row.respondedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listConfirmedBatchLessons(actor: Actor, batchId: number) {
  if (!Number.isSafeInteger(batchId) || batchId <= 0) throw new BookingError("Invalid batch ID", 400);
  if (actor.role !== "parent" && actor.role !== "tutor" && actor.role !== "admin") {
    throw new BookingError("Access denied", 403);
  }
  const [batch] = await db.select().from(bookingBatchesTable).where(eq(bookingBatchesTable.id, batchId)).limit(1);
  if (!batch) throw new BookingError("Batch not found", 404);

  if (actor.role === "parent" && batch.parentUserId !== actor.id) {
    throw new BookingError("Access denied", 403);
  }
  if (actor.role === "tutor") {
    const [tutor] = await db.select({ id: tutorsTable.id }).from(tutorsTable).where(eq(tutorsTable.userId, actor.id)).limit(1);
    if (!tutor || tutor.id !== batch.tutorId) throw new BookingError("Access denied", 403);
  }

  const sessions = await db.select().from(sessionsTable)
    .where(eq(sessionsTable.batchId, batchId))
    .orderBy(asc(sessionsTable.batchPosition), asc(sessionsTable.scheduledAt));
  if (!sessions.length) return [];

  const sessionIds = sessions.map((session) => session.id);
  const snapshots = await db.select().from(sessionFinancialSnapshotsTable)
    .where(inArray(sessionFinancialSnapshotsTable.sessionId, sessionIds));
  const disputes = await db.select().from(sessionNoShowDisputesTable)
    .where(inArray(sessionNoShowDisputesTable.sessionId, sessionIds))
    .orderBy(desc(sessionNoShowDisputesTable.createdAt));
  const reschedules = await db.select().from(sessionRescheduleRequestsTable)
    .where(and(
      inArray(sessionRescheduleRequestsTable.sessionId, sessionIds),
      eq(sessionRescheduleRequestsTable.status, "pending"),
    ))
    .orderBy(desc(sessionRescheduleRequestsTable.createdAt));

  const snapshotBySession = new Map(snapshots.map((row) => [row.sessionId, row]));
  const disputeBySession = new Map<number, typeof sessionNoShowDisputesTable.$inferSelect>();
  for (const dispute of disputes) {
    if (!disputeBySession.has(dispute.sessionId)) disputeBySession.set(dispute.sessionId, dispute);
  }
  const rescheduleBySession = new Map<number, typeof sessionRescheduleRequestsTable.$inferSelect>();
  for (const request of reschedules) {
    if (!rescheduleBySession.has(request.sessionId)) rescheduleBySession.set(request.sessionId, request);
  }

  return sessions.map((session) => {
    const snapshot = snapshotBySession.get(session.id) ?? null;
    const dispute = disputeBySession.get(session.id) ?? null;
    const pendingReschedule = rescheduleBySession.get(session.id) ?? null;
    return {
      id: session.id,
      batchPosition: session.batchPosition ?? 1,
      subject: session.subject,
      scheduledAt: session.scheduledAt.toISOString(),
      durationMinutes: session.durationMinutes,
      lessonMode: (session.lessonMode === "in_person" ? "in_person" : "online") as "online" | "in_person",
      status: session.status,
      cancellationReason: session.cancellationReason ?? null,
      snapshot: snapshot
        ? {
            ordinaryPriceCents: snapshot.ordinaryPriceCents,
            parentSavingsCents: snapshot.parentSavingsCents,
            bulkPriceCents: snapshot.bulkPriceCents,
            normalCommissionRateBps: snapshot.normalCommissionRateBps,
            effectiveCommissionRateBps: snapshot.effectiveCommissionRateBps,
            commissionTier: snapshot.commissionTier,
            commissionExempt: snapshot.commissionExempt,
            scholixCommissionCents: snapshot.scholixCommissionCents,
            tutorEarningsCents: snapshot.tutorEarningsCents,
          }
        : null,
      dispute: dispute ? serializeDispute(dispute) : null,
      pendingReschedule: pendingReschedule ? serializeReschedule(pendingReschedule) : null,
    };
  });
}

export async function cancelConfirmedBatchLesson(
  actor: Actor,
  batchId: number,
  sessionId: number,
  reason?: string | null,
) {
  if (!Number.isSafeInteger(batchId) || batchId <= 0 || !Number.isSafeInteger(sessionId) || sessionId <= 0) {
    throw new BookingError("Invalid batch or session ID", 400);
  }
  if (actor.role !== "parent" && actor.role !== "tutor") {
    throw new BookingError("Only the owning parent or tutor can cancel a confirmed batch lesson", 403);
  }

  const outcome = await db.transaction(async (tx) => {
    const [batch] = await tx.select().from(bookingBatchesTable)
      .where(eq(bookingBatchesTable.id, batchId)).for("update");
    if (!batch) throw new BookingError("Batch not found", 404);
    if (batch.status !== "confirmed") {
      throw new BookingError("Individual lessons can only be cancelled after the batch is confirmed. Decline or withdraw the negotiating batch instead.", 409);
    }

    const [tutor] = await tx.select().from(tutorsTable).where(eq(tutorsTable.id, batch.tutorId)).limit(1);
    const [student] = await tx.select().from(studentsTable).where(eq(studentsTable.id, batch.studentId)).limit(1);
    if (!tutor || !student) throw new BookingError("Batch records not found", 404);

    if (actor.role === "parent" && batch.parentUserId !== actor.id) {
      throw new BookingError("Only the owning parent can cancel this lesson", 403);
    }
    if (actor.role === "tutor" && tutor.userId !== actor.id) {
      throw new BookingError("Only the owning tutor can cancel this lesson", 403);
    }

    const [session] = await tx.select().from(sessionsTable)
      .where(and(eq(sessionsTable.id, sessionId), eq(sessionsTable.batchId, batchId)))
      .for("update");
    if (!session) throw new BookingError("Lesson not found in this batch", 404);
    if (session.status !== "scheduled") {
      throw new BookingError("Only scheduled lessons can be cancelled individually", 409);
    }

    const [snapshot] = await tx.select().from(sessionFinancialSnapshotsTable)
      .where(eq(sessionFinancialSnapshotsTable.sessionId, session.id))
      .limit(1);
    if (!snapshot) {
      throw new BookingError("Financial snapshot missing for confirmed batch lesson", 409);
    }

    const [payment] = await tx.select().from(batchPaymentsTable)
      .where(eq(batchPaymentsTable.batchId, batch.id))
      .for("update");

    const priorRefunds = await tx.select({ amountCents: batchRefundsTable.amountCents })
      .from(batchRefundsTable)
      .where(and(eq(batchRefundsTable.batchId, batch.id), eq(batchRefundsTable.status, "succeeded")));
    const alreadyRefundedCardCents = priorRefunds.reduce((sum, row) => sum + row.amountCents, 0);

    const priorRestored = await tx.select({ amountCents: parentCreditLedgerTable.amountCents })
      .from(parentCreditLedgerTable)
      .where(and(
        eq(parentCreditLedgerTable.batchId, batch.id),
        eq(parentCreditLedgerTable.entryType, "restored"),
      ));
    const alreadyRestoredCreditCents = priorRestored.reduce((sum, row) => sum + row.amountCents, 0);

    const batchTotalCents = (payment?.capturedAmountCents ?? 0) + (payment?.creditAppliedCents ?? batch.creditAppliedCents);
    const now = new Date();
    const policy = calculatePostConfirmOutcome({
      kind: actor.role === "parent" ? "parent_cancel" : "tutor_cancel",
      scheduledAt: session.scheduledAt,
      now,
      snapshot,
      batchTotalCents: batchTotalCents > 0 ? batchTotalCents : snapshot.bulkPriceCents,
      batchCreditAppliedCents: payment?.creditAppliedCents ?? batch.creditAppliedCents,
      alreadyRefundedCardCents,
      alreadyRestoredCreditCents,
    });

    await tx.update(sessionsTable).set({
      status: "cancelled",
      requestExpiresAt: null,
      cancellationReason: policy.classification,
    }).where(eq(sessionsTable.id, session.id));

    await tx.update(sessionRescheduleRequestsTable).set({
      status: "cancelled",
      respondedByUserId: actor.id,
      respondedAt: now,
    }).where(and(
      eq(sessionRescheduleRequestsTable.sessionId, session.id),
      eq(sessionRescheduleRequestsTable.status, "pending"),
    ));

    if (policy.creditIssueCents > 0) {
      await recordParentCreditEntryInTx(tx, {
        parentUserId: batch.parentUserId,
        batchId: batch.id,
        sessionId: session.id,
        paymentId: payment?.id ?? null,
        entryType: "issued",
        amountCents: policy.creditIssueCents,
        actorUserId: actor.id,
        reason: reason?.trim() || "Parent cancelled batch lesson 24 hours or more before start",
        idempotencyKey: `session-${session.id}-parent-early-cancel-credit`,
        currency: snapshot.currency,
      });
    }

    if (policy.creditRestoreCents > 0) {
      await recordParentCreditEntryInTx(tx, {
        parentUserId: batch.parentUserId,
        batchId: batch.id,
        sessionId: session.id,
        paymentId: payment?.id ?? null,
        entryType: "restored",
        amountCents: policy.creditRestoreCents,
        actorUserId: actor.id,
        reason: reason?.trim() || "Credit-funded portion restored after tutor cancellation",
        idempotencyKey: `session-${session.id}-tutor-cancel-credit-restore`,
        currency: snapshot.currency,
      });
    }

    if (policy.cardRefundCents > 0 && payment) {
      let stripeRefundId: string | null = null;
      let refundStatus: "pending" | "succeeded" | "failed" = "succeeded";
      let providerRef = `beta-refund-session-${session.id}`;
      if (payment.provider === "stripe" && payment.stripePaymentIntentId && isStripeTestModeConfigured()) {
        const stripeRes = await createStripeBatchRefund({
          batchId: batch.id,
          stripePaymentIntentId: payment.stripePaymentIntentId,
          amountCents: policy.cardRefundCents,
          sessionId: session.id,
          reason: reason?.trim() || "Tutor cancelled confirmed batch lesson",
          idempotencyKey: `session-${session.id}-tutor-cancel-refund`,
        });
        stripeRefundId = stripeRes.stripeRefundId;
        refundStatus = stripeRes.status;
        providerRef = stripeRes.stripeRefundId;
      }

      await tx.insert(batchRefundsTable).values({
        batchId: batch.id,
        paymentId: payment.id,
        sessionId: session.id,
        batchPosition: session.batchPosition!,
        amountCents: policy.cardRefundCents,
        currency: snapshot.currency,
        status: refundStatus,
        reason: reason?.trim() || "Tutor cancelled confirmed batch lesson",
        providerReference: providerRef,
        stripeRefundId,
        idempotencyKey: `session-${session.id}-tutor-cancel-refund`,
        actorUserId: actor.id,
      });
      await tx.insert(batchPaymentEventsTable).values({
        paymentId: payment.id,
        eventType: "refunded",
        amountCents: policy.cardRefundCents,
        currency: snapshot.currency,
        providerReference: providerRef,
        idempotencyKey: `session-${session.id}-tutor-cancel-payment-refunded`,
      });
      await tx.insert(bookingBatchEventsTable).values({
        batchId: batch.id,
        proposalVersion: snapshot.proposalVersion,
        actorUserId: actor.id,
        actorRole: actor.role,
        eventType: "payment_refunded",
        reason: reason?.trim() || "Tutor cancelled confirmed batch lesson",
      });
    }

    if (policy.tutorEarningsCents > 0) {
      await tx.insert(tutorEarningsLedgerTable).values({
        tutorId: batch.tutorId,
        batchId: batch.id,
        sessionId: session.id,
        entryType: "late_cancel_earned",
        amountCents: policy.tutorEarningsCents,
        currency: snapshot.currency,
        idempotencyKey: `session-${session.id}-late-cancel-earned`,
      });
    }

    await tx.insert(bookingBatchEventsTable).values({
      batchId: batch.id,
      proposalVersion: snapshot.proposalVersion,
      actorUserId: actor.id,
      actorRole: actor.role,
      eventType: "lesson_cancelled",
      reason: reason?.trim() || policy.classification,
    });

    return {
      result: {
        sessionId: session.id,
        batchId: batch.id,
        status: "cancelled",
        classification: policy.classification,
        creditIssuedCents: policy.creditIssueCents,
        creditRestoredCents: policy.creditRestoreCents,
        cardRefundedCents: policy.cardRefundCents,
        tutorEarningsCents: policy.tutorEarningsCents,
        scholixCommissionCents: policy.scholixCommissionCents,
      },
      notifyUserId: actor.role === "parent" ? tutor.userId : batch.parentUserId,
      notifyRole: actor.role === "parent" ? "tutor" as const : "parent" as const,
      subject: session.subject,
      studentName: `${student.firstName} ${student.lastName ?? ""}`.trim(),
    };
  });

  await notifySafely(async () => {
    const title = outcome.result.classification === "tutor_cancel"
      ? "Tutor cancelled a batch lesson"
      : "Parent cancelled a batch lesson";
    const actionUrl = outcome.notifyRole === "tutor" ? "/tutor/sessions" : "/parent/dashboard";
    const detail = outcome.result.classification === "parent_early_cancel"
      ? "Full parent account credit was issued. Other lessons in the batch remain scheduled."
      : outcome.result.classification === "parent_late_cancel"
        ? "Cancelled within 24 hours; normal tutor earnings and commission apply. Other lessons remain scheduled."
        : "Full simulated refund and/or credit restoration has been recorded. Other lessons in the batch remain scheduled.";
    const message = `${outcome.subject} for ${outcome.studentName} was cancelled. ${detail}`;
    await createNotification({
      userId: outcome.notifyUserId,
      type: "action_confirm_session",
      title,
      message,
      actionUrl,
      actionLabel: "View batch",
      emailSubject: title,
      emailHtml: bookingStatusEmailHtml({
        title,
        message,
        actionUrl: new URL(actionUrl, config.frontendUrl).toString(),
      }),
    });
  }, { batchId, sessionId, event: outcome.result.classification });

  return outcome.result;
}

export async function recordBatchLessonNoShow(
  actor: Actor,
  batchId: number,
  sessionId: number,
  reason?: string | null,
) {
  if (!Number.isSafeInteger(batchId) || batchId <= 0 || !Number.isSafeInteger(sessionId) || sessionId <= 0) {
    throw new BookingError("Invalid batch or session ID", 400);
  }
  if (actor.role !== "tutor" && actor.role !== "admin") {
    throw new BookingError("Only the assigned tutor or an admin can record a no-show", 403);
  }

  const outcome = await db.transaction(async (tx) => {
    const [batch] = await tx.select().from(bookingBatchesTable)
      .where(eq(bookingBatchesTable.id, batchId)).for("update");
    if (!batch) throw new BookingError("Batch not found", 404);
    if (batch.status !== "confirmed") {
      throw new BookingError("No-show can only be recorded for a confirmed batch lesson", 409);
    }

    const [tutor] = await tx.select().from(tutorsTable).where(eq(tutorsTable.id, batch.tutorId)).limit(1);
    const [student] = await tx.select().from(studentsTable).where(eq(studentsTable.id, batch.studentId)).limit(1);
    if (!tutor || !student) throw new BookingError("Batch records not found", 404);
    if (actor.role === "tutor" && tutor.userId !== actor.id) {
      throw new BookingError("Only the assigned tutor can record a no-show for this lesson", 403);
    }

    const [session] = await tx.select().from(sessionsTable)
      .where(and(eq(sessionsTable.id, sessionId), eq(sessionsTable.batchId, batchId)))
      .for("update");
    if (!session) throw new BookingError("Lesson not found in this batch", 404);
    if (session.status !== "scheduled") {
      throw new BookingError("Only scheduled lessons can be marked as a no-show", 409);
    }

    const [snapshot] = await tx.select().from(sessionFinancialSnapshotsTable)
      .where(eq(sessionFinancialSnapshotsTable.sessionId, session.id))
      .limit(1);
    if (!snapshot) throw new BookingError("Financial snapshot missing for confirmed batch lesson", 409);

    const policy = calculatePostConfirmOutcome({
      kind: "no_show",
      scheduledAt: session.scheduledAt,
      now: new Date(),
      snapshot,
      batchTotalCents: snapshot.bulkPriceCents,
      batchCreditAppliedCents: 0,
      alreadyRefundedCardCents: 0,
      alreadyRestoredCreditCents: 0,
    });

    await tx.update(sessionsTable).set({
      status: "cancelled",
      requestExpiresAt: null,
      cancellationReason: "no_show",
    }).where(eq(sessionsTable.id, session.id));

    if (policy.tutorEarningsCents > 0) {
      await tx.insert(tutorEarningsLedgerTable).values({
        tutorId: batch.tutorId,
        batchId: batch.id,
        sessionId: session.id,
        entryType: "no_show_earned",
        amountCents: policy.tutorEarningsCents,
        currency: snapshot.currency,
        idempotencyKey: `session-${session.id}-no-show-earned`,
      });
    }

    await tx.insert(bookingBatchEventsTable).values({
      batchId: batch.id,
      proposalVersion: snapshot.proposalVersion,
      actorUserId: actor.id,
      actorRole: actor.role,
      eventType: "lesson_cancelled",
      reason: reason?.trim() || "no_show",
    });

    return {
      result: {
        sessionId: session.id,
        batchId: batch.id,
        status: "cancelled",
        classification: "no_show" as const,
        creditIssuedCents: 0,
        creditRestoredCents: 0,
        cardRefundedCents: 0,
        tutorEarningsCents: policy.tutorEarningsCents,
        scholixCommissionCents: policy.scholixCommissionCents,
      },
      parentUserId: batch.parentUserId,
      subject: session.subject,
      studentName: `${student.firstName} ${student.lastName ?? ""}`.trim(),
    };
  });

  await notifySafely(async () => {
    const title = "Lesson recorded as no-show";
    const message = `${outcome.subject} for ${outcome.studentName} was marked as a no-show. Normal tutor earnings apply with no automatic refund or credit. If you believe this is incorrect, you can submit a dispute from your parent dashboard.`;
    await createNotification({
      userId: outcome.parentUserId,
      type: "action_confirm_session",
      title,
      message,
      actionUrl: "/parent/dashboard",
      actionLabel: "Review batch",
      emailSubject: title,
      emailHtml: bookingStatusEmailHtml({
        title,
        message,
        actionUrl: new URL("/parent/dashboard", config.frontendUrl).toString(),
      }),
    });
  }, { batchId, sessionId, event: "no_show" });

  return outcome.result;
}

export async function disputeBatchLessonNoShow(
  actor: Actor,
  batchId: number,
  sessionId: number,
  reason: string,
) {
  if (actor.role !== "parent") {
    throw new BookingError("Only the owning parent can dispute a no-show record", 403);
  }
  const trimmed = reason.trim();
  if (trimmed.length < 5 || trimmed.length > 1000) {
    throw new BookingError("Provide a clear explanation of at least 5 characters", 400);
  }

  return db.transaction(async (tx) => {
    const [batch] = await tx.select().from(bookingBatchesTable)
      .where(eq(bookingBatchesTable.id, batchId)).for("update");
    if (!batch) throw new BookingError("Batch not found", 404);
    if (batch.parentUserId !== actor.id) {
      throw new BookingError("Only the owning parent can dispute this lesson", 403);
    }

    const [session] = await tx.select().from(sessionsTable)
      .where(and(eq(sessionsTable.id, sessionId), eq(sessionsTable.batchId, batchId)))
      .for("update");
    if (!session) throw new BookingError("Lesson not found in this batch", 404);
    if (session.status !== "cancelled" || session.cancellationReason !== "no_show") {
      throw new BookingError("Only a recorded no-show lesson can be disputed", 409);
    }

    const [existing] = await tx.select().from(sessionNoShowDisputesTable)
      .where(and(
        eq(sessionNoShowDisputesTable.sessionId, session.id),
        eq(sessionNoShowDisputesTable.status, "open"),
      ))
      .limit(1);
    if (existing) {
      throw new BookingError("An open dispute already exists for this no-show", 409);
    }

    const [created] = await tx.insert(sessionNoShowDisputesTable).values({
      sessionId: session.id,
      batchId: batch.id,
      parentUserId: actor.id,
      status: "open",
      parentReason: trimmed,
    }).returning();

    return serializeDispute(created);
  });
}

export async function createBatchLessonReschedule(
  actor: Actor,
  batchId: number,
  sessionId: number,
  input: { proposedScheduledAt: string; reason?: string | null },
) {
  if (actor.role !== "parent" && actor.role !== "tutor") {
    throw new BookingError("Only the owning parent or tutor can propose a reschedule", 403);
  }

  const outcome = await db.transaction(async (tx) => {
    const [batch] = await tx.select().from(bookingBatchesTable)
      .where(eq(bookingBatchesTable.id, batchId)).for("update");
    if (!batch) throw new BookingError("Batch not found", 404);
    if (batch.status !== "confirmed") {
      throw new BookingError("Post-confirmation rescheduling applies only to confirmed batches", 409);
    }
    if (!await lockBookableStudent(tx, batch.studentId) || !await lockBookableTutor(tx, batch.tutorId)) {
      throw new BookingError("This family or tutor is inactive or no longer approved", 403);
    }

    const [tutor] = await tx.select().from(tutorsTable).where(eq(tutorsTable.id, batch.tutorId)).limit(1);
    if (!tutor) throw new BookingError("Tutor not found", 404);
    if (actor.role === "parent" && batch.parentUserId !== actor.id) {
      throw new BookingError("Only the owning parent can propose a reschedule", 403);
    }
    if (actor.role === "tutor" && tutor.userId !== actor.id) {
      throw new BookingError("Only the owning tutor can propose a reschedule", 403);
    }

    const [session] = await tx.select().from(sessionsTable)
      .where(and(eq(sessionsTable.id, sessionId), eq(sessionsTable.batchId, batchId)))
      .for("update");
    if (!session) throw new BookingError("Lesson not found in this batch", 404);
    if (session.status !== "scheduled") {
      throw new BookingError("Only scheduled lessons can be rescheduled", 409);
    }

    const [existingPending] = await tx.select().from(sessionRescheduleRequestsTable)
      .where(and(
        eq(sessionRescheduleRequestsTable.sessionId, session.id),
        eq(sessionRescheduleRequestsTable.status, "pending"),
      ))
      .limit(1);
    if (existingPending) {
      throw new BookingError("A reschedule request is already pending for this lesson", 409);
    }

    const now = new Date();
    const proposedStart = parseBatchStart(input.proposedScheduledAt, now);
    const lessonMode = (session.lessonMode === "in_person" ? "in_person" : "online") as LessonMode;
    const slots = await tutorSlots(
      tx,
      tutor,
      batch.parentUserId,
      localDate(proposedStart),
      session.durationMinutes,
      lessonMode,
      now,
      { excludeSessionId: session.id },
    );
    if (slots.slotInstants[localTime(proposedStart)] !== proposedStart.toISOString()) {
      throw new BookingError("The proposed reschedule time is not available for this tutor", 409);
    }

    const [created] = await tx.insert(sessionRescheduleRequestsTable).values({
      sessionId: session.id,
      batchId: batch.id,
      proposerUserId: actor.id,
      proposerRole: actor.role as "parent" | "tutor",
      previousScheduledAt: session.scheduledAt,
      proposedScheduledAt: proposedStart,
      durationMinutes: session.durationMinutes,
      status: "pending",
      reason: input.reason?.trim() || null,
    }).returning();

    return {
      serialized: serializeReschedule(created),
      notifyUserId: actor.role === "parent" ? tutor.userId : batch.parentUserId,
      notifyRole: actor.role === "parent" ? "tutor" as const : "parent" as const,
      subject: session.subject,
    };
  });

  await notifySafely(async () => {
    const title = "Lesson reschedule proposed";
    const actionUrl = outcome.notifyRole === "tutor" ? "/tutor/sessions" : "/parent/dashboard";
    const when = new Date(outcome.serialized.proposedScheduledAt).toLocaleString("en-AU", { timeZone: "Australia/Melbourne" });
    const message = `A new time (${when}) was proposed for ${outcome.subject}. Duration and agreed price remain unchanged. Review and accept or decline in your batch view.`;
    await createNotification({
      userId: outcome.notifyUserId,
      type: "action_confirm_session",
      title,
      message,
      actionUrl,
      actionLabel: "Review reschedule",
      emailSubject: title,
      emailHtml: bookingStatusEmailHtml({
        title,
        message,
        actionUrl: new URL(actionUrl, config.frontendUrl).toString(),
      }),
    });
  }, { batchId, sessionId, event: "reschedule_proposed" });

  return outcome.serialized;
}

export async function respondBatchLessonReschedule(
  actor: Actor,
  batchId: number,
  requestId: number,
  decision: "accept" | "decline",
) {
  if (actor.role !== "parent" && actor.role !== "tutor") {
    throw new BookingError("Only the owning parent or tutor can respond to a reschedule request", 403);
  }

  return db.transaction(async (tx) => {
    const [batch] = await tx.select().from(bookingBatchesTable)
      .where(eq(bookingBatchesTable.id, batchId)).for("update");
    if (!batch) throw new BookingError("Batch not found", 404);
    if (!await lockBookableStudent(tx, batch.studentId) || !await lockBookableTutor(tx, batch.tutorId)) {
      throw new BookingError("This family or tutor is inactive or no longer approved", 403);
    }

    const [tutor] = await tx.select().from(tutorsTable).where(eq(tutorsTable.id, batch.tutorId)).limit(1);
    if (!tutor) throw new BookingError("Tutor not found", 404);
    if (actor.role === "parent" && batch.parentUserId !== actor.id) {
      throw new BookingError("Access denied", 403);
    }
    if (actor.role === "tutor" && tutor.userId !== actor.id) {
      throw new BookingError("Access denied", 403);
    }

    const [request] = await tx.select().from(sessionRescheduleRequestsTable)
      .where(and(
        eq(sessionRescheduleRequestsTable.id, requestId),
        eq(sessionRescheduleRequestsTable.batchId, batchId),
      ))
      .for("update");
    if (!request) throw new BookingError("Reschedule request not found", 404);
    if (request.status !== "pending") {
      throw new BookingError(`Reschedule request is already ${request.status}`, 409);
    }
    if (request.proposerRole === actor.role) {
      throw new BookingError("The other party must explicitly accept or decline this reschedule proposal", 403);
    }

    const now = new Date();
    if (decision === "decline") {
      const [declined] = await tx.update(sessionRescheduleRequestsTable).set({
        status: "declined",
        respondedByUserId: actor.id,
        respondedAt: now,
      }).where(eq(sessionRescheduleRequestsTable.id, request.id)).returning();
      return serializeReschedule(declined);
    }

    const [session] = await tx.select().from(sessionsTable)
      .where(and(eq(sessionsTable.id, request.sessionId), eq(sessionsTable.batchId, batchId)))
      .for("update");
    if (!session || session.status !== "scheduled") {
      throw new BookingError("This lesson is no longer scheduled and cannot be rescheduled", 409);
    }

    const proposedStart = parseBatchStart(request.proposedScheduledAt.toISOString(), now);
    const lessonMode = (session.lessonMode === "in_person" ? "in_person" : "online") as LessonMode;
    const slots = await tutorSlots(
      tx,
      tutor,
      batch.parentUserId,
      localDate(proposedStart),
      session.durationMinutes,
      lessonMode,
      now,
      { excludeSessionId: session.id },
    );
    if (slots.slotInstants[localTime(proposedStart)] !== proposedStart.toISOString()) {
      throw new BookingError("The proposed reschedule slot is no longer available", 409);
    }

    // Only date/time changes; duration, price, and financial snapshot remain completely preserved.
    await tx.update(sessionsTable).set({
      scheduledAt: proposedStart,
      travelBufferMinutes: slots.buffer,
    }).where(eq(sessionsTable.id, session.id));

    const [accepted] = await tx.update(sessionRescheduleRequestsTable).set({
      status: "accepted",
      respondedByUserId: actor.id,
      respondedAt: now,
    }).where(eq(sessionRescheduleRequestsTable.id, request.id)).returning();

    return serializeReschedule(accepted);
  });
}

// ── Admin Financial & Dispute Controls ────────────────────────────────────────

export async function getAdminBatchControls() {
  const disputes = await db.select().from(sessionNoShowDisputesTable)
    .orderBy(desc(sessionNoShowDisputesTable.createdAt))
    .limit(50);
  const adjustments = await db.select().from(batchFinancialAdjustmentsTable)
    .orderBy(desc(batchFinancialAdjustmentsTable.createdAt))
    .limit(50);
  return {
    disputes: disputes.map(serializeDispute),
    adjustments: adjustments.map((row) => ({
      id: row.id,
      batchId: row.batchId,
      sessionId: row.sessionId ?? null,
      adjustmentType: row.adjustmentType,
      amountCents: row.amountCents,
      currency: row.currency,
      reason: row.reason,
      actorUserId: row.actorUserId ?? null,
      createdAt: row.createdAt.toISOString(),
    })),
  };
}

export async function adminAdjustParentCredits(
  actor: Actor,
  input: {
    parentUserId: number;
    amountCents: number;
    entryType: "issued" | "restored" | "admin_adjustment";
    reason: string;
    batchId?: number | null;
    sessionId?: number | null;
    idempotencyKey: string;
  },
) {
  if (actor.role !== "admin") throw new BookingError("Admin access required", 403);
  return db.transaction(async (tx) => {
    const [parent] = await tx.select({ id: usersTable.id, email: usersTable.email, role: usersTable.role })
      .from(usersTable)
      .where(eq(usersTable.id, input.parentUserId))
      .limit(1);
    if (!parent || parent.role !== "parent") throw new BookingError("Parent account not found", 404);

    const entry = await recordParentCreditEntryInTx(tx, {
      parentUserId: parent.id,
      batchId: input.batchId ?? null,
      sessionId: input.sessionId ?? null,
      entryType: input.entryType,
      amountCents: input.amountCents,
      actorUserId: actor.id,
      reason: input.reason.trim(),
      idempotencyKey: input.idempotencyKey,
    });

    await tx.insert(adminUserActionsTable).values({
      actorUserId: actor.id,
      targetUserId: parent.id,
      targetEmail: parent.email,
      action: `parent_credit_${input.entryType}`,
    });

    return {
      id: entry.id,
      entryType: entry.entryType as "issued" | "reserved" | "reservation_released" | "redeemed" | "restored" | "admin_adjustment",
      amountCents: entry.amountCents,
      currency: entry.currency,
      reason: entry.reason ?? null,
      batchId: entry.batchId ?? null,
      sessionId: entry.sessionId ?? null,
      paymentId: entry.paymentId ?? null,
      actorUserId: entry.actorUserId ?? null,
      expiresAt: entry.expiresAt?.toISOString() ?? null,
      createdAt: entry.createdAt.toISOString(),
    };
  });
}

export async function adminRefundBookingBatch(
  actor: Actor,
  batchId: number,
  input: {
    amountCents: number;
    sessionId?: number | null;
    reason: string;
    idempotencyKey: string;
  },
) {
  if (actor.role !== "admin") throw new BookingError("Admin access required", 403);
  return db.transaction(async (tx) => {
    const [batch] = await tx.select().from(bookingBatchesTable)
      .where(eq(bookingBatchesTable.id, batchId)).for("update");
    if (!batch) throw new BookingError("Batch not found", 404);

    const [payment] = await tx.select().from(batchPaymentsTable)
      .where(eq(batchPaymentsTable.batchId, batchId)).for("update");
    if (!payment || payment.capturedAmountCents <= 0) {
      throw new BookingError("No captured card payment exists on this batch to refund", 409);
    }

    const priorRefunds = await tx.select({ amountCents: batchRefundsTable.amountCents })
      .from(batchRefundsTable)
      .where(and(eq(batchRefundsTable.batchId, batchId), eq(batchRefundsTable.status, "succeeded")));
    const alreadyRefunded = priorRefunds.reduce((sum, row) => sum + row.amountCents, 0);
    if (alreadyRefunded + input.amountCents > payment.capturedAmountCents) {
      throw new BookingError("Refund amount exceeds remaining captured card amount for this batch", 409);
    }

    let batchPosition: number | null = null;
    if (input.sessionId != null) {
      const [session] = await tx.select().from(sessionsTable)
        .where(and(eq(sessionsTable.id, input.sessionId), eq(sessionsTable.batchId, batchId)))
        .limit(1);
      if (!session || session.batchPosition == null) throw new BookingError("Lesson not found in this batch", 404);
      batchPosition = session.batchPosition;
    }

    let stripeRefundId: string | null = null;
    let refundStatus: "pending" | "succeeded" | "failed" = "succeeded";
    let providerRef = `beta-admin-refund-${batchId}-${input.idempotencyKey}`;
    if (payment.provider === "stripe" && payment.stripePaymentIntentId && isStripeTestModeConfigured()) {
      const stripeRes = await createStripeBatchRefund({
        batchId,
        stripePaymentIntentId: payment.stripePaymentIntentId,
        amountCents: input.amountCents,
        sessionId: input.sessionId ?? null,
        reason: input.reason.trim(),
        idempotencyKey: input.idempotencyKey,
      });
      stripeRefundId = stripeRes.stripeRefundId;
      refundStatus = stripeRes.status;
      providerRef = stripeRes.stripeRefundId;
    }

    const [refund] = await tx.insert(batchRefundsTable).values({
      batchId,
      paymentId: payment.id,
      sessionId: input.sessionId ?? null,
      batchPosition,
      amountCents: input.amountCents,
      currency: payment.currency,
      status: refundStatus,
      reason: input.reason.trim(),
      providerReference: providerRef,
      stripeRefundId,
      idempotencyKey: input.idempotencyKey,
      actorUserId: actor.id,
    }).returning();

    await tx.insert(batchPaymentEventsTable).values({
      paymentId: payment.id,
      eventType: "refunded",
      amountCents: input.amountCents,
      currency: payment.currency,
      providerReference: refund.providerReference,
      idempotencyKey: `${input.idempotencyKey}-payment-event`,
    });

    await tx.insert(batchFinancialAdjustmentsTable).values({
      batchId,
      sessionId: input.sessionId ?? null,
      batchPosition,
      paymentId: payment.id,
      adjustmentType: "refund",
      amountCents: -input.amountCents,
      currency: payment.currency,
      reason: input.reason.trim(),
      actorUserId: actor.id,
      idempotencyKey: `${input.idempotencyKey}-adjustment`,
    });

    await tx.insert(bookingBatchEventsTable).values({
      batchId,
      proposalVersion: batch.activeProposalVersion,
      actorUserId: actor.id,
      actorRole: "admin",
      eventType: "refund_recorded",
      reason: input.reason.trim(),
    });

    return {
      id: refund.id,
      batchId: refund.batchId,
      sessionId: refund.sessionId ?? null,
      amountCents: refund.amountCents,
      currency: refund.currency,
      status: refund.status,
      reason: refund.reason,
      createdAt: refund.createdAt.toISOString(),
    };
  });
}

export async function adminResolveNoShowDispute(
  actor: Actor,
  disputeId: number,
  input: {
    resolution: "upheld_no_show" | "overturned_credit" | "overturned_refund";
    notes: string;
    idempotencyKey: string;
  },
) {
  if (actor.role !== "admin") throw new BookingError("Admin access required", 403);
  return db.transaction(async (tx) => {
    const [dispute] = await tx.select().from(sessionNoShowDisputesTable)
      .where(eq(sessionNoShowDisputesTable.id, disputeId)).for("update");
    if (!dispute) throw new BookingError("Dispute not found", 404);
    if (dispute.status !== "open") throw new BookingError("Dispute has already been resolved", 409);

    const [batch] = await tx.select().from(bookingBatchesTable)
      .where(eq(bookingBatchesTable.id, dispute.batchId)).for("update");
    const [session] = await tx.select().from(sessionsTable)
      .where(eq(sessionsTable.id, dispute.sessionId)).for("update");
    const [snapshot] = await tx.select().from(sessionFinancialSnapshotsTable)
      .where(eq(sessionFinancialSnapshotsTable.sessionId, dispute.sessionId)).limit(1);
    if (!batch || !session || !snapshot) throw new BookingError("Batch lesson snapshot not found", 404);

    const now = new Date();
    if (input.resolution !== "upheld_no_show") {
      // Compensating clawback of tutor no-show earnings; never edit old ledger rows.
      if (snapshot.tutorEarningsCents > 0) {
        await tx.insert(tutorEarningsLedgerTable).values({
          tutorId: batch.tutorId,
          batchId: batch.id,
          sessionId: session.id,
          entryType: "admin_adjustment",
          amountCents: -snapshot.tutorEarningsCents,
          currency: snapshot.currency,
          idempotencyKey: `${input.idempotencyKey}-tutor-clawback`,
        });
      }

      if (input.resolution === "overturned_credit") {
        await recordParentCreditEntryInTx(tx, {
          parentUserId: batch.parentUserId,
          batchId: batch.id,
          sessionId: session.id,
          entryType: "issued",
          amountCents: snapshot.bulkPriceCents,
          actorUserId: actor.id,
          reason: `Dispute #${dispute.id} overturned: ${input.notes.trim()}`,
          idempotencyKey: `${input.idempotencyKey}-credit`,
          currency: snapshot.currency,
        });
      } else if (input.resolution === "overturned_refund") {
        const [payment] = await tx.select().from(batchPaymentsTable)
          .where(eq(batchPaymentsTable.batchId, batch.id)).for("update");
        if (payment && payment.capturedAmountCents >= snapshot.bulkPriceCents) {
          let stripeRefundId: string | null = null;
          let refundStatus: "pending" | "succeeded" | "failed" = "succeeded";
          let providerRef = `beta-dispute-refund-${dispute.id}`;
          if (payment.provider === "stripe" && payment.stripePaymentIntentId && isStripeTestModeConfigured()) {
            const stripeRes = await createStripeBatchRefund({
              batchId: batch.id,
              stripePaymentIntentId: payment.stripePaymentIntentId,
              amountCents: snapshot.bulkPriceCents,
              sessionId: session.id,
              reason: `Dispute #${dispute.id} overturned: ${input.notes.trim()}`,
              idempotencyKey: `${input.idempotencyKey}-refund`,
            });
            stripeRefundId = stripeRes.stripeRefundId;
            refundStatus = stripeRes.status;
            providerRef = stripeRes.stripeRefundId;
          }

          await tx.insert(batchRefundsTable).values({
            batchId: batch.id,
            paymentId: payment.id,
            sessionId: session.id,
            batchPosition: session.batchPosition!,
            amountCents: snapshot.bulkPriceCents,
            currency: snapshot.currency,
            status: refundStatus,
            reason: `Dispute #${dispute.id} overturned: ${input.notes.trim()}`,
            providerReference: providerRef,
            stripeRefundId,
            idempotencyKey: `${input.idempotencyKey}-refund`,
            actorUserId: actor.id,
          });
          await tx.insert(batchPaymentEventsTable).values({
            paymentId: payment.id,
            eventType: "refunded",
            amountCents: snapshot.bulkPriceCents,
            currency: snapshot.currency,
            providerReference: providerRef,
            idempotencyKey: `${input.idempotencyKey}-payment-event`,
          });
        } else {
          await recordParentCreditEntryInTx(tx, {
            parentUserId: batch.parentUserId,
            batchId: batch.id,
            sessionId: session.id,
            entryType: "restored",
            amountCents: snapshot.bulkPriceCents,
            actorUserId: actor.id,
            reason: `Dispute #${dispute.id} overturned (credit-funded): ${input.notes.trim()}`,
            idempotencyKey: `${input.idempotencyKey}-credit-restore`,
            currency: snapshot.currency,
          });
        }
      }

      await tx.update(sessionsTable).set({
        cancellationReason: `no_show_overturned_${input.resolution === "overturned_credit" ? "credit" : "refund"}`,
      }).where(eq(sessionsTable.id, session.id));

      await tx.insert(batchFinancialAdjustmentsTable).values({
        batchId: batch.id,
        sessionId: session.id,
        batchPosition: session.batchPosition!,
        adjustmentType: "admin_adjustment",
        amountCents: -snapshot.bulkPriceCents,
        currency: snapshot.currency,
        reason: `Dispute #${dispute.id} resolved (${input.resolution}): ${input.notes.trim()}`,
        actorUserId: actor.id,
        idempotencyKey: `${input.idempotencyKey}-adj`,
      });
    }

    const [updated] = await tx.update(sessionNoShowDisputesTable).set({
      status: input.resolution,
      adminResolutionNotes: input.notes.trim(),
      resolvedByUserId: actor.id,
      resolvedAt: now,
    }).where(eq(sessionNoShowDisputesTable.id, dispute.id)).returning();

    return serializeDispute(updated);
  });
}

export async function adminRecordBatchAdjustment(
  actor: Actor,
  batchId: number,
  input: {
    adjustmentType: "refund" | "parent_credit" | "tutor_earning" | "commission" | "processing_cost" | "admin_adjustment";
    amountCents: number;
    sessionId?: number | null;
    correctedCancellationReason?: string | null;
    reason: string;
    idempotencyKey: string;
  },
) {
  if (actor.role !== "admin") throw new BookingError("Admin access required", 403);
  if (input.amountCents === 0) throw new BookingError("Adjustment amount must be non-zero", 400);

  return db.transaction(async (tx) => {
    const [batch] = await tx.select().from(bookingBatchesTable)
      .where(eq(bookingBatchesTable.id, batchId)).for("update");
    if (!batch) throw new BookingError("Batch not found", 404);

    let batchPosition: number | null = null;
    if (input.sessionId != null) {
      const [session] = await tx.select().from(sessionsTable)
        .where(and(eq(sessionsTable.id, input.sessionId), eq(sessionsTable.batchId, batchId)))
        .for("update");
      if (!session || session.batchPosition == null) throw new BookingError("Lesson not found in this batch", 404);
      batchPosition = session.batchPosition;
      if (input.correctedCancellationReason?.trim()) {
        await tx.update(sessionsTable).set({
          cancellationReason: input.correctedCancellationReason.trim(),
        }).where(eq(sessionsTable.id, session.id));
      }
    }

    if (input.adjustmentType === "tutor_earning") {
      await tx.insert(tutorEarningsLedgerTable).values({
        tutorId: batch.tutorId,
        batchId,
        sessionId: input.sessionId ?? null,
        entryType: "admin_adjustment",
        amountCents: input.amountCents,
        currency: batch.currency,
        idempotencyKey: `${input.idempotencyKey}-tutor-ledger`,
      });
    } else if (input.adjustmentType === "parent_credit") {
      await recordParentCreditEntryInTx(tx, {
        parentUserId: batch.parentUserId,
        batchId,
        sessionId: input.sessionId ?? null,
        entryType: "admin_adjustment",
        amountCents: input.amountCents,
        actorUserId: actor.id,
        reason: input.reason.trim(),
        idempotencyKey: `${input.idempotencyKey}-credit-ledger`,
        currency: batch.currency,
      });
    }

    const [created] = await tx.insert(batchFinancialAdjustmentsTable).values({
      batchId,
      sessionId: input.sessionId ?? null,
      batchPosition,
      adjustmentType: input.adjustmentType,
      amountCents: input.amountCents,
      currency: batch.currency,
      reason: input.reason.trim(),
      actorUserId: actor.id,
      idempotencyKey: input.idempotencyKey,
    }).returning();

    await tx.insert(bookingBatchEventsTable).values({
      batchId,
      proposalVersion: batch.activeProposalVersion,
      actorUserId: actor.id,
      actorRole: "admin",
      eventType: "adjustment_recorded",
      reason: input.reason.trim(),
    });

    return {
      id: created.id,
      batchId: created.batchId,
      sessionId: created.sessionId ?? null,
      adjustmentType: created.adjustmentType,
      amountCents: created.amountCents,
      currency: created.currency,
      reason: created.reason,
      actorUserId: created.actorUserId ?? null,
      createdAt: created.createdAt.toISOString(),
    };
  });
}
