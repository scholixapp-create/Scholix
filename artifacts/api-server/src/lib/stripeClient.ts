import Stripe from "stripe";
import { config } from "./config";
import { BookingError } from "./scheduling";
import { assertTestModeKey, evaluateStripeConfig, type StripeConfigSnapshot } from "./stripeConnectPolicy";

let cachedClient: Stripe | null = null;
let cachedSecretKey: string | null = null;
let testClientOverride: Stripe | null = null;
let testConfigOverride: Partial<StripeConfigSnapshot> | null = null;

export function setStripeClientForTesting(
  client: Stripe | null,
  configOverride?: Partial<StripeConfigSnapshot> | null,
): void {
  testClientOverride = client;
  testConfigOverride = configOverride ?? null;
  if (!client) {
    cachedClient = null;
    cachedSecretKey = null;
  }
}

export function getStripeConfigStatus(): StripeConfigSnapshot {
  const base = evaluateStripeConfig({
    secretKey: process.env["STRIPE_SECRET_KEY"] ?? config.stripeSecretKey,
    publishableKey: process.env["STRIPE_PUBLISHABLE_KEY"] ?? config.stripePublishableKey,
    webhookSecret: process.env["STRIPE_WEBHOOK_SECRET"] ?? config.stripeWebhookSecret,
    thinWebhookSecret: process.env["STRIPE_THIN_WEBHOOK_SECRET"] ?? config.stripeThinWebhookSecret,
  });
  if (testConfigOverride) {
    return { ...base, ...testConfigOverride };
  }
  if (testClientOverride) {
    return { ...base, configured: true, hasSecretKey: true };
  }
  return base;
}

export function isStripeTestModeConfigured(): boolean {
  return getStripeConfigStatus().configured;
}

export function getStripeClient(): Stripe {
  if (testClientOverride) return testClientOverride;

  const rawKey = process.env["STRIPE_SECRET_KEY"] ?? config.stripeSecretKey;
  let validatedKey: string | null;
  try {
    validatedKey = assertTestModeKey(rawKey, "secret");
  } catch (err) {
    throw new BookingError(err instanceof Error ? err.message : "Invalid Stripe configuration", 503);
  }

  if (!validatedKey) {
    throw new BookingError(
      "Stripe test mode is not configured (STRIPE_SECRET_KEY missing). Add test credentials in environment secrets.",
      503,
    );
  }

  if (cachedClient && cachedSecretKey === validatedKey) {
    return cachedClient;
  }

  cachedClient = new Stripe(validatedKey, {
    maxNetworkRetries: 2,
    appInfo: {
      name: "Scholix",
      version: "0.6.0",
    },
  });
  cachedSecretKey = validatedKey;
  return cachedClient;
}

export function getStripeWebhookSecret(format: "snapshot" | "thin"): string {
  const raw = format === "thin"
    ? (process.env["STRIPE_THIN_WEBHOOK_SECRET"] ?? config.stripeThinWebhookSecret ?? process.env["STRIPE_WEBHOOK_SECRET"] ?? config.stripeWebhookSecret)
    : (process.env["STRIPE_WEBHOOK_SECRET"] ?? config.stripeWebhookSecret);

  const validated = assertTestModeKey(raw, "webhook");
  if (!validated) {
    throw new BookingError("STRIPE_WEBHOOK_SECRET is not configured", 503);
  }
  return validated;
}
