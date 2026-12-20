import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/context/AuthContext";
import { Link } from "wouter";
import { useListTutors, useListSessions, useCompleteSession, useCancelSession, useDecideSessionRequest } from "@workspace/api-client-react";
import { getListSessionsQueryKey } from "@workspace/api-client-react";
import { invalidateBookingQueries, apiErrorMessage, formatInZone, lessonModeLabel, timeLeft } from "@/lib/bookingRequests";
import { useQueryClient } from "@tanstack/react-query";
import StatusBadge from "@/components/StatusBadge";
import { Calendar, Hourglass, CheckCircle, X, Download, FileText, Sparkles, TrendingUp, Star, ClipboardList } from "lucide-react";
import { format, parseISO } from "date-fns";
import { useQuery } from "@tanstack/react-query";
import { PROGRESS_NOTE_HEADINGS, parseGuidedProgressNotes, serializeGuidedProgressNotes, type GuidedProgressNotes } from "@/lib/guidedProgressNotes";
import { SessionModeLocation, SessionParentContact, SessionStudentLink } from "@/components/tutor/SessionContext";
import TutorSessionsCalendar from "@/components/tutor/TutorSessionsCalendar";
import { BookingBatchComposer, BookingBatchList } from "@/components/booking/BookingBatchPanel";

function getToken() { return localStorage.getItem("scholix_token") ?? ""; }

interface InvoiceData {
  id: number;
  sessionId: number;
  studentId: number;
  parentId?: number | null;
  totalAmount: number;
  platformCommission: number;
  tutorEarnings: number;
  commissionRate: number;
  commissionTier?: string;
  isCommissionFree?: boolean;
  generatedAt: string;
  tutorName: string;
  studentName: string;
  parentName?: string | null;
  parentEmail?: string | null;
  parentPhone?: string | null;
  subject: string;
  durationMinutes: number;
}

function tierLabel(tier?: string) {
  switch (tier) {
    case "first_student_free": return "First student: always commission-free";
    case "first_session_free": return "First session with this student: commission-free";
    case "admin_waived": return "Admin-approved: commission-free";
    case "growth": return "Growth tier (10+ sessions)";
    case "established": return "Established tier (25+ sessions)";
    case "expert": return "Expert tier (50+ sessions)";
    default: return "Standard rate";
  }
}

