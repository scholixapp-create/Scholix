import { useEffect, useMemo, useState } from "react";
import {
  useCreateBookingBatch,
  useGetTutorAvailableSlots,
  useListBookingBatches,
  useListStudents,
  useListTutors,
  getListBookingBatchesQueryKey,
  type BookingBatch,
  type BookingBatchLessonInput,
} from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { useAuth } from "@/context/AuthContext";
import { apiErrorMessage, invalidateBookingQueries } from "@/lib/bookingRequests";
import { VICTORIAN_SUBJECTS } from "@/lib/subjects";
import { CalendarDays, Clock3, Plus, X, Hourglass, ShieldCheck } from "lucide-react";

type LessonMode = "online" | "in_person";
type DraftLesson = { key: string; date: string; time: string; scheduledAt: string; durationMinutes: number };

function newLesson(): DraftLesson {
  return { key: crypto.randomUUID(), date: "", time: "", scheduledAt: "", durationMinutes: 60 };
}

function dateToday() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function localDateTime(value: string) {
  return new Date(value).toLocaleString("en-AU", {
    timeZone: "Australia/Melbourne",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

function dollars(cents: number) {
  return `$${(cents / 100).toFixed(2)}`;
}

function BatchLessonRow({
  tutorId,
  row,
  durations,
  lessonMode,
  onChange,
  onRemove,
}: {
  tutorId: number;
  row: DraftLesson;
  durations: number[];
  lessonMode: LessonMode;
  onChange: (next: DraftLesson) => void;
  onRemove?: () => void;
}) {
  const params = { date: row.date, duration: row.durationMinutes, lessonMode };
  const slots = useGetTutorAvailableSlots(tutorId, params, {
    query: {
      enabled: tutorId > 0 && !!row.date && row.durationMinutes > 0,
      staleTime: 10_000,
    },
  });
  const times = slots.data?.slots ?? [];

  return (
    <div className="rounded-xl border border-border bg-background p-3 space-y-3" data-testid="batch-lesson-row">
      <div className="flex items-center justify-between">
        <p className="text-xs font-semibold text-foreground">Lesson</p>
        {onRemove && (
          <button type="button" onClick={onRemove} aria-label="Remove lesson" className="p-1.5 rounded-lg text-muted-foreground hover:text-destructive hover:bg-muted">
            <X size={15} />
          </button>
        )}
      </div>
      <div className="grid grid-cols-2 gap-2">
        <label className="text-xs text-muted-foreground">
          Date
          <input
            type="date"
            min={dateToday()}
            value={row.date}
            onChange={(event) => onChange({ ...row, date: event.target.value, time: "", scheduledAt: "" })}
            className="mt-1 w-full rounded-lg border border-border bg-card px-2.5 py-2 text-sm text-foreground"
            data-testid="input-batch-date"
          />
        </label>
        <label className="text-xs text-muted-foreground">
          Duration
          <select
            value={row.durationMinutes}
            onChange={(event) => onChange({ ...row, durationMinutes: Number(event.target.value), time: "", scheduledAt: "" })}
            className="mt-1 w-full rounded-lg border border-border bg-card px-2.5 py-2 text-sm text-foreground"
          >
            {durations.map((duration) => <option key={duration} value={duration}>{duration} min</option>)}
          </select>
        </label>
      </div>
      <label className="block text-xs text-muted-foreground">
        Available start time
        <select
          value={row.time}
          onChange={(event) => onChange({
            ...row,
            time: event.target.value,
            scheduledAt: slots.data?.slotInstants?.[event.target.value] ?? "",
          })}
          disabled={!row.date || slots.isLoading || times.length === 0}
          className="mt-1 w-full rounded-lg border border-border bg-card px-2.5 py-2 text-sm text-foreground disabled:opacity-60"
          data-testid="select-batch-time"
        >
          <option value="">{!row.date ? "Choose a date first" : slots.isLoading ? "Loading times…" : times.length ? "Choose a time" : "No available times"}</option>
          {times.map((time) => <option key={time} value={time}>{time}</option>)}
        </select>
        {slots.isError && <span role="alert" className="block mt-1 text-destructive">{apiErrorMessage(slots.error, "Could not load available times.")}</span>}
      </label>
    </div>
  );
}

export function BookingBatchComposer({
  mode,
  tutorId,
  hourlyRate,
  bulkHourlyRate,
  allowedDurations,
  teachingMode = "both",
  fixedMode = null,
  tutorName,
}: {
  mode: "parent" | "tutor";
  tutorId: number;
  hourlyRate: number;
  bulkHourlyRate: number | null;
  allowedDurations: number[];
  teachingMode?: "online" | "in_person" | "both";
  fixedMode?: LessonMode | null;
  tutorName?: string;
}) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const studentsQuery = useListStudents();
  const createBatch = useCreateBookingBatch();
  const ownStudents = useMemo(() => (studentsQuery.data ?? []).filter((student) =>
    mode === "parent" ? student.parentId === user?.id : true,
  ), [mode, studentsQuery.data, user?.id]);
  const [studentId, setStudentId] = useState<number>(0);
  const [subject, setSubject] = useState("");
  const initialMode: LessonMode = fixedMode
    ?? (teachingMode === "in_person" ? "in_person" : "online");
  const [lessonMode, setLessonMode] = useState<LessonMode>(initialMode);
  const [lessons, setLessons] = useState<DraftLesson[]>(() => [newLesson(), newLesson()]);
  const [idempotencyKey] = useState(() => crypto.randomUUID());
  const [error, setError] = useState("");
  const [created, setCreated] = useState<BookingBatch | null>(null);
  useEffect(() => {
    if (fixedMode) setLessonMode(fixedMode);
  }, [fixedMode]);

  const durationMinutes = lessons.map((lesson) => lesson.durationMinutes);
  const ordinaryCents = durationMinutes.reduce((sum, duration) => sum + Math.round(Math.round(hourlyRate * 100) * duration / 60), 0);
  const bulkCents = lessons.length >= 4 && bulkHourlyRate != null
    ? durationMinutes.reduce((sum, duration) => sum + Math.round(Math.round(bulkHourlyRate * 100) * duration / 60), 0)
    : ordinaryCents;
  const savingsCents = ordinaryCents - bulkCents;
  const bulkRateValid = lessons.length < 4 || (bulkHourlyRate != null && lessons.every((lesson) => {
    const ordinary = Math.round(Math.round(hourlyRate * 100) * lesson.durationMinutes / 60);
    const bulk = Math.round(Math.round(bulkHourlyRate * 100) * lesson.durationMinutes / 60);
    return ordinary - bulk >= 500;
  }));
  const canSubmit = studentId > 0 && !!subject && lessons.length >= 2
    && lessons.every((lesson) => !!lesson.date && !!lesson.time && !!lesson.scheduledAt)
    && bulkRateValid && !createBatch.isPending;

  const updateLesson = (index: number, next: DraftLesson) => {
    setLessons((current) => current.map((lesson, i) => i === index ? next : lesson));
  };

  const submit = async () => {
    setError("");
    if (lessons.length >= 4 && bulkHourlyRate == null) {
      setError("This tutor has not configured bulk pricing yet. Four or more lessons need a tutor-set price.");
      return;
    }
    if (!bulkRateValid) {
      setError("Each bulk-priced lesson must save the parent at least $5.");
      return;
    }
    try {
      const result = await createBatch.mutateAsync({
        data: {
          ...(mode === "parent" ? { tutorId } : {}),
          studentId,
          idempotencyKey,
          lessons: lessons.map((lesson) => {
            return {
              subject,
              scheduledAt: lesson.scheduledAt,
              durationMinutes: lesson.durationMinutes as BookingBatchLessonInput["durationMinutes"],
              lessonMode,
            };
          }),
        },
      });
      setCreated(result);
      invalidateBookingQueries(queryClient);
      await queryClient.invalidateQueries({ queryKey: getListBookingBatchesQueryKey() });
    } catch (requestError) {
      setError(apiErrorMessage(requestError, "Could not create the batch. Refresh the available times and try again."));
    }
  };

  if (created) {
    return (
      <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 space-y-3" role="status" data-testid="batch-created-confirmation">
        <div className="flex items-center gap-2 text-emerald-900">
          <ShieldCheck size={18} />
          <h3 className="font-bold">{mode === "parent" ? "Batch request sent" : "Batch offer sent"}</h3>
        </div>
        <p className="text-sm text-emerald-900">
          {created.proposal.schedule.length} lesson times are held until {localDateTime(created.expiresAt)}.
          {mode === "parent" ? " The tutor has been notified." : " The parent and student have been notified."}
        </p>
        <p className="text-xs text-emerald-800">
          The batch uses simulated payment status only. No card has been charged and the tutor cannot accept or negotiate it in this phase.
        </p>
        <div className="space-y-1 text-sm">
          {created.proposal.schedule.map((lesson) => (
            <div key={lesson.position} className="flex justify-between gap-2">
              <span>{localDateTime(lesson.scheduledAt)} · {lesson.durationMinutes} min</span>
              <strong>{dollars(created.proposal.priceBreakdown.lessons[lesson.position - 1]?.bulkPriceCents ?? 0)}</strong>
            </div>
          ))}
        </div>
        <p className="text-sm font-bold text-emerald-950">
          Total {dollars(created.proposal.totalAmountCents)}
          {created.proposal.priceBreakdown.parentSavingsCents > 0 && ` · saves ${dollars(created.proposal.priceBreakdown.parentSavingsCents)}`}
        </p>
      </div>
    );
  }

  return (
    <section className="rounded-2xl border border-border bg-card p-4 space-y-4" data-testid="batch-booking-composer">
      <div>
        <h2 className="text-base font-bold text-foreground">{mode === "parent" ? "Request a batch of lessons" : "Offer a batch of lesson times"}</h2>
        <p className="mt-1 text-xs text-muted-foreground">
          Choose at least two dates{tutorName ? ` with ${tutorName}` : ""}. All times are checked and reserved together, or none are reserved. Four or more lessons use the tutor's bulk price.
        </p>
      </div>
      <label className="block text-xs font-medium text-muted-foreground">
        Student
        <select
          value={studentId || ""}
          onChange={(event) => setStudentId(Number(event.target.value))}
          disabled={studentsQuery.isLoading}
          className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2.5 text-sm text-foreground"
        >
          <option value="">Select a student</option>
          {ownStudents.map((student) => <option key={student.id} value={student.id}>{student.firstName} {student.lastName ?? ""}</option>)}
        </select>
      </label>
      <label className="block text-xs font-medium text-muted-foreground">
        Subject
        <select
          value={subject}
          onChange={(event) => setSubject(event.target.value)}
          className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2.5 text-sm text-foreground"
        >
          <option value="">Choose subject</option>
          {VICTORIAN_SUBJECTS.map((item) => <option key={item} value={item}>{item}</option>)}
        </select>
      </label>
      {fixedMode ? (
        <p className="text-xs text-muted-foreground">Lesson format: {fixedMode === "online" ? "Online" : "In person"} (set for this tutor relationship)</p>
      ) : (
        <label className="block text-xs font-medium text-muted-foreground">
          Lesson format
          <select
            value={lessonMode}
            onChange={(event) => {
              const next = event.target.value as LessonMode;
              setLessonMode(next);
              setLessons((current) => current.map((lesson) => ({ ...lesson, time: "", scheduledAt: "" })));
            }}
            className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2.5 text-sm text-foreground"
          >
            {teachingMode !== "in_person" && <option value="online">Online</option>}
            {teachingMode !== "online" && <option value="in_person">In person</option>}
          </select>
        </label>
      )}
      {lessonMode === "in_person" && studentId > 0 && !ownStudents.find((student) => student.id === studentId)?.address?.trim() && (
        <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
          Add this student's lesson address before requesting in-person sessions. The address stays private and is not included in the batch list.
        </p>
      )}
      <div className="space-y-2">
        {lessons.map((lesson, index) => (
          <BatchLessonRow
            key={lesson.key}
            tutorId={tutorId}
            row={lesson}
            durations={allowedDurations.length ? allowedDurations : [60, 90]}
            lessonMode={lessonMode}
            onChange={(next) => updateLesson(index, next)}
            onRemove={lessons.length > 2 ? () => setLessons((current) => current.filter((entry) => entry.key !== lesson.key)) : undefined}
          />
        ))}
      </div>
      {lessons.length < 20 && (
        <button
          type="button"
          onClick={() => setLessons((current) => [...current, newLesson()])}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-xs font-semibold text-foreground hover:border-primary"
        >
          <Plus size={14} /> Add lesson
        </button>
      )}
      <div className="rounded-xl bg-muted/50 p-3 space-y-1.5 text-sm">
        <div className="flex justify-between"><span>Standard total</span><strong>{dollars(ordinaryCents)}</strong></div>
        {lessons.length >= 4 && (
          <>
            <div className="flex justify-between"><span>Bulk batch total</span><strong>{dollars(bulkCents)}</strong></div>
            <div className="flex justify-between text-emerald-700"><span>Parent savings</span><strong>{dollars(Math.max(0, savingsCents))}</strong></div>
            {!bulkRateValid && <p className="text-xs text-destructive">Each lesson must save at least $5. Ask the tutor to adjust the bulk rate.</p>}
          </>
        )}
        {lessons.length < 4 && <p className="text-[11px] text-muted-foreground">Bulk pricing starts at four lessons; two or three lessons use the usual rate.</p>}
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <button
        type="button"
        onClick={submit}
        disabled={!canSubmit}
        className="w-full rounded-xl bg-primary px-4 py-3 text-sm font-bold text-primary-foreground hover:opacity-90 disabled:opacity-50"
      >
        {createBatch.isPending ? "Checking and reserving all times…" : mode === "parent" ? "Send batch request" : "Send batch offer"}
      </button>
      <p className="flex items-start gap-1.5 text-[11px] leading-relaxed text-muted-foreground">
        <Hourglass size={13} className="mt-0.5 shrink-0" />
        Requests expire after 24 hours or at the first lesson start, whichever comes first. Parent requests use a simulated authorization only; tutor offers do not create a payment.
      </p>
    </section>
  );
}

export function BookingBatchList({ mode }: { mode: "parent" | "tutor" }) {
  const batches = useListBookingBatches({ query: { refetchInterval: 30_000, refetchOnMount: "always" } });
  const students = useListStudents();
  const tutors = useListTutors();
  const studentNames = new Map((students.data ?? []).map((student) => [student.id, `${student.firstName} ${student.lastName ?? ""}`.trim()]));
  const tutorNames = new Map((tutors.data ?? []).map((tutor) => [tutor.id, `${tutor.firstName} ${tutor.lastName}`]));
  const visibleBatches = [...(batches.data ?? [])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));

  if (batches.isLoading) return <div className="h-20 rounded-xl bg-muted animate-pulse" aria-label="Loading batch bookings" />;
  if (batches.isError) return <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">Batch requests could not be loaded. Refresh to retry.</div>;
  if (!visibleBatches.length) return <p className="rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">No batch requests or offers yet.</p>;

  return (
    <div className="space-y-3">
      {visibleBatches.map((batch) => (
        <BatchCard
          key={batch.id}
          batch={batch}
          mode={mode}
          studentName={studentNames.get(batch.studentId)}
          tutorName={tutorNames.get(batch.tutorId)}
        />
      ))}
    </div>
  );
}

function BatchCard({ batch, mode, studentName, tutorName }: {
  batch: BookingBatch;
  mode: "parent" | "tutor";
  studentName?: string;
  tutorName?: string;
}) {
  const statusLabel = batch.status === "negotiating" ? "Awaiting response" : batch.status.replaceAll("_", " ");
  return (
    <article className="rounded-2xl border border-border bg-card p-4 space-y-3" data-testid={`batch-card-${batch.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-foreground">{mode === "parent" ? tutorName ?? `Tutor #${batch.tutorId}` : studentName ?? `Student #${batch.studentId}`}</h3>
          <p className="text-xs text-muted-foreground">{mode === "parent" ? "For " : "With "}{mode === "parent" ? studentName ?? `student #${batch.studentId}` : tutorName ?? `tutor #${batch.tutorId}`}</p>
        </div>
        <span className="rounded-full bg-amber-100 px-2.5 py-1 text-[11px] font-semibold capitalize text-amber-900">{statusLabel}</span>
      </div>
      <div className="space-y-1.5">
        {batch.proposal.schedule.map((lesson) => (
          <div key={lesson.position} className="flex items-start gap-2 text-xs">
            <CalendarDays size={13} className="mt-0.5 shrink-0 text-muted-foreground" />
            <span className="flex-1">{localDateTime(lesson.scheduledAt)} · {lesson.durationMinutes} min · {lesson.lessonMode === "online" ? "Online" : "In person"}</span>
            <strong>{dollars(batch.proposal.priceBreakdown.lessons[lesson.position - 1]?.bulkPriceCents ?? 0)}</strong>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs">
        <span className="font-bold">Total {dollars(batch.proposal.totalAmountCents)}</span>
        {batch.proposal.priceBreakdown.parentSavingsCents > 0 && <span className="text-emerald-700">Saves {dollars(batch.proposal.priceBreakdown.parentSavingsCents)}</span>}
        <span className="text-muted-foreground">Expires {localDateTime(batch.expiresAt)}</span>
      </div>
      <p className="flex items-start gap-1.5 text-[11px] text-muted-foreground">
        <Clock3 size={12} className="mt-0.5 shrink-0" />
        {batch.paymentStatus === "authorized" ? "Simulated authorization only, no money taken." : "No payment has been authorized for this tutor offer."}
        {" "}Accept, decline, and negotiation actions are intentionally not available in Phase 2.
      </p>
    </article>
  );
}
