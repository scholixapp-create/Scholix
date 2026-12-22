import { useCallback, useEffect, useState } from "react";
import { AlertCircle, Building2, CheckCircle2, ExternalLink, RefreshCw, ShieldCheck, User } from "lucide-react";

type StripeConnectStatus = {
  stripeConfigured: boolean;
  mode: "test";
  configError: string | null;
  stripeAccountId: string | null;
  country: string;
  entityType: "individual" | "company";
  onboardingStatus: "not_connected" | "pending" | "restricted" | "complete";
  transfersCapabilityStatus: "inactive" | "pending" | "active" | "restricted";
  canReceiveTransfers: boolean;
  transferBlockReason: string | null;
  requirementsSummary: {
    currentlyDue?: string[];
    eventuallyDue?: string[];
    pastDue?: string[];
    disabledReason?: string | null;
    lastSyncedAt?: string | null;
  };
  liabilityArrangement: string;
};

function badgeStyle(status: string): string {
  if (status === "active" || status === "complete") return "bg-emerald-100 text-emerald-800 border-emerald-200";
  if (status === "restricted") return "bg-destructive/15 text-destructive border-destructive/30";
  if (status === "pending") return "bg-amber-100 text-amber-800 border-amber-200";
  return "bg-muted text-muted-foreground border-border";
}

