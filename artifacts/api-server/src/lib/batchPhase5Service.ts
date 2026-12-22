import { and, asc, desc, eq, inArray } from "drizzle-orm";
import {
  adminUserActionsTable,
  batchChargebacksTable,
  batchFinancialAdjustmentsTable,
  batchPaymentsTable,
  batchRefundsTable,
  bookingBatchEventsTable,
  bookingBatchesTable,
  db,
  fortnightlyPayoutBatchesTable,
  parentCreditLedgerTable,
  sessionFinancialSnapshotsTable,
  sessionsTable,
  tutorEarningsLedgerTable,
  tutorPayoutTransferEventsTable,
  tutorPayoutTransferItemsTable,
  tutorPayoutTransfersTable,
  tutorReceivablesTable,
  tutorsTable,
  usersTable,
} from "@workspace/db";
import {
  isLessonEarnedState,
  prepareFortnightlyPayoutAllocation,
  reconcileBatchFinancials,
  summarizeTutorEarnings,
} from "./batchPhase5Accounting";
import { calculateCreditBalance } from "./batchPhase4Policy";
import { BookingError } from "./scheduling";
import { getStripeConfigStatus } from "./stripeClient";

type Actor = { id: number; role: string };

export async function getTutorEarningsLedger(actor: Actor) {
  if (actor.role !== "tutor") {
    throw new BookingError("Only tutors can access their earnings ledger", 403);
  }
  const [tutor] = await db.select({ id: tutorsTable.id }).from(tutorsTable)
    .where(eq(tutorsTable.userId, actor.id)).limit(1);
  if (!tutor) throw new BookingError("Tutor profile not found", 404);

  const sessions = await db.select().from(sessionsTable)
    .where(eq(sessionsTable.tutorId, tutor.id))
    .orderBy(desc(sessionsTable.scheduledAt));
  const sessionIds = sessions.map((s) => s.id);
  const snapshots = sessionIds.length
    ? await db.select().from(sessionFinancialSnapshotsTable)
        .where(inArray(sessionFinancialSnapshotsTable.sessionId, sessionIds))
    : [];
  const ledgerEntries = await db.select().from(tutorEarningsLedgerTable)
    .where(eq(tutorEarningsLedgerTable.tutorId, tutor.id))
    .orderBy(desc(tutorEarningsLedgerTable.createdAt), desc(tutorEarningsLedgerTable.id));
  const transfers = await db.select().from(tutorPayoutTransfersTable)
    .where(eq(tutorPayoutTransfersTable.tutorId, tutor.id))
    .orderBy(desc(tutorPayoutTransfersTable.createdAt));
  const transferItems = await db.select({
    earningsLedgerId: tutorPayoutTransferItemsTable.earningsLedgerId,
    transferId: tutorPayoutTransferItemsTable.transferId,
  }).from(tutorPayoutTransferItemsTable)
    .where(eq(tutorPayoutTransferItemsTable.tutorId, tutor.id));
  const receivables = await db.select().from(tutorReceivablesTable)
    .where(eq(tutorReceivablesTable.tutorId, tutor.id))
    .orderBy(desc(tutorReceivablesTable.createdAt));

  const summary = summarizeTutorEarnings({
    snapshots,
    sessions,
    ledgerEntries,
    transfers,
    receivables,
  });

  const transferredLedgerIds = new Set(transferItems.map((item) => item.earningsLedgerId));
  const ledgerBySession = new Map<number, typeof ledgerEntries[number]>();
  for (const entry of ledgerEntries) {
    if (entry.sessionId != null && ["lesson_earned", "late_cancel_earned", "no_show_earned"].includes(entry.entryType)) {
      ledgerBySession.set(entry.sessionId, entry);
    }
  }
  const sessionById = new Map(sessions.map((s) => [s.id, s]));

  const lessons = snapshots.map((snap) => {
    const session = sessionById.get(snap.sessionId);
    const ledger = ledgerBySession.get(snap.sessionId);
    let earningState: "pending" | "earned" | "transferred" | "refunded_or_credited" = "pending";
    if (ledger && transferredLedgerIds.has(ledger.id)) {
      earningState = "transferred";
    } else if (session && isLessonEarnedState(session)) {
      earningState = "earned";
    } else if (session && session.status === "cancelled") {
      earningState = "refunded_or_credited";
    }
    return {
      sessionId: snap.sessionId,
      batchId: snap.batchId,
      batchPosition: snap.batchPosition,
      subject: session?.subject ?? "Lesson",
      scheduledAt: session?.scheduledAt.toISOString() ?? snap.createdAt.toISOString(),
      status: session?.status ?? "unknown",
      cancellationReason: session?.cancellationReason ?? null,
      lessonPriceCents: snap.bulkPriceCents,
      commissionCents: snap.scholixCommissionCents,
      effectiveCommissionRateBps: snap.effectiveCommissionRateBps,
      commissionExempt: snap.commissionExempt,
      tutorEarningsCents: snap.tutorEarningsCents,
      earningState,
    };
  });

  return {
    currency: "AUD",
    ...summary,
    lessons,
    payouts: transfers.map((t) => ({
      id: t.id,
      payoutBatchId: t.payoutBatchId ?? null,
      periodStart: t.periodStart,
      periodEnd: t.periodEnd,
      amountCents: t.amountCents,
      currency: t.currency,
      transferStatus: t.status,
      bankPayoutStatus: t.bankPayoutStatus,
      bankPaidAt: t.bankPaidAt?.toISOString() ?? null,
      createdAt: t.createdAt.toISOString(),
    })),
    receivables: receivables.map((r) => ({
      id: r.id,
      transferId: r.transferId ?? null,
      originalAmountCents: r.originalAmountCents,
      remainingAmountCents: r.remainingAmountCents,
      status: r.status,
      reason: r.reason,
      createdAt: r.createdAt.toISOString(),
    })),
  };
}

