import { eq } from "drizzle-orm";
import type Stripe from "stripe";
import {
  batchChargebacksTable,
  batchPaymentEventsTable,
  batchPaymentsTable,
  batchRefundsTable,
  bookingBatchEventsTable,
  db,
  stripeWebhookEventsTable,
  tutorPayoutTransferEventsTable,
  tutorPayoutTransfersTable,
} from "@workspace/db";
import { logger } from "./logger";
import { BookingError } from "./scheduling";
import { getStripeClient, getStripeWebhookSecret } from "./stripeClient";
import { computeAuthorizationDeadline } from "./stripeConnectPolicy";
import { syncTutorStripeAccount } from "./stripeConnectService";

export type WebhookProcessResult = {
  received: true;
  duplicate: boolean;
  eventId: string;
  eventType: string;
  eventFormat: "snapshot" | "thin";
  status: "processed" | "ignored";
};

async function claimEventIdempotently(params: {
  stripeEventId: string;
  eventType: string;
  eventFormat: "snapshot" | "thin";
  livemode: boolean;
  relatedObjectId?: string | null;
}): Promise<boolean> {
  const inserted = await db.insert(stripeWebhookEventsTable).values({
    stripeEventId: params.stripeEventId,
    eventType: params.eventType,
    eventFormat: params.eventFormat,
    livemode: params.livemode,
    status: "received",
    relatedObjectId: params.relatedObjectId ?? null,
  }).onConflictDoNothing({ target: stripeWebhookEventsTable.stripeEventId }).returning({ id: stripeWebhookEventsTable.id });

  return inserted.length > 0;
}

async function markEventOutcome(stripeEventId: string, status: "processed" | "ignored" | "failed", errorMessage?: string | null) {
  await db.update(stripeWebhookEventsTable).set({
    status,
    errorMessage: errorMessage ?? null,
    processedAt: new Date(),
  }).where(eq(stripeWebhookEventsTable.stripeEventId, stripeEventId));
}

export async function processStripeSnapshotWebhook(
  rawBody: Buffer | string,
  signature: string,
): Promise<WebhookProcessResult> {
  const stripe = getStripeClient();
  const secret = getStripeWebhookSecret("snapshot");

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(rawBody, signature, secret);
  } catch (err) {
    throw new BookingError(
      `Invalid Stripe webhook signature: ${err instanceof Error ? err.message : "verification failed"}`,
      400,
    );
  }

  if (event.livemode) {
    throw new BookingError("Live-mode Stripe webhook events are rejected in Phase 6 test-mode integration", 400);
  }

  const relatedId = (event.data?.object as { id?: string } | undefined)?.id ?? null;
  const claimed = await claimEventIdempotently({
    stripeEventId: event.id,
    eventType: event.type,
    eventFormat: "snapshot",
    livemode: Boolean(event.livemode),
    relatedObjectId: relatedId,
  });

  if (!claimed) {
    return {
      received: true,
      duplicate: true,
      eventId: event.id,
      eventType: event.type,
      eventFormat: "snapshot",
      status: "ignored",
    };
  }

  try {
    const handled = await dispatchSnapshotEvent(event);
    const outcome = handled ? "processed" : "ignored";
    await markEventOutcome(event.id, outcome);
    return {
      received: true,
      duplicate: false,
      eventId: event.id,
      eventType: event.type,
      eventFormat: "snapshot",
      status: outcome,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Snapshot webhook handler failed";
    await markEventOutcome(event.id, "failed", msg);
    logger.error({ err, eventId: event.id, eventType: event.type }, "Failed processing Stripe snapshot webhook");
    throw err;
  }
}

