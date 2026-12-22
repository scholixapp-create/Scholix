import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, RefreshCw, ShieldAlert } from "lucide-react";

type FinancialOverview = {
  currency: string;
  stripeTestModeConfigured?: boolean;
  totals: {
    capturedBatchPaymentsCents: number;
    creditFundedBatchesCents: number;
    unearnedObligationsCents: number;
    outstandingParentCreditsCents: number;
    tutorAccruedEarningsCents: number;
    scholixEarnedCommissionCents: number;
    totalRefundsCents: number;
    totalProcessingFeesCents: number;
    totalChargebacksCents: number;
    totalAdjustmentsCents: number;
    negativeTutorBalancesCents: number;
    discrepancyCount: number;
  };
  reconciliation: Array<{
    batchId: number;
    capturedCardCents: number;
    creditAppliedCents: number;
    unearnedObligationCents: number;
    earnedTutorCents: number;
    earnedCommissionCents: number;
    refundedCardCents: number;
    isReconciled: boolean;
    discrepancies: Array<{ code: string; message: string; differenceCents: number }>;
  }>;
  payoutBatches: Array<{
    id: number;
    periodStart: string;
    periodEnd: string;
    status: string;
    totalAmountCents: number;
    tutorCount: number;
    createdAt: string;
  }>;
  transfers: Array<{
    id: number;
    tutorId: number;
    periodStart: string;
    periodEnd: string;
    amountCents: number;
    transferStatus: string;
    bankPayoutStatus: string;
    stripeTransferId?: string | null;
    failureReason?: string | null;
  }>;
  negativeBalances: Array<{
    id: number;
    tutorId: number;
    originalAmountCents: number;
    remainingAmountCents: number;
    status: string;
    reason: string;
  }>;
};

type DisputeRow = {
  id: number;
  sessionId: number;
  batchId: number;
  parentUserId: number;
  status: string;
  parentReason: string;
};

function aud(cents: number): string {
  const abs = Math.abs(cents);
  return `${cents < 0 ? "-" : ""}$${(abs / 100).toFixed(2)}`;
}

