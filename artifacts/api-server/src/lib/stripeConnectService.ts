import { and, eq } from "drizzle-orm";
import type Stripe from "stripe";
import {
  adminUserActionsTable,
  batchPaymentsTable,
  batchPaymentEventsTable,
  bookingBatchEventsTable,
  bookingBatchesTable,
  db,
  tutorEarningsLedgerTable,
  tutorPayoutTransferEventsTable,
  tutorPayoutTransfersTable,
  tutorReceivablesTable,
  tutorsTable,
  usersTable,
} from "@workspace/db";
import { config } from "./config";
import { logger } from "./logger";
import { BookingError } from "./scheduling";
import { getStripeClient, getStripeConfigStatus, isStripeTestModeConfigured } from "./stripeClient";
import {
  buildStripeV2AccountLinkParams,
  buildStripeV2RecipientAccountParams,
  canTransferToTutor,
  computeAuthorizationDeadline,
  deriveConnectAccountStatus,
  isInsufficientFundsStripeError,
  planCounterProposalAuthorization,
  STRIPE_LIABILITY_ARRANGEMENT,
  type AccountLinkFlow,
  type TutorStripeEntityType,
} from "./stripeConnectPolicy";

type Actor = { id: number; role: string };

export async function getTutorStripeConnectStatus(actor: Actor) {
  if (actor.role !== "tutor") {
    throw new BookingError("Only tutors can access Stripe Connect onboarding", 403);
  }
  const [tutor] = await db.select().from(tutorsTable)
    .where(eq(tutorsTable.userId, actor.id)).limit(1);
  if (!tutor) throw new BookingError("Tutor profile not found", 404);

  const stripeCfg = getStripeConfigStatus();
  const transferEligibility = canTransferToTutor({
    stripeAccountId: tutor.stripeAccountId,
    stripeTransfersCapabilityStatus: tutor.stripeTransfersCapabilityStatus,
  });

  return {
    stripeConfigured: stripeCfg.configured,
    mode: "test" as const,
    configError: stripeCfg.configError,
    stripeAccountId: tutor.stripeAccountId,
    country: tutor.stripeAccountCountry,
    entityType: tutor.stripeEntityType,
    onboardingStatus: tutor.stripeOnboardingStatus,
    transfersCapabilityStatus: tutor.stripeTransfersCapabilityStatus,
    canReceiveTransfers: transferEligibility.allowed,
    transferBlockReason: transferEligibility.reason ?? null,
    requirementsSummary: tutor.stripeRequirementsSummary ?? {},
    liabilityArrangement: tutor.stripeLiabilityArrangement ?? STRIPE_LIABILITY_ARRANGEMENT,
  };
}

export async function syncTutorStripeAccount(stripeAccountId: string) {
  const stripe = getStripeClient();
  const v2Account = await stripe.v2.core.accounts.retrieve(stripeAccountId, {
    include: ["configuration.recipient", "identity", "requirements"],
  });

  const derived = deriveConnectAccountStatus(v2Account as Parameters<typeof deriveConnectAccountStatus>[0]);
  const [updated] = await db.update(tutorsTable).set({
    stripeOnboardingStatus: derived.onboardingStatus,
    stripeTransfersCapabilityStatus: derived.transfersCapabilityStatus,
    stripeRequirementsSummary: derived.requirementsSummary,
  }).where(eq(tutorsTable.stripeAccountId, stripeAccountId)).returning();

  return { tutor: updated ?? null, derived };
}

