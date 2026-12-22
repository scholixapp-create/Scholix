import type Stripe from "stripe";

export const STRIPE_TEST_MODE_ONLY = true as const;
export const DEFAULT_AUTH_HOLD_DAYS = 7;
export const AUTH_EXPIRY_SAFETY_MARGIN_MS = 12 * 60 * 60 * 1000; // 12 hours before card auth expires
export const MAX_PROPOSAL_HOLD_MS = (DEFAULT_AUTH_HOLD_DAYS * 24 - 12) * 60 * 60 * 1000;

export const STRIPE_LIABILITY_ARRANGEMENT = "fees:application,losses:stripe" as const;

export type StripeKeyKind = "secret" | "publishable" | "webhook";

export type StripeConfigSnapshot = {
  configured: boolean;
  mode: "test";
  publishableKey: string | null;
  hasSecretKey: boolean;
  hasWebhookSecret: boolean;
  hasThinWebhookSecret: boolean;
  liveKeyBlocked: boolean;
  configError: string | null;
};

export function assertTestModeKey(key: string | null | undefined, kind: StripeKeyKind): string | null {
  if (!key || !key.trim()) return null;
  const trimmed = key.trim();
  if (kind === "secret") {
    if (trimmed.startsWith("sk_live_") || trimmed.startsWith("rk_live_")) {
      throw new Error("Live Stripe secret keys are forbidden in Phase 6 test-mode integration. Provide a test key (sk_test_...).");
    }
    if (!trimmed.startsWith("sk_test_") && !trimmed.startsWith("rk_test_")) {
      throw new Error("Invalid STRIPE_SECRET_KEY format. Expected a Stripe test secret key (sk_test_...).");
    }
    return trimmed;
  }
  if (kind === "publishable") {
    if (trimmed.startsWith("pk_live_")) {
      throw new Error("Live Stripe publishable keys are forbidden in Phase 6 test-mode integration. Provide a test key (pk_test_...).");
    }
    if (!trimmed.startsWith("pk_test_")) {
      throw new Error("Invalid STRIPE_PUBLISHABLE_KEY format. Expected a Stripe test publishable key (pk_test_...).");
    }
    return trimmed;
  }
  if (kind === "webhook") {
    if (!trimmed.startsWith("whsec_")) {
      throw new Error("Invalid STRIPE_WEBHOOK_SECRET format. Expected a Stripe webhook signing secret (whsec_...).");
    }
    return trimmed;
  }
  return trimmed;
}