async function dispatchSnapshotEvent(event: Stripe.Event): Promise<boolean> {
  switch (event.type) {
    case "payment_intent.amount_capturable_updated": {
      const pi = event.data.object as Stripe.PaymentIntent;
      const [payment] = await db.select().from(batchPaymentsTable)
        .where(eq(batchPaymentsTable.stripePaymentIntentId, pi.id)).limit(1);
      if (!payment) return false;

      const latestCharge = pi.latest_charge;
      let captureBefore: number | null = null;
      if (latestCharge && typeof latestCharge === "object") {
        const cardDetails = (latestCharge as { payment_method_details?: { card?: { capture_before?: number } } })
          .payment_method_details?.card;
        captureBefore = cardDetails?.capture_before ?? null;
      }

      await db.transaction(async (tx) => {
        await tx.update(batchPaymentsTable).set({
          status: "authorized",
          authorizedAmountCents: pi.amount_capturable ?? pi.amount,
          authorizationExpiresAt: computeAuthorizationDeadline(captureBefore),
          lastErrorMessage: null,
          updatedAt: new Date(),
        }).where(eq(batchPaymentsTable.id, payment.id));

        await tx.insert(batchPaymentEventsTable).values({
          paymentId: payment.id,
          eventType: "authorized",
          amountCents: pi.amount_capturable ?? pi.amount,
          currency: payment.currency,
          providerReference: pi.id,
          idempotencyKey: `webhook-${event.id}`,
        }).onConflictDoNothing();
      });
      return true;
    }

    case "payment_intent.succeeded": {
      const pi = event.data.object as Stripe.PaymentIntent;
      const [payment] = await db.select().from(batchPaymentsTable)
        .where(eq(batchPaymentsTable.stripePaymentIntentId, pi.id)).limit(1);
      if (!payment) return false;

      const chargeId = typeof pi.latest_charge === "string"
        ? pi.latest_charge
        : (pi.latest_charge?.id ?? payment.stripeChargeId);

      await db.transaction(async (tx) => {
        await tx.update(batchPaymentsTable).set({
          status: "captured",
          capturedAmountCents: pi.amount_received || pi.amount,
          stripeChargeId: chargeId ?? null,
          stripeClientSecret: null,
          lastErrorMessage: null,
          updatedAt: new Date(),
        }).where(eq(batchPaymentsTable.id, payment.id));

        await tx.insert(batchPaymentEventsTable).values({
          paymentId: payment.id,
          eventType: "captured",
          amountCents: pi.amount_received || pi.amount,
          currency: payment.currency,
          providerReference: pi.id,
          idempotencyKey: `webhook-${event.id}`,
        }).onConflictDoNothing();
      });
      return true;
    }

    case "payment_intent.payment_failed": {
      const pi = event.data.object as Stripe.PaymentIntent;
      const [payment] = await db.select().from(batchPaymentsTable)
        .where(eq(batchPaymentsTable.stripePaymentIntentId, pi.id)).limit(1);
      if (!payment) return false;

      const reason = pi.last_payment_error?.message ?? "Payment declined or failed";
      await db.transaction(async (tx) => {
        await tx.update(batchPaymentsTable).set({
          status: "failed",
          lastErrorMessage: reason.slice(0, 500),
          updatedAt: new Date(),
        }).where(eq(batchPaymentsTable.id, payment.id));

        await tx.insert(batchPaymentEventsTable).values({
          paymentId: payment.id,
          eventType: "failed",
          amountCents: pi.amount,
          currency: payment.currency,
          providerReference: pi.id,
          idempotencyKey: `webhook-${event.id}`,
        }).onConflictDoNothing();
      });
      return true;
    }

    case "payment_intent.canceled": {
      const pi = event.data.object as Stripe.PaymentIntent;
      const [payment] = await db.select().from(batchPaymentsTable)
        .where(eq(batchPaymentsTable.stripePaymentIntentId, pi.id)).limit(1);
      if (!payment) return false;

      await db.transaction(async (tx) => {
        await tx.update(batchPaymentsTable).set({
          status: "released",
          stripeClientSecret: null,
          updatedAt: new Date(),
        }).where(eq(batchPaymentsTable.id, payment.id));

        await tx.insert(batchPaymentEventsTable).values({
          paymentId: payment.id,
          eventType: "released",
          amountCents: payment.authorizedAmountCents,
          currency: payment.currency,
          providerReference: pi.id,
          idempotencyKey: `webhook-${event.id}`,
        }).onConflictDoNothing();
      });
      return true;
    }

    case "refund.created":
    case "refund.updated":
    case "refund.failed": {
      const refund = event.data.object as Stripe.Refund;
      const mappedStatus: "pending" | "succeeded" | "failed" =
        refund.status === "succeeded" ? "succeeded" : refund.status === "failed" ? "failed" : "pending";
      await db.update(batchRefundsTable).set({
        status: mappedStatus,
        updatedAt: new Date(),
      }).where(eq(batchRefundsTable.stripeRefundId, refund.id));
      return true;
    }

    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed": {
      const dispute = event.data.object as Stripe.Dispute;
      const piId = typeof dispute.payment_intent === "string"
        ? dispute.payment_intent
        : dispute.payment_intent?.id ?? null;
      const chargeId = typeof dispute.charge === "string" ? dispute.charge : dispute.charge?.id ?? null;

      let payment = null;
      if (piId) {
        const [byPi] = await db.select().from(batchPaymentsTable)
          .where(eq(batchPaymentsTable.stripePaymentIntentId, piId)).limit(1);
        payment = byPi ?? null;
      }
      if (!payment && chargeId) {
        const [byCharge] = await db.select().from(batchPaymentsTable)
          .where(eq(batchPaymentsTable.stripeChargeId, chargeId)).limit(1);
        payment = byCharge ?? null;
      }
      if (!payment) return false;

      const mappedStatus: "open" | "won" | "lost" =
        dispute.status === "won" ? "won" : dispute.status === "lost" ? "lost" : "open";

      // Record/update chargeback without blindly reversing earned tutor amounts.
      await db.transaction(async (tx) => {
        const [existing] = await tx.select().from(batchChargebacksTable)
          .where(eq(batchChargebacksTable.stripeDisputeId, dispute.id)).limit(1);
        if (existing) {
          await tx.update(batchChargebacksTable).set({
            status: mappedStatus,
            updatedAt: new Date(),
          }).where(eq(batchChargebacksTable.id, existing.id));
        } else {
          await tx.insert(batchChargebacksTable).values({
            batchId: payment.batchId,
            paymentId: payment.id,
            amountCents: dispute.amount,
            feeCents: 0,
            currency: (dispute.currency || "aud").toUpperCase(),
            status: mappedStatus,
            reason: `Stripe dispute (${dispute.reason ?? "general"})`,
            providerReference: dispute.id,
            stripeDisputeId: dispute.id,
            idempotencyKey: `stripe-dispute-${dispute.id}`,
          });

          await tx.insert(bookingBatchEventsTable).values({
            batchId: payment.batchId,
            actorRole: "system",
            eventType: "adjustment_recorded",
            reason: `Stripe dispute ${dispute.id} recorded (${mappedStatus}); tutor earnings preserved pending review`,
          });
        }
      });
      return true;
    }

    case "transfer.created":
    case "transfer.reversed": {
      const transfer = event.data.object as Stripe.Transfer;
      const [row] = await db.select().from(tutorPayoutTransfersTable)
        .where(eq(tutorPayoutTransfersTable.stripeTransferId, transfer.id)).limit(1);
      if (!row) return false;

      const nextStatus = event.type === "transfer.reversed" ? "reversed" : "succeeded";
      await db.transaction(async (tx) => {
        await tx.update(tutorPayoutTransfersTable).set({
          status: nextStatus,
          ...(nextStatus === "succeeded" && row.bankPayoutStatus === "not_paid" ? { bankPayoutStatus: "pending" } : {}),
          updatedAt: new Date(),
        }).where(eq(tutorPayoutTransfersTable.id, row.id));

        await tx.insert(tutorPayoutTransferEventsTable).values({
          transferId: row.id,
          eventType: nextStatus === "reversed" ? "reversed" : "succeeded",
          providerReference: transfer.id,
          idempotencyKey: `webhook-${event.id}`,
        }).onConflictDoNothing();
      });
      return true;
    }

    case "payout.created":
    case "payout.paid":
    case "payout.failed": {
      const payout = event.data.object as Stripe.Payout;
      const transferIdMeta = payout.metadata?.scholix_transfer_id ? Number(payout.metadata.scholix_transfer_id) : null;
      const nextBankStatus: "pending" | "paid" | "failed" =
        event.type === "payout.paid" ? "paid" : event.type === "payout.failed" ? "failed" : "pending";

      if (transferIdMeta && Number.isSafeInteger(transferIdMeta)) {
        await db.update(tutorPayoutTransfersTable).set({
          bankPayoutStatus: nextBankStatus,
          stripePayoutId: payout.id,
          ...(nextBankStatus === "paid" ? { bankPaidAt: new Date() } : {}),
          updatedAt: new Date(),
        }).where(eq(tutorPayoutTransfersTable.id, transferIdMeta));
        return true;
      }
      return false;
    }

    default:
      return false;
  }
}

