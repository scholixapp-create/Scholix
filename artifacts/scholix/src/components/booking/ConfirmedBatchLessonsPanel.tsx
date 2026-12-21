import { useState } from "react";
import {
  getGetParentCreditsQueryKey,
  getListBookingBatchLessonsQueryKey,
  useCancelBatchLesson,
  useCreateBatchLessonReschedule,
  useDisputeBatchLessonNoShow,
  useGetTutorAvailableSlots,
  useListBookingBatchLessons,
  useRecordBatchLessonNoShow,
  useRespondBatchLessonReschedule,
  type BookingBatch,
  type ConfirmedBatchLesson,
} from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { apiErrorMessage, invalidateBookingQueries } from "@/lib/bookingRequests";
import { AlertTriangle, CalendarDays, Check, Clock3, X } from "lucide-react";

function formatAud(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function formatMelbourne(iso: string): string {
  return new Date(iso).toLocaleString("en-AU", {
    timeZone: "Australia/Melbourne",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

function todayMelbourne(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Australia/Melbourne",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function ReschedulePicker({
  tutorId,
  lesson,
  onSubmit,
  onCancel,
  isPending,
}: {
  tutorId: number;
  lesson: ConfirmedBatchLesson;
  onSubmit: (proposedScheduledAt: string, reason: string) => void;
  onCancel: () => void;
  isPending: boolean;
}) {
  const [date, setDate] = useState(todayMelbourne());
  const [selectedIso, setSelectedIso] = useState("");
  const [reason, setReason] = useState("");
  const { data: slotsData, isLoading } = useGetTutorAvailableSlots(
    tutorId,
    { date, duration: lesson.durationMinutes, lessonMode: lesson.lessonMode },
    { query: { enabled: Boolean(tutorId && date) } },
  );
  const slotEntries = Object.entries(slotsData?.slotInstants ?? {});

  return (
    <div className="mt-2 rounded-lg border border-primary/25 bg-background p-3 space-y-2">
      <p className="text-xs font-medium text-foreground">
        Propose a new date and time (duration {lesson.durationMinutes}m and agreed price stay unchanged)
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        <input
          type="date"
          value={date}
          onChange={(e) => {
            setDate(e.target.value);
            setSelectedIso("");
          }}
          className="rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
        />
        <select
          value={selectedIso}
          onChange={(e) => setSelectedIso(e.target.value)}
          className="rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
          disabled={isLoading || slotEntries.length === 0}
        >
          <option value="">{isLoading ? "Loading slots..." : slotEntries.length ? "Choose an available time" : "No slots on this date"}</option>
          {slotEntries.map(([timeLabel, iso]) => (
            <option key={iso} value={iso}>{timeLabel}</option>
          ))}
        </select>
      </div>
      <input
        type="text"
        value={reason}
        onChange={(e) => setReason(e.target.value)}
        placeholder="Optional note for the other party"
        className="w-full rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs"
      />
      <div className="flex gap-2">
        <button
          type="button"
          disabled={!selectedIso || isPending}
          onClick={() => onSubmit(selectedIso, reason)}
          className="px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-medium disabled:opacity-50"
        >
          {isPending ? "Sending..." : "Send reschedule request"}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="px-3 py-1.5 rounded-lg border border-border text-xs text-muted-foreground hover:text-foreground"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

export function ConfirmedBatchLessonsPanel({
  batch,
  role,
}: {
  batch: BookingBatch;
  role: "parent" | "tutor";
}) {
  const queryClient = useQueryClient();
  const { data: lessons = [], isLoading } = useListBookingBatchLessons(batch.id);
  const cancelLesson = useCancelBatchLesson();
  const recordNoShow = useRecordBatchLessonNoShow();
  const disputeNoShow = useDisputeBatchLessonNoShow();
  const createReschedule = useCreateBatchLessonReschedule();
  const respondReschedule = useRespondBatchLessonReschedule();

  const [rescheduleLessonId, setRescheduleLessonId] = useState<number | null>(null);
  const [disputeLessonId, setDisputeLessonId] = useState<number | null>(null);
  const [disputeReason, setDisputeReason] = useState("");
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: getListBookingBatchLessonsQueryKey(batch.id) });
    await queryClient.invalidateQueries({ queryKey: getGetParentCreditsQueryKey() });
    await invalidateBookingQueries(queryClient);
  };

  const handleCancel = async (lesson: ConfirmedBatchLesson) => {
    setError(null);
    setFeedback(null);
    const hoursUntil = (new Date(lesson.scheduledAt).getTime() - Date.now()) / (60 * 60 * 1000);
    const confirmMsg = role === "parent"
      ? hoursUntil >= 24
        ? "Cancel this individual lesson? Because it is 24 hours or more before start, you will receive full parent account credit for this lesson (no cash refund). Other lessons in the batch stay scheduled."
        : "Cancel this individual lesson? Because it is less than 24 hours before start, no refund or credit applies and the tutor receives their normal earnings share. Other lessons stay scheduled."
      : "Cancel this individual lesson as tutor? The parent will receive a full simulated refund and/or credit restoration for this lesson with no tutor earnings. Other lessons in the batch stay scheduled.";
    if (!window.confirm(confirmMsg)) return;
    try {
      const result = await cancelLesson.mutateAsync({ batchId: batch.id, sessionId: lesson.id, data: {} });
      if (result.creditIssuedCents > 0) {
        setFeedback(`Lesson #${lesson.batchPosition} cancelled. ${formatAud(result.creditIssuedCents)} parent credit issued.`);
      } else if (result.cardRefundedCents > 0 || result.creditRestoredCents > 0) {
        setFeedback(
          `Lesson #${lesson.batchPosition} cancelled by tutor. Refunded ${formatAud(result.cardRefundedCents)} (simulated) and restored ${formatAud(result.creditRestoredCents)} in credits.`,
        );
      } else {
        setFeedback(`Lesson #${lesson.batchPosition} cancelled within 24 hours. Normal tutor earnings apply.`);
      }
      await refresh();
    } catch (err) {
      setError(apiErrorMessage(err, "Could not cancel this lesson."));
    }
  };

  const handleNoShow = async (lesson: ConfirmedBatchLesson) => {
    setError(null);
    setFeedback(null);
    if (!window.confirm("Record a parent/student no-show for this lesson? Normal tutor earnings and commission apply, and the parent will be notified and allowed to dispute if needed.")) {
      return;
    }
    try {
      await recordNoShow.mutateAsync({ batchId: batch.id, sessionId: lesson.id, data: {} });
      setFeedback(`Lesson #${lesson.batchPosition} recorded as no-show.`);
      await refresh();
    } catch (err) {
      setError(apiErrorMessage(err, "Could not record no-show."));
    }
  };

  const handleDisputeSubmit = async (lesson: ConfirmedBatchLesson) => {
    setError(null);
    setFeedback(null);
    try {
      await disputeNoShow.mutateAsync({
        batchId: batch.id,
        sessionId: lesson.id,
        data: { reason: disputeReason.trim() },
      });
      setDisputeLessonId(null);
      setDisputeReason("");
      setFeedback(`Dispute submitted for lesson #${lesson.batchPosition}. An administrator will review it.`);
      await refresh();
    } catch (err) {
      setError(apiErrorMessage(err, "Could not submit no-show dispute."));
    }
  };

  const handleRescheduleSubmit = async (lesson: ConfirmedBatchLesson, proposedScheduledAt: string, reason: string) => {
    setError(null);
    setFeedback(null);
    try {
      await createReschedule.mutateAsync({
        batchId: batch.id,
        sessionId: lesson.id,
        data: { proposedScheduledAt, reason: reason.trim() || null },
      });
      setRescheduleLessonId(null);
      setFeedback(`Reschedule request sent for lesson #${lesson.batchPosition}. Waiting for the other party to accept.`);
      await refresh();
    } catch (err) {
      setError(apiErrorMessage(err, "Could not send reschedule request."));
    }
  };

  const handleRespondReschedule = async (requestId: number, decision: "accept" | "decline") => {
    setError(null);
    setFeedback(null);
    try {
      await respondReschedule.mutateAsync({
        batchId: batch.id,
        requestId,
        data: { decision },
      });
      setFeedback(decision === "accept" ? "Reschedule accepted and lesson time updated." : "Reschedule request declined.");
      await refresh();
    } catch (err) {
      setError(apiErrorMessage(err, "Could not respond to reschedule request."));
    }
  };

  if (isLoading) {
    return <p className="text-xs text-muted-foreground">Loading confirmed lessons...</p>;
  }

  return (
    <div className="space-y-2.5 border-t border-border pt-3">
      <div className="flex items-center justify-between">
        <p className="text-xs font-semibold text-foreground uppercase tracking-wide">
          Individual confirmed lessons ({lessons.length})
        </p>
        <span className="text-[11px] text-muted-foreground">
          Each lesson has an independent cancellation &amp; reschedule lifecycle
        </span>
      </div>

      {feedback && (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">
          {feedback}
        </div>
      )}
      {error && (
        <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      )}

      <div className="space-y-2">
        {lessons.map((lesson) => {
          const pendingReq = lesson.pendingReschedule;
          const canRespondReschedule = Boolean(pendingReq && pendingReq.proposerRole !== role);
          return (
            <div key={lesson.id} className="rounded-lg border border-border bg-muted/20 p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs">
                  <span className="font-semibold text-foreground">#{lesson.batchPosition} {lesson.subject}</span>
                  <span className="text-muted-foreground"> · {formatMelbourne(lesson.scheduledAt)} · {lesson.durationMinutes}m · {lesson.lessonMode === "in_person" ? "In-person" : "Online"}</span>
                </div>
                <div className="flex items-center gap-2 text-xs">
                  {lesson.snapshot && (
                    <span className="font-medium text-foreground">
                      {formatAud(lesson.snapshot.bulkPriceCents)}
                      {role === "tutor" && ` (earn ${formatAud(lesson.snapshot.tutorEarningsCents)})`}
                    </span>
                  )}
                  <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium capitalize ${
                    lesson.status === "scheduled"
                      ? "bg-emerald-100 text-emerald-800"
                      : lesson.status === "completed"
                        ? "bg-blue-100 text-blue-800"
                        : "bg-slate-200 text-slate-700"
                  }`}>
                    {lesson.status === "cancelled" && lesson.cancellationReason
                      ? lesson.cancellationReason.replace(/_/g, " ")
                      : lesson.status}
                  </span>
                </div>
              </div>

              {pendingReq && (
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <Clock3 className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      {pendingReq.proposerRole === "parent" ? "Parent" : "Tutor"} proposed moving to{" "}
                      <strong>{formatMelbourne(pendingReq.proposedScheduledAt)}</strong>
                      {pendingReq.reason ? ` — “${pendingReq.reason}”` : ""}
                    </span>
                  </div>
                  {canRespondReschedule ? (
                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        disabled={respondReschedule.isPending}
                        onClick={() => handleRespondReschedule(pendingReq.id, "accept")}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-600 text-white font-medium hover:bg-emerald-700"
                      >
                        <Check className="w-3 h-3" /> Accept
                      </button>
                      <button
                        type="button"
                        disabled={respondReschedule.isPending}
                        onClick={() => handleRespondReschedule(pendingReq.id, "decline")}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-amber-300 bg-white text-amber-900 font-medium"
                      >
                        <X className="w-3 h-3" /> Decline
                      </button>
                    </div>
                  ) : (
                    <span className="text-[11px] font-medium">Awaiting response</span>
                  )}
                </div>
              )}

              {lesson.dispute && (
                <div className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-900">
                  <span className="font-semibold">No-show dispute ({lesson.dispute.status.replace(/_/g, " ")}):</span>{" "}
                  {lesson.dispute.parentReason}
                  {lesson.dispute.adminResolutionNotes && (
                    <span className="block mt-1 text-blue-800">Admin resolution: {lesson.dispute.adminResolutionNotes}</span>
                  )}
                </div>
              )}

              {lesson.status === "scheduled" && (
                <div className="flex flex-wrap gap-2">
                  {!pendingReq && (
                    <button
                      type="button"
                      onClick={() => setRescheduleLessonId(rescheduleLessonId === lesson.id ? null : lesson.id)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-border bg-background text-xs font-medium text-foreground hover:bg-muted"
                    >
                      <CalendarDays className="w-3 h-3" /> Reschedule
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={cancelLesson.isPending}
                    onClick={() => handleCancel(lesson)}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-destructive/30 bg-background text-xs font-medium text-destructive hover:bg-destructive/10"
                  >
                    <X className="w-3 h-3" /> Cancel lesson
                  </button>
                  {role === "tutor" && (
                    <button
                      type="button"
                      disabled={recordNoShow.isPending}
                      onClick={() => handleNoShow(lesson)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-amber-300 bg-amber-50 text-xs font-medium text-amber-900 hover:bg-amber-100"
                    >
                      <AlertTriangle className="w-3 h-3" /> Record no-show
                    </button>
                  )}
                </div>
              )}

              {role === "parent" && lesson.status === "cancelled" && lesson.cancellationReason === "no_show" && !lesson.dispute && (
                <div>
                  {disputeLessonId === lesson.id ? (
                    <div className="mt-1 space-y-2 rounded-lg border border-border bg-background p-2.5">
                      <textarea
                        rows={2}
                        value={disputeReason}
                        onChange={(e) => setDisputeReason(e.target.value)}
                        placeholder="Explain why this no-show record is incorrect..."
                        className="w-full rounded-md border border-border px-2.5 py-1.5 text-xs"
                      />
                      <div className="flex gap-2">
                        <button
                          type="button"
                          disabled={disputeReason.trim().length < 5 || disputeNoShow.isPending}
                          onClick={() => handleDisputeSubmit(lesson)}
                          className="px-3 py-1 rounded-md bg-primary text-primary-foreground text-xs font-medium disabled:opacity-50"
                        >
                          Submit dispute
                        </button>
                        <button
                          type="button"
                          onClick={() => setDisputeLessonId(null)}
                          className="px-3 py-1 rounded-md border border-border text-xs text-muted-foreground"
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setDisputeLessonId(lesson.id)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-amber-300 bg-amber-50 text-xs font-medium text-amber-900"
                    >
                      <AlertTriangle className="w-3 h-3" /> Dispute no-show
                    </button>
                  )}
                </div>
              )}

              {rescheduleLessonId === lesson.id && (
                <ReschedulePicker
                  tutorId={batch.tutorId}
                  lesson={lesson}
                  isPending={createReschedule.isPending}
                  onCancel={() => setRescheduleLessonId(null)}
                  onSubmit={(iso, reason) => handleRescheduleSubmit(lesson, iso, reason)}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
