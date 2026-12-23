import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getListAdminUserRequestsQueryKey } from "@workspace/api-client-react";
import { format, parseISO } from "date-fns";
import { AlertCircle, Camera, CheckCircle, XCircle } from "lucide-react";

export interface ProfilePictureFields {
  id: number;
  firstName?: string;
  lastName?: string;
  profilePictureUrl?: string | null;
  hasPendingProfilePicture?: boolean;
  profilePictureReviewStatus?: "none" | "pending" | "approved" | "rejected" | string | null;
  profilePictureReviewNotes?: string | null;
  profilePictureSubmittedAt?: string | null;
}

export function hasPendingProfilePicture(t: ProfilePictureFields): boolean {
  return Boolean(
    t.profilePictureReviewStatus === "pending" &&
    t.hasPendingProfilePicture &&
    t.profilePictureSubmittedAt,
  );
}

function safeDate(v?: string | null) {
  if (!v) return null;
  try { return format(parseISO(v), "d MMM yyyy, h:mm a"); } catch { return null; }
}

function getToken() {
  return localStorage.getItem("scholix_token") ?? "";
}

export default function ProfilePictureReviewPanel({
  tutor,
  onDecided,
}: {
  tutor: ProfilePictureFields;
  onDecided: () => void | Promise<void>;
}) {
  const queryClient = useQueryClient();
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [notes, setNotes] = useState("");
  const [acting, setActing] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");

  const isPending = hasPendingProfilePicture(tutor);

  useEffect(() => {
    if (!isPending) {
      setPreviewUrl(null);
      return;
    }
    let active = true;
    let objectUrl: string | null = null;
    setPreviewError("");

    fetch(`/api/admin/tutors/${tutor.id}/profile-picture/pending`, {
      headers: { Authorization: `Bearer ${getToken()}` },
    })
      .then(async (res) => {
        if (!res.ok) throw new Error("Unable to load pending profile picture preview.");
        return res.blob();
      })
      .then((blob) => {
        if (!active) return;
        objectUrl = URL.createObjectURL(blob);
        setPreviewUrl(objectUrl);
      })
      .catch((err) => {
        if (!active) return;
        setPreviewError(err instanceof Error ? err.message : "Unable to load preview.");
      });

    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [isPending, tutor.id, tutor.profilePictureSubmittedAt]);

  if (!isPending) {
    return done
      ? <p role="status" className="text-xs text-accent" data-testid={`text-profile-picture-decided-${tutor.id}`}>{done}</p>
      : null;
  }

  const decide = async (action: "approve" | "reject") => {
    setActing(true);
    setError("");
    setDone("");
    try {
      const res = await fetch(`/api/admin/tutors/${tutor.id}/profile-picture`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${getToken()}`,
        },
        body: JSON.stringify({
          action,
          expectedSubmittedAt: tutor.profilePictureSubmittedAt,
          ...(notes.trim() ? { notes: notes.trim() } : {}),
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (res.status === 409) {
          setError("This photo submission changed since you loaded it. The latest version has been loaded; review it again before deciding.");
          await onDecided();
        } else {
          setError(typeof (data as { error?: unknown }).error === "string"
            ? (data as { error: string }).error
            : "Could not save the decision. Please try again.");
        }
        return;
      }
      setNotes("");
      setDone(action === "approve"
        ? "Profile picture approved and published."
        : "Profile picture rejected.");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: getListAdminUserRequestsQueryKey() }),
        onDecided(),
      ]);
    } catch {
      setError("Unable to reach the server. Please try again.");
    } finally {
      setActing(false);
    }
  };

  const submitted = safeDate(tutor.profilePictureSubmittedAt);

  return (
    <section
      className="rounded-xl border border-amber-200 bg-amber-50/60 p-4 space-y-3"
      aria-label="Pending profile picture review"
      data-testid={`panel-profile-picture-review-${tutor.id}`}
    >
      <p className="text-xs font-semibold text-amber-800 flex items-center gap-1.5">
        <Camera size={13} /> Profile picture pending approval{submitted ? ` (uploaded ${submitted})` : ""}
      </p>

      <div className="grid gap-3 sm:grid-cols-2 text-xs">
        <div>
          <p className="text-muted-foreground mb-1.5">Currently published</p>
          {tutor.profilePictureUrl ? (
            <img
              src={tutor.profilePictureUrl}
              alt="Currently approved tutor photo"
              className="w-24 h-24 rounded-full object-cover border border-border bg-muted"
            />
          ) : (
            <div className="w-24 h-24 rounded-full border border-dashed border-border flex items-center justify-center text-[11px] text-muted-foreground bg-background">
              None
            </div>
          )}
        </div>
        <div>
          <p className="text-muted-foreground mb-1.5">Proposed photo</p>
          {previewUrl ? (
            <img
              src={previewUrl}
              alt="Pending tutor profile photo"
              className="w-24 h-24 rounded-full object-cover border-2 border-amber-400 bg-muted"
              data-testid={`img-pending-profile-picture-${tutor.id}`}
            />
          ) : previewError ? (
            <p className="text-destructive text-xs">{previewError}</p>
          ) : (
            <div className="w-24 h-24 rounded-full bg-muted animate-pulse" />
          )}
        </div>
      </div>

      <label className="block">
        <span className="text-[11px] text-muted-foreground">Notes for the tutor (optional)</span>
        <textarea
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          maxLength={1000}
          rows={2}
          placeholder="e.g. Please upload a clear, well-lit headshot"
          className="mt-1 w-full text-xs px-3 py-2 rounded-lg border border-input bg-background resize-none focus:outline-none focus:ring-2 focus:ring-ring"
          data-testid={`input-profile-picture-notes-${tutor.id}`}
        />
      </label>

      {error && (
        <p role="alert" className="flex items-start gap-1.5 text-xs text-destructive">
          <AlertCircle size={12} className="mt-0.5 shrink-0" /> {error}
        </p>
      )}

      <div className="flex gap-2">
        <button
          type="button"
          onClick={() => decide("approve")}
          disabled={acting}
          className="flex-1 inline-flex items-center justify-center gap-1.5 py-2 rounded-lg bg-accent text-white text-xs font-semibold hover:opacity-90 disabled:opacity-60"
          data-testid={`button-approve-profile-picture-${tutor.id}`}
        >
          <CheckCircle size={13} /> Approve photo
        </button>
        <button
          type="button"
          onClick={() => decide("reject")}
          disabled={acting}
          className="flex-1 inline-flex items-center justify-center gap-1.5 py-2 rounded-lg border border-destructive/40 text-destructive text-xs font-semibold hover:bg-destructive/5 disabled:opacity-60"
          data-testid={`button-reject-profile-picture-${tutor.id}`}
        >
          <XCircle size={13} /> Reject photo
        </button>
      </div>
    </section>
  );
}
