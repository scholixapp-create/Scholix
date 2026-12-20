import { Router, type Response } from "express";
import {
  CreateBookingBatchBody,
  CreateBookingBatchResponse,
  ListBookingBatchesResponse,
} from "@workspace/api-zod";
import { requireAuth, type AuthRequest } from "../lib/authMiddleware";
import { BookingError } from "../lib/scheduling";
import { createBookingBatch, listBookingBatches } from "../lib/batchBooking";

const router = Router();

function respondToError(error: unknown, res: Response) {
  if (error instanceof BookingError) {
    res.status(error.statusCode).json({ error: error.message });
    return;
  }
  throw error;
}

router.get("/booking-batches", requireAuth, async (req, res) => {
  try {
    const batches = await listBookingBatches((req as AuthRequest).user);
    res.json(ListBookingBatchesResponse.parse(batches));
  } catch (error) {
    respondToError(error, res);
  }
});

router.post("/booking-batches", requireAuth, async (req, res) => {
  try {
    const parsed = CreateBookingBatchBody.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Provide a valid student, a unique request key, and at least two complete lesson times" });
      return;
    }
    const batch = await createBookingBatch((req as AuthRequest).user, parsed.data);
    res.status(201).json(CreateBookingBatchResponse.parse(batch));
  } catch (error) {
    respondToError(error, res);
  }
});

export default router;
