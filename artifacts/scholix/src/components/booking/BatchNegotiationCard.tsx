import { useMemo, useState } from "react";
import {
  getGetParentCreditsQueryKey,
  getListBookingBatchesQueryKey,
  useAcceptBookingBatch,
  useCounterProposeBookingBatch,
  useDeclineBookingBatch,
  useGetParentCredits,
  useGetTutorAvailableSlots,
  type BookingBatch,
  type BookingBatchCounterLessonInput,
  type BookingBatchProposal,
} from "@workspace/api-client-react";
import { ConfirmedBatchLessonsPanel } from "./ConfirmedBatchLessonsPanel";
import { useQueryClient } from "@tanstack/react-query";
import { apiErrorMessage, invalidateBookingQueries } from "@/lib/bookingRequests";
import {
  CalendarDays,
  Check,
  ChevronDown,
  ChevronUp,
  Clock3,
  Edit3,
  History,
  ShieldCheck,
  X,
} from "lucide-react";

type CounterLessonDraft = {
  position: number;
  subject: string;
  lessonMode: "online" | "in_person";
  date: string;
  time: string;
  scheduledAt: string;
  durationMinutes: number;
  priceDollars: string;
};

function melbourneDateInput(iso: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Australia/Melbourne",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(iso));
  const year = parts.find((part) => part.type === "year")?.value ?? "2026";
  const month = parts.find((part) => part.type === "month")?.value ?? "01";
  const day = parts.find((part) => part.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

function melbourneTimeInput(iso: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Australia/Melbourne",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date(iso));
  const hour = parts.find((part) => part.type === "hour")?.value ?? "09";
  const minute = parts.find((part) => part.type === "minute")?.value ?? "00";
  return `${hour}:${minute}`;
}

function dateToday(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

function localDateTime(value: string): string {
  return new Date(value).toLocaleString("en-AU", {
    timeZone: "Australia/Melbourne",
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });
}

function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function statusBadgeStyle(status: string): string {
  switch (status) {
    case "confirmed":
    case "accepted":
      return "bg-emerald-100 text-emerald-900 border-emerald-200";
    case "declined":
    case "withdrawn":
    case "cancelled":
      return "bg-red-50 text-red-800 border-red-200";
    case "expired":
      return "bg-muted text-muted-foreground border-border";
    case "superseded":
      return "bg-slate-100 text-slate-700 border-slate-200";
    default:
      return "bg-amber-100 text-amber-900 border-amber-200";
  }
}

function CounterLessonEditorRow({
  batchId,
  tutorId,
  row,
  durations,
  usesBulkPricing,
  ordinaryHourlyRateCents,
  onChange,
}: {
  batchId: number;
  tutorId: number;
  row: CounterLessonDraft;
  durations: number[];
  usesBulkPricing: boolean;
  ordinaryHourlyRateCents: number;
  onChange: (next: CounterLessonDraft) => void;
}) {
  const slots = useGetTutorAvailableSlots(
    tutorId,
    {
      date: row.date,
      duration: row.durationMinutes,
      lessonMode: row.lessonMode,
      excludeBatchId: batchId,
    },
    {
      query: {
        enabled: tutorId > 0 && !!row.date && row.durationMinutes > 0,
        staleTime: 10_000,
      },
    },
  );
  const times = slots.data?.slots ?? [];
  const ordinaryForDuration = Math.round((ordinaryHourlyRateCents * row.durationMinutes) / 60);
  const parsedPriceCents = Math.round(Number(row.priceDollars) * 100);
  const validPrice = Number.isFinite(parsedPriceCents) && parsedPriceCents >= 100;
  const savingCents = validPrice ? ordinaryForDuration - parsedPriceCents : 0;
  const belowMinSaving = usesBulkPricing && validPrice && savingCents < 500;

  return (
    <div className="rounded-xl border border-border bg-background p-3 space-y-2.5" data-testid={`counter-lesson-row-${row.position}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-semibold text-foreground">
          Lesson {row.position} · {row.subject} ({row.lessonMode === "online" ? "Online" : "In person"})
        </p>
        {usesBulkPricing && (
          <span className="text-[11px] text-muted-foreground">
            Ordinary: {dollars(ordinaryForDuration)}
          </span>
        )}
      </div>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
        <label className="text-xs text-muted-foreground">
          Date
          <input
            type="date"
            min={dateToday()}
            value={row.date}
            onChange={(event) => onChange({ ...row, date: event.target.value, time: "", scheduledAt: "" })}
            className="mt-1 w-full rounded-lg border border-border bg-card px-2.5 py-2 text-sm text-foreground"
            data-testid={`counter-date-${row.position}`}
          />
        </label>
        <label className="text-xs text-muted-foreground">
          Duration
          <select
            value={row.durationMinutes}
            onChange={(event) => {
              const nextDuration = Number(event.target.value);
              onChange({ ...row, durationMinutes: nextDuration, time: "", scheduledAt: "" });
            }}
            className="mt-1 w-full rounded-lg border border-border bg-card px-2.5 py-2 text-sm text-foreground"
            data-testid={`counter-duration-${row.position}`}
          >
            {durations.map((duration) => (
              <option key={duration} value={duration}>{duration} min</option>
            ))}
          </select>
        </label>
        <label className="text-xs text-muted-foreground">
          Price (AUD)
          <input
            type="number"
            min="1"
            step="0.50"
            value={row.priceDollars}
            onChange={(event) => onChange({ ...row, priceDollars: event.target.value })}
            className="mt-1 w-full rounded-lg border border-border bg-card px-2.5 py-2 text-sm text-foreground"
            data-testid={`counter-price-${row.position}`}
          />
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
          data-testid={`counter-time-${row.position}`}
        >
          <option value="">
            {!row.date
              ? "Choose a date first"
              : slots.isLoading
                ? "Loading times…"
                : times.length
                  ? "Choose a time"
                  : "No available times"}
          </option>
          {times.map((time) => <option key={time} value={time}>{time}</option>)}
        </select>
        {slots.isError && (
          <span role="alert" className="block mt-1 text-destructive">
            {apiErrorMessage(slots.error, "Could not load available times.")}
          </span>
        )}
      </label>
      {belowMinSaving && (
        <p className="text-xs text-destructive" role="alert">
          Bulk-priced lessons must save at least $5.00 versus the ordinary {dollars(ordinaryForDuration)} price (max {dollars(Math.max(100, ordinaryForDuration - 500))}).
        </p>
      )}
    </div>
  );
}

function ProposalDetailBlock({
  proposal,
  mode,
  isLatest,
}: {
  proposal: BookingBatchProposal;
  mode: "parent" | "tutor";
  isLatest: boolean;
}) {
  const proposerLabel = proposal.proposerRole === mode ? "You" : proposal.proposerRole === "parent" ? "Parent" : "Tutor";
  return (
    <div
      className={`rounded-xl border p-3 space-y-2.5 ${
        isLatest ? "border-primary/40 bg-primary/[0.03]" : "border-border bg-muted/30"
      }`}
      data-testid={`batch-proposal-v${proposal.version}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className={`rounded-full border px-2 py-0.5 text-[11px] font-bold ${isLatest ? "bg-primary text-primary-foreground border-primary" : "bg-background text-foreground border-border"}`}>
            {isLatest ? `Latest · v${proposal.version}` : `v${proposal.version}`}
          </span>
          <span className="text-xs font-medium text-foreground">Proposed by {proposerLabel}</span>
        </div>
        <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold capitalize ${statusBadgeStyle(proposal.status)}`}>
          {proposal.status}
        </span>
      </div>

      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
        <span>Created {localDateTime(proposal.createdAt)}</span>
        {proposal.respondedAt && <span>Responded {localDateTime(proposal.respondedAt)}</span>}
        {proposal.status === "pending" && <span>Expires {localDateTime(proposal.expiresAt)}</span>}
      </div>

      <div className="space-y-1.5 pt-1">
        {proposal.schedule.map((lesson) => {
          const price = proposal.priceBreakdown.lessons.find((item) => item.position === lesson.position);
          return (
            <div key={lesson.position} className="flex items-start justify-between gap-2 text-xs">
              <div className="flex items-start gap-1.5 min-w-0">
                <CalendarDays size={13} className="mt-0.5 shrink-0 text-muted-foreground" />
                <span className="text-foreground">
                  {localDateTime(lesson.scheduledAt)} · {lesson.durationMinutes} min · {lesson.lessonMode === "online" ? "Online" : "In person"} · {lesson.subject}
                </span>
              </div>
              <div className="text-right shrink-0">
                <strong className="text-foreground">{dollars(price?.bulkPriceCents ?? 0)}</strong>
                {price && price.parentSavingsCents > 0 && (
                  <span className="block text-[10px] text-emerald-700">
                    was {dollars(price.ordinaryPriceCents)}
                  </span>
                )}
              </div>
            </div>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/70 pt-2 text-xs">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="font-bold text-foreground">Total {dollars(proposal.totalAmountCents)}</span>
          {proposal.priceBreakdown.parentSavingsCents > 0 && (
            <span className="font-medium text-emerald-700">
              Parent saves {dollars(proposal.priceBreakdown.parentSavingsCents)}
            </span>
          )}
        </div>
        {mode === "tutor" && (
          <span className="text-[11px] text-muted-foreground">
            Your earnings {dollars(proposal.priceBreakdown.tutorEarningsCents)} ·{" "}
            {proposal.priceBreakdown.commissionExempt
              ? "0% commission"
              : `${(proposal.priceBreakdown.effectiveCommissionRateBps / 100).toFixed(1).replace(/\.0$/, "")}% commission`}
          </span>
        )}
      </div>
    </div>
  );
}

export function BatchNegotiationCard({
  batch,
  mode,
  studentName,
  tutorName,
  allowedDurations = [60, 90],
}: {
  batch: BookingBatch;
  mode: "parent" | "tutor";
  studentName?: string;
  tutorName?: string;
  allowedDurations?: number[];
}) {
  const queryClient = useQueryClient();
  const acceptMutation = useAcceptBookingBatch();
  const declineMutation = useDeclineBookingBatch();
  const counterMutation = useCounterProposeBookingBatch();
  const parentCredits = useGetParentCredits({ query: { enabled: mode === "parent" } });
  const availableCreditCents = parentCredits.data?.availableCents ?? 0;
  const [applyCredits, setApplyCredits] = useState(true);

  const [showHistory, setShowHistory] = useState(false);
  const [counterOpen, setCounterOpen] = useState(false);
  const [declineReason, setDeclineReason] = useState("");
  const [confirmDeclineOpen, setConfirmDeclineOpen] = useState(false);
  const [actionError, setActionError] = useState("");
  const [actionNotice, setActionNotice] = useState("");
  const [bulkHourlyDollars, setBulkHourlyDollars] = useState("");
  const [draftLessons, setDraftLessons] = useState<CounterLessonDraft[]>([]);

  const latestProposal = batch.proposal;
  const previousProposals = useMemo(
    () => [...batch.proposals].filter((item) => item.version !== latestProposal.version).sort((a, b) => b.version - a.version),
    [batch.proposals, latestProposal.version],
  );
  const isNegotiating = batch.status === "negotiating";
  const isMyTurn = isNegotiating && batch.awaitingRole === mode;
  const isProposerWaiting = isNegotiating && batch.awaitingRole !== mode;
  const usesBulkPricing = latestProposal.schedule.length >= 4;

  const ordinaryHourlyRateCents = useMemo(() => {
    const firstProposal = batch.proposals[0] ?? latestProposal;
    const firstSchedule = firstProposal.schedule[0];
    const firstPrice = firstProposal.priceBreakdown.lessons[0];
    if (firstSchedule && firstPrice && firstSchedule.durationMinutes > 0 && firstPrice.ordinaryPriceCents > 0) {
      return Math.round((firstPrice.ordinaryPriceCents * 60) / firstSchedule.durationMinutes);
    }
    return 6500;
  }, [batch.proposals, latestProposal]);

  const durations = useMemo(() => {
    const set = new Set<number>(allowedDurations.length ? allowedDurations : [60, 90]);
    for (const lesson of latestProposal.schedule) set.add(lesson.durationMinutes);
    return [...set].sort((a, b) => a - b);
  }, [allowedDurations, latestProposal.schedule]);

  const refreshBatches = async () => {
    invalidateBookingQueries(queryClient);
    await queryClient.invalidateQueries({ queryKey: getListBookingBatchesQueryKey() });
    await queryClient.invalidateQueries({ queryKey: getGetParentCreditsQueryKey() });
  };

  const openCounterEditor = () => {
    setActionError("");
    setActionNotice("");
    setConfirmDeclineOpen(false);
    setBulkHourlyDollars("");
    setDraftLessons(
      latestProposal.schedule.map((lesson) => {
        const price = latestProposal.priceBreakdown.lessons.find((item) => item.position === lesson.position);
        return {
          position: lesson.position,
          subject: lesson.subject,
          lessonMode: lesson.lessonMode,
          date: melbourneDateInput(lesson.scheduledAt),
          time: melbourneTimeInput(lesson.scheduledAt),
          scheduledAt: lesson.scheduledAt,
          durationMinutes: lesson.durationMinutes,
          priceDollars: ((price?.bulkPriceCents ?? 0) / 100).toFixed(2),
        };
      }),
    );
    setCounterOpen(true);
  };

  const applyBulkHourlyRate = (value: string) => {
    setBulkHourlyDollars(value);
    const rateCents = Math.round(Number(value) * 100);
    if (!Number.isFinite(rateCents) || rateCents < 100) return;
    setDraftLessons((current) =>
      current.map((lesson) => ({
        ...lesson,
        priceDollars: (Math.round((rateCents * lesson.durationMinutes) / 60) / 100).toFixed(2),
      })),
    );
  };

  const handleAccept = async () => {
    setActionError("");
    setActionNotice("");
    try {
      const creditToUse = mode === "parent" && applyCredits && availableCreditCents > 0
        ? Math.min(availableCreditCents, latestProposal.totalAmountCents)
        : 0;
      await acceptMutation.mutateAsync({
        batchId: batch.id,
        data: {
          expectedProposalVersion: latestProposal.version,
          applyCreditsCents: creditToUse > 0 ? creditToUse : null,
        },
      });
      setCounterOpen(false);
      setActionNotice("Batch accepted and all lessons scheduled (simulated beta payment captured).");
      await refreshBatches();
    } catch (error) {
      setActionError(apiErrorMessage(error, "Could not accept this batch proposal."));
    }
  };

  const handleDeclineOrWithdraw = async () => {
    setActionError("");
    setActionNotice("");
    try {
      await declineMutation.mutateAsync({
        batchId: batch.id,
        data: {
          expectedProposalVersion: latestProposal.version,
          reason: declineReason.trim() || null,
        },
      });
      setConfirmDeclineOpen(false);
      setCounterOpen(false);
      setDeclineReason("");
      setActionNotice(
        isProposerWaiting
          ? "Batch proposal withdrawn and all temporary time holds released."
          : "Batch proposal declined and all temporary time holds released.",
      );
      await refreshBatches();
    } catch (error) {
      setActionError(apiErrorMessage(error, "Could not update this batch proposal."));
    }
  };

  const draftSummary = useMemo(() => {
    let ordinaryTotal = 0;
    let proposedTotal = 0;
    let allValid = draftLessons.length === latestProposal.schedule.length;
    for (const lesson of draftLessons) {
      const ordinary = Math.round((ordinaryHourlyRateCents * lesson.durationMinutes) / 60);
      const priceCents = Math.round(Number(lesson.priceDollars) * 100);
      if (!lesson.date || !lesson.time || !lesson.scheduledAt || !Number.isFinite(priceCents) || priceCents < 100) {
        allValid = false;
      } else if (usesBulkPricing && ordinary - priceCents < 500) {
        allValid = false;
      }
      ordinaryTotal += ordinary;
      proposedTotal += Number.isFinite(priceCents) && priceCents > 0 ? priceCents : 0;
    }
    return { ordinaryTotal, proposedTotal, savings: Math.max(0, ordinaryTotal - proposedTotal), allValid };
  }, [draftLessons, latestProposal.schedule.length, ordinaryHourlyRateCents, usesBulkPricing]);

  const handleCounterSubmit = async () => {
    setActionError("");
    setActionNotice("");
    if (!draftSummary.allValid) {
      setActionError("Complete every lesson date, available time, and valid price before sending your counter-proposal.");
      return;
    }
    try {
      const bulkRateCents = bulkHourlyDollars.trim() ? Math.round(Number(bulkHourlyDollars) * 100) : null;
      await counterMutation.mutateAsync({
        batchId: batch.id,
        data: {
          expectedProposalVersion: latestProposal.version,
          bulkHourlyRateCents: bulkRateCents && Number.isFinite(bulkRateCents) ? bulkRateCents : null,
          lessons: draftLessons.map((lesson) => ({
            subject: lesson.subject,
            scheduledAt: lesson.scheduledAt,
            durationMinutes: lesson.durationMinutes as BookingBatchCounterLessonInput["durationMinutes"],
            lessonMode: lesson.lessonMode,
            priceCents: Math.round(Number(lesson.priceDollars) * 100),
          })),
        },
      });
      setCounterOpen(false);
      setActionNotice("Counter-proposal sent. All revised slots are reserved atomically while awaiting response.");
      await refreshBatches();
    } catch (error) {
      setActionError(apiErrorMessage(error, "Counter-proposal rejected. Previous batch reservations remain unchanged."));
    }
  };

  const statusLabel = isNegotiating
    ? isMyTurn
      ? "Action required"
      : `Awaiting ${batch.awaitingRole}`
    : batch.status.replaceAll("_", " ");

  const busy = acceptMutation.isPending || declineMutation.isPending || counterMutation.isPending;

  return (
    <article className="rounded-2xl border border-border bg-card p-4 space-y-3.5" data-testid={`batch-card-${batch.id}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-foreground">
            {mode === "parent" ? tutorName ?? `Tutor #${batch.tutorId}` : studentName ?? `Student #${batch.studentId}`}
          </h3>
          <p className="text-xs text-muted-foreground">
            {mode === "parent" ? "For " : "With "}
            {mode === "parent" ? studentName ?? `student #${batch.studentId}` : tutorName ?? `tutor #${batch.tutorId}`}
            {" · "}
            {latestProposal.schedule.length} lessons · {batch.proposals.length} proposal{batch.proposals.length === 1 ? "" : "s"}
          </p>
        </div>
        <span className={`rounded-full border px-2.5 py-1 text-[11px] font-semibold capitalize ${statusBadgeStyle(batch.status)}`}>
          {statusLabel}
        </span>
      </div>

      <ProposalDetailBlock proposal={latestProposal} mode={mode} isLatest />

      {actionNotice && (
        <div role="status" className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900">
          <ShieldCheck size={15} className="mt-0.5 shrink-0" />
          <span>{actionNotice}</span>
        </div>
      )}

      {actionError && (
        <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
          {actionError}
        </div>
      )}

      {isMyTurn && !counterOpen && (
        <div className="flex flex-wrap gap-2 pt-1">
          <button
            type="button"
            onClick={handleAccept}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-xl bg-primary px-3.5 py-2 text-xs font-bold text-primary-foreground hover:opacity-90 disabled:opacity-50"
            data-testid={`button-accept-batch-${batch.id}`}
          >
            <Check size={14} />
            {acceptMutation.isPending ? "Confirming…" : "Accept complete proposal"}
          </button>
          <button
            type="button"
            onClick={openCounterEditor}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-xl border border-border bg-background px-3.5 py-2 text-xs font-semibold text-foreground hover:border-primary disabled:opacity-50"
            data-testid={`button-counter-batch-${batch.id}`}
          >
            <Edit3 size={14} />
            Counter-propose
          </button>
          <button
            type="button"
            onClick={() => { setActionError(""); setConfirmDeclineOpen((open) => !open); }}
            disabled={busy}
            className="inline-flex items-center gap-1.5 rounded-xl border border-destructive/40 px-3.5 py-2 text-xs font-semibold text-destructive hover:bg-destructive/5 disabled:opacity-50"
            data-testid={`button-decline-batch-${batch.id}`}
          >
            <X size={14} />
            Decline
          </button>
        </div>
      )}

      {isProposerWaiting && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-muted/40 px-3 py-2.5 text-xs">
          <span className="text-muted-foreground">
            Waiting for the {batch.awaitingRole} to accept, decline, or counter-propose v{latestProposal.version}.
          </span>
          <button
            type="button"
            onClick={() => { setActionError(""); setConfirmDeclineOpen((open) => !open); }}
            disabled={busy}
            className="text-xs font-semibold text-destructive hover:underline disabled:opacity-50"
            data-testid={`button-withdraw-batch-${batch.id}`}
          >
            Withdraw batch
          </button>
        </div>
      )}

      {confirmDeclineOpen && isNegotiating && (
        <div className="rounded-xl border border-destructive/30 bg-destructive/5 p-3 space-y-2.5" data-testid={`confirm-decline-batch-${batch.id}`}>
          <p className="text-xs font-semibold text-foreground">
            {isProposerWaiting ? "Withdraw this pending batch?" : "Decline this batch proposal?"}
          </p>
          <p className="text-[11px] text-muted-foreground">
            All {latestProposal.schedule.length} temporary slot reservations and any simulated authorization will be released immediately.
          </p>
          <input
            type="text"
            value={declineReason}
            onChange={(event) => setDeclineReason(event.target.value)}
            placeholder="Optional note (e.g. need a different number of lessons)"
            maxLength={500}
            className="w-full rounded-lg border border-border bg-background px-2.5 py-2 text-xs text-foreground"
          />
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={handleDeclineOrWithdraw}
              disabled={busy}
              className="rounded-lg bg-destructive px-3 py-1.5 text-xs font-semibold text-destructive-foreground hover:opacity-90 disabled:opacity-50"
              data-testid={`button-confirm-decline-batch-${batch.id}`}
            >
              {declineMutation.isPending ? "Releasing…" : isProposerWaiting ? "Confirm withdrawal" : "Confirm decline"}
            </button>
            <button
              type="button"
              onClick={() => setConfirmDeclineOpen(false)}
              disabled={busy}
              className="rounded-lg border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {counterOpen && isMyTurn && (
        <div className="rounded-xl border border-primary/40 bg-muted/20 p-3.5 space-y-3" data-testid={`counter-form-batch-${batch.id}`}>
          <div className="flex items-start justify-between gap-2">
            <div>
              <h4 className="text-xs font-bold text-foreground">
                Counter-propose complete batch (v{latestProposal.version + 1})
              </h4>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                Revise any dates, start times, durations, or prices. All {latestProposal.schedule.length} lessons must be included; to change batch size, decline and create a new batch.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setCounterOpen(false)}
              aria-label="Close counter-proposal form"
              className="p-1 rounded-lg text-muted-foreground hover:text-foreground"
            >
              <X size={15} />
            </button>
          </div>

          {usesBulkPricing && (
            <label className="block text-xs text-muted-foreground">
              Optional bulk hourly rate (AUD/hr) — applies across all {draftLessons.length} lessons
              <input
                type="number"
                min="1"
                step="0.50"
                value={bulkHourlyDollars}
                onChange={(event) => applyBulkHourlyRate(event.target.value)}
                placeholder="Leave blank to edit per-lesson prices below"
                className="mt-1 w-full rounded-lg border border-border bg-card px-2.5 py-2 text-sm text-foreground"
                data-testid={`counter-bulk-hourly-${batch.id}`}
              />
            </label>
          )}

          <div className="space-y-2">
            {draftLessons.map((lesson, index) => (
              <CounterLessonEditorRow
                key={lesson.position}
                batchId={batch.id}
                tutorId={batch.tutorId}
                row={lesson}
                durations={durations}
                usesBulkPricing={usesBulkPricing}
                ordinaryHourlyRateCents={ordinaryHourlyRateCents}
                onChange={(next) =>
                  setDraftLessons((current) => current.map((item, idx) => (idx === index ? next : item)))
                }
              />
            ))}
          </div>

          <div className="rounded-xl bg-card border border-border p-3 space-y-1 text-xs">
            {usesBulkPricing && (
              <div className="flex justify-between">
                <span className="text-muted-foreground">Ordinary total</span>
                <span>{dollars(draftSummary.ordinaryTotal)}</span>
              </div>
            )}
            <div className="flex justify-between font-bold text-foreground">
              <span>Revised batch total</span>
              <span>{dollars(draftSummary.proposedTotal)}</span>
            </div>
            {usesBulkPricing && (
              <div className="flex justify-between text-emerald-700 font-medium">
                <span>Parent savings</span>
                <span>{dollars(draftSummary.savings)}</span>
              </div>
            )}
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={handleCounterSubmit}
              disabled={busy || !draftSummary.allValid}
              className="rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground hover:opacity-90 disabled:opacity-50"
              data-testid={`button-submit-counter-${batch.id}`}
            >
              {counterMutation.isPending ? "Validating & reserving all slots…" : "Send complete counter-proposal"}
            </button>
            <button
              type="button"
              onClick={() => setCounterOpen(false)}
              disabled={busy}
              className="rounded-xl border border-border bg-background px-3.5 py-2 text-xs font-medium text-foreground"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {previousProposals.length > 0 && (
        <div className="border-t border-border pt-2.5">
          <button
            type="button"
            onClick={() => setShowHistory((open) => !open)}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground"
            data-testid={`button-toggle-history-${batch.id}`}
          >
            <History size={13} />
            {showHistory ? "Hide" : "Show"} previous proposal history ({previousProposals.length})
            {showHistory ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </button>
          {showHistory && (
            <div className="mt-2.5 space-y-2" data-testid={`batch-history-${batch.id}`}>
              {previousProposals.map((proposal) => (
                <ProposalDetailBlock
                  key={proposal.version}
                  proposal={proposal}
                  mode={mode}
                  isLatest={false}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {batch.status === "confirmed" && (
        <ConfirmedBatchLessonsPanel batch={batch} role={mode} />
      )}

      {mode === "parent" && isMyTurn && availableCreditCents > 0 && (
        <label className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs text-emerald-950">
          <input
            type="checkbox"
            checked={applyCredits}
            onChange={(e) => setApplyCredits(e.target.checked)}
            className="rounded border-emerald-400"
          />
          <span>
            Apply up to <strong>{dollars(Math.min(availableCreditCents, latestProposal.totalAmountCents))}</strong> of your {dollars(availableCreditCents)} parent account credits (after bulk discount)
          </span>
        </label>
      )}

      <p className="flex items-start gap-1.5 text-[11px] text-muted-foreground">
        <Clock3 size={12} className="mt-0.5 shrink-0" />
        {batch.creditAppliedCents > 0
          ? `Funding: ${dollars(batch.creditAppliedCents)} parent credits + ${dollars(batch.cardAmountCents)} simulated card. `
          : ""}
        {batch.paymentStatus === "captured"
          ? "Simulated beta payment captured on mutual agreement (no real card charged)."
          : batch.paymentStatus === "authorized"
            ? "Simulated beta authorization held; captured only once both parties agree."
            : batch.paymentStatus === "released"
              ? "Previous simulated authorization was released."
              : "No payment authorized yet; simulated payment is recorded when the parent agrees."}
      </p>
    </article>
  );
}
