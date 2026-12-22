import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import type Stripe from "stripe";
import {
  assertTestModeKey,
  AUTH_EXPIRY_SAFETY_MARGIN_MS,
  buildStripeV2AccountLinkParams,
  buildStripeV2RecipientAccountParams,
  canTransferToTutor,
  computeAuthorizationDeadline,
  computeSafeProposalExpiry,
  deriveConnectAccountStatus,
  evaluateStripeConfig,
  isInsufficientFundsStripeError,
  planCounterProposalAuthorization,
} from "./stripeConnectPolicy";
import { setStripeClientForTesting } from "./stripeClient";
import {
  authorizeStripeBatchPayment,
  captureStripeBatchPayment,
  createStripeBatchRefund,
} from "./stripeConnectService";

test("Phase 6 config: enforces test keys only, blocks live keys, fails safely when missing", () => {
  const missing = evaluateStripeConfig({});
  assert.equal(missing.configured, false);
  assert.equal(missing.mode, "test");
  assert.equal(missing.liveKeyBlocked, false);

  const liveSecret = evaluateStripeConfig({ secretKey: "sk_live_1234567890" });
  assert.equal(liveSecret.configured, false);
  assert.equal(liveSecret.liveKeyBlocked, true);
  assert.match(liveSecret.configError ?? "", /live stripe/i);

  const livePub = evaluateStripeConfig({ secretKey: "sk_test_123", publishableKey: "pk_live_123" });
  assert.equal(livePub.configured, false);
  assert.equal(livePub.liveKeyBlocked, true);

  assert.throws(() => assertTestModeKey("sk_live_abc", "secret"), /live stripe/i);
  assert.throws(() => assertTestModeKey("rk_live_abc", "secret"), /live stripe/i);

  const valid = evaluateStripeConfig({
    secretKey: "sk_test_51abc",
    publishableKey: "pk_test_51abc",
    webhookSecret: "whsec_test_123",
  });
  assert.equal(valid.configured, true);
  assert.equal(valid.mode, "test");
  assert.equal(valid.publishableKey, "pk_test_51abc");
  assert.equal(valid.hasWebhookSecret, true);
});

test("Phase 6 Connect V2 AU recipient account: individual & company, stripe_transfers only, Stripe-managed losses", () => {
  const individual = buildStripeV2RecipientAccountParams({
    tutorId: 42,
    email: "tutor@example.test",
    displayName: "Alex Tutor",
    country: "AU",
    entityType: "individual",
  });
  assert.equal(individual.identity?.country, "au");
  assert.equal(individual.identity?.entity_type, "individual");
  assert.equal(individual.dashboard, "express");
  assert.equal(individual.defaults?.currency, "aud");
  assert.equal(individual.defaults?.responsibilities?.fees_collector, "application");
  assert.equal(individual.defaults?.responsibilities?.losses_collector, "stripe");
  assert.equal(
    individual.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.requested,
    true,
  );
  // Must NOT request merchant or card payment capabilities for tutors
  assert.equal((individual.configuration as Record<string, unknown>)?.merchant, undefined);

  const company = buildStripeV2RecipientAccountParams({
    tutorId: 43,
    email: "company@example.test",
    displayName: "Scholix Tuition Pty Ltd",
    country: "AU",
    entityType: "company",
  });
  assert.equal(company.identity?.entity_type, "company");

  assert.throws(
    () => buildStripeV2RecipientAccountParams({ tutorId: 44, email: "us@example.test", displayName: "US Tutor", country: "US" }),
    /Australian Stripe Connect V2/i,
  );
});

