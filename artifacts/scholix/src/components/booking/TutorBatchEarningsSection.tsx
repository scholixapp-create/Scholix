import { useEffect, useState } from "react";
import { AlertTriangle, ArrowRightLeft, Building2, Clock, DollarSign, Wallet } from "lucide-react";

type TutorLedgerResponse = {
  currency: string;
  pendingCents: number;
  earnedNotTransferredCents: number;
  transferredNotPaidToBankCents: number;
  paidToBankCents: number;
  negativeBalanceCents: number;
  commissionDeductedCents: number;
  completedLessonEarningsCents: number;
  lateCancelEarningsCents: number;
  noShowEarningsCents: number;
  adjustmentsCents: number;
  lessons: Array<{
    sessionId: number;
    batchId: number;
    batchPosition: number;
    subject: string;
    scheduledAt: string;
    status: string;
    cancellationReason: string | null;
    lessonPriceCents: number;
    commissionCents: number;
    effectiveCommissionRateBps: number;
    commissionExempt: boolean;
    tutorEarningsCents: number;
    earningState: "pending" | "earned" | "transferred" | "refunded_or_credited";
  }>;
  payouts: Array<{
    id: number;
    periodStart: string;
    periodEnd: string;
    amountCents: number;
    transferStatus: string;
    bankPayoutStatus: string;
    bankPaidAt: string | null;
    createdAt: string;
  }>;
  receivables: Array<{
    id: number;
    originalAmountCents: number;
    remainingAmountCents: number;
    status: string;
    reason: string;
    createdAt: string;
  }>;
};

function aud(cents: number): string {
  const abs = Math.abs(cents);
  return `${cents < 0 ? "-" : ""}$${(abs / 100).toFixed(2)}`;
}