export async function createOrGetTutorStripeAccount(
  actor: Actor,
  input: { entityType?: TutorStripeEntityType; country?: string },
) {
  if (actor.role !== "tutor") {
    throw new BookingError("Only tutors can connect a Stripe account", 403);
  }
  const [tutor] = await db.select().from(tutorsTable)
    .where(eq(tutorsTable.userId, actor.id)).limit(1);
  if (!tutor) throw new BookingError("Tutor profile not found", 404);

  if (tutor.stripeAccountId) {
    await syncTutorStripeAccount(tutor.stripeAccountId);
    return getTutorStripeConnectStatus(actor);
  }

  const [user] = await db.select().from(usersTable)
    .where(eq(usersTable.id, actor.id)).limit(1);
  if (!user) throw new BookingError("User not found", 404);

  const stripe = getStripeClient();
  const entityType: TutorStripeEntityType = input.entityType === "company" ? "company" : "individual";
  const country = (input.country ?? "AU").trim().toUpperCase();

  const createParams = buildStripeV2RecipientAccountParams({
    tutorId: tutor.id,
    email: user.email,
    displayName: `${user.firstName ?? ""} ${user.lastName ?? ""}`.trim() || user.email,
    country,
    entityType,
  });

  const account = await stripe.v2.core.accounts.create(createParams, {
    idempotencyKey: `scholix-v2-tutor-account-${tutor.id}-${entityType}`,
  });

  const derived = deriveConnectAccountStatus(account as Parameters<typeof deriveConnectAccountStatus>[0]);
  await db.update(tutorsTable).set({
    stripeAccountId: account.id,
    stripeAccountCountry: country,
    stripeEntityType: entityType,
    stripeOnboardingStatus: derived.onboardingStatus,
    stripeTransfersCapabilityStatus: derived.transfersCapabilityStatus,
    stripeRequirementsSummary: derived.requirementsSummary,
    stripeLiabilityArrangement: STRIPE_LIABILITY_ARRANGEMENT,
  }).where(eq(tutorsTable.id, tutor.id));

  return getTutorStripeConnectStatus(actor);
}

export async function createTutorStripeAccountLink(
  actor: Actor,
  input: { flow: AccountLinkFlow; baseUrl?: string },
) {
  if (actor.role !== "tutor") {
    throw new BookingError("Only tutors can generate Stripe onboarding links", 403);
  }
  const [tutor] = await db.select().from(tutorsTable)
    .where(eq(tutorsTable.userId, actor.id)).limit(1);
  if (!tutor) throw new BookingError("Tutor profile not found", 404);
  if (!tutor.stripeAccountId) {
    throw new BookingError("Connect a Stripe account first before starting hosted onboarding", 409);
  }

  const base = (input.baseUrl ?? config.frontendUrl).replace(/\/+$/, "");
  const returnUrl = `${base}/tutor/earnings?stripe_connect=return`;
  const refreshUrl = `${base}/tutor/earnings?stripe_connect=refresh&flow=${input.flow}`;

  const stripe = getStripeClient();
  const params = buildStripeV2AccountLinkParams({
    accountId: tutor.stripeAccountId,
    flow: input.flow,
    returnUrl,
    refreshUrl,
  });
  const link = await stripe.v2.core.accountLinks.create(params);
  return {
    url: link.url,
    expiresAt: link.expires_at,
    flow: input.flow,
  };
}

export async function syncTutorStripeStatusForActor(actor: Actor) {
  if (actor.role !== "tutor") {
    throw new BookingError("Only tutors can sync their Stripe account", 403);
  }
  const [tutor] = await db.select().from(tutorsTable)
    .where(eq(tutorsTable.userId, actor.id)).limit(1);
  if (!tutor) throw new BookingError("Tutor profile not found", 404);
  if (!tutor.stripeAccountId) {
    return getTutorStripeConnectStatus(actor);
  }
  await syncTutorStripeAccount(tutor.stripeAccountId);
  return getTutorStripeConnectStatus(actor);
}

/**
 * Authorizes (or reuses/replaces) a single PaymentIntent per batch using separate charges and transfers
 * (`capture_method: "manual"`, no `application_fee_amount`, no `transfer_data`).
 */