test("Phase 6 Connect V2 Account Links: supports onboarding, update, and Express dashboard flows", () => {
  const onboarding = buildStripeV2AccountLinkParams({
    accountId: "acct_test_1",
    flow: "onboarding",
    returnUrl: "https://scholix.example/tutor/earnings?stripe_connect=return",
    refreshUrl: "https://scholix.example/tutor/earnings?stripe_connect=refresh",
  });
  assert.equal(onboarding.use_case.type, "account_onboarding");
  assert.equal(onboarding.use_case.account_onboarding?.collection_options?.fields, "eventually_due");

  const update = buildStripeV2AccountLinkParams({
    accountId: "acct_test_1",
    flow: "update",
    returnUrl: "https://scholix.example/tutor/earnings?stripe_connect=return",
    refreshUrl: "https://scholix.example/tutor/earnings?stripe_connect=refresh",
  });
  assert.equal(update.use_case.type, "account_update");

  const dashboard = buildStripeV2AccountLinkParams({
    accountId: "acct_test_1",
    flow: "dashboard",
    returnUrl: "https://scholix.example/tutor/earnings?stripe_connect=return",
    refreshUrl: "https://scholix.example/tutor/earnings?stripe_connect=refresh",
  });
  assert.equal(dashboard.use_case.type, "account_dashboard");
});

test("Phase 6 Connect capability gating: blocks transfers until stripe_transfers is active", () => {
  assert.equal(canTransferToTutor({ stripeAccountId: null, stripeTransfersCapabilityStatus: "inactive" }).allowed, false);
  assert.equal(canTransferToTutor({ stripeAccountId: "acct_1", stripeTransfersCapabilityStatus: "pending" }).allowed, false);
  assert.equal(canTransferToTutor({ stripeAccountId: "acct_1", stripeTransfersCapabilityStatus: "restricted" }).allowed, false);
  assert.equal(canTransferToTutor({ stripeAccountId: "acct_1", stripeTransfersCapabilityStatus: "active" }).allowed, true);

  const restricted = deriveConnectAccountStatus({
    configuration: {
      recipient: {
        capabilities: {
          stripe_balance: {
            stripe_transfers: {
              status: "restricted",
              status_details: [{ code: "requirements_past_due" }],
            },
          },
        },
      },
    },
    requirements: {
      entries: [
        { description: "Identity document verification", minimum_deadline: { status: "past_due" } },
      ],
    },
  });
  assert.equal(restricted.onboardingStatus, "restricted");
  assert.equal(restricted.transfersCapabilityStatus, "restricted");
  assert.equal(restricted.canReceiveTransfers, false);
  assert.deepEqual(restricted.requirementsSummary.pastDue, ["Identity document verification"]);

  const active = deriveConnectAccountStatus({
    configuration: {
      recipient: {
        capabilities: {
          stripe_balance: {
            stripe_transfers: { status: "active" },
          },
        },
      },
    },
    requirements: { entries: [] },
  });
  assert.equal(active.onboardingStatus, "complete");
  assert.equal(active.transfersCapabilityStatus, "active");
  assert.equal(active.canReceiveTransfers, true);
});

test("Phase 6 authorization expiry: expires proposals before card auth deadline with safety margin and never holds months", () => {
  const now = new Date("2026-07-01T00:00:00.000Z");
  const stripeCaptureBeforeUnix = Math.floor(new Date("2026-07-05T00:00:00.000Z").getTime() / 1000);
  const authDeadline = computeAuthorizationDeadline(stripeCaptureBeforeUnix, now);
  assert.equal(authDeadline.toISOString(), "2026-07-05T00:00:00.000Z");

  // Requested expiry 60 days later must be clamped before card auth deadline minus safety margin
  const farFuture = new Date("2026-09-01T00:00:00.000Z");
  const safeExpiry = computeSafeProposalExpiry({
    requestedProposalExpiresAt: farFuture,
    authorizationExpiresAt: authDeadline,
    now,
  });
  assert.equal(safeExpiry.getTime(), authDeadline.getTime() - AUTH_EXPIRY_SAFETY_MARGIN_MS);
});

test("Phase 6 counter-proposal authorization planning: no duplicate holds on increase, reuses on decrease, releases on 100% credit", () => {
  assert.deepEqual(
    planCounterProposalAuthorization({ currentAuthorizedCents: 20000, hasActiveAuthorization: true, nextCardPayableCents: 0 }),
    { action: "release_existing" },
  );
  assert.deepEqual(
    planCounterProposalAuthorization({ currentAuthorizedCents: 20000, hasActiveAuthorization: true, nextCardPayableCents: 15000 }),
    { action: "reuse_existing", authorizedCents: 20000, finalExpectedCents: 15000 },
  );
  assert.deepEqual(
    planCounterProposalAuthorization({ currentAuthorizedCents: 20000, hasActiveAuthorization: true, nextCardPayableCents: 26000 }),
    { action: "replace_with_higher", cancelPrevious: true, newAmountCents: 26000 },
  );
});

