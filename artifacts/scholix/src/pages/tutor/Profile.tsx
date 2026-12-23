import { useState, useEffect, useRef } from "react";
import { useAuth } from "@/context/AuthContext";
import { useUpdateTutorProfile, getListTutorsQueryKey } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { useTutorMe, TUTOR_ME_QUERY_KEY } from "@/hooks/useTutorMe";
import QualificationsEditor from "@/components/QualificationsEditor";
import TutorAvatar from "@/components/TutorAvatar";
import { Link } from "wouter";
import { ChevronRight, CheckCircle, ExternalLink, BookOpen, Clock, Camera, Trash2, AlertCircle } from "lucide-react";
import { tutorProfilePath } from "@/lib/tutorProfileLink";

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const ALLOWED_PHOTO_TYPES = new Set(["image/jpeg", "image/jpg", "image/png", "image/webp"]);

function getToken() {
  return localStorage.getItem("scholix_token") ?? "";
}

export default function TutorProfile() {
  const { user } = useAuth();
  const qc = useQueryClient();
  const tutorMe = useTutorMe();
  const tutorProfile = tutorMe.data;
  const tutorId = tutorProfile?.id;
  const updateProfile = useUpdateTutorProfile();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [bio, setBio] = useState(tutorProfile?.bio ?? "");
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [removingPhoto, setRemovingPhoto] = useState(false);
  const [photoError, setPhotoError] = useState("");
  const [photoMessage, setPhotoMessage] = useState("");
  const [pendingPreviewUrl, setPendingPreviewUrl] = useState<string | null>(null);

  useEffect(() => {
    if (tutorProfile?.bio !== undefined) setBio(tutorProfile.bio ?? "");
  }, [tutorProfile?.bio]);

  const hasPendingPhoto = Boolean(
    tutorProfile?.hasPendingProfilePicture && tutorProfile?.profilePictureReviewStatus === "pending",
  );

  useEffect(() => {
    if (!hasPendingPhoto) {
      setPendingPreviewUrl(null);
      return;
    }
    let active = true;
    let objectUrl: string | null = null;
    fetch("/api/tutors/me/profile-picture/pending", {
      headers: { Authorization: `Bearer ${getToken()}` },
    })
      .then((res) => (res.ok ? res.blob() : null))
      .then((blob) => {
        if (!active || !blob) return;
        objectUrl = URL.createObjectURL(blob);
        setPendingPreviewUrl(objectUrl);
      })
      .catch(() => {});

    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [hasPendingPhoto, tutorProfile?.profilePictureSubmittedAt]);

  const handlePhotoSelected = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    setPhotoError("");
    setPhotoMessage("");

    if (!ALLOWED_PHOTO_TYPES.has(file.type)) {
      setPhotoError("Please select a JPG, PNG, or WebP image.");
      return;
    }
    if (file.size > MAX_PHOTO_BYTES) {
      setPhotoError("Profile picture must be 5 MB or smaller.");
      return;
    }

    setUploadingPhoto(true);
    try {
      const formData = new FormData();
      formData.append("file", file);
      const res = await fetch("/api/tutors/me/profile-picture", {
        method: "POST",
        headers: { Authorization: `Bearer ${getToken()}` },
        body: formData,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setPhotoError(typeof (data as { error?: unknown }).error === "string"
          ? (data as { error: string }).error
          : "Could not upload profile picture. Please try again.");
        return;
      }
      setPhotoMessage("Photo uploaded and submitted for admin approval.");
      await qc.invalidateQueries({ queryKey: TUTOR_ME_QUERY_KEY });
    } catch {
      setPhotoError("Unable to reach the server. Please try again.");
    } finally {
      setUploadingPhoto(false);
    }
  };

  const handleRemovePhoto = async (scope: "pending" | "all") => {
    setRemovingPhoto(true);
    setPhotoError("");
    setPhotoMessage("");
    try {
      const res = await fetch(`/api/tutors/me/profile-picture?scope=${scope}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${getToken()}` },
      });
      if (!res.ok) {
        setPhotoError("Could not remove photo. Please try again.");
        return;
      }
      setPhotoMessage(scope === "pending" ? "Pending photo upload cancelled." : "Profile picture removed.");
      await Promise.all([
        qc.invalidateQueries({ queryKey: TUTOR_ME_QUERY_KEY }),
        qc.invalidateQueries({ queryKey: getListTutorsQueryKey() }),
      ]);
    } catch {
      setPhotoError("Unable to reach the server. Please try again.");
    } finally {
      setRemovingPhoto(false);
    }
  };

  const handleSaveBio = async () => {
    if (!tutorId) return;
    setSaving(true);
    setSaved(false);
    setError("");
    try {
      await updateProfile.mutateAsync({
        tutorId,
        data: { bio },
      });
      await Promise.all([
        qc.invalidateQueries({ queryKey: TUTOR_ME_QUERY_KEY }),
        qc.invalidateQueries({ queryKey: getListTutorsQueryKey() }),
      ]);
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch {
      setError("Failed to save bio. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  const profileUrl = tutorId && user
    ? `${window.location.origin}${import.meta.env.BASE_URL.replace(/\/$/, "")}${tutorProfilePath({ id: tutorId, firstName: user.firstName, lastName: user.lastName })}`
    : null;

  return (
    <div className="p-4 md:p-6 max-w-2xl mx-auto">
      <div className="mb-6">
        <h1 className="text-xl font-bold text-foreground">My Profile</h1>
        <p className="text-sm text-muted-foreground mt-0.5">What parents and students see about you</p>
      </div>

      {/* Avatar & Profile Picture */}
      <div className="bg-card border border-card-border rounded-2xl p-5 mb-4">
        <div className="flex items-center gap-4">
          <TutorAvatar
            firstName={user?.firstName}
            lastName={user?.lastName}
            profilePictureUrl={tutorProfile?.profilePictureUrl}
            size="lg"
            variant="solid"
          />
          <div className="flex-1 min-w-0">
            <p className="text-base font-bold text-foreground">{user?.firstName} {user?.lastName}</p>
            <p className="text-sm text-muted-foreground mt-0.5">{user?.email}</p>
            {tutorProfile?.hourlyRate != null && (
              <p className="text-sm text-muted-foreground mt-0.5">${tutorProfile.hourlyRate}/hr</p>
            )}
          </div>
        </div>

        <div className="mt-4 pt-4 border-t border-border space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs font-semibold text-foreground">Profile picture</p>
              <p className="text-[11px] text-muted-foreground">
                JPG, PNG, or WebP up to 5 MB. New photos are shown publicly after admin approval.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                onChange={handlePhotoSelected}
                className="hidden"
                data-testid="input-tutor-profile-picture"
              />
              <button
                type="button"
                disabled={uploadingPhoto || removingPhoto || !tutorId}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-primary text-white text-xs font-semibold hover:opacity-90 disabled:opacity-60 transition-all"
                data-testid="button-upload-profile-picture"
              >
                <Camera size={13} />
                {uploadingPhoto ? "Uploading…" : tutorProfile?.profilePictureUrl || hasPendingPhoto ? "Change photo" : "Upload photo"}
              </button>
              {tutorProfile?.profilePictureUrl && (
                <button
                  type="button"
                  disabled={uploadingPhoto || removingPhoto}
                  onClick={() => handleRemovePhoto("all")}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-border text-xs font-medium text-muted-foreground hover:text-destructive hover:border-destructive/40 disabled:opacity-60 transition-colors"
                  data-testid="button-remove-profile-picture"
                >
                  <Trash2 size={12} /> Remove
                </button>
              )}
            </div>
          </div>

          {hasPendingPhoto && (
            <div
              className="flex items-center gap-3 rounded-xl border border-amber-200 bg-amber-50/70 p-3"
              data-testid="banner-profile-picture-pending"
            >
              {pendingPreviewUrl && (
                <img
                  src={pendingPreviewUrl}
                  alt="Pending profile photo preview"
                  className="w-12 h-12 rounded-full object-cover border border-amber-300 shrink-0"
                />
              )}
              <div className="flex-1 min-w-0">
                <p className="text-xs font-semibold text-amber-900">Pending admin approval</p>
                <p className="text-[11px] text-amber-800 mt-0.5">
                  Your new photo is waiting for admin review. It will not appear on your public profile until approved.
                </p>
              </div>
              <button
                type="button"
                disabled={removingPhoto}
                onClick={() => handleRemovePhoto("pending")}
                className="shrink-0 text-[11px] font-medium text-amber-900 hover:underline disabled:opacity-50"
              >
                Cancel
              </button>
            </div>
          )}

          {tutorProfile?.profilePictureReviewStatus === "rejected" && (
            <div
              className="rounded-xl border border-destructive/25 bg-destructive/5 p-3 text-xs text-destructive"
              data-testid="banner-profile-picture-rejected"
            >
              <p className="font-semibold">Previous photo was not approved</p>
              {tutorProfile.profilePictureReviewNotes && (
                <p className="mt-0.5 text-destructive/90">{tutorProfile.profilePictureReviewNotes}</p>
              )}
            </div>
          )}

          {photoMessage && (
            <p role="status" className="flex items-center gap-1.5 text-xs text-accent font-medium">
              <CheckCircle size={12} /> {photoMessage}
            </p>
          )}
          {photoError && (
            <p role="alert" className="flex items-center gap-1.5 text-xs text-destructive">
              <AlertCircle size={12} /> {photoError}
            </p>
          )}
        </div>

        {profileUrl && (
          <div className="mt-4 pt-4 border-t border-border">
            <p className="text-xs text-muted-foreground mb-2 font-medium">Public profile link</p>
            <div className="flex items-center gap-2 bg-muted/50 rounded-lg px-3 py-2">
              <p className="text-xs text-muted-foreground truncate flex-1">{profileUrl}</p>
              <a
                href={profileUrl}
                aria-label="Open public profile in a new tab"
                target="_blank"
                rel="noopener noreferrer"
                className="shrink-0 text-primary hover:text-primary/80 transition-colors"
              >
                <ExternalLink size={14} />
              </a>
            </div>
          </div>
        )}
      </div>

      {/* Bio editor */}
      <div className="bg-card border border-card-border rounded-2xl overflow-hidden mb-4">
        <div className="px-5 py-3.5 border-b border-border">
          <p className="text-sm font-semibold text-foreground">About me</p>
          <p className="text-xs text-muted-foreground mt-0.5">Tell parents and students about your teaching style and experience</p>
        </div>
        <div className="p-5">
          <textarea
            aria-label="About me"
            value={bio}
            onChange={(e) => setBio(e.target.value)}
            placeholder="e.g. I'm a passionate maths and science tutor with 5 years of experience helping VCE students achieve their goals…"
            rows={5}
            maxLength={800}
            className="w-full px-3 py-2.5 rounded-lg border border-input bg-background text-sm focus:outline-none focus:ring-2 focus:ring-ring resize-none transition-colors"
          />
          <div className="flex items-center justify-between mt-3">
            <span className="text-xs text-muted-foreground">{bio.length}/800 characters</span>
            <div className="flex items-center gap-2">
              {saved && (
                <span className="flex items-center gap-1 text-xs text-accent font-medium">
                  <CheckCircle size={12} /> Saved
                </span>
              )}
              {error && <span className="text-xs text-destructive">{error}</span>}
              <button
                onClick={handleSaveBio}
                disabled={saving || !tutorId}
                className="px-4 py-2 rounded-lg bg-primary text-white text-xs font-semibold hover:opacity-90 disabled:opacity-60 transition-all"
              >
                {saving ? "Saving…" : "Save bio"}
              </button>
            </div>
          </div>
        </div>
      </div>

      {tutorMe.isError && (
        <div role="alert" className="mb-4 p-3 rounded-lg bg-destructive/10 text-destructive text-sm flex items-center justify-between gap-2">
          We could not load your tutor profile.
          <button type="button" onClick={() => tutorMe.refetch()} className="text-xs font-semibold underline">Try again</button>
        </div>
      )}

      <div className="mb-4">
        <QualificationsEditor />
      </div>

      {/* Quick links */}
      <div className="space-y-2">
        <p className="text-xs font-semibold text-muted-foreground uppercase tracking-wider px-1 mb-2">Settings</p>
        <Link
          href="/tutor/onboarding"
          data-testid="link-tutor-verification"
          className="flex items-center gap-3 p-4 rounded-xl bg-card border border-card-border hover:border-primary/40 transition-colors group"
        >
          <div className="w-9 h-9 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
            <CheckCircle size={16} className="text-primary" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-foreground">Verification & documents</p>
            <p className="text-xs text-muted-foreground mt-0.5">View your verification status and submitted documents</p>
          </div>
          <ChevronRight size={15} className="text-muted-foreground group-hover:text-foreground transition-colors" />
        </Link>
        <Link
          href="/tutor/availability"
          className="flex items-center gap-3 p-4 rounded-xl bg-card border border-card-border hover:border-primary/40 transition-colors group"
        >
          <div className="w-9 h-9 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
            <Clock size={16} className="text-primary" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-foreground">Availability & Rate</p>
            <p className="text-xs text-muted-foreground mt-0.5">Set your weekly schedule and hourly rate</p>
          </div>
          <ChevronRight size={15} className="text-muted-foreground group-hover:text-foreground transition-colors" />
        </Link>
        <Link
          href="/tutor/availability"
          className="flex items-center gap-3 p-4 rounded-xl bg-card border border-card-border hover:border-primary/40 transition-colors group"
        >
          <div className="w-9 h-9 rounded-lg bg-accent/10 flex items-center justify-center shrink-0">
            <BookOpen size={16} className="text-accent" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-foreground">Subjects</p>
            <p className="text-xs text-muted-foreground mt-0.5">
              {tutorProfile?.subjects && tutorProfile.subjects.length > 0
                ? tutorProfile.subjects.slice(0, 3).join(", ") + (tutorProfile.subjects.length > 3 ? ` +${tutorProfile.subjects.length - 3}` : "")
                : "Add subjects you teach"}
            </p>
          </div>
          <ChevronRight size={15} className="text-muted-foreground group-hover:text-foreground transition-colors" />
        </Link>
      </div>
    </div>
  );
}