export function AdminFinancialOverviewSection() {
  const [overview, setOverview] = useState<FinancialOverview | null>(null);
  const [disputes, setDisputes] = useState<DisputeRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [periodStart, setPeriodStart] = useState(() => new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10));
  const [periodEnd, setPeriodEnd] = useState(() => new Date().toISOString().slice(0, 10));
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const token = localStorage.getItem("scholix_token") ?? "";
    if (!token) { setLoading(false); return; }
    try {
      const [finRes, ctrlRes] = await Promise.all([
        fetch(`${import.meta.env.BASE_URL}api/admin/financial-overview`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
        fetch(`${import.meta.env.BASE_URL}api/admin/batch-controls`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
      ]);
      if (finRes.ok) setOverview(await finRes.json());
      if (ctrlRes.ok) {
        const ctrl = await ctrlRes.json();
        setDisputes(ctrl.disputes ?? []);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const preparePayout = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const token = localStorage.getItem("scholix_token") ?? "";
      const res = await fetch(`${import.meta.env.BASE_URL}api/admin/payout-batches/prepare`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          periodStart,
          periodEnd,
          idempotencyKey: `payout-${periodStart}-${periodEnd}-${Date.now()}`,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not prepare payout batch");
      setNotice(`Prepared fortnightly payout batch #${json.id} (${json.tutorCount} tutors, ${aud(json.totalAmountCents)}).`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not prepare payout batch");
    } finally {
      setBusy(false);
    }
  };

  const executeStripeTransfer = async (transferId: number) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const token = localStorage.getItem("scholix_token") ?? "";
      const res = await fetch(`${import.meta.env.BASE_URL}api/admin/payout-transfers/${transferId}/execute-stripe`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ idempotencyKey: `stripe-xfer-${transferId}-${Date.now()}` }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not send Stripe transfer");
      setNotice(`Stripe test transfer ${json.stripeTransferId} sent for Transfer #${transferId}.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send Stripe transfer");
    } finally {
      setBusy(false);
    }
  };

  const reverseStripeTransfer = async (transferId: number) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const token = localStorage.getItem("scholix_token") ?? "";
      const res = await fetch(`${import.meta.env.BASE_URL}api/admin/payout-transfers/${transferId}/reverse-stripe`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ idempotencyKey: `stripe-rev-${transferId}-${Date.now()}` }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not reverse Stripe transfer");
      setNotice(
        json.outcome === "receivable_recorded"
          ? `Insufficient connected account funds — recorded tutor receivable #${json.receivableId} to offset future earnings.`
          : `Reversed Stripe transfer (${json.stripeReversalId}).`,
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reverse Stripe transfer");
    } finally {
      setBusy(false);
    }
  };

  const simulateTransfer = async (transferId: number, action: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const token = localStorage.getItem("scholix_token") ?? "";
      const res = await fetch(`${import.meta.env.BASE_URL}api/admin/payout-transfers/${transferId}/simulate-state`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          action,
          idempotencyKey: `sim-${transferId}-${action}-${Date.now()}`,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not update simulated transfer");
      setNotice(`Transfer #${transferId} updated (${json.transferStatus} / bank: ${json.bankPayoutStatus}).`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update transfer");
    } finally {
      setBusy(false);
    }
  };

  const resolveDispute = async (disputeId: number, resolution: "upheld_no_show" | "overturned_credit" | "overturned_refund") => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const token = localStorage.getItem("scholix_token") ?? "";
      const res = await fetch(`${import.meta.env.BASE_URL}api/admin/disputes/${disputeId}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          resolution,
          notes: `Admin resolved dispute via financial dashboard (${resolution})`,
          idempotencyKey: `dispute-${disputeId}-${resolution}-${Date.now()}`,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not resolve dispute");
      setNotice(`Dispute #${disputeId} resolved as ${resolution.replace(/_/g, " ")}.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not resolve dispute");
    } finally {
      setBusy(false);
    }
  };

  if (loading || !overview) return null;
  const t = overview.totals;
  const openDisputes = disputes.filter((d) => d.status === "open");

  return (
    <section className="mt-6 space-y-4" data-testid="section-admin-financial-overview">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-base font-bold text-foreground">Batch Financial Ledger &amp; Reconciliation</h2>
          <p className="text-xs text-muted-foreground">
            Captured future lessons are tracked as obligations until earned.{" "}
            {overview.stripeTestModeConfigured
              ? "Stripe Connect V2 test mode is active (separate charges and transfers)."
              : "Stripe test keys not configured — simulated transfers and reconciliation remain active."}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void load()}
          className="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-xs font-medium text-foreground hover:bg-muted"
        >
          <RefreshCw size={12} /> Refresh
        </button>
      </div>

      {notice && <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">{notice}</div>}
      {error && <div className="rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</div>}

      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 text-xs">
        <div className="rounded-xl border border-card-border bg-card p-3">
          <span className="text-muted-foreground">Captured batch card</span>
          <p className="text-base font-bold text-foreground mt-0.5">{aud(t.capturedBatchPaymentsCents)}</p>
        </div>
        <div className="rounded-xl border border-card-border bg-card p-3">
          <span className="text-muted-foreground">Unearned obligations</span>
          <p className="text-base font-bold text-amber-700 mt-0.5">{aud(t.unearnedObligationsCents)}</p>
        </div>
        <div className="rounded-xl border border-card-border bg-card p-3">
          <span className="text-muted-foreground">Parent credit liability</span>
          <p className="text-base font-bold text-foreground mt-0.5">{aud(t.outstandingParentCreditsCents)}</p>
        </div>
        <div className="rounded-xl border border-card-border bg-card p-3">
          <span className="text-muted-foreground">Tutor accrued earnings</span>
          <p className="text-base font-bold text-emerald-700 mt-0.5">{aud(t.tutorAccruedEarningsCents)}</p>
        </div>
        <div className="rounded-xl border border-card-border bg-card p-3">
          <span className="text-muted-foreground">Scholix earned commission</span>
          <p className="text-base font-bold text-primary mt-0.5">{aud(t.scholixEarnedCommissionCents)}</p>
        </div>
        <div className="rounded-xl border border-card-border bg-card p-3">
          <span className="text-muted-foreground">Refunds / Neg. balances</span>
          <p className="text-base font-bold text-foreground mt-0.5">{aud(t.totalRefundsCents)} / {aud(t.negativeTutorBalancesCents)}</p>
        </div>
      </div>

      {/* Reconciliation status */}
      <div className="rounded-xl border border-card-border bg-card p-4 space-y-2.5">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold text-foreground">Batch Reconciliation ({overview.reconciliation.length})</h3>
          {t.discrepancyCount === 0 ? (
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700">
              <CheckCircle2 size={14} /> All reconciled
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 text-xs font-semibold text-destructive">
              <ShieldAlert size={14} /> {t.discrepancyCount} discrepancy(s)
            </span>
          )}
        </div>
        {overview.reconciliation.length === 0 ? (
          <p className="text-xs text-muted-foreground">No confirmed batch bookings to reconcile yet.</p>
        ) : (
          <div className="space-y-1.5">
            {overview.reconciliation.slice(0, 10).map((row) => (
              <div key={row.batchId} className="rounded-lg bg-muted/30 px-3 py-2 text-xs space-y-1">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">
                    Batch #{row.batchId} · Card {aud(row.capturedCardCents)} + Credit {aud(row.creditAppliedCents)} · Obligation {aud(row.unearnedObligationCents)} · Tutor {aud(row.earnedTutorCents)} · Comm {aud(row.earnedCommissionCents)}
                  </span>
                  <span className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${row.isReconciled ? "bg-emerald-100 text-emerald-800" : "bg-destructive/15 text-destructive"}`}>
                    {row.isReconciled ? "Reconciled" : "Discrepancy"}
                  </span>
                </div>
                {row.discrepancies.map((d, idx) => (
                  <p key={idx} className="text-destructive text-[11px]">{d.code}: {d.message}</p>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Fortnightly Payout Preparation */}
      <div className="rounded-xl border border-card-border bg-card p-4 space-y-3">
        <h3 className="text-sm font-semibold text-foreground">Fortnightly Payout Preparation (Simulated)</h3>
        <div className="flex flex-wrap items-end gap-2">
          <label className="text-xs text-muted-foreground">
            Period start
            <input type="date" value={periodStart} onChange={(e) => setPeriodStart(e.target.value)} className="mt-1 block rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground" />
          </label>
          <label className="text-xs text-muted-foreground">
            Period end
            <input type="date" value={periodEnd} onChange={(e) => setPeriodEnd(e.target.value)} className="mt-1 block rounded-lg border border-border bg-background px-2.5 py-1.5 text-xs text-foreground" />
          </label>
          <button
            type="button"
            disabled={busy}
            onClick={preparePayout}
            className="rounded-lg bg-primary px-3.5 py-2 text-xs font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            Prepare payout batch
          </button>
        </div>

        {overview.transfers.length > 0 && (
          <div className="space-y-1.5 pt-2 border-t border-border">
            {overview.transfers.slice(0, 10).map((tr) => (
              <div key={tr.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/30 px-3 py-2 text-xs">
                <div>
                  <span className="font-semibold text-foreground">Transfer #{tr.id} · Tutor #{tr.tutorId} · {aud(tr.amountCents)}</span>
                  <span className="text-muted-foreground"> ({tr.periodStart} – {tr.periodEnd}) · Transfer: {tr.transferStatus} · Bank: {tr.bankPayoutStatus}</span>
                  {tr.stripeTransferId && <span className="block text-[11px] text-primary">Stripe: {tr.stripeTransferId}</span>}
                  {tr.failureReason && <span className="block text-[11px] text-destructive">{tr.failureReason}</span>}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {overview.stripeTestModeConfigured && (tr.transferStatus === "pending" || tr.transferStatus === "failed") && (
                    <button type="button" disabled={busy} onClick={() => executeStripeTransfer(tr.id)} className="px-2 py-1 rounded bg-primary text-primary-foreground text-[11px] font-medium">Send Stripe Transfer (Test)</button>
                  )}
                  {overview.stripeTestModeConfigured && tr.transferStatus === "succeeded" && tr.stripeTransferId && (
                    <button type="button" disabled={busy} onClick={() => reverseStripeTransfer(tr.id)} className="px-2 py-1 rounded border border-destructive/40 bg-destructive/10 text-destructive text-[11px] font-medium">Reverse Stripe Transfer</button>
                  )}
                  {tr.transferStatus === "pending" && (
                    <button type="button" disabled={busy} onClick={() => simulateTransfer(tr.id, "succeed_transfer")} className="px-2 py-1 rounded bg-emerald-600 text-white text-[11px] font-medium">Simulate transfer</button>
                  )}
                  {tr.transferStatus === "succeeded" && tr.bankPayoutStatus !== "paid" && (
                    <button type="button" disabled={busy} onClick={() => simulateTransfer(tr.id, "mark_bank_paid")} className="px-2 py-1 rounded bg-blue-600 text-white text-[11px] font-medium">Mark bank paid</button>
                  )}
                  {tr.transferStatus === "succeeded" && (
                    <button type="button" disabled={busy} onClick={() => simulateTransfer(tr.id, "reverse_transfer_insufficient_funds")} className="px-2 py-1 rounded border border-amber-400 bg-amber-50 text-amber-900 text-[11px] font-medium">Record receivable</button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Open No-Show Disputes */}
      {openDisputes.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50/50 p-4 space-y-2.5">
          <h3 className="text-sm font-semibold text-amber-950 flex items-center gap-1.5">
            <AlertTriangle size={14} className="text-amber-700" />
            Open No-Show Disputes ({openDisputes.length})
          </h3>
          {openDisputes.map((d) => (
            <div key={d.id} className="rounded-lg bg-white border border-amber-200 p-3 text-xs space-y-2">
              <p className="font-semibold text-foreground">Dispute #{d.id} · Batch #{d.batchId} · Session #{d.sessionId}</p>
              <p className="text-muted-foreground">{d.parentReason}</p>
              <div className="flex flex-wrap gap-1.5">
                <button type="button" disabled={busy} onClick={() => resolveDispute(d.id, "upheld_no_show")} className="px-2.5 py-1 rounded border border-border bg-background font-medium">Uphold no-show</button>
                <button type="button" disabled={busy} onClick={() => resolveDispute(d.id, "overturned_credit")} className="px-2.5 py-1 rounded bg-emerald-600 text-white font-medium">Overturn → Parent credit</button>
                <button type="button" disabled={busy} onClick={() => resolveDispute(d.id, "overturned_refund")} className="px-2.5 py-1 rounded bg-primary text-primary-foreground font-medium">Overturn → Refund</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