export async function getAdminFinancialOverview() {
  const confirmedBatches = await db.select().from(bookingBatchesTable)
    .where(eq(bookingBatchesTable.status, "confirmed"))
    .orderBy(desc(bookingBatchesTable.createdAt));

  const payments = await db.select().from(batchPaymentsTable);
  const snapshots = await db.select().from(sessionFinancialSnapshotsTable);
  const batchSessions = await db.select().from(sessionsTable);
  const refunds = await db.select().from(batchRefundsTable);
  const creditEntries = await db.select().from(parentCreditLedgerTable);
  const tutorLedgerEntries = await db.select().from(tutorEarningsLedgerTable);
  const adjustments = await db.select().from(batchFinancialAdjustmentsTable);
  const chargebacks = await db.select().from(batchChargebacksTable).orderBy(desc(batchChargebacksTable.createdAt));
  const payoutBatches = await db.select().from(fortnightlyPayoutBatchesTable).orderBy(desc(fortnightlyPayoutBatchesTable.createdAt));
  const transfers = await db.select().from(tutorPayoutTransfersTable).orderBy(desc(tutorPayoutTransfersTable.createdAt));
  const receivables = await db.select().from(tutorReceivablesTable).orderBy(desc(tutorReceivablesTable.createdAt));

  const paymentByBatch = new Map(payments.map((p) => [p.batchId, p]));
  const reconciliation = confirmedBatches.map((batch) => {
    const payment = paymentByBatch.get(batch.id);
    const bSnapshots = snapshots.filter((s) => s.batchId === batch.id);
    const bSessions = batchSessions.filter((s) => s.batchId === batch.id);
    const bRefunds = refunds.filter((r) => r.batchId === batch.id && r.status === "succeeded");
    const bCredits = creditEntries.filter((c) => c.batchId === batch.id);
    const bTutorLedger = tutorLedgerEntries.filter((t) => t.batchId === batch.id);
    const bAdjustments = adjustments.filter((a) => a.batchId === batch.id);
    const bChargebacks = chargebacks.filter((c) => c.batchId === batch.id);

    return reconcileBatchFinancials({
      batchId: batch.id,
      capturedCardCents: payment?.capturedAmountCents ?? 0,
      creditAppliedCents: payment?.creditAppliedCents ?? batch.creditAppliedCents ?? 0,
      processingFeeCents: payment?.processingFeeCents ?? 0,
      snapshots: bSnapshots,
      sessions: bSessions,
      refundedCardCents: bRefunds.reduce((sum, r) => sum + r.amountCents, 0),
      creditIssuedCents: bCredits.filter((c) => c.entryType === "issued").reduce((sum, c) => sum + c.amountCents, 0),
      creditRestoredCents: bCredits.filter((c) => c.entryType === "restored").reduce((sum, c) => sum + c.amountCents, 0),
      tutorLedgerEntries: bTutorLedger,
      adjustmentsCents: bAdjustments.reduce((sum, a) => sum + a.amountCents, 0),
      chargebacksCents: bChargebacks.reduce((sum, c) => sum + c.amountCents, 0),
    });
  });

  // Outstanding parent credit liabilities across all parent accounts
  const creditsByParent = new Map<number, typeof creditEntries>();
  for (const entry of creditEntries) {
    const list = creditsByParent.get(entry.parentUserId) ?? [];
    list.push(entry);
    creditsByParent.set(entry.parentUserId, list);
  }
  let outstandingParentCreditsCents = 0;
  for (const entries of creditsByParent.values()) {
    const bal = calculateCreditBalance(entries);
    outstandingParentCreditsCents += bal.availableCents + bal.reservedCents;
  }

  const totals = {
    capturedBatchPaymentsCents: reconciliation.reduce((sum, r) => sum + r.capturedCardCents, 0),
    creditFundedBatchesCents: reconciliation.reduce((sum, r) => sum + r.creditAppliedCents, 0),
    unearnedObligationsCents: reconciliation.reduce((sum, r) => sum + r.unearnedObligationCents, 0),
    outstandingParentCreditsCents,
    tutorAccruedEarningsCents: reconciliation.reduce((sum, r) => sum + r.earnedTutorCents, 0),
    scholixEarnedCommissionCents: reconciliation.reduce((sum, r) => sum + r.earnedCommissionCents, 0),
    totalRefundsCents: refunds.filter((r) => r.status === "succeeded").reduce((sum, r) => sum + r.amountCents, 0),
    totalProcessingFeesCents: payments.reduce((sum, p) => sum + (p.processingFeeCents ?? 0), 0),
    totalChargebacksCents: chargebacks.reduce((sum, c) => sum + c.amountCents, 0),
    totalAdjustmentsCents: adjustments.reduce((sum, a) => sum + a.amountCents, 0),
    negativeTutorBalancesCents: receivables
      .filter((r) => r.status === "open" || r.status === "partially_offset")
      .reduce((sum, r) => sum + r.remainingAmountCents, 0),
    discrepancyCount: reconciliation.reduce((sum, r) => sum + r.discrepancies.length, 0),
  };

  const stripeCfg = getStripeConfigStatus();
  return {
    currency: "AUD",
    stripeTestModeConfigured: stripeCfg.configured,
    totals,
    reconciliation,
    payoutBatches: payoutBatches.map((b) => ({
      id: b.id,
      periodStart: b.periodStart,
      periodEnd: b.periodEnd,
      status: b.status,
      totalAmountCents: b.totalAmountCents,
      tutorCount: b.tutorCount,
      currency: b.currency,
      createdAt: b.createdAt.toISOString(),
    })),
    transfers: transfers.map((t) => ({
      id: t.id,
      payoutBatchId: t.payoutBatchId ?? null,
      tutorId: t.tutorId,
      periodStart: t.periodStart,
      periodEnd: t.periodEnd,
      amountCents: t.amountCents,
      currency: t.currency,
      transferStatus: t.status,
      bankPayoutStatus: t.bankPayoutStatus,
      bankPaidAt: t.bankPaidAt?.toISOString() ?? null,
      stripeTransferId: t.stripeTransferId ?? null,
      failureReason: t.failureReason ?? null,
      createdAt: t.createdAt.toISOString(),
    })),
    negativeBalances: receivables.map((r) => ({
      id: r.id,
      tutorId: r.tutorId,
      transferId: r.transferId ?? null,
      originalAmountCents: r.originalAmountCents,
      remainingAmountCents: r.remainingAmountCents,
      status: r.status,
      reason: r.reason,
      createdAt: r.createdAt.toISOString(),
    })),
    chargebacks: chargebacks.map((c) => ({
      id: c.id,
      batchId: c.batchId,
      sessionId: c.sessionId ?? null,
      amountCents: c.amountCents,
      feeCents: c.feeCents,
      status: c.status,
      reason: c.reason,
      createdAt: c.createdAt.toISOString(),
    })),
  };
}