/**
 * Handles Stripe Connect V2 thin events:
 * 1. Verifies webhook signature via `stripe.parseEventNotification`.
 * 2. Deduplicates event ID idempotently in `stripe_webhook_events`.
 * 3. Retrieves the full event via `stripe.v2.core.events.retrieve(notification.id)`.
 * 4. Fetches current live account state via `syncTutorStripeAccount(accountId)`.
 * Never assumes a thin event contains the complete account object.
 */
export async function processStripeV2ThinWebhook(
  rawBody: Buffer | string,
  signature: string,
): Promise<WebhookProcessResult> {
  const stripe = getStripeClient();
  const secret = getStripeWebhookSecret("thin");

  let notification: Stripe.V2.Core.EventNotification;
  try {
    notification = stripe.parseEventNotification(rawBody, signature, secret);
  } catch (err) {
    throw new BookingError(
      `Invalid Stripe V2 thin webhook signature: ${err instanceof Error ? err.message : "verification failed"}`,
      400,
    );
  }

  if (notification.livemode) {
    throw new BookingError("Live-mode Stripe V2 thin webhook events are rejected in Phase 6 test-mode integration", 400);
  }

  const relatedObjectId = (notification as { related_object?: { id?: string } }).related_object?.id ?? null;
  const claimed = await claimEventIdempotently({
    stripeEventId: notification.id,
    eventType: notification.type,
    eventFormat: "thin",
    livemode: Boolean(notification.livemode),
    relatedObjectId,
  });

  if (!claimed) {
    return {
      received: true,
      duplicate: true,
      eventId: notification.id,
      eventType: notification.type,
      eventFormat: "thin",
      status: "ignored",
    };
  }

  try {
    // Always retrieve the underlying event from Stripe's V2 Events API
    const fullEvent = await stripe.v2.core.events.retrieve(notification.id);
    const fullRelatedId =
      (fullEvent as { related_object?: { id?: string } }).related_object?.id
      ?? relatedObjectId;

    const isAccountEvent =
      fullEvent.type === "v2.core.account[requirements].updated"
      || fullEvent.type === "v2.core.account[future_requirements].updated"
      || fullEvent.type === "v2.core.account[configuration.recipient].capability_status_updated"
      || fullEvent.type.startsWith("v2.core.account");

    if (isAccountEvent && fullRelatedId) {
      await syncTutorStripeAccount(fullRelatedId);
      await markEventOutcome(notification.id, "processed");
      return {
        received: true,
        duplicate: false,
        eventId: notification.id,
        eventType: fullEvent.type,
        eventFormat: "thin",
        status: "processed",
      };
    }

    await markEventOutcome(notification.id, "ignored");
    return {
      received: true,
      duplicate: false,
      eventId: notification.id,
      eventType: fullEvent.type,
      eventFormat: "thin",
      status: "ignored",
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "V2 thin webhook handler failed";
    await markEventOutcome(notification.id, "failed", msg);
    logger.error({ err, eventId: notification.id, eventType: notification.type }, "Failed processing Stripe V2 thin webhook");
    throw err;
  }
}
