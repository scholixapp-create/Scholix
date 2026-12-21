import { useState } from "react";
import { useGetParentCredits } from "@workspace/api-client-react";
import { ChevronDown, ChevronUp, Wallet } from "lucide-react";

function formatAud(cents: number): string {
  const abs = Math.abs(cents);
  return `${cents < 0 ? "-" : ""}$${(abs / 100).toFixed(2)}`;
}

export function ParentCreditsCard() {
  const { data } = useGetParentCredits();
  const [showLedger, setShowLedger] = useState(false);

  if (!data || (data.availableCents === 0 && data.reservedCents === 0 && data.entries.length === 0)) {
    return null;
  }

  return (
    <div className="bg-card border border-border rounded-2xl p-5 shadow-xs space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-700 flex items-center justify-center">
            <Wallet className="w-5 h-5" />
          </div>
          <div>
            <p className="text-sm font-semibold text-foreground">Parent Account Credits</p>
            <p className="text-xs text-muted-foreground">
              Usable with any Scholix tutor and any student on your account · no expiry
            </p>
          </div>
        </div>
        <div className="text-right">
          <p className="text-xl font-bold text-emerald-700">{formatAud(data.availableCents)}</p>
          {data.reservedCents > 0 && (
            <p className="text-xs text-muted-foreground">
              {formatAud(data.reservedCents)} reserved for pending batches
            </p>
          )}
        </div>
      </div>

      {data.entries.length > 0 && (
        <div className="border-t border-border pt-2">
          <button
            type="button"
            onClick={() => setShowLedger((prev) => !prev)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            {showLedger ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            {showLedger ? "Hide credit ledger" : `View credit ledger (${data.entries.length})`}
          </button>
          {showLedger && (
            <div className="mt-2 space-y-1.5 max-h-48 overflow-y-auto">
              {data.entries.map((entry) => (
                <div key={entry.id} className="flex items-center justify-between text-xs rounded-lg bg-muted/30 px-2.5 py-1.5">
                  <div>
                    <span className="font-medium capitalize text-foreground">{entry.entryType.replace(/_/g, " ")}</span>
                    {entry.reason && <span className="text-muted-foreground"> — {entry.reason}</span>}
                  </div>
                  <span className={`font-semibold ${entry.amountCents >= 0 ? "text-emerald-700" : "text-slate-700"}`}>
                    {entry.amountCents >= 0 ? `+${formatAud(entry.amountCents)}` : formatAud(entry.amountCents)}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