export function evaluateStripeConfig(env: {
  secretKey?: string | null;
  publishableKey?: string | null;
  webhookSecret?: string | null;
  thinWebhookSecret?: string | null;
}): StripeConfigSnapshot {
  try {
    const secret = assertTestModeKey(env.secretKey, "secret");
    const publishable = assertTestModeKey(env.publishableKey, "publishable");
    const webhook = assertTestModeKey(env.webhookSecret, "webhook");
    const thinWebhook = assertTestModeKey(env.thinWebhookSecret, "webhook");
    return {
      configured: Boolean(secret),
      mode: "test",
      publishableKey: publishable,
      hasSecretKey: Boolean(secret),
      hasWebhookSecret: Boolean(webhook),
      hasThinWebhookSecret: Boolean(thinWebhook ?? webhook),
      liveKeyBlocked: false,
      configError: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Invalid Stripe test configuration";
    return {
      configured: false,
      mode: "test",
      publishableKey: null,
      hasSecretKey: false,
      hasWebhookSecret: false,
      hasThinWebhookSecret: false,
      liveKeyBlocked: message.toLowerCase().includes("live stripe"),
      configError: message,
    };
  }
}

export type TutorStripeEntityType = "individual" | "company";

/**
 * Builds the Stripe Connect V2 recipient account payload for an Australian tutor.
 *
 * Liability & fee arrangement:
 * - `fees_collector: "application"`: platform-controlled fee collection; for separate
 *   charges and transfers Stripe bills Scholix's platform account for processing fees.
 * - `losses_collector: "stripe"`: Stripe-managed negative-balance liability on the
 *   connected account where supported, while Scholix remains liable for disputes/negative
 *   balances on its own platform account.
 * - Only `configuration.recipient.capabilities.stripe_balance.stripe_transfers` is
 *   requested — no merchant or card_payments capabilities are requested for tutors.
 */
export function buildStripeV2RecipientAccountParams(input: {
  tutorId: number;
  email: string;
  displayName: string;
  country?: string;
  entityType?: TutorStripeEntityType;
  businessUrl?: string;
}): Stripe.V2.Core.AccountCreateParams {
  const country = (input.country ?? "AU").trim().toLowerCase();
  if (country !== "au") {
    throw new Error(`Unsupported tutor country "${input.country}". Australian Stripe Connect V2 accounts require country AU.`);
  }
  const entityType: TutorStripeEntityType = input.entityType === "company" ? "company" : "individual";

  return {
    contact_email: input.email.trim(),
    display_name: input.displayName.trim() || `Scholix Tutor #${input.tutorId}`,
    dashboard: "express",
    defaults: {
      currency: "aud",
      responsibilities: {
        fees_collector: "application",
        losses_collector: "stripe",
      },
      ...(input.businessUrl ? { profile: { business_url: input.businessUrl } } : {}),
    },
    identity: {
      country: "au",
      entity_type: entityType,
    },
    configuration: {
      recipient: {
        capabilities: {
          stripe_balance: {
            stripe_transfers: {
              requested: true,
            },
          },
        },
      },
    },
    include: ["configuration.recipient", "identity", "requirements"],
    metadata: {
      scholix_tutor_id: String(input.tutorId),
      scholix_architecture: "connect_v2_recipient_separate_charges_and_transfers",
    },
  };
}

export type AccountLinkFlow = "onboarding" | "update" | "dashboard";

export function buildStripeV2AccountLinkParams(input: {
  accountId: string;
  flow: AccountLinkFlow;
  returnUrl: string;
  refreshUrl: string;
}): Stripe.V2.Core.AccountLinkCreateParams {
  if (input.flow === "dashboard") {
    return {
      account: input.accountId,
      use_case: {
        type: "account_dashboard",
        account_dashboard: {
          refresh_url: input.refreshUrl,
        },
      },
    };
  }
  if (input.flow === "update") {
    return {
      account: input.accountId,
      use_case: {
        type: "account_update",
        account_update: {
          collection_options: { fields: "eventually_due" },
          refresh_url: input.refreshUrl,
          return_url: input.returnUrl,
        },
      },
    };
  }
  return {
    account: input.accountId,
    use_case: {
      type: "account_onboarding",
      account_onboarding: {
        collection_options: { fields: "eventually_due" },
        refresh_url: input.refreshUrl,
        return_url: input.returnUrl,
      },
    },
  };
}

export type DerivedConnectAccountStatus = {
  onboardingStatus: "not_connected" | "pending" | "restricted" | "complete";
  transfersCapabilityStatus: "inactive" | "pending" | "active" | "restricted";
  canReceiveTransfers: boolean;
  requirementsSummary: {
    currentlyDue: string[];
    eventuallyDue: string[];
    pastDue: string[];
    disabledReason: string | null;
    lastSyncedAt: string;
  };
};

export function deriveConnectAccountStatus(
  v2Account: {
    configuration?: {
      recipient?: {
        capabilities?: {
          stripe_balance?: {
            stripe_transfers?: {
              status?: string;
              status_details?: Array<{ code?: string; resolution?: string }>;
            };
          };
        };
      };
    };
    requirements?: {
      summary?: {
        minimum_deadline?: {
          status?: string;
        };
      };
      entries?: Array<{
        description?: string;
        impacted_capabilities?: string[];
        minimum_deadline?: { status?: string };
      }>;
    };
  },
  now = new Date(),
): DerivedConnectAccountStatus {
  const rawCap = v2Account.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers;
  const rawStatus = rawCap?.status ?? "inactive";

  let transfersCapabilityStatus: DerivedConnectAccountStatus["transfersCapabilityStatus"] = "inactive";
  if (rawStatus === "active") transfersCapabilityStatus = "active";
  else if (rawStatus === "pending") transfersCapabilityStatus = "pending";
  else if (rawStatus === "restricted" || rawStatus === "unrequested") transfersCapabilityStatus = "restricted";
  else transfersCapabilityStatus = "inactive";

  const entries = v2Account.requirements?.entries ?? [];
  const currentlyDue: string[] = [];
  const eventuallyDue: string[] = [];
  const pastDue: string[] = [];

  for (const entry of entries) {
    const desc = entry.description?.trim() || "Verification requirement";
    const deadlineStatus = entry.minimum_deadline?.status;
    if (deadlineStatus === "past_due") pastDue.push(desc);
    else if (deadlineStatus === "currently_due") currentlyDue.push(desc);
    else eventuallyDue.push(desc);
  }

  const disabledDetail = rawCap?.status_details?.find((d) => d.code && d.code !== "determining_status");
  const disabledReason = disabledDetail?.code ?? null;

  let onboardingStatus: DerivedConnectAccountStatus["onboardingStatus"] = "pending";
  if (transfersCapabilityStatus === "active" && pastDue.length === 0 && currentlyDue.length === 0) {
    onboardingStatus = "complete";
  } else if (
    transfersCapabilityStatus === "restricted"
    || pastDue.length > 0
    || Boolean(disabledReason && disabledReason.startsWith("rejected"))
  ) {
    onboardingStatus = "restricted";
  } else {
    onboardingStatus = "pending";
  }

  return {
    onboardingStatus,
    transfersCapabilityStatus,
    canReceiveTransfers: transfersCapabilityStatus === "active",
    requirementsSummary: {
      currentlyDue,
      eventuallyDue,
      pastDue,
      disabledReason,
      lastSyncedAt: now.toISOString(),
    },
  };
}

export function canTransferToTutor(tutor: {
  stripeAccountId: string | null;
  stripeTransfersCapabilityStatus: string;
}): { allowed: boolean; reason?: string } {
  if (!tutor.stripeAccountId) {
    return { allowed: false, reason: "Tutor has not connected a Stripe Connect account yet" };
  }
  if (tutor.stripeTransfersCapabilityStatus !== "active") {
    return {
      allowed: false,
      reason: `Tutor's stripe_transfers capability is "${tutor.stripeTransfersCapabilityStatus}" (must be "active" before transferring funds)`,
    };
  }
  return { allowed: true };
}

/**
 * Records Stripe's actual authorization deadline (from `payment_method_options` / charge `capture_before`)
 * or defaults to 7 days from authorization if Stripe does not expose an earlier timestamp.
 */
export function computeAuthorizationDeadline(
  stripeCaptureBeforeUnixSeconds?: number | null,
  authorizedAt = new Date(),
): Date {
  if (typeof stripeCaptureBeforeUnixSeconds === "number" && Number.isFinite(stripeCaptureBeforeUnixSeconds) && stripeCaptureBeforeUnixSeconds > 0) {
    return new Date(stripeCaptureBeforeUnixSeconds * 1000);
  }
  return new Date(authorizedAt.getTime() + DEFAULT_AUTH_HOLD_DAYS * 24 * 60 * 60 * 1000);
}

/**
 * Ensures pending proposals ALWAYS expire before the card authorization deadline
 * with a safety margin, and never hold an authorization until a lesson scheduled months later.
 */
export function computeSafeProposalExpiry(params: {
  requestedProposalExpiresAt: Date;
  authorizationExpiresAt?: Date | null;
  now?: Date;
}): Date {
  const now = params.now ?? new Date();
  const maxByPolicy = new Date(now.getTime() + MAX_PROPOSAL_HOLD_MS);
  let effective = params.requestedProposalExpiresAt.getTime() < maxByPolicy.getTime()
    ? params.requestedProposalExpiresAt
    : maxByPolicy;

  if (params.authorizationExpiresAt) {
    const safeBeforeAuthExpiry = new Date(params.authorizationExpiresAt.getTime() - AUTH_EXPIRY_SAFETY_MARGIN_MS);
    if (safeBeforeAuthExpiry.getTime() < effective.getTime()) {
      effective = safeBeforeAuthExpiry;
    }
  }
  return effective;
}

export type CounterProposalAuthPlan =
  | { action: "no_payment_needed" }
  | { action: "release_existing" }
  | { action: "create_new"; amountCents: number }
  | { action: "reuse_existing"; authorizedCents: number; finalExpectedCents: number }
  | { action: "replace_with_higher"; cancelPrevious: boolean; newAmountCents: number };

export function planCounterProposalAuthorization(params: {
  currentAuthorizedCents: number;
  hasActiveAuthorization: boolean;
  nextCardPayableCents: number;
}): CounterProposalAuthPlan {
  if (params.nextCardPayableCents <= 0) {
    return params.hasActiveAuthorization ? { action: "release_existing" } : { action: "no_payment_needed" };
  }
  if (!params.hasActiveAuthorization || params.currentAuthorizedCents <= 0) {
    return { action: "create_new", amountCents: params.nextCardPayableCents };
  }
  if (params.nextCardPayableCents <= params.currentAuthorizedCents) {
    return {
      action: "reuse_existing",
      authorizedCents: params.currentAuthorizedCents,
      finalExpectedCents: params.nextCardPayableCents,
    };
  }
  return {
    action: "replace_with_higher",
    cancelPrevious: true,
    newAmountCents: params.nextCardPayableCents,
  };
}

export function isInsufficientFundsStripeError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { code?: string; message?: string; raw?: { code?: string; message?: string } };
  const code = (e.code ?? e.raw?.code ?? "").toLowerCase();
  const msg = (e.message ?? e.raw?.message ?? "").toLowerCase();
  return (
    code === "balance_insufficient"
    || code === "insufficient_funds"
    || msg.includes("insufficient funds")
    || msg.includes("balance is insufficient")
  );
}