export async function authorizeStripeBatchPayment(params: {
  batchId: number;
  parentUserId: number;
  proposalVersion: number;
  cardPayableCents: number;
  creditAppliedCents: number;
  currency?: string;
  idempotencyKey: string;
  existingPayment?: {
    id: number;
    status: string;
    authorizedAmountCents: number;
    stripePaymentIntentId: string | null;
    stripeClientSecret: string | null;
    authorizationExpiresAt: Date | null;
  } | null;
}): Promise<{
  provider: "stripe" | "beta";
  stripePaymentIntentId: string | null;
  stripeClientSecret: string | null;
  status: "authorization_pending" | "authorized" | "released";
  authorizedAmountCents: number;
  authorizationExpiresAt: Date | null;
}> {
  const currency = (params.currency ?? "AUD").toLowerCase();

  // Fully credit-funded batches MUST NOT create a PaymentIntent.
  if (params.cardPayableCents <= 0) {
    if (params.existingPayment?.stripePaymentIntentId && isStripeTestModeConfigured()) {
      await cancelStripePaymentIntentSafe(params.existingPayment.stripePaymentIntentId, `credit-funded-batch-${params.batchId}`);
    }
    return {
      provider: "beta",
      stripePaymentIntentId: null,
      stripeClientSecret: null,
      status: "authorized",
      authorizedAmountCents: 0,
      authorizationExpiresAt: null,
    };
  }

  if (!isStripeTestModeConfigured()) {
    return {
      provider: "beta",
      stripePaymentIntentId: null,
      stripeClientSecret: null,
      status: "authorized",
      authorizedAmountCents: params.cardPayableCents,
      authorizationExpiresAt: computeAuthorizationDeadline(null),
    };
  }

  const stripe = getStripeClient();
  const plan = planCounterProposalAuthorization({
    currentAuthorizedCents: params.existingPayment?.authorizedAmountCents ?? 0,
    hasActiveAuthorization: Boolean(
      params.existingPayment
      && ["authorization_pending", "authorized"].includes(params.existingPayment.status)
      && params.existingPayment.stripePaymentIntentId,
    ),
    nextCardPayableCents: params.cardPayableCents,
  });

  if (plan.action === "reuse_existing" && params.existingPayment?.stripePaymentIntentId) {
    return {
      provider: "stripe",
      stripePaymentIntentId: params.existingPayment.stripePaymentIntentId,
      stripeClientSecret: params.existingPayment.stripeClientSecret,
      status: params.existingPayment.status === "authorized" ? "authorized" : "authorization_pending",
      authorizedAmountCents: params.existingPayment.authorizedAmountCents,
      authorizationExpiresAt: params.existingPayment.authorizationExpiresAt ?? computeAuthorizationDeadline(null),
    };
  }

  if (plan.action === "replace_with_higher" && params.existingPayment?.stripePaymentIntentId) {
    await cancelStripePaymentIntentSafe(
      params.existingPayment.stripePaymentIntentId,
      `replace-higher-v${params.proposalVersion}-batch-${params.batchId}`,
    );
  }

  const intent = await stripe.paymentIntents.create(
    {
      amount: params.cardPayableCents,
      currency,
      capture_method: "manual",
      automatic_payment_methods: { enabled: true, allow_redirects: "never" },
      transfer_group: `scholix_batch_${params.batchId}`,
      description: `Scholix batch booking #${params.batchId} (v${params.proposalVersion})`,
      metadata: {
        scholix_batch_id: String(params.batchId),
        scholix_parent_user_id: String(params.parentUserId),
        scholix_proposal_version: String(params.proposalVersion),
        scholix_credit_applied_cents: String(params.creditAppliedCents),
        scholix_architecture: "separate_charges_and_transfers",
      },
    },
    {
      idempotencyKey: `scholix-pi-auth-${params.batchId}-v${params.proposalVersion}-${params.idempotencyKey}`,
    },
  );

  const authStatus: "authorization_pending" | "authorized" =
    intent.status === "requires_capture" ? "authorized" : "authorization_pending";
  const authExpiresAt = computeAuthorizationDeadline(null);

  return {
    provider: "stripe",
    stripePaymentIntentId: intent.id,
    stripeClientSecret: intent.client_secret ?? null,
    status: authStatus,
    authorizedAmountCents: params.cardPayableCents,
    authorizationExpiresAt: authExpiresAt,
  };
}

export async function cancelStripePaymentIntentSafe(paymentIntentId: string, reasonKey: string): Promise<void> {
  if (!isStripeTestModeConfigured()) return;
  try {
    const stripe = getStripeClient();
    await stripe.paymentIntents.cancel(
      paymentIntentId,
      { cancellation_reason: "requested_by_customer" },
      { idempotencyKey: `scholix-pi-cancel-${paymentIntentId}-${reasonKey}` },
    );
  } catch (err) {
    logger.warn({ err, paymentIntentId }, "Stripe PaymentIntent cancel skipped or already terminal");
  }
}

/**
 * Captures the final mutually agreed amount (releasing unused authorization if the final amount decreased).
 * Waits for Stripe confirmation (`status === "succeeded"`) before returning success.
 */
