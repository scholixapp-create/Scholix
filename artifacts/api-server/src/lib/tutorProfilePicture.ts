import fs from "node:fs";
import path from "node:path";

export class ProfilePictureError extends Error {
  constructor(message: string, public readonly status: number) {
    super(message);
  }
}

export const MAX_PROFILE_PICTURE_BYTES = 5 * 1024 * 1024; // 5 MB

export type AllowedImageMime = "image/jpeg" | "image/png" | "image/webp";

export type ProfilePictureState = {
  id: number;
  userId: number;
  profilePicturePath: string | null;
  profilePictureMimeType: string | null;
  pendingProfilePicturePath: string | null;
  pendingProfilePictureMimeType: string | null;
  profilePictureReviewStatus: string;
  profilePictureReviewNotes: string | null;
  profilePictureSubmittedAt: Date | null;
};

/**
 * Verifies actual image file bytes (JPEG, PNG, WebP) so spoofed MIME types
 * or scriptable formats such as SVG/HTML can never be stored or served.
 */
export function detectImageMimeType(buf: Buffer): AllowedImageMime | null {
  if (!buf || buf.length < 12) return null;

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return "image/png";
  }

  // WebP: "RIFF" .... "WEBP"
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }

  return null;
}

export function extensionForMime(mime: AllowedImageMime): string {
  if (mime === "image/png") return "png";
  if (mime === "image/webp") return "webp";
  return "jpg";
}

export function approvedProfilePictureUrl(tutorId: number, profilePicturePath: string | null | undefined): string | null {
  if (!profilePicturePath) return null;
  return `/api/tutors/${tutorId}/profile-picture?v=${encodeURIComponent(profilePicturePath)}`;
}

export function serializeProfilePicture(tutor: ProfilePictureState) {
  return {
    tutorId: tutor.id,
    profilePictureUrl: approvedProfilePictureUrl(tutor.id, tutor.profilePicturePath),
    hasPendingProfilePicture: Boolean(tutor.pendingProfilePicturePath && tutor.profilePictureReviewStatus === "pending"),
    profilePictureReviewStatus: tutor.profilePictureReviewStatus,
    profilePictureReviewNotes: tutor.profilePictureReviewNotes,
    profilePictureSubmittedAt: tutor.profilePictureSubmittedAt?.toISOString() ?? null,
  };
}

export function profilePictureProposal(
  filename: string,
  mimeType: AllowedImageMime,
  previousDate: Date | null,
  now = new Date(),
) {
  return {
    pendingProfilePicturePath: filename,
    pendingProfilePictureMimeType: mimeType,
    profilePictureReviewStatus: "pending" as const,
    profilePictureReviewNotes: null,
    // Distinct revision markers even for two uploads in the same millisecond.
    profilePictureSubmittedAt: new Date(Math.max(now.getTime(), (previousDate?.getTime() ?? 0) + 1)),
  };
}

export function profilePictureDecision(
  tutor: ProfilePictureState,
  decision: { action: "approve" | "reject"; expectedSubmittedAt: string | Date; notes?: string },
) {
  if (
    tutor.profilePictureReviewStatus !== "pending" ||
    !tutor.pendingProfilePicturePath ||
    tutor.profilePictureSubmittedAt?.getTime() !== new Date(decision.expectedSubmittedAt).getTime()
  ) {
    throw new ProfilePictureError(
      "This profile picture submission changed or has already been reviewed. Refresh before deciding.",
      409,
    );
  }

  const trimmedNotes = decision.notes?.trim() ? decision.notes.trim().slice(0, 1000) : null;

  if (decision.action === "approve") {
    const filesToDelete = tutor.profilePicturePath && tutor.profilePicturePath !== tutor.pendingProfilePicturePath
      ? [tutor.profilePicturePath]
      : [];
    return {
      updates: {
        profilePicturePath: tutor.pendingProfilePicturePath,
        profilePictureMimeType: tutor.pendingProfilePictureMimeType ?? "image/jpeg",
        pendingProfilePicturePath: null,
        pendingProfilePictureMimeType: null,
        profilePictureReviewStatus: "approved" as const,
        profilePictureReviewNotes: trimmedNotes,
      },
      filesToDelete,
    };
  }

  return {
    updates: {
      pendingProfilePicturePath: null,
      pendingProfilePictureMimeType: null,
      profilePictureReviewStatus: "rejected" as const,
      profilePictureReviewNotes: trimmedNotes,
    },
    filesToDelete: [tutor.pendingProfilePicturePath],
  };
}

export function safeResolveUploadPath(uploadsDir: string, filename: string): string | null {
  if (!filename || filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
    return null;
  }
  const resolvedRoot = path.resolve(uploadsDir);
  const resolvedFile = path.resolve(resolvedRoot, filename);
  const relative = path.relative(resolvedRoot, resolvedFile);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return null;
  }
  return resolvedFile;
}

export function deleteUploadedFileSafe(uploadsDir: string, filename: string | null | undefined): void {
  if (!filename) return;
  const target = safeResolveUploadPath(uploadsDir, filename);
  if (!target) return;
  try {
    fs.unlinkSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      // Non-fatal cleanup error
    }
  }
}