test("Phase 6 PaymentIntent lifecycle with mocked Stripe client: separate charges & transfers, credit-funded skip, partial capture, refund", async () => {
  const createdIntents: Array<Record<string, unknown>> = [];
  const cancelledIntents: string[] = [];
  const capturedCalls: Array<{ id: string; params: Record<string, unknown> }> = [];
  const refundCalls: Array<Record<string, unknown>> = [];

  const mockStripe = {
    paymentIntents: {
      create: async (params: Record<string, unknown>) => {
        createdIntents.push(params);
        return {
          id: `pi_test_${createdIntents.length}`,
          client_secret: `pi_test_${createdIntents.length}_secret_abc`,
          status: "requires_capture",
          amount: params.amount,
        };
      },
      cancel: async (id: string) => {
        cancelledIntents.push(id);
        return { id, status: "canceled" };
      },
      capture: async (id: string, params: Record<string, unknown>) => {
        capturedCalls.push({ id, params });
        if (id === "pi_test_fail_capture") {
          return { id, status: "requires_capture", amount_received: 0 };
        }
        return {
          id,
          status: "succeeded",
          amount_received: params.amount_to_capture,
          latest_charge: {
            id: "ch_test_1",
            balance_transaction: { id: "txn_test_1", fee: 485 },
          },
        };
      },
    },
    refunds: {
      create: async (params: Record<string, unknown>) => {
        refundCalls.push(params);
        return { id: "re_test_1", status: "succeeded", amount: params.amount };
      },
    },
  } as unknown as Stripe;

  setStripeClientForTesting(mockStripe, { configured: true, mode: "test", publishableKey: "pk_test_mock" });
  try {
    // 1. Fully credit-funded batch MUST NOT create a PaymentIntent
    const creditOnly = await authorizeStripeBatchPayment({
      batchId: 101,
      parentUserId: 1,
      proposalVersion: 1,
      cardPayableCents: 0,
      creditAppliedCents: 24000,
      idempotencyKey: "credit-only-1",
    });
    assert.equal(creditOnly.stripePaymentIntentId, null);
    assert.equal(createdIntents.length, 0);

    // 2. Partially credit-funded batch authorizes ONLY remaining card amount with manual capture & no destination/app fee
    const partial = await authorizeStripeBatchPayment({
      batchId: 102,
      parentUserId: 1,
      proposalVersion: 1,
      cardPayableCents: 18000,
      creditAppliedCents: 6000,
      idempotencyKey: "partial-1",
    });
    assert.equal(partial.stripePaymentIntentId, "pi_test_1");
    assert.equal(createdIntents[0]?.amount, 18000);
    assert.equal(createdIntents[0]?.capture_method, "manual");
    assert.equal(createdIntents[0]?.application_fee_amount, undefined);
    assert.equal(createdIntents[0]?.transfer_data, undefined);

    // 3. Counter-proposal decrease reuses existing PI without creating a duplicate hold
    const decreased = await authorizeStripeBatchPayment({
      batchId: 102,
      parentUserId: 1,
      proposalVersion: 2,
      cardPayableCents: 15000,
      creditAppliedCents: 6000,
      idempotencyKey: "counter-dec",
      existingPayment: {
        id: 1,
        status: "authorized",
        authorizedAmountCents: 18000,
        stripePaymentIntentId: "pi_test_1",
        stripeClientSecret: "pi_test_1_secret_abc",
        authorizationExpiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    assert.equal(decreased.stripePaymentIntentId, "pi_test_1");
    assert.equal(createdIntents.length, 1);

    // 4. Counter-proposal increase cancels old PI and creates new higher PI (no duplicate holds)
    const increased = await authorizeStripeBatchPayment({
      batchId: 102,
      parentUserId: 1,
      proposalVersion: 3,
      cardPayableCents: 22000,
      creditAppliedCents: 6000,
      idempotencyKey: "counter-inc",
      existingPayment: {
        id: 1,
        status: "authorized",
        authorizedAmountCents: 18000,
        stripePaymentIntentId: "pi_test_1",
        stripeClientSecret: "pi_test_1_secret_abc",
        authorizationExpiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    assert.deepEqual(cancelledIntents, ["pi_test_1"]);
    assert.equal(increased.stripePaymentIntentId, "pi_test_2");
    assert.equal(createdIntents[1]?.amount, 22000);

    // 5. Capture captures only final agreed amount and records charge ID + actual Stripe processing fee
    const cap = await captureStripeBatchPayment({
      batchId: 102,
      stripePaymentIntentId: "pi_test_2",
      finalCardPayableCents: 20000,
      proposalVersion: 3,
      idempotencyKey: "accept-v3",
    });
    assert.equal(cap.capturedAmountCents, 20000);
    assert.equal(cap.stripeChargeId, "ch_test_1");
    assert.equal(cap.processingFeeCents, 485);

    // 6. Unconfirmed capture throws so batch remains unconfirmed for safe retry
    await assert.rejects(
      () => captureStripeBatchPayment({
        batchId: 102,
        stripePaymentIntentId: "pi_test_fail_capture",
        finalCardPayableCents: 20000,
        proposalVersion: 3,
        idempotencyKey: "accept-fail",
      }),
      /capture did not confirm/i,
    );

    // 7. Partial refund for a single cancelled lesson never refunds the whole batch
    const refund = await createStripeBatchRefund({
      batchId: 102,
      stripePaymentIntentId: "pi_test_2",
      amountCents: 5000,
      sessionId: 901,
      reason: "Tutor cancelled lesson #1",
      idempotencyKey: "session-901-refund",
    });
    assert.equal(refund.stripeRefundId, "re_test_1");
    assert.equal(refund.status, "succeeded");
    assert.equal(refundCalls[0]?.amount, 5000);
    assert.equal(refundCalls[0]?.payment_intent, "pi_test_2");
  } finally {
    setStripeClientForTesting(null);
  }
});

test("Phase 6 error classification: detects Stripe insufficient funds errors for transfers and reversals", () => {
  assert.equal(isInsufficientFundsStripeError({ code: "balance_insufficient", message: "Insufficient funds" }), true);
  assert.equal(isInsufficientFundsStripeError({ message: "Your balance is insufficient to complete this reversal" }), true);
  assert.equal(isInsufficientFundsStripeError({ code: "card_declined", message: "Your card was declined." }), false);
});

test("Phase 6 architecture invariants: raw webhook ordering, V2 thin events, no secret leakage, single-session preserved", () => {
  const appSrc = readFileSync(path.resolve(process.cwd(), "src/app.ts"), "utf8");
  const webhookMountIdx = appSrc.indexOf("stripeWebhooksRouter");
  const jsonMiddlewareIdx = appSrc.indexOf("express.json()");
  assert.ok(webhookMountIdx > 0 && jsonMiddlewareIdx > webhookMountIdx, "stripeWebhooksRouter must be mounted BEFORE express.json()");

  const webhookServiceSrc = readFileSync(path.resolve(process.cwd(), "src/lib/stripeWebhookService.ts"), "utf8");
  assert.match(webhookServiceSrc, /stripe\.parseEventNotification/);
  assert.match(webhookServiceSrc, /stripe\.v2\.core\.events\.retrieve/);
  assert.match(webhookServiceSrc, /syncTutorStripeAccount/);
  assert.match(webhookServiceSrc, /onConflictDoNothing/);

  const stripeRouteSrc = readFileSync(path.resolve(process.cwd(), "src/routes/stripe.ts"), "utf8");
  assert.doesNotMatch(stripeRouteSrc, /stripeSecretKey|STRIPE_SECRET_KEY/);

  const singleSessionPayments = readFileSync(path.resolve(process.cwd(), "src/routes/payments.ts"), "utf8");
  assert.match(singleSessionPayments, /\/payments\/simulate/);
});