export async function prepareFortnightlyPayoutBatch(
  actor: Actor,
  input: { periodStart: string; periodEnd: string; idempotencyKey: string },
) {
  if (actor.role !== "admin") throw new BookingError("Admin access required", 403);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.periodStart) || !/^\d{4}-\d{2}-\d{2}$/.test(input.periodEnd)) {
    throw new BookingError("Provide periodStart and periodEnd as YYYY-MM-DD dates", 400);
  }
  if (input.periodEnd < input.periodStart) {
    throw new BookingError("periodEnd must be on or after periodStart", 400);
  }

  return db.transaction(async (tx) => {
    const [existingByKey] = await tx.select().from(fortnightlyPayoutBatchesTable)
      .where(eq(fortnightlyPayoutBatchesTable.idempotencyKey, input.idempotencyKey)).limit(1);
    if (existingByKey) {
      return {
        id: existingByKey.id,
        periodStart: existingByKey.periodStart,
        periodEnd: existingByKey.periodEnd,
        status: existingByKey.status,
        totalAmountCents: existingByKey.totalAmountCents,
        tutorCount: existingByKey.tutorCount,
        currency: existingByKey.currency,
        createdAt: existingByKey.createdAt.toISOString(),
      };
    }

    const [existingByPeriod] = await tx.select().from(fortnightlyPayoutBatchesTable)
      .where(and(
        eq(fortnightlyPayoutBatchesTable.periodStart, input.periodStart),
        eq(fortnightlyPayoutBatchesTable.periodEnd, input.periodEnd),
      ))
      .limit(1);
    if (existingByPeriod) {
      throw new BookingError("A fortnightly payout batch has already been prepared for this period", 409);
    }

    const allLedger = await tx.select().from(tutorEarningsLedgerTable)
      .orderBy(asc(tutorEarningsLedgerTable.createdAt), asc(tutorEarningsLedgerTable.id));
    const alreadyTransferred = await tx.select({ earningsLedgerId: tutorPayoutTransferItemsTable.earningsLedgerId })
      .from(tutorPayoutTransferItemsTable);
    const transferredSet = new Set(alreadyTransferred.map((row) => row.earningsLedgerId));

    const openReceivables = await tx.select().from(tutorReceivablesTable)
      .where(inArray(tutorReceivablesTable.status, ["open", "partially_offset"]))
      .orderBy(asc(tutorReceivablesTable.createdAt));

    const untransferredByTutor = new Map<number, typeof allLedger>();
    for (const entry of allLedger) {
      if (transferredSet.has(entry.id)) continue;
      const list = untransferredByTutor.get(entry.tutorId) ?? [];
      list.push(entry);
      untransferredByTutor.set(entry.tutorId, list);
    }

    const receivablesByTutor = new Map<number, typeof openReceivables>();
    for (const rec of openReceivables) {
      const list = receivablesByTutor.get(rec.tutorId) ?? [];
      list.push(rec);
      receivablesByTutor.set(rec.tutorId, list);
    }

    const periodEndDate = new Date(`${input.periodEnd}T23:59:59.999Z`);
    const [batch] = await tx.insert(fortnightlyPayoutBatchesTable).values({
      periodStart: input.periodStart,
      periodEnd: input.periodEnd,
      status: "prepared",
      totalAmountCents: 0,
      tutorCount: 0,
      currency: "AUD",
      preparedByUserId: actor.id,
      idempotencyKey: input.idempotencyKey,
    }).returning();

    let totalAmountCents = 0;
    let tutorCount = 0;

    for (const [tutorId, entries] of untransferredByTutor.entries()) {
      const allocation = prepareFortnightlyPayoutAllocation({
        tutorId,
        periodEnd: periodEndDate,
        untransferredLedgerEntries: entries,
        openReceivables: receivablesByTutor.get(tutorId) ?? [],
      });

      // Apply receivable offsets even if netTransferCents becomes 0
      for (const offset of allocation.receivableOffsets) {
        await tx.update(tutorReceivablesTable).set({
          remainingAmountCents: offset.newRemainingCents,
          status: offset.newStatus,
          updatedAt: new Date(),
        }).where(eq(tutorReceivablesTable.id, offset.receivableId));
      }

      if (allocation.netTransferCents <= 0 || allocation.eligibleItems.length === 0) {
        continue;
      }

      const transferKey = `payout-batch-${batch.id}-tutor-${tutorId}`;
      const [transfer] = await tx.insert(tutorPayoutTransfersTable).values({
        payoutBatchId: batch.id,
        tutorId,
        periodStart: input.periodStart,
        periodEnd: input.periodEnd,
        amountCents: allocation.netTransferCents,
        currency: "AUD",
        status: "pending",
        bankPayoutStatus: "not_paid",
        providerReference: `beta-transfer-${batch.id}-${tutorId}`,
        idempotencyKey: transferKey,
      }).returning();

      for (const item of allocation.eligibleItems) {
        await tx.insert(tutorPayoutTransferItemsTable).values({
          transferId: transfer.id,
          tutorId,
          earningsLedgerId: item.earningsLedgerId,
          amountCents: item.amountCents,
          currency: "AUD",
        });
      }

      await tx.insert(tutorEarningsLedgerTable).values({
        tutorId,
        entryType: "transfer_debit",
        amountCents: -allocation.netTransferCents,
        currency: "AUD",
        idempotencyKey: `${transferKey}-debit`,
      });

      totalAmountCents += allocation.netTransferCents;
      tutorCount += 1;
    }

    const [updated] = await tx.update(fortnightlyPayoutBatchesTable).set({
      totalAmountCents,
      tutorCount,
      updatedAt: new Date(),
    }).where(eq(fortnightlyPayoutBatchesTable.id, batch.id)).returning();

    return {
      id: updated.id,
      periodStart: updated.periodStart,
      periodEnd: updated.periodEnd,
      status: updated.status,
      totalAmountCents: updated.totalAmountCents,
      tutorCount: updated.tutorCount,
      currency: updated.currency,
      createdAt: updated.createdAt.toISOString(),
    };
  });
}