function InvoiceModal({ invoice, onClose, onLogProgress }: {
  invoice: InvoiceData;
  onClose: () => void;
  onLogProgress: () => void;
}) {
  const [downloading, setDownloading] = useState(false);
  const isFree = invoice.isCommissionFree;
  const commPct = Math.round((invoice.commissionRate ?? 0.3) * 100);

  const handleDownload = async () => {
    setDownloading(true);
    try {
      const res = await fetch(`/api/invoices/${invoice.id}/pdf`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      if (!res.ok) throw new Error("PDF generation failed");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `scholix-invoice-${invoice.id}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      alert("Could not generate PDF. Please try again.");
    } finally {
      setDownloading(false);
    }
  };

  const generatedDate = format(parseISO(invoice.generatedAt), "d MMMM yyyy");

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-4 bg-black/50 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="w-full max-w-sm bg-card border border-card-border rounded-2xl shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="bg-sidebar px-5 py-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-white/10 flex items-center justify-center">
                <FileText size={15} className="text-white" />
              </div>
              <div>
                <p className="text-white font-bold text-sm leading-tight">Invoice Generated</p>
                <p className="text-white/50 text-[11px]">#{String(invoice.id).padStart(5, "0")} · {generatedDate}</p>
              </div>
            </div>
            <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-white/10 transition-colors">
              <X size={16} className="text-white/70" />
            </button>
          </div>
        </div>

        {/* Free session banner */}
        {isFree && (
          <div className="px-5 py-2.5 bg-accent/10 border-b border-accent/20 flex items-center gap-2">
            <Sparkles size={13} className="text-accent shrink-0" />
            <p className="text-[12px] font-semibold text-accent leading-tight">
              First session: No platform fee. You keep 100%
            </p>
          </div>
        )}

        <div className="px-5 py-4 border-b border-border">
          <div className="flex items-center gap-2 mb-3">
            <CheckCircle size={14} className="text-accent" />
            <span className="text-xs font-semibold text-accent uppercase tracking-wide">Session Complete</span>
          </div>
          <div className="space-y-2">
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">Subject</span>
              <span className="font-semibold text-foreground">{invoice.subject}</span>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">Student</span>
              <Link href={`/tutor/students?student=${invoice.studentId}`} className="font-medium text-foreground hover:text-primary hover:underline">{invoice.studentName}</Link>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">Duration</span>
              <span className="font-medium text-foreground">{invoice.durationMinutes} min</span>
            </div>
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">Tutor</span>
              <span className="font-medium text-foreground">{invoice.tutorName}</span>
            </div>
          </div>
          {(invoice.parentName || invoice.parentEmail || invoice.parentPhone) && (
            <div className="mt-3 rounded-lg bg-muted/40 p-3">
              <p className="text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">Parent / guardian</p>
          {invoice.parentName && invoice.parentId ? (
            <Link href={`/tutor/parents/${invoice.parentId}`} className="mt-1 block text-xs font-semibold text-foreground hover:text-primary hover:underline">
              {invoice.parentName}
            </Link>
          ) : invoice.parentName ? (
            <p className="mt-1 text-xs font-semibold text-foreground">{invoice.parentName}</p>
          ) : null}
              <div className="mt-1 flex flex-wrap gap-x-3 text-[11px]">
                {invoice.parentEmail && <a href={`mailto:${invoice.parentEmail}`} className="text-primary hover:underline">{invoice.parentEmail}</a>}
                {invoice.parentPhone && <a href={`tel:${invoice.parentPhone}`} className="text-primary hover:underline">{invoice.parentPhone}</a>}
              </div>
            </div>
          )}
        </div>

        {/* Earnings breakdown */}
        <div className="px-5 py-4 bg-muted/40 border-b border-border space-y-2">
          <div className="flex justify-between text-sm">
            <span className="text-muted-foreground">Total charged</span>
            <span className="font-semibold text-foreground">${invoice.totalAmount.toFixed(2)}</span>
          </div>
          <div className="flex justify-between text-sm">
            <span className="text-muted-foreground">
              Platform fee
              {isFree ? " (0%: commission-free)" : ` (${commPct}%)`}
            </span>
            <span className={`font-semibold ${isFree ? "text-accent" : "text-destructive"}`}>
              {isFree ? "FREE" : `−$${invoice.platformCommission.toFixed(2)}`}
            </span>
          </div>
          <div className="flex justify-between text-sm border-t border-border pt-2">
            <span className="font-semibold text-foreground">You receive</span>
            <span className="text-xl font-bold text-accent">${invoice.tutorEarnings.toFixed(2)}</span>
          </div>
          <p className="text-[10px] text-muted-foreground">{tierLabel(invoice.commissionTier)}</p>
        </div>

        <div className="px-5 py-4 flex gap-2.5">
          <button
            onClick={handleDownload}
            disabled={downloading}
            className="flex-1 flex items-center justify-center gap-2 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold hover:opacity-90 disabled:opacity-60 transition-opacity"
          >
            <Download size={14} />
            {downloading ? "Generating…" : "Download PDF"}
          </button>
          <button
            onClick={onLogProgress}
            className="py-2.5 px-3 rounded-xl border border-border text-sm font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors flex items-center gap-1.5"
          >
            <ClipboardList size={14} />
            Log
          </button>
        </div>
      </div>
    </div>
  );
}

function ProgressModal({ sessionId, studentName, onClose }: {
  sessionId: number;
  studentName: string;
  onClose: () => void;
}) {
  const [score, setScore] = useState(7);
  const [notes, setNotes] = useState<GuidedProgressNotes>(["", "", ""]);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState("");
  const initialized = useRef(false);
  const progress = useQuery<{ score: number; notes: string | null } | null>({
    queryKey: ["tutor", "session-progress", sessionId],
    refetchOnMount: "always",
    queryFn: async () => {
      const response = await fetch(`/api/sessions/${sessionId}/progress`, {
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      if (!response.ok) throw new Error("Could not load the saved progress notes.");
      return response.json();
    },
  });

  useEffect(() => {
    if (!progress.isSuccess || progress.isFetching || initialized.current) return;
    initialized.current = true;
    if (progress.data) {
      setScore(progress.data.score);
      setNotes(parseGuidedProgressNotes(progress.data.notes));
    }
  }, [progress.data, progress.isSuccess]);

  const handleSave = async () => {
    setSaving(true);
    setSaveError("");
    try {
      const response = await fetch(`/api/sessions/${sessionId}/progress`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${getToken()}` },
        body: JSON.stringify({ score, notes: serializeGuidedProgressNotes(notes) }),
      });
      if (!response.ok) throw new Error("Could not save progress. Please try again.");
      setSaved(true);
      setTimeout(onClose, 1200);
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : "Could not save progress. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  const scoreDot = score <= 3 ? "bg-red-500" : score <= 5 ? "bg-amber-400" : score <= 7 ? "bg-emerald-500" : "bg-brand-gold";
  const scoreLabel = score <= 3 ? "Needs support" : score <= 5 ? "Developing" : score <= 7 ? "On track" : "Excelling";

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center p-4 bg-black/60 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl max-h-[90vh] overflow-y-auto bg-card border border-card-border rounded-2xl shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 pt-5 pb-3 border-b border-border flex items-center justify-between">
          <div>
            <h2 className="text-base font-bold text-foreground">Log Progress</h2>
            <p className="text-xs text-muted-foreground mt-0.5">
              How did <span className="font-medium text-foreground">{studentName}</span> do?
            </p>
          </div>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-muted transition-colors">
            <X size={16} className="text-muted-foreground" />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {saved ? (
            <div className="flex flex-col items-center gap-3 py-4">
              <CheckCircle size={32} className="text-accent" />
              <p className="text-sm font-semibold text-foreground">Progress saved!</p>
            </div>
          ) : (
            <>
              <div>
                <label className="block text-xs font-medium text-foreground mb-3">
                  Progress score: <span className="text-primary">{score}/10</span> <span className={`inline-block w-2 h-2 rounded-full align-middle ${scoreDot}`} aria-hidden="true" /> <span className="text-muted-foreground font-normal">{scoreLabel}</span>
                </label>
                <div className="flex items-center gap-3">
                  <span className="text-xs text-muted-foreground">1</span>
                  <input
                    type="range"
                    min={1}
                    max={10}
                    value={score}
                    onChange={(e) => setScore(parseInt(e.target.value))}
                    className="flex-1 h-2 rounded-full accent-primary"
                  />
                  <span className="text-xs text-muted-foreground">10</span>
                </div>
                <div className="flex justify-between mt-1.5">
                  {[1,2,3,4,5,6,7,8,9,10].map((n) => (
                    <button
                      key={n}
                      onClick={() => setScore(n)}
                      className={`w-6 h-6 rounded-full text-[10px] font-bold transition-all ${
                        score === n ? "bg-primary text-white" : "bg-muted text-muted-foreground hover:bg-primary/20"
                      }`}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>

              {progress.isLoading ? (
                <div role="status" className="text-xs text-muted-foreground">Loading previously saved progress…</div>
              ) : progress.isError ? (
                <div role="alert" className="rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
                  {progress.error instanceof Error ? progress.error.message : "Saved progress could not be loaded."}
                  <button type="button" onClick={() => void progress.refetch()} className="ml-2 underline">Try again</button>
                </div>
              ) : (
                <div className="space-y-3">
                  {PROGRESS_NOTE_HEADINGS.map((heading, index) => (
                    <label key={heading} className="block text-xs font-medium text-foreground">
                      {heading}
                      <textarea
                        value={notes[index]}
                        onChange={(e) => setNotes((current) => current.map((section, i) => i === index ? e.target.value : section) as GuidedProgressNotes)}
                        placeholder={["Summarise the topics and activities covered.", "Note any practice or tasks to complete before next session.", "Add the focus or topic for the next lesson."][index]}
                        rows={2}
                        maxLength={2000}
                        className="mt-1.5 w-full resize-y rounded-lg border border-input bg-background px-3 py-2.5 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-ring"
                      />
                    </label>
                  ))}
                  <p className="text-[10px] text-muted-foreground">Older unstructured notes are kept in the first section when edited.</p>
                  <div className="rounded-lg border border-border bg-muted/40 px-3 py-2.5 text-[11px] leading-relaxed text-muted-foreground">
                    <p className="font-semibold text-foreground">Homework and parent follow-up</p>
                    <p className="mt-1">
                      Set one clear, manageable task and include how or when it should be completed. After the lesson,
                      send the parent or family group a short recap with the topic covered, homework, and next lesson focus.
                    </p>
                  </div>
                </div>
              )}

              {saveError && <p role="alert" className="text-xs text-destructive">{saveError}</p>}

              <div className="flex gap-2">
                <button
                  onClick={onClose}
                  className="flex-1 py-2.5 rounded-xl border border-border text-sm font-medium text-muted-foreground hover:bg-muted transition-colors"
                >
                  Skip
                </button>
                <button
                  onClick={handleSave}
                  disabled={saving || progress.isLoading || progress.isError}
                  className="flex-1 py-2.5 rounded-xl bg-primary text-primary-foreground text-sm font-semibold hover:opacity-90 disabled:opacity-60 transition-opacity flex items-center justify-center gap-1.5"
                >
                  <Star size={13} />
                  {saving ? "Saving…" : "Save Progress"}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default function TutorSessions() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const tutors = useListTutors();
  const tutorProfile = tutors.data?.find((t) => t.userId === user?.id);
  const tutorId = tutorProfile?.id;

  const sessions = useListSessions(tutorId ? { tutorId } : undefined, {
    query: {
      enabled: !!tutorId,
      queryKey: getListSessionsQueryKey(tutorId ? { tutorId } : undefined),
      refetchInterval: 30_000,
      refetchOnMount: "always",
    },
  });
  const offerSessions = useListSessions({ status: "pending_payment" }, {
    query: {
      enabled: !!tutorId,
      queryKey: getListSessionsQueryKey({ status: "pending_payment" }),
      refetchInterval: 30_000,
      refetchOnMount: "always",
      refetchOnWindowFocus: true,
    },
  });
  const decideMutation = useDecideSessionRequest();
  const [decidingId, setDecidingId] = useState<number | null>(null);
  const [decision, setDecision] = useState<{ id: number; ok: boolean; msg: string } | null>(null);
  const completeMutation = useCompleteSession();
  const cancelMutation = useCancelSession();
  const [invoice, setInvoice] = useState<InvoiceData | null>(null);
  const [progressSession, setProgressSession] = useState<{ id: number; studentName: string } | null>(null);
  const [filter, setFilter] = useState<"all" | "scheduled" | "completed">("all");
  const [withdrawingOfferId, setWithdrawingOfferId] = useState<number | null>(null);
  const [offerError, setOfferError] = useState("");

  const requests = (sessions.data ?? [])
    .filter((s) => !s.batchId && s.status === "pending_confirmation")
    .sort((a, b) => new Date(a.requestExpiresAt ?? a.scheduledAt).getTime() - new Date(b.requestExpiresAt ?? b.scheduledAt).getTime());
  const tutorOffers = (offerSessions.data ?? [])
    .filter((s) => !s.batchId && !!s.tutorConfirmedAt && !!s.requestExpiresAt && Date.parse(s.requestExpiresAt) > Date.now())
    .sort((a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime());

  const handleDecide = (sessionId: number, d: "accept" | "decline") => {
    if (d === "decline" && !confirm("Decline this request? The parent's simulated hold will be released.")) return;
    setDecidingId(sessionId);
    setDecision(null);
    decideMutation.mutate({ sessionId, data: { decision: d } }, {
      onSuccess: () => {
        setDecision({ id: sessionId, ok: true, msg: d === "accept" ? "Accepted. The lesson is scheduled." : "Declined. The hold has been released." });
        invalidateBookingQueries(qc);
      },
      onError: (err) => {
        setDecision({ id: sessionId, ok: false, msg: apiErrorMessage(err, "Could not record your decision. The request may have expired or been withdrawn.") });
        invalidateBookingQueries(qc);
      },
      onSettled: () => setDecidingId(null),
    });
  };

  const filtered = sessions.data
    ?.filter((s) => !s.batchId && s.status !== "pending_confirmation" && s.status !== "pending_payment")
    .filter((s) => filter === "all" || s.status === filter)
    .sort((a, b) => new Date(b.scheduledAt).getTime() - new Date(a.scheduledAt).getTime()) ?? [];

  const handleComplete = (sessionId: number) => {
    completeMutation.mutate({ sessionId }, {
      onSuccess: (data) => {
        invalidateBookingQueries(qc);
        const inv = data.invoice as InvoiceData;
        setInvoice(inv);
      },
    });
  };

  const handleCancel = (sessionId: number) => {
    if (!confirm("Cancel this session?")) return;
    cancelMutation.mutate({ sessionId }, {
      onSuccess: () => invalidateBookingQueries(qc),
    });
  };

  const handleWithdrawOffer = (sessionId: number) => {
    if (!confirm("Withdraw this lesson offer? The time will become available to other families.")) return;
    setOfferError("");
    setWithdrawingOfferId(sessionId);
    cancelMutation.mutate({ sessionId }, {
      onSuccess: () => invalidateBookingQueries(qc),
      onError: (err) => setOfferError(apiErrorMessage(err, "Could not withdraw this offer. Refresh and try again.")),
      onSettled: () => setWithdrawingOfferId(null),
    });
  };

  const handleLogProgress = () => {
    if (!invoice) return;
    const s = sessions.data?.find((s) => s.id === invoice.sessionId);
    setProgressSession({ id: invoice.sessionId, studentName: invoice.studentName });
    setInvoice(null);
  };

  return (
    <div className="p-4 md:p-6 max-w-5xl mx-auto">
      {invoice && (
        <InvoiceModal
          invoice={invoice}
          onClose={() => setInvoice(null)}
          onLogProgress={handleLogProgress}
        />
      )}
      {progressSession && (
        <ProgressModal
          sessionId={progressSession.id}
          studentName={progressSession.studentName}
          onClose={() => setProgressSession(null)}
        />
      )}

      <div className="mb-6">
        <h1 className="text-xl font-bold text-foreground">My Sessions</h1>
        <p className="text-sm text-muted-foreground mt-0.5">{sessions.data?.length ?? 0} total sessions</p>
      </div>

      <section className="max-w-2xl mx-auto mb-8 space-y-4" data-testid="section-tutor-batches">
        <div>
          <h2 className="text-sm font-semibold text-foreground">Batch requests and offers</h2>
          <p className="text-xs text-muted-foreground mt-0.5">See full schedules, expiry and simulated authorization. No batch decision or negotiation is available in Phase 2.</p>
        </div>
        {tutorId && tutorProfile && (
          <BookingBatchComposer
            mode="tutor"
            tutorId={tutorId}
            hourlyRate={tutorProfile.hourlyRate}
            bulkHourlyRate={tutorProfile.bulkHourlyRate ?? null}
            allowedDurations={tutorProfile.sessionDurations?.length ? tutorProfile.sessionDurations : [60, 90]}
            teachingMode={tutorProfile.teachingMode === "online" || tutorProfile.teachingMode === "in_person" ? tutorProfile.teachingMode : "both"}
            tutorName={`${tutorProfile.firstName} ${tutorProfile.lastName}`}
          />
        )}
        <BookingBatchList mode="tutor" />
      </section>

      <TutorSessionsCalendar
        tutorId={tutorId}
        sessions={sessions.data ?? []}
        sessionsLoading={sessions.isLoading}
        sessionsError={sessions.isError}
        onRetrySessions={() => void sessions.refetch()}
      />

      <div className="max-w-lg mx-auto mb-6" id="offers" data-testid="section-tutor-offers">
        <div className="flex items-center justify-between gap-2 mb-3">
          <h2 className="text-sm font-semibold text-foreground flex items-center gap-1.5">
            <Hourglass size={14} className="text-amber-700" /> Offers awaiting a family
            {tutorOffers.length > 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-bold">
                {tutorOffers.length}
              </span>
            )}
          </h2>
          <span className="text-[11px] text-muted-foreground">Refreshes every 30s</span>
        </div>
        {offerSessions.isLoading ? (
          <div role="status" className="rounded-xl border border-border bg-card p-4 text-xs text-muted-foreground">
            Checking for your active offers…
          </div>
        ) : offerSessions.isError ? (
          <div className="rounded-xl border border-border bg-card p-4 text-center">
            <p className="text-xs text-muted-foreground">We could not load your lesson offers.</p>
            <button
              type="button"
              onClick={() => void offerSessions.refetch()}
              className="mt-2 rounded-lg border border-border px-3 py-1.5 text-xs font-semibold hover:bg-muted"
            >
              Try again
            </button>
          </div>
        ) : tutorOffers.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-card p-4 text-center text-xs text-muted-foreground">
            Offers you send from Students appear here until the family accepts, declines, or the offer expires.
          </div>
        ) : (
          <div className="space-y-2">
            {tutorOffers.map((session) => {
              const left = timeLeft(session.requestExpiresAt);
              const busy = withdrawingOfferId === session.id;
              return (
                <article key={session.id} className="rounded-xl border border-amber-200 bg-card p-4" data-testid={`card-tutor-offer-${session.id}`}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-foreground">{session.subject}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        <SessionStudentLink studentId={session.studentId} studentName={session.studentName} />
                      </p>
                      <div className="mt-1">
                        <SessionParentContact parentId={session.parentId} studentId={session.studentId} parentName={session.parentName} parentEmail={session.parentEmail} parentPhone={session.parentPhone} />
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {formatInZone(session.scheduledAt)} · {session.durationMinutes} min · {lessonModeLabel(session.lessonMode)}
                      </p>
                    </div>
                    <span className="shrink-0 rounded-full bg-amber-100 px-2 py-1 text-[10px] font-semibold text-amber-800">
                      Awaiting family
                    </span>
                  </div>
                  <div className="mt-3 flex items-center justify-between gap-3 border-t border-border pt-3">
                    <p className="text-[11px] text-muted-foreground">
                      Held until {session.requestExpiresAt ? formatInZone(session.requestExpiresAt) : "expiry"}{left ? ` · ${left}` : ""}
                    </p>
                    <button
                      type="button"
                      onClick={() => handleWithdrawOffer(session.id)}
                      disabled={busy}
                      className="shrink-0 rounded-lg border border-border px-3 py-1.5 text-xs font-semibold text-muted-foreground transition-colors hover:border-destructive/40 hover:text-destructive disabled:opacity-60"
                      data-testid={`button-withdraw-offer-${session.id}`}
                    >
                      {busy ? "Withdrawing…" : "Withdraw offer"}
                    </button>
                  </div>
                  {offerError && withdrawingOfferId === session.id && (
                    <p className="mt-2 text-xs text-destructive" role="alert">{offerError}</p>
                  )}
                </article>
              );
            })}
          </div>
        )}
        {offerError && withdrawingOfferId === null && (
          <p className="mt-2 text-xs text-destructive" role="alert">{offerError}</p>
        )}
      </div>

      <div className="max-w-lg mx-auto">
      {decision && !requests.some((r) => r.id === decision.id) && (
        <div role="status" className={`mb-4 p-3 rounded-xl text-xs font-medium animate-in fade-in slide-in-from-top-1 duration-300 ${decision.ok ? "bg-accent/10 text-accent" : "bg-destructive/10 text-destructive"}`} data-testid="text-decision-result">
          {decision.msg}
        </div>
      )}

      <div className="mb-6" id="requests" data-testid="section-requests">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-semibold text-foreground flex items-center gap-1.5">
            <Hourglass size={14} className="text-amber-700" /> Booking requests
            {requests.length > 0 && <span className="px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-bold">{requests.length}</span>}
          </h2>
          <span className="text-[11px] text-muted-foreground">Refreshes every 30s</span>
        </div>
        {sessions.isError ? (
          <div className="bg-card border border-card-border rounded-xl p-4 text-center">
            <p className="text-sm text-muted-foreground">We could not load your requests.</p>
            <button onClick={() => sessions.refetch()} className="mt-2 px-3 py-1.5 rounded-lg border border-border text-xs font-semibold hover:bg-muted transition-colors">Try again</button>
          </div>
        ) : requests.length === 0 ? (
          <div className="bg-card border border-dashed border-border rounded-xl p-4 text-center text-xs text-muted-foreground">
            No requests waiting. New requests appear here and must be accepted before they expire.
          </div>
        ) : (
          <div className="space-y-2">
            {requests.map((session) => {
              const left = timeLeft(session.requestExpiresAt);
              const busy = decidingId === session.id;
              return (
                <div key={session.id} className="bg-card border border-amber-200 rounded-xl p-4 animate-in fade-in slide-in-from-top-1 duration-300" data-testid={`card-request-${session.id}`}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold text-foreground">{session.subject}</p>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      <SessionStudentLink studentId={session.studentId} studentName={session.studentName} />
                    </p>
                    <div className="mt-1">
                      <SessionParentContact parentId={session.parentId} studentId={session.studentId} parentName={session.parentName} parentEmail={session.parentEmail} parentPhone={session.parentPhone} />
                    </div>
                    <div className="mt-2">
                      <SessionModeLocation
                        sessionId={session.id}
                        studentId={session.studentId}
                        studentName={session.studentName}
                        lessonMode={session.lessonMode ?? null}
                        locationAddress={session.locationAddress}
                        status={session.status}
                        compact
                      />
                    </div>
                      <p className="text-xs text-muted-foreground mt-1">{formatInZone(session.scheduledAt)} · {session.durationMinutes}min</p>
                    </div>
                    <div className="flex flex-col items-end gap-1 shrink-0">
                      <StatusBadge status={session.status} />
                      <span className="text-xs font-semibold text-foreground">${session.totalAmount.toFixed(2)}</span>
                      <span className="text-[10px] text-muted-foreground">beta hold</span>
                    </div>
                  </div>
                  {session.requestExpiresAt && (
                    <p className="text-[11px] text-amber-800 mt-2">
                      Respond by {formatInZone(session.requestExpiresAt)}{left ? ` (${left})` : ""}. Otherwise it expires and the hold is released.
                    </p>
                  )}
                  <div className="flex gap-2 pt-3 mt-3 border-t border-border">
                    <button
                      onClick={() => handleDecide(session.id, "accept")}
                      disabled={busy}
                      className="flex-1 py-2 rounded-lg bg-accent text-white text-xs font-semibold hover:opacity-90 active:scale-[0.98] disabled:opacity-60 transition-all flex items-center justify-center gap-1.5"
                      data-testid={`button-accept-${session.id}`}
                    >
                      <CheckCircle size={13} /> {busy ? "Saving..." : "Accept"}
                    </button>
                    <button
                      onClick={() => handleDecide(session.id, "decline")}
                      disabled={busy}
                      className="py-2 px-3 rounded-lg border border-border text-xs font-medium text-muted-foreground hover:text-destructive hover:border-destructive/40 disabled:opacity-60 transition-colors"
                      data-testid={`button-decline-${session.id}`}
                    >
                      Decline
                    </button>
                  </div>
                  {decision?.id === session.id && !decision.ok && <p className="text-xs text-destructive mt-2" role="alert">{decision.msg}</p>}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex gap-1 mb-4 p-1 bg-muted rounded-xl">
        {(["all", "scheduled", "completed"] as const).map((f) => (
          <button
            key={f}
            onClick={() => setFilter(f)}
            data-testid={`button-session-filter-${f}`}
            className={`flex-1 py-1.5 px-2 rounded-lg text-xs font-medium capitalize transition-all ${
              filter === f ? "bg-card shadow-xs text-foreground" : "text-muted-foreground"
            }`}
          >
            {f}
          </button>
        ))}
      </div>

      {sessions.isLoading ? (
        <div className="space-y-3">
          {[1, 2, 3].map((i) => <div key={i} className="h-28 rounded-xl bg-muted animate-pulse" />)}
        </div>
      ) : filtered.length === 0 ? (
        <div className="bg-card border border-card-border rounded-xl p-8 text-center">
          <Calendar size={32} className="text-muted-foreground mx-auto mb-3" />
          <p className="text-sm font-medium text-foreground">No sessions found</p>
        </div>
      ) : (
        <div className="space-y-3">
          {filtered.map((session) => {
            const isFree = (session as any).isCommissionFree;
            return (
              <div key={session.id} className="bg-card border border-card-border rounded-xl p-4">
                <div className="flex items-start justify-between gap-2 mb-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="text-sm font-semibold text-foreground">{session.subject}</p>
                      {isFree && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-accent/10 text-accent text-[10px] font-semibold">
                          <Sparkles size={9} /> No platform fee
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      <SessionStudentLink studentId={session.studentId} studentName={session.studentName} />
                    </p>
                    <div className="mt-1">
                      <SessionParentContact parentId={session.parentId} studentId={session.studentId} parentName={session.parentName} parentEmail={session.parentEmail} parentPhone={session.parentPhone} />
                    </div>
                    <div className="mt-2">
                      <SessionModeLocation
                        sessionId={session.id}
                        studentId={session.studentId}
                        studentName={session.studentName}
                        lessonMode={session.lessonMode ?? null}
                        locationAddress={session.locationAddress}
                        status={session.status}
                        compact
                      />
                    </div>
                    <p className="text-xs text-muted-foreground mt-1">
                      {formatInZone(session.scheduledAt)} · {session.durationMinutes}min
                    </p>
                  </div>
                  <div className="flex flex-col items-end gap-1 shrink-0">
                    <StatusBadge status={session.status} />
                    <span className="text-xs font-semibold text-foreground">${session.totalAmount.toFixed(0)}</span>
                    {session.isPaid && <span className="text-[10px] text-accent font-medium">Beta payment simulated</span>}
                  </div>
                </div>
                {session.status === "scheduled" && (
                  <div className="flex gap-2 pt-2 border-t border-border">
                    <button
                      onClick={() => handleComplete(session.id)}
                      disabled={completeMutation.isPending}
                      className="flex-1 py-2 rounded-lg bg-accent text-white text-xs font-semibold hover:opacity-90 disabled:opacity-60 transition-opacity flex items-center justify-center gap-1.5"
                    >
                      <CheckCircle size={13} />
                      {completeMutation.isPending ? "Completing…" : "Mark Complete"}
                    </button>
                    <button
                      onClick={() => handleCancel(session.id)}
                      disabled={cancelMutation.isPending}
                      className="py-2 px-3 rounded-lg border border-border text-xs font-medium text-muted-foreground hover:text-destructive hover:border-destructive/40 transition-colors"
                    >
                      Cancel
                    </button>
                  </div>
                )}
                {session.status === "completed" && (
                  <div className="pt-2 border-t border-border">
                    <button
                      onClick={() => setProgressSession({ id: session.id, studentName: session.studentName ?? "Student" })}
                      className="w-full py-2 rounded-lg border border-border text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground transition-colors flex items-center justify-center gap-1.5"
                    >
                      <TrendingUp size={12} />
                      Log Progress
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      </div>
    </div>
  );
}