export function TutorBatchEarningsSection() {
  const [data, setData] = useState<TutorLedgerResponse | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const token = localStorage.getItem("scholix_token") ?? "";
    if (!token) { setLoading(false); return; }
    fetch(`${import.meta.env.BASE_URL}api/tutor/earnings-ledger`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => { setData(json); setLoading(false); })
      .catch(() => setLoading(false));
  }, []);

  if (loading || !data) return null;

  return (
    <section className="space-y-4 mt-6" data-testid="section-tutor-earnings-ledger">
      <div>
        <h2 className="text-base font-bold text-foreground">Batch Earnings, Transfers &amp; Payouts</h2>
        <p className="text-xs text-muted-foreground mt-0.5">
          Earnings accrue per lesson when completed, late-cancelled (&lt;24h), or recorded as a no-show. Transfers and bank payouts are tracked separately (simulated in beta).
        </p>
      </div>

      {data.negativeBalanceCents > 0 && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-3.5 flex items-start gap-2.5 text-xs text-amber-950">
          <AlertTriangle size={16} className="text-amber-700 shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold">Outstanding receivable balance: {aud(data.negativeBalanceCents)}</p>
            <p className="mt-0.5 text-amber-900">
              This balance will be offset against future eligible earnings during fortnightly payout preparation. No unapproved bank debits are initiated.
            </p>
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="rounded-xl border border-card-border bg-card p-3.5">
          <div className="flex items-center justify-between text-xs text-muted-foreground mb-1">
            <span>Pending (upcoming)</span>
            <Clock size={14} />
          </div>
          <p className="text-lg font-bold text-foreground">{aud(data.pendingCents)}</p>
          <p className="text-[11px] text-muted-foreground">Future scheduled lessons</p>
        </div>

        <div className="rounded-xl border border-primary/25 bg-primary/5 p-3.5">
          <div className="flex items-center justify-between text-xs text-primary mb-1">
            <span>Earned (untransferred)</span>
            <Wallet size={14} />
          </div>
          <p className="text-lg font-bold text-foreground">{aud(data.earnedNotTransferredCents)}</p>
          <p className="text-[11px] text-muted-foreground">Ready for fortnightly transfer</p>
        </div>

        <div className="rounded-xl border border-card-border bg-card p-3.5">
          <div className="flex items-center justify-between text-xs text-muted-foreground mb-1">
            <span>Transferred</span>
            <ArrowRightLeft size={14} />
          </div>
          <p className="text-lg font-bold text-foreground">{aud(data.transferredNotPaidToBankCents)}</p>
          <p className="text-[11px] text-muted-foreground">Awaiting bank payout</p>
        </div>

        <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-3.5">
          <div className="flex items-center justify-between text-xs text-emerald-800 mb-1">
            <span>Paid to bank</span>
            <Building2 size={14} />
          </div>
          <p className="text-lg font-bold text-emerald-900">{aud(data.paidToBankCents)}</p>
          <p className="text-[11px] text-emerald-800">Completed bank payouts</p>
        </div>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
        <div className="rounded-xl border border-border bg-muted/20 p-3">
          <span className="text-muted-foreground">Commission deducted</span>
          <p className="text-sm font-bold text-foreground mt-0.5">{aud(data.commissionDeductedCents)}</p>
        </div>
        <div className="rounded-xl border border-border bg-muted/20 p-3">
          <span className="text-muted-foreground">Late-cancel earnings</span>
          <p className="text-sm font-bold text-foreground mt-0.5">{aud(data.lateCancelEarningsCents)}</p>
        </div>
        <div className="rounded-xl border border-border bg-muted/20 p-3">
          <span className="text-muted-foreground">No-show earnings</span>
          <p className="text-sm font-bold text-foreground mt-0.5">{aud(data.noShowEarningsCents)}</p>
        </div>
        <div className="rounded-xl border border-border bg-muted/20 p-3">
          <span className="text-muted-foreground">Adjustments</span>
          <p className="text-sm font-bold text-foreground mt-0.5">{aud(data.adjustmentsCents)}</p>
        </div>
      </div>

      {data.lessons.length > 0 && (
        <div className="rounded-xl border border-card-border bg-card p-4 space-y-2.5">
          <h3 className="text-sm font-semibold text-foreground flex items-center gap-1.5">
            <DollarSign size={14} className="text-primary" />
            Earnings by Individual Batch Lesson
          </h3>
          <div className="space-y-1.5">
            {data.lessons.slice(0, 20).map((lesson) => (
              <div key={lesson.sessionId} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/30 px-3 py-2 text-xs">
                <div>
                  <span className="font-semibold text-foreground">Batch #{lesson.batchId} · Lesson #{lesson.batchPosition} ({lesson.subject})</span>
                  <span className="text-muted-foreground">
                    {" "}· {new Date(lesson.scheduledAt).toLocaleDateString("en-AU", { timeZone: "Australia/Melbourne" })}
                    {" "}· Price {aud(lesson.lessonPriceCents)} · Fee {lesson.commissionExempt ? "0% exempt" : `${aud(lesson.commissionCents)} (${(lesson.effectiveCommissionRateBps / 100).toFixed(1).replace(/\.0$/, "")}%)`}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="font-bold text-foreground">{aud(lesson.tutorEarningsCents)}</span>
                  <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium capitalize ${
                    lesson.earningState === "transferred"
                      ? "bg-emerald-100 text-emerald-800"
                      : lesson.earningState === "earned"
                        ? "bg-blue-100 text-blue-800"
                        : lesson.earningState === "pending"
                          ? "bg-amber-100 text-amber-800"
                          : "bg-slate-200 text-slate-700"
                  }`}>
                    {lesson.earningState.replace(/_/g, " ")}
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {data.payouts.length > 0 && (
        <div className="rounded-xl border border-card-border bg-card p-4 space-y-2.5">
          <h3 className="text-sm font-semibold text-foreground">Fortnightly Payout History</h3>
          <div className="space-y-1.5">
            {data.payouts.map((payout) => (
              <div key={payout.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/30 px-3 py-2 text-xs">
                <div>
                  <span className="font-semibold text-foreground">Period {payout.periodStart} to {payout.periodEnd}</span>
                  <span className="text-muted-foreground"> · Transfer: {payout.transferStatus} · Bank payout: {payout.bankPayoutStatus.replace(/_/g, " ")}</span>
                </div>
                <span className="font-bold text-foreground">{aud(payout.amountCents)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
