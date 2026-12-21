import { Router, type Response } from "express";
import {
  AcceptBookingBatchBody,
  AcceptBookingBatchParams,
  AcceptBookingBatchResponse,
  CounterProposeBookingBatchBody,
  CounterProposeBookingBatchParams,
  CounterProposeBookingBatchResponse,
  CreateBookingBatchBody,
  CreateBookingBatchResponse,
  DeclineBookingBatchBody,
  DeclineBookingBatchParams,
  DeclineBookingBatchResponse,
  GetBookingBatchParams,
  GetBookingBatchResponse,
  ListBookingBatchesResponse,
} from "@workspace/api-zod";
import { requireAuth, type AuthRequest } from "../lib/authMiddleware";
import { BookingError } from "../lib/scheduling";
import {
  acceptBookingBatch,
  counterProposeBookingBatch,
  createBookingBatch,
  declineBookingBatch,
  getBookingBatch,
  listBookingBatches,
} from "../lib/batchBooking";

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

router.get("/booking-batches/:batchId", requireAuth, async (req, res) => {
  try {
    const params = GetBookingBatchParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: "Invalid batch ID" });
      return;
    }
    const batch = await getBookingBatch((req as AuthRequest).user, params.data.batchId);
    res.json(GetBookingBatchResponse.parse(batch));
  } catch (error) {
    respondToError(error, res);
  }
});

router.post("/booking-batches/:batchId/accept", requireAuth, async (req, res) => {
  try {
    const params = AcceptBookingBatchParams.safeParse(req.params);
    const body = AcceptBookingBatchBody.safeParse(req.body);
    if (!params.success || !body.success) {
      res.status(400).json({ error: "Provide a valid batch ID and expected proposal version" });
      return;
    }
    const batch = await acceptBookingBatch((req as AuthRequest).user, params.data.batchId, body.data);
    res.json(AcceptBookingBatchResponse.parse(batch));
  } catch (error) {
    respondToError(error, res);
  }
});

router.post("/booking-batches/:batchId/decline", requireAuth, async (req, res) => {
  try {
    const params = DeclineBookingBatchParams.safeParse(req.params);
    const body = DeclineBookingBatchBody.safeParse(req.body);
    if (!params.success || !body.success) {
      res.status(400).json({ error: "Provide a valid batch ID and expected proposal version" });
      return;
    }
    const batch = await declineBookingBatch((req as AuthRequest).user, params.data.batchId, body.data);
    res.json(DeclineBookingBatchResponse.parse(batch));
  } catch (error) {
    respondToError(error, res);
  }
});

router.post("/booking-batches/:batchId/counter-proposals", requireAuth, async (req, res) => {
  try {
    const params = CounterProposeBookingBatchParams.safeParse(req.params);
    const body = CounterProposeBookingBatchBody.safeParse(req.body);
    if (!params.success || !body.success) {
      res.status(400).json({ error: "Provide the expected proposal version and a complete revised schedule with at least two lessons" });
      return;
    }
    const batch = await counterProposeBookingBatch((req as AuthRequest).user, params.data.batchId, body.data);
    res.status(201).json(CounterProposeBookingBatchResponse.parse(batch));
  } catch (error) {
    respondToError(error, res);
  }
});

export default router;