export async function simulateTransferState(
  actor: Actor,
  transferId: number,
  input: {
    action:
      | "initiate_transfer"
      | "succeed_transfer"
      | "fail_transfer"
      | "mark_bank_paid"
      | "reverse_transfer"
      | "reverse_transfer_insufficient_funds";
    reason?: string | null;
    idempotencyKey: string;
  },
) {
  if (actor.role !== "admin") throw new BookingError("Admin access required", 403);
  return db.transaction(async (tx) => {
    const [transfer] = await tx.select().from(tutorPayoutTransfersTable)
      .where(eq(tutorPayoutTransfersTable.id, transferId)).for("update");
    if (!transfer) throw new BookingError("Payout transfer not found", 404);

    const now = new Date();
    let nextStatus = transfer.status;
    let nextBankStatus = transfer.bankPayoutStatus;
    let nextBankPaidAt = transfer.bankPaidAt;

    if (input.action === "initiate_transfer") {
      if (transfer.status !== "pending") throw new BookingError("Only pending transfers can be initiated", 409);
      nextStatus = "initiated";
      await tx.insert(tutorPayoutTransferEventsTable).values({
        transferId: transfer.id,
        eventType: "initiated",
        providerReference: transfer.providerReference,
        idempotencyKey: input.idempotencyKey,
      });
    } else if (input.action === "succeed_transfer") {
      if (!["pending", "initiated"].includes(transfer.status)) {
        throw new BookingError("Only pending or initiated transfers can succeed", 409);
      }
      nextStatus = "succeeded";
      nextBankStatus = "pending";
      await tx.insert(tutorPayoutTransferEventsTable).values({
        transferId: transfer.id,
        eventType: "succeeded",
        providerReference: transfer.providerReference,
        idempotencyKey: input.idempotencyKey,
      });
    } else if (input.action === "fail_transfer") {
      if (!["pending", "initiated"].includes(transfer.status)) {
        throw new BookingError("Only pending or initiated transfers can fail", 409);
      }
      nextStatus = "failed";
      nextBankStatus = "failed";
      await tx.insert(tutorPayoutTransferEventsTable).values({
        transferId: transfer.id,
        eventType: "failed",
        providerReference: transfer.providerReference,
        idempotencyKey: input.idempotencyKey,
      });
      await tx.insert(tutorEarningsLedgerTable).values({
        tutorId: transfer.tutorId,
        entryType: "transfer_reversal",
        amountCents: transfer.amountCents,
        currency: transfer.currency,
        idempotencyKey: `${input.idempotencyKey}-credit-back`,
      });
    } else if (input.action === "mark_bank_paid") {
      if (transfer.status !== "succeeded") {
        throw new BookingError("Transfer must succeed before bank payout can be marked paid", 409);
      }
      nextBankStatus = "paid";
      nextBankPaidAt = now;
    } else if (input.action === "reverse_transfer") {
      if (transfer.status !== "succeeded") {
        throw new BookingError("Only succeeded transfers can be reversed", 409);
      }
      nextStatus = "reversed";
      await tx.insert(tutorPayoutTransferEventsTable).values({
        transferId: transfer.id,
        eventType: "reversed",
        providerReference: transfer.providerReference,
        idempotencyKey: input.idempotencyKey,
      });
      await tx.insert(tutorEarningsLedgerTable).values({
        tutorId: transfer.tutorId,
        entryType: "transfer_reversal",
        amountCents: transfer.amountCents,
        currency: transfer.currency,
        idempotencyKey: `${input.idempotencyKey}-reversal`,
      });
    } else if (input.action === "reverse_transfer_insufficient_funds") {
      if (transfer.status !== "succeeded") {
        throw new BookingError("Only succeeded transfers can trigger an insufficient-funds receivable", 409);
      }
      // Record outstanding tutor receivable to offset future earnings without initiating unapproved bank debits.
      await tx.insert(tutorReceivablesTable).values({
        tutorId: transfer.tutorId,
        transferId: transfer.id,
        originalAmountCents: transfer.amountCents,
        remainingAmountCents: transfer.amountCents,
        currency: transfer.currency,
        status: "open",
        reason: input.reason?.trim() || `Transfer #${transfer.id} reversal failed due to insufficient connected account funds; offset against future earnings`,
        actorUserId: actor.id,
        idempotencyKey: input.idempotencyKey,
      });
      const [tutorRow] = await tx.select({ userId: tutorsTable.userId }).from(tutorsTable)
        .where(eq(tutorsTable.id, transfer.tutorId)).limit(1);
      if (tutorRow) {
        const [tutorUser] = await tx.select({ email: usersTable.email }).from(usersTable)
          .where(eq(usersTable.id, tutorRow.userId)).limit(1);
        if (tutorUser) {
          await tx.insert(adminUserActionsTable).values({
            actorUserId: actor.id,
            targetUserId: tutorRow.userId,
            targetEmail: tutorUser.email,
            action: "tutor_receivable_recorded",
          });
        }
      }
    }

    const [updated] = await tx.update(tutorPayoutTransfersTable).set({
      status: nextStatus,
      bankPayoutStatus: nextBankStatus,
      bankPaidAt: nextBankPaidAt,
      updatedAt: now,
    }).where(eq(tutorPayoutTransfersTable.id, transfer.id)).returning();

    return {
      id: updated.id,
      payoutBatchId: updated.payoutBatchId ?? null,
      tutorId: updated.tutorId,
      periodStart: updated.periodStart,
      periodEnd: updated.periodEnd,
      amountCents: updated.amountCents,
      currency: updated.currency,
      transferStatus: updated.status,
      bankPayoutStatus: updated.bankPayoutStatus,
      bankPaidAt: updated.bankPaidAt?.toISOString() ?? null,
      createdAt: updated.createdAt.toISOString(),
    };
  });
}