export async function captureStripeBatchPayment(params: {
  batchId: number;
  stripePaymentIntentId: string;
  finalCardPayableCents: number;
  proposalVersion: number;
  idempotencyKey: string;
}): Promise<{
  capturedAmountCents: number;
  stripeChargeId: string | null;
  processingFeeCents: number;
}> {
  const stripe = getStripeClient();
  const captured = await stripe.paymentIntents.capture(
    params.stripePaymentIntentId,
    {
      amount_to_capture: params.finalCardPayableCents,
      expand: ["latest_charge.balance_transaction"],
    },
    {
      idempotencyKey: `scholix-pi-capture-${params.batchId}-v${params.proposalVersion}-${params.idempotencyKey}`,
    },
  );

  if (captured.status !== "succeeded") {
    throw new BookingError(
      `Stripe payment capture did not confirm (status: ${captured.status}). Batch remains unconfirmed; retry capture safely.`,
      409,
    );
  }

  let stripeChargeId: string | null = null;
  let processingFeeCents = 0;
  const latestCharge = captured.latest_charge;
  if (typeof latestCharge === "string") {
    stripeChargeId = latestCharge;
  } else if (latestCharge && typeof latestCharge === "object") {
    stripeChargeId = latestCharge.id;
    const bt = latestCharge.balance_transaction;
    if (bt && typeof bt === "object" && typeof bt.fee === "number" && bt.fee >= 0) {
      processingFeeCents = bt.fee;
    }
  }

  return {
    capturedAmountCents: captured.amount_received || params.finalCardPayableCents,
    stripeChargeId,
    processingFeeCents,
  };
}

/**
 * Issues a partial or full Stripe refund for a specific batch payment (never refunds the whole batch when
 * only one lesson is cancelled).
 */
export async function createStripeBatchRefund(params: {
  batchId: number;
  stripePaymentIntentId: string;
  amountCents: number;
  sessionId?: number | null;
  reason: string;
  idempotencyKey: string;
}): Promise<{ stripeRefundId: string; status: "pending" | "succeeded" | "failed" }> {
  const stripe = getStripeClient();
  const refund = await stripe.refunds.create(
    {
      payment_intent: params.stripePaymentIntentId,
      amount: params.amountCents,
      reason: "requested_by_customer",
      metadata: {
        scholix_batch_id: String(params.batchId),
        ...(params.sessionId != null ? { scholix_session_id: String(params.sessionId) } : {}),
        scholix_reason: params.reason.slice(0, 450),
      },
    },
    {
      idempotencyKey: `scholix-refund-${params.batchId}-${params.idempotencyKey}`,
    },
  );

  const status: "pending" | "succeeded" | "failed" =
    refund.status === "succeeded" ? "succeeded" : refund.status === "failed" ? "failed" : "pending";

  return {
    stripeRefundId: refund.id,
    status,
  };
}

/**
 * Executes a real Stripe Connect Transfer (test mode) for a prepared fortnightly tutor payout transfer.
 * Enforces that the tutor's `stripe_transfers` capability is `active` before transferring.
 */
