import { logger } from "./logger";

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    logger.error(`Required environment variable missing: ${key}`);
    process.exit(1);
  }
  return value;
}

function optionalEnv(key: string, fallback = ""): string {
  const value = process.env[key];
  if (!value && fallback === "") {
    logger.warn(`Optional environment variable not set: ${key}`);
  }
  return value ?? fallback;
}

export const config = {
  port: Number(process.env["PORT"] ?? 8080),
  databaseUrl: requireEnv("DATABASE_URL"),
  resendApiKey: process.env["RESEND_API_KEY"] ?? null,
  frontendUrl: optionalEnv("FRONTEND_URL", "http://localhost:3000"),
  sessionSecret: optionalEnv("SESSION_SECRET", ""),
  stripeSecretKey: process.env["STRIPE_SECRET_KEY"] ?? null,
  stripePublishableKey: process.env["STRIPE_PUBLISHABLE_KEY"] ?? null,
  stripeWebhookSecret: process.env["STRIPE_WEBHOOK_SECRET"] ?? null,
  stripeThinWebhookSecret: process.env["STRIPE_THIN_WEBHOOK_SECRET"] ?? null,
  nodeEnv: process.env["NODE_ENV"] ?? "development",
  isProduction: process.env["NODE_ENV"] === "production",
} as const;

if (!config.resendApiKey) {
  if (config.isProduction) {
    logger.error("RESEND_API_KEY not set — production email delivery is unavailable; authentication codes will not be exposed");
  } else {
    logger.warn("RESEND_API_KEY not set — email delivery is unavailable outside explicit development/test mode");
  }
}
