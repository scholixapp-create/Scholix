import { Router, type Response } from "express";
import {
  AcceptBookingBatchBody,
  AcceptBookingBatchParams,
  AcceptBookingBatchResponse,
  CancelBatchLessonBody,
  CancelBatchLessonParams,
  CancelBatchLessonResponse,
  CounterProposeBookingBatchBody,
  CounterProposeBookingBatchParams,
  CounterProposeBookingBatchResponse,
  CreateBatchLessonRescheduleBody,
  CreateBatchLessonRescheduleParams,
  CreateBatchLessonRescheduleResponse,
  CreateBookingBatchBody,
  CreateBookingBatchResponse,
  DeclineBookingBatchBody,
  DeclineBookingBatchParams,
  DeclineBookingBatchResponse,
  DisputeBatchLessonNoShowBody,
  DisputeBatchLessonNoShowParams,
  DisputeBatchLessonNoShowResponse,
  GetBookingBatchParams,
  GetBookingBatchResponse,
  GetParentCreditsResponse,
  ListBookingBatchesResponse,
  ListBookingBatchLessonsParams,
  ListBookingBatchLessonsResponse,
  RecordBatchLessonNoShowBody,
  RecordBatchLessonNoShowParams,
  RecordBatchLessonNoShowResponse,
  RespondBatchLessonRescheduleBody,
  RespondBatchLessonRescheduleParams,
  RespondBatchLessonRescheduleResponse,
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
import { getParentCreditsSummary } from "../lib/batchCredits";
import { getTutorEarningsLedger } from "../lib/batchPhase5Service";
import {
  cancelConfirmedBatchLesson,
  createBatchLessonReschedule,
  disputeBatchLessonNoShow,
  listConfirmedBatchLessons,
  recordBatchLessonNoShow,
  respondBatchLessonReschedule,
} from "../lib/batchPostConfirmation";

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

router.get("/parent/credits", requireAuth, async (req, res) => {
  try {
    const summary = await getParentCreditsSummary((req as AuthRequest).user);
    res.json(GetParentCreditsResponse.parse(summary));
  } catch (error) {
    respondToError(error, res);
  }
});

router.get("/tutor/earnings-ledger", requireAuth, async (req, res) => {
  try {
    const ledger = await getTutorEarningsLedger((req as AuthRequest).user);
    res.json(ledger);
  } catch (error) {
    respondToError(error, res);
  }
});

router.get("/booking-batches/:batchId/lessons", requireAuth, async (req, res) => {
  try {
    const params = ListBookingBatchLessonsParams.safeParse(req.params);
    if (!params.success) {
      res.status(400).json({ error: "Invalid batch ID" });
      return;
    }
    const lessons = await listConfirmedBatchLessons((req as AuthRequest).user, params.data.batchId);
    res.json(ListBookingBatchLessonsResponse.parse(lessons));
  } catch (error) {
    respondToError(error, res);
  }
});

router.post("/booking-batches/:batchId/sessions/:sessionId/cancel", requireAuth, async (req, res) => {
  try {
    const params = CancelBatchLessonParams.safeParse(req.params);
    const body = CancelBatchLessonBody.safeParse(req.body ?? {});
    if (!params.success || !body.success) {
      res.status(400).json({ error: "Provide a valid batch ID and session ID" });
      return;
    }
    const result = await cancelConfirmedBatchLesson(
      (req as AuthRequest).user,
      params.data.batchId,
      params.data.sessionId,
      body.data.reason,
    );
    res.json(CancelBatchLessonResponse.parse(result));
  } catch (error) {
    respondToError(error, res);
  }
});

router.post("/booking-batches/:batchId/sessions/:sessionId/no-show", requireAuth, async (req, res) => {
  try {
    const params = RecordBatchLessonNoShowParams.safeParse(req.params);
    const body = RecordBatchLessonNoShowBody.safeParse(req.body ?? {});
    if (!params.success || !body.success) {
      res.status(400).json({ error: "Provide a valid batch ID and session ID" });
      return;
    }
    const result = await recordBatchLessonNoShow(
      (req as AuthRequest).user,
      params.data.batchId,
      params.data.sessionId,
      body.data.reason,
    );
    res.json(RecordBatchLessonNoShowResponse.parse(result));
  } catch (error) {
    respondToError(error, res);
  }
});

router.post("/booking-batches/:batchId/sessions/:sessionId/dispute-no-show", requireAuth, async (req, res) => {
  try {
    const params = DisputeBatchLessonNoShowParams.safeParse(req.params);
    const body = DisputeBatchLessonNoShowBody.safeParse(req.body);
    if (!params.success || !body.success) {
      res.status(400).json({ error: "Provide a clear dispute reason (at least 5 characters)" });
      return;
    }
    const dispute = await disputeBatchLessonNoShow(
      (req as AuthRequest).user,
      params.data.batchId,
      params.data.sessionId,
      body.data.reason,
    );
    res.status(201).json(DisputeBatchLessonNoShowResponse.parse(dispute));
  } catch (error) {
    respondToError(error, res);
  }
});

router.post("/booking-batches/:batchId/sessions/:sessionId/reschedule-requests", requireAuth, async (req, res) => {
  try {
    const params = CreateBatchLessonRescheduleParams.safeParse(req.params);
    const body = CreateBatchLessonRescheduleBody.safeParse(req.body);
    if (!params.success || !body.success) {
      res.status(400).json({ error: "Provide a valid proposed date and time with timezone" });
      return;
    }
    const created = await createBatchLessonReschedule(
      (req as AuthRequest).user,
      params.data.batchId,
      params.data.sessionId,
      body.data,
    );
    res.status(201).json(CreateBatchLessonRescheduleResponse.parse(created));
  } catch (error) {
    respondToError(error, res);
  }
});

router.post("/booking-batches/:batchId/reschedule-requests/:requestId/respond", requireAuth, async (req, res) => {
  try {
    const params = RespondBatchLessonRescheduleParams.safeParse(req.params);
    const body = RespondBatchLessonRescheduleBody.safeParse(req.body);
    if (!params.success || !body.success) {
      res.status(400).json({ error: "Provide a valid reschedule request ID and decision (accept or decline)" });
      return;
    }
    const updated = await respondBatchLessonReschedule(
      (req as AuthRequest).user,
      params.data.batchId,
      params.data.requestId,
      body.data.decision,
    );
    res.json(RespondBatchLessonRescheduleResponse.parse(updated));
  } catch (error) {
    respondToError(error, res);
  }
});

export default router;