export async function executeStripeTutorTransfer(
  actor: Actor,
  transferId: number,
  input: { idempotencyKey: string },
) {
  if (actor.role !== "admin") throw new BookingError("Admin access required", 403);

  const [transfer] = await db.select().from(tutorPayoutTransfersTable)
    .where(eq(tutorPayoutTransfersTable.id, transferId)).limit(1);
  if (!transfer) throw new BookingError("Payout transfer not found", 404);

  if (transfer.stripeTransferId && transfer.status === "succeeded") {
    return {
      id: transfer.id,
      stripeTransferId: transfer.stripeTransferId,
      transferStatus: transfer.status,
      bankPayoutStatus: transfer.bankPayoutStatus,
      amountCents: transfer.amountCents,
    };
  }
  if (!["pending", "failed"].includes(transfer.status)) {
    throw new BookingError(`Transfer #${transfer.id} cannot be sent from status "${transfer.status}"`, 409);
  }

  const [tutor] = await db.select().from(tutorsTable)
    .where(eq(tutorsTable.id, transfer.tutorId)).limit(1);
  if (!tutor) throw new BookingError("Tutor not found", 404);

  const eligibility = canTransferToTutor({
    stripeAccountId: tutor.stripeAccountId,
    stripeTransfersCapabilityStatus: tutor.stripeTransfersCapabilityStatus,
  });
  if (!eligibility.allowed || !tutor.stripeAccountId) {
    throw new BookingError(eligibility.reason ?? "Tutor is not eligible to receive Stripe transfers", 409);
  }

  const stripe = getStripeClient();
  try {
    const stripeTransfer = await stripe.transfers.create(
      {
        amount: transfer.amountCents,
        currency: transfer.currency.toLowerCase(),
        destination: tutor.stripeAccountId,
        transfer_group: `scholix_payout_batch_${transfer.payoutBatchId ?? transfer.id}`,
        metadata: {
          scholix_transfer_id: String(transfer.id),
          scholix_tutor_id: String(transfer.tutorId),
          scholix_period_start: transfer.periodStart,
          scholix_period_end: transfer.periodEnd,
        },
      },
      {
        idempotencyKey: `scholix-transfer-${transfer.id}-${input.idempotencyKey}`,
      },
    );

    const now = new Date();
    const [updated] = await db.transaction(async (tx) => {
      const [row] = await tx.update(tutorPayoutTransfersTable).set({
        status: "succeeded",
        bankPayoutStatus: "pending",
        stripeTransferId: stripeTransfer.id,
        providerReference: stripeTransfer.id,
        failureReason: null,
        updatedAt: now,
      }).where(eq(tutorPayoutTransfersTable.id, transfer.id)).returning();

      await tx.insert(tutorPayoutTransferEventsTable).values({
        transferId: transfer.id,
        eventType: "succeeded",
        providerReference: stripeTransfer.id,
        idempotencyKey: `stripe-transfer-succeeded-${transfer.id}-${stripeTransfer.id}`,
      }).onConflictDoNothing();

      return [row];
    });

    return {
      id: updated.id,
      stripeTransferId: updated.stripeTransferId,
      transferStatus: updated.status,
      bankPayoutStatus: updated.bankPayoutStatus,
      amountCents: updated.amountCents,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : "Stripe transfer failed";
    const isInsufficient = isInsufficientFundsStripeError(err);
    await db.transaction(async (tx) => {
      await tx.update(tutorPayoutTransfersTable).set({
        status: "failed",
        failureReason: isInsufficient ? `Insufficient platform Stripe balance: ${reason}` : reason,
        updatedAt: new Date(),
      }).where(eq(tutorPayoutTransfersTable.id, transfer.id));

      await tx.insert(tutorPayoutTransferEventsTable).values({
        transferId: transfer.id,
        eventType: "failed",
        providerReference: transfer.providerReference,
        idempotencyKey: `stripe-transfer-failed-${transfer.id}-${input.idempotencyKey}`,
      }).onConflictDoNothing();
    });

    throw new BookingError(
      isInsufficient
        ? "Insufficient platform Stripe balance to execute transfer. Retry safely once funds settle."
        : `Stripe transfer failed: ${reason}`,
      isInsufficient ? 409 : 502,
    );
  }
}

/**
 * Reverses a succeeded Stripe transfer. If the connected account has insufficient funds,
 * records an audited `tutor_receivables` entry to offset future earnings without debiting
 * the tutor's bank account.
 */
export async function reverseStripeTutorTransfer(
  actor: Actor,
  transferId: number,
  input: { idempotencyKey: string; reason?: string | null },
) {
  if (actor.role !== "admin") throw new BookingError("Admin access required", 403);

  const [transfer] = await db.select().from(tutorPayoutTransfersTable)
    .where(eq(tutorPayoutTransfersTable.id, transferId)).limit(1);
  if (!transfer) throw new BookingError("Payout transfer not found", 404);
  if (transfer.status !== "succeeded" || !transfer.stripeTransferId) {
    throw new BookingError("Only succeeded Stripe transfers can be reversed", 409);
  }

  const stripe = getStripeClient();
  try {
    const reversal = await stripe.transfers.createReversal(
      transfer.stripeTransferId,
      {
        amount: transfer.amountCents,
        metadata: {
          scholix_transfer_id: String(transfer.id),
          scholix_reason: (input.reason ?? "Admin transfer reversal").slice(0, 450),
        },
      },
      {
        idempotencyKey: `scholix-transfer-rev-${transfer.id}-${input.idempotencyKey}`,
      },
    );

    const [updated] = await db.transaction(async (tx) => {
      const [row] = await tx.update(tutorPayoutTransfersTable).set({
        status: "reversed",
        stripeReversalId: reversal.id,
        updatedAt: new Date(),
      }).where(eq(tutorPayoutTransfersTable.id, transfer.id)).returning();

      await tx.insert(tutorPayoutTransferEventsTable).values({
        transferId: transfer.id,
        eventType: "reversed",
        providerReference: reversal.id,
        idempotencyKey: `stripe-transfer-rev-${transfer.id}-${reversal.id}`,
      }).onConflictDoNothing();

      await tx.insert(tutorEarningsLedgerTable).values({
        tutorId: transfer.tutorId,
        entryType: "transfer_reversal",
        amountCents: transfer.amountCents,
        currency: transfer.currency,
        idempotencyKey: `stripe-transfer-rev-ledger-${transfer.id}-${reversal.id}`,
      }).onConflictDoNothing();

      return [row];
    });

    return {
      outcome: "reversed" as const,
      transferId: updated.id,
      stripeReversalId: updated.stripeReversalId,
      transferStatus: updated.status,
    };
  } catch (err) {
    if (isInsufficientFundsStripeError(err)) {
      const receivable = await db.transaction(async (tx) => {
        const [rec] = await tx.insert(tutorReceivablesTable).values({
          tutorId: transfer.tutorId,
          transferId: transfer.id,
          originalAmountCents: transfer.amountCents,
          remainingAmountCents: transfer.amountCents,
          currency: transfer.currency,
          status: "open",
          reason: input.reason?.trim()
            || `Stripe transfer ${transfer.stripeTransferId} reversal failed due to insufficient connected account funds; offset against future earnings`,
          actorUserId: actor.id,
          idempotencyKey: `stripe-rev-receivable-${transfer.id}-${input.idempotencyKey}`,
        }).returning();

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
        return rec;
      });

      return {
        outcome: "receivable_recorded" as const,
        transferId: transfer.id,
        receivableId: receivable.id,
        remainingAmountCents: receivable.remainingAmountCents,
      };
    }

    throw new BookingError(
      `Stripe transfer reversal failed: ${err instanceof Error ? err.message : "Unknown error"}`,
      502,
    );
  }
}

export async function authorizeExistingNegotiatingBatch(actor: Actor, batchId: number, idempotencyKey: string) {
  if (actor.role !== "parent") {
    throw new BookingError("Only the parent can authorize payment for a batch", 403);
  }
  const [batch] = await db.select().from(bookingBatchesTable)
    .where(and(eq(bookingBatchesTable.id, batchId), eq(bookingBatchesTable.parentUserId, actor.id)))
    .limit(1);
  if (!batch) throw new BookingError("Batch not found", 404);
  if (batch.status !== "negotiating") {
    throw new BookingError("Payment authorization is only valid while a batch is negotiating", 409);
  }

  const [payment] = await db.select().from(batchPaymentsTable)
    .where(eq(batchPaymentsTable.batchId, batch.id)).limit(1);
  if (!payment) throw new BookingError("Batch payment record not found", 404);

  const authResult = await authorizeStripeBatchPayment({
    batchId: batch.id,
    parentUserId: batch.parentUserId,
    proposalVersion: batch.activeProposalVersion ?? 1,
    cardPayableCents: payment.amountCents,
    creditAppliedCents: payment.creditAppliedCents,
    currency: payment.currency,
    idempotencyKey,
    existingPayment: payment,
  });

  await db.update(batchPaymentsTable).set({
    provider: authResult.provider,
    providerReference: authResult.stripePaymentIntentId ?? payment.providerReference,
    stripePaymentIntentId: authResult.stripePaymentIntentId,
    stripeClientSecret: authResult.stripeClientSecret,
    status: authResult.status,
    authorizedAmountCents: authResult.authorizedAmountCents,
    authorizationExpiresAt: authResult.authorizationExpiresAt,
    lastErrorMessage: null,
    updatedAt: new Date(),
  }).where(eq(batchPaymentsTable.id, payment.id));

  return {
    batchId: batch.id,
    paymentId: payment.id,
    provider: authResult.provider,
    status: authResult.status,
    stripePaymentIntentId: authResult.stripePaymentIntentId,
    clientSecret: authResult.stripeClientSecret,
    authorizedAmountCents: authResult.authorizedAmountCents,
    authorizationExpiresAt: authResult.authorizationExpiresAt?.toISOString() ?? null,
  };
}

export async function recordBatchCaptureFailure(batchId: number, paymentId: number, proposalVersion: number, errorMessage: string) {
  await db.transaction(async (tx) => {
    await tx.update(batchPaymentsTable).set({
      status: "capture_pending",
      lastErrorMessage: errorMessage.slice(0, 500),
      updatedAt: new Date(),
    }).where(eq(batchPaymentsTable.id, paymentId));

    await tx.insert(batchPaymentEventsTable).values({
      paymentId,
      eventType: "failed",
      amountCents: 0,
      currency: "AUD",
      idempotencyKey: `capture-fail-${batchId}-v${proposalVersion}-${Date.now()}`,
    });

    await tx.insert(bookingBatchEventsTable).values({
      batchId,
      proposalVersion,
      actorRole: "system",
      eventType: "adjustment_recorded",
      reason: `Stripe capture failed; batch left unconfirmed for safe retry: ${errorMessage.slice(0, 240)}`,
    });
  });
}