export async function recordBatchChargeback(
  actor: Actor,
  batchId: number,
  input: {
    amountCents: number;
    feeCents?: number;
    sessionId?: number | null;
    reason: string;
    idempotencyKey: string;
  },
) {
  if (actor.role !== "admin") throw new BookingError("Admin access required", 403);
  if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) {
    throw new BookingError("Chargeback amount must be a positive integer in cents", 400);
  }
  return db.transaction(async (tx) => {
    const [batch] = await tx.select().from(bookingBatchesTable)
      .where(eq(bookingBatchesTable.id, batchId)).for("update");
    if (!batch) throw new BookingError("Batch not found", 404);
    const [payment] = await tx.select().from(batchPaymentsTable)
      .where(eq(batchPaymentsTable.batchId, batchId)).limit(1);
    if (!payment) throw new BookingError("Batch payment not found", 404);

    const [created] = await tx.insert(batchChargebacksTable).values({
      batchId,
      paymentId: payment.id,
      sessionId: input.sessionId ?? null,
      amountCents: input.amountCents,
      feeCents: input.feeCents ?? 0,
      currency: payment.currency,
      status: "open",
      reason: input.reason.trim(),
      providerReference: `beta-chargeback-${batchId}-${input.idempotencyKey}`,
      idempotencyKey: input.idempotencyKey,
      actorUserId: actor.id,
    }).returning();

    await tx.insert(bookingBatchEventsTable).values({
      batchId,
      proposalVersion: batch.activeProposalVersion,
      actorUserId: actor.id,
      actorRole: "admin",
      eventType: "adjustment_recorded",
      reason: `Chargeback recorded: ${input.reason.trim()}`,
    });

    return {
      id: created.id,
      batchId: created.batchId,
      sessionId: created.sessionId ?? null,
      amountCents: created.amountCents,
      feeCents: created.feeCents,
      status: created.status,
      reason: created.reason,
      createdAt: created.createdAt.toISOString(),
    };
  });
}
