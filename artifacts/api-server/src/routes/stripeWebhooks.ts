import express, { Router, type IRouter } from "express";
import { BookingError } from "../lib/scheduling";
import { processStripeSnapshotWebhook, processStripeV2ThinWebhook } from "../lib/stripeWebhookService";

const stripeWebhooksRouter: IRouter = Router();

stripeWebhooksRouter.post(
  "/webhooks/stripe",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const signature = req.headers["stripe-signature"];
    if (!signature) {
      res.status(400).json({ error: "Missing stripe-signature header" });
      return;
    }
    const sig = Array.isArray(signature) ? signature[0]! : signature;
    try {
      const result = await processStripeSnapshotWebhook(req.body as Buffer, sig);
      res.status(200).json(result);
    } catch (err) {
      if (err instanceof BookingError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: "Stripe webhook processing failed" });
    }
  },
);

stripeWebhooksRouter.post(
  "/webhooks/stripe-v2",
  express.raw({ type: "application/json" }),
  async (req, res) => {
    const signature = req.headers["stripe-signature"];
    if (!signature) {
      res.status(400).json({ error: "Missing stripe-signature header" });
      return;
    }
    const sig = Array.isArray(signature) ? signature[0]! : signature;
    try {
      const result = await processStripeV2ThinWebhook(req.body as Buffer, sig);
      res.status(200).json(result);
    } catch (err) {
      if (err instanceof BookingError) {
        res.status(err.statusCode).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: "Stripe V2 thin webhook processing failed" });
    }
  },
);

export default stripeWebhooksRouter;