export function TutorStripeConnectSection() {
  const [status, setStatus] = useState<StripeConnectStatus | null>(null);
  const [entityType, setEntityType] = useState<"individual" | "company">("individual");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (syncFirst = false) => {
    const token = localStorage.getItem("scholix_token") ?? "";
    if (!token) { setLoading(false); return; }
    try {
      const endpoint = syncFirst
        ? `${import.meta.env.BASE_URL}api/tutor/stripe-connect/sync`
        : `${import.meta.env.BASE_URL}api/tutor/stripe-connect`;
      const res = await fetch(endpoint, {
        method: syncFirst ? "POST" : "GET",
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const data: StripeConnectStatus = await res.json();
        setStatus(data);
        setEntityType(data.entityType === "company" ? "company" : "individual");
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const connectParam = params.get("stripe_connect");
    if (connectParam === "return") {
      setNotice("Returned from Stripe hosted onboarding. Syncing your latest verification status…");
      void load(true);
    } else if (connectParam === "refresh") {
      setNotice("Your previous Stripe onboarding link expired. Click Resume Onboarding below to generate a fresh link.");
      void load(false);
    } else {
      void load(false);
    }
  }, [load]);

  const connectAccount = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const token = localStorage.getItem("scholix_token") ?? "";
      const res = await fetch(`${import.meta.env.BASE_URL}api/tutor/stripe-connect/account`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ entityType, country: "AU" }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not create Stripe Connect account");
      setStatus(json);
      setNotice("Australian Stripe Connect V2 recipient account created. Continue to Stripe-hosted onboarding.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not connect Stripe account");
    } finally {
      setBusy(false);
    }
  };

  const openAccountLink = async (flow: "onboarding" | "update" | "dashboard") => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const token = localStorage.getItem("scholix_token") ?? "";
      const res = await fetch(`${import.meta.env.BASE_URL}api/tutor/stripe-connect/account-link`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ flow }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Could not open Stripe hosted flow");
      if (json.url) {
        window.open(json.url, "_blank", "noopener,noreferrer");
        setNotice("Opened Stripe hosted flow in a new tab. Click Refresh Status after completing your details.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not generate Stripe link");
    } finally {
      setBusy(false);
    }
  };

  if (loading || !status) return null;

  const pastDue = status.requirementsSummary?.pastDue ?? [];
  const currentlyDue = status.requirementsSummary?.currentlyDue ?? [];
  const eventuallyDue = status.requirementsSummary?.eventuallyDue ?? [];
  const disabledReason = status.requirementsSummary?.disabledReason ?? null;

  return (
    <section className="rounded-xl border border-card-border bg-card p-4 space-y-3" data-testid="section-tutor-stripe-connect">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-foreground flex items-center gap-1.5">
            <ShieldCheck size={15} className="text-primary" />
            Stripe Connect Payout Account (Australia · Test Mode)
          </h2>
          <p className="text-xs text-muted-foreground mt-0.5">
            Receive fortnightly transfers for completed batch lessons directly through Stripe Connect V2.
          </p>
        </div>
        {status.stripeAccountId && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void load(true)}
            className="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
          >
            <RefreshCw size={12} /> Refresh status
          </button>
        )}
      </div>

      {!status.stripeConfigured && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 flex items-start gap-2">
          <AlertCircle size={14} className="shrink-0 mt-0.5 text-amber-700" />
          <div>
            <p className="font-semibold">Stripe test mode credentials not configured yet</p>
            <p className="mt-0.5">
              {status.configError || "An administrator needs to configure STRIPE_SECRET_KEY (sk_test_...) before Stripe-hosted onboarding can be launched. Simulated payout records remain available."}
            </p>
          </div>
        </div>
      )}

      {notice && <div className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-900">{notice}</div>}
      {error && <div className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</div>}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 text-xs">
        <div className="rounded-lg border border-border bg-muted/20 p-3 flex items-center justify-between">
          <span className="text-muted-foreground">Onboarding status</span>
          <span className={`px-2 py-0.5 rounded-full border text-[11px] font-semibold capitalize ${badgeStyle(status.onboardingStatus)}`}>
            {status.onboardingStatus.replace("_", " ")}
          </span>
        </div>
        <div className="rounded-lg border border-border bg-muted/20 p-3 flex items-center justify-between">
          <span className="text-muted-foreground">Transfers capability</span>
          <span className={`px-2 py-0.5 rounded-full border text-[11px] font-semibold capitalize ${badgeStyle(status.transfersCapabilityStatus)}`}>
            {status.transfersCapabilityStatus}
          </span>
        </div>
      </div>

      {status.canReceiveTransfers ? (
        <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-3 text-xs text-emerald-900 flex items-center gap-2">
          <CheckCircle2 size={14} className="text-emerald-700 shrink-0" />
          <span>Your Australian Stripe Connect account is verified and ready to receive fortnightly tutor transfers.</span>
        </div>
      ) : status.stripeAccountId ? (
        <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-3 text-xs text-amber-900 space-y-1.5">
          <p className="font-semibold">Action required before transfers can be sent</p>
          <p>{status.transferBlockReason || "Complete Stripe identity and bank details verification to activate transfers."}</p>
          {disabledReason && <p className="text-[11px]">Status detail: {disabledReason.replace(/_/g, " ")}</p>}
          {pastDue.length > 0 && (
            <ul className="list-disc pl-4 text-[11px] space-y-0.5">
              {pastDue.map((item, idx) => <li key={`pd-${idx}`}>Past due: {item}</li>)}
            </ul>
          )}
          {currentlyDue.length > 0 && (
            <ul className="list-disc pl-4 text-[11px] space-y-0.5">
              {currentlyDue.map((item, idx) => <li key={`cd-${idx}`}>Currently due: {item}</li>)}
            </ul>
          )}
          {eventuallyDue.length > 0 && (
            <ul className="list-disc pl-4 text-[11px] space-y-0.5">
              {eventuallyDue.map((item, idx) => <li key={`ed-${idx}`}>Upcoming: {item}</li>)}
            </ul>
          )}
        </div>
      ) : null}

      {!status.stripeAccountId ? (
        <div className="space-y-3 pt-1">
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setEntityType("individual")}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium ${entityType === "individual" ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-foreground"}`}
            >
              <User size={13} /> Individual / Sole Trader (AU)
            </button>
            <button
              type="button"
              onClick={() => setEntityType("company")}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium ${entityType === "company" ? "border-primary bg-primary/10 text-primary" : "border-border text-muted-foreground"}`}
            >
              <Building2 size={13} /> Company / Business (AU)
            </button>
          </div>
          <button
            type="button"
            disabled={busy || !status.stripeConfigured}
            onClick={connectAccount}
            className="rounded-lg bg-primary px-4 py-2 text-xs font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            Connect Stripe Account
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap gap-2 pt-1">
          {status.onboardingStatus !== "complete" && (
            <button
              type="button"
              disabled={busy || !status.stripeConfigured}
              onClick={() => openAccountLink("onboarding")}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary px-3.5 py-2 text-xs font-semibold text-primary-foreground hover:opacity-90 disabled:opacity-50"
            >
              <ExternalLink size={12} /> {status.onboardingStatus === "pending" ? "Resume Stripe Onboarding" : "Complete Verification"}
            </button>
          )}
          <button
            type="button"
            disabled={busy || !status.stripeConfigured}
            onClick={() => openAccountLink("update")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
          >
            <ExternalLink size={12} /> Update Stripe Details
          </button>
          <button
            type="button"
            disabled={busy || !status.stripeConfigured}
            onClick={() => openAccountLink("dashboard")}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background px-3 py-2 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-50"
          >
            <ExternalLink size={12} /> Open Express Dashboard
          </button>
        </div>
      )}
    </section>
  );
}
