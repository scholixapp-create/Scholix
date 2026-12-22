import { Router, type IRouter } from "express";
import { requireAuth, type AuthRequest } from "../lib/authMiddleware";
import { BookingError } from "../lib/scheduling";
import { getStripeConfigStatus } from "../lib/stripeClient";
import {
  authorizeExistingNegotiatingBatch,
  createOrGetTutorStripeAccount,
  createTutorStripeAccountLink,
  getTutorStripeConnectStatus,
  syncTutorStripeStatusForActor,
} from "../lib/stripeConnectService";

const router: IRouter = Router();

router.get("/stripe/config", (_req, res) => {
  const cfg = getStripeConfigStatus();
  res.json({
    configured: cfg.configured,
    mode: cfg.mode,
    publishableKey: cfg.publishableKey,
    liveKeyBlocked: cfg.liveKeyBlocked,
    configError: cfg.configError,
  });
});

router.get("/tutor/stripe-connect", requireAuth, async (req, res) => {
  try {
    const status = await getTutorStripeConnectStatus((req as AuthRequest).user);
    res.json(status);
  } catch (err) {
    if (err instanceof BookingError) { res.status(err.statusCode).json({ error: err.message }); return; }
    throw err;
  }
});

router.post("/tutor/stripe-connect/account", requireAuth, async (req, res) => {
  try {
    const { entityType, country } = req.body ?? {};
    const status = await createOrGetTutorStripeAccount((req as AuthRequest).user, {
      entityType: entityType === "company" ? "company" : "individual",
      country: typeof country === "string" && country.trim() ? country : "AU",
    });
    res.status(201).json(status);
  } catch (err) {
    if (err instanceof BookingError) { res.status(err.statusCode).json({ error: err.message }); return; }
    throw err;
  }
});

router.post("/tutor/stripe-connect/account-link", requireAuth, async (req, res) => {
  try {
    const { flow } = req.body ?? {};
    const normalizedFlow = flow === "update" || flow === "dashboard" ? flow : "onboarding";
    const originHeader = req.headers.origin;
    const baseUrl = typeof originHeader === "string" && /^https?:\/\//i.test(originHeader)
      ? originHeader
      : undefined;
    const link = await createTutorStripeAccountLink((req as AuthRequest).user, {
      flow: normalizedFlow,
      baseUrl,
    });
    res.status(201).json(link);
  } catch (err) {
    if (err instanceof BookingError) { res.status(err.statusCode).json({ error: err.message }); return; }
    throw err;
  }
});

router.post("/tutor/stripe-connect/sync", requireAuth, async (req, res) => {
  try {
    const status = await syncTutorStripeStatusForActor((req as AuthRequest).user);
    res.json(status);
  } catch (err) {
    if (err instanceof BookingError) { res.status(err.statusCode).json({ error: err.message }); return; }
    throw err;
  }
});

router.post("/booking-batches/:batchId/payment-intent/authorize", requireAuth, async (req, res) => {
  try {
    const batchId = Number(req.params.batchId);
    const idempotencyKey = typeof req.body?.idempotencyKey === "string" && req.body.idempotencyKey.trim().length >= 8
      ? req.body.idempotencyKey.trim()
      : `auth-${batchId}-${Date.now()}`;
    if (!Number.isSafeInteger(batchId) || batchId <= 0) {
      res.status(400).json({ error: "Invalid batchId" });
      return;
    }
    const result = await authorizeExistingNegotiatingBatch((req as unknown as AuthRequest).user, batchId, idempotencyKey);
    res.json(result);
  } catch (err) {
    if (err instanceof BookingError) { res.status(err.statusCode).json({ error: err.message }); return; }
    throw err;
  }
});

export default router;
