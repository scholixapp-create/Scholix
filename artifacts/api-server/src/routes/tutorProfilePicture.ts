import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Router, type Response } from "express";
import multer from "multer";
import { and, eq } from "drizzle-orm";
import { adminUserActionsTable, db, tutorsTable, usersTable } from "@workspace/db";
import { requireAdmin, requireAuth, type AuthRequest } from "../lib/authMiddleware";
import { createNotification } from "../lib/notify";
import { prepareUploadsDirectory } from "../lib/uploadStorage";
import {
  deleteUploadedFileSafe,
  detectImageMimeType,
  extensionForMime,
  MAX_PROFILE_PICTURE_BYTES,
  profilePictureDecision,
  ProfilePictureError,
  profilePictureProposal,
  safeResolveUploadPath,
  serializeProfilePicture,
} from "../lib/tutorProfilePicture";

const router = Router();
const uploadsDir = prepareUploadsDirectory();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PROFILE_PICTURE_BYTES },
});

function handleError(err: unknown, res: Response) {
  if (err instanceof ProfilePictureError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      res.status(400).json({ error: "Profile picture must be 5 MB or smaller." });
      return;
    }
    res.status(400).json({ error: err.message });
    return;
  }
  throw err;
}

function parseTutorId(raw: string | string[] | undefined): number {
  const s = Array.isArray(raw) ? raw[0] : raw;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new ProfilePictureError("Invalid tutor ID", 400);
  }
  return n;
}

// POST /api/tutors/me/profile-picture — upload a new profile picture for admin review
router.post("/tutors/me/profile-picture", requireAuth, (req, res, next) => {
  upload.single("file")(req, res, (err) => {
    if (err) { handleError(err, res); return; }
    next();
  });
}, async (req, res) => {
  try {
    const actor = (req as AuthRequest).user;
    if (actor.role !== "tutor") {
      res.status(403).json({ error: "Tutor access required" });
      return;
    }
    if (!req.file?.buffer || req.file.buffer.length === 0) {
      res.status(400).json({ error: "Please select an image file to upload." });
      return;
    }

    const detectedMime = detectImageMimeType(req.file.buffer);
    if (!detectedMime) {
      res.status(400).json({ error: "Only JPG, PNG, and WebP images are supported." });
      return;
    }

    const ext = extensionForMime(detectedMime);
    const [existingTutor] = await db
      .select({ id: tutorsTable.id })
      .from(tutorsTable)
      .where(eq(tutorsTable.userId, actor.id))
      .limit(1);
    if (!existingTutor) {
      res.status(404).json({ error: "Tutor profile not found" });
      return;
    }

    const filename = `profile-pic-${existingTutor.id}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}.${ext}`;
    const targetPath = path.resolve(uploadsDir, filename);
    fs.writeFileSync(targetPath, req.file.buffer, { mode: 0o600 });

    let previousPendingPath: string | null = null;
    try {
      const updated = await db.transaction(async (tx) => {
        const [tutor] = await tx
          .select()
          .from(tutorsTable)
          .where(eq(tutorsTable.id, existingTutor.id))
          .limit(1)
          .for("update");
        if (!tutor) throw new ProfilePictureError("Tutor profile not found", 404);
        previousPendingPath = tutor.pendingProfilePicturePath;
        const [row] = await tx
          .update(tutorsTable)
          .set(profilePictureProposal(filename, detectedMime, tutor.profilePictureSubmittedAt))
          .where(eq(tutorsTable.id, tutor.id))
          .returning();
        return row;
      });

      if (previousPendingPath && previousPendingPath !== filename) {
        deleteUploadedFileSafe(uploadsDir, previousPendingPath);
      }

      res.status(201).json(serializeProfilePicture(updated));
    } catch (err) {
      deleteUploadedFileSafe(uploadsDir, filename);
      throw err;
    }
  } catch (err) {
    handleError(err, res);
  }
});

// GET /api/tutors/me/profile-picture/pending — preview own pending profile picture
router.get("/tutors/me/profile-picture/pending", requireAuth, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  const actor = (req as AuthRequest).user;
  if (actor.role !== "tutor") {
    res.status(403).json({ error: "Tutor access required" });
    return;
  }
  const [tutor] = await db
    .select({
      pendingPath: tutorsTable.pendingProfilePicturePath,
      pendingMime: tutorsTable.pendingProfilePictureMimeType,
    })
    .from(tutorsTable)
    .where(eq(tutorsTable.userId, actor.id))
    .limit(1);

  if (!tutor?.pendingPath) {
    res.status(404).json({ error: "No pending profile picture" });
    return;
  }
  const filePath = safeResolveUploadPath(uploadsDir, tutor.pendingPath);
  if (!filePath || !fs.existsSync(filePath)) {
    res.status(404).json({ error: "Pending profile picture file not found" });
    return;
  }
  res.type(tutor.pendingMime || "image/jpeg").sendFile(filePath);
});

// DELETE /api/tutors/me/profile-picture — remove pending or approved profile picture
router.delete("/tutors/me/profile-picture", requireAuth, async (req, res) => {
  try {
    const actor = (req as AuthRequest).user;
    if (actor.role !== "tutor") {
      res.status(403).json({ error: "Tutor access required" });
      return;
    }
    const scope = req.query.scope === "pending" ? "pending" : "all";
    const filesToDelete: string[] = [];

    const updated = await db.transaction(async (tx) => {
      const [tutor] = await tx
        .select()
        .from(tutorsTable)
        .where(eq(tutorsTable.userId, actor.id))
        .limit(1)
        .for("update");
      if (!tutor) throw new ProfilePictureError("Tutor profile not found", 404);

      if (scope === "pending") {
        if (tutor.pendingProfilePicturePath) filesToDelete.push(tutor.pendingProfilePicturePath);
        const [row] = await tx
          .update(tutorsTable)
          .set({
            pendingProfilePicturePath: null,
            pendingProfilePictureMimeType: null,
            profilePictureReviewStatus: tutor.profilePicturePath ? "approved" : "none",
            profilePictureReviewNotes: null,
          })
          .where(eq(tutorsTable.id, tutor.id))
          .returning();
        return row;
      }

      if (tutor.profilePicturePath) filesToDelete.push(tutor.profilePicturePath);
      if (tutor.pendingProfilePicturePath) filesToDelete.push(tutor.pendingProfilePicturePath);
      const [row] = await tx
        .update(tutorsTable)
        .set({
          profilePicturePath: null,
          profilePictureMimeType: null,
          pendingProfilePicturePath: null,
          pendingProfilePictureMimeType: null,
          profilePictureReviewStatus: "none",
          profilePictureReviewNotes: null,
          profilePictureSubmittedAt: null,
        })
        .where(eq(tutorsTable.id, tutor.id))
        .returning();
      return row;
    });

    for (const file of filesToDelete) {
      deleteUploadedFileSafe(uploadsDir, file);
    }

    res.json(serializeProfilePicture(updated));
  } catch (err) {
    handleError(err, res);
  }
});

// GET /api/tutors/:tutorId/profile-picture — PUBLIC, serves ONLY the admin-approved photo
router.get("/tutors/:tutorId/profile-picture", async (req, res) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  let tutorId: number;
  try {
    tutorId = parseTutorId(req.params.tutorId);
  } catch {
    res.sendStatus(404);
    return;
  }

  const [row] = await db
    .select({
      approvedPath: tutorsTable.profilePicturePath,
      approvedMime: tutorsTable.profilePictureMimeType,
    })
    .from(tutorsTable)
    .innerJoin(usersTable, eq(tutorsTable.userId, usersTable.id))
    .where(and(
      eq(tutorsTable.id, tutorId),
      eq(usersTable.isActive, true),
      eq(tutorsTable.isApproved, true),
    ))
    .limit(1);

  if (!row?.approvedPath) {
    res.sendStatus(404);
    return;
  }

  const filePath = safeResolveUploadPath(uploadsDir, row.approvedPath);
  if (!filePath || !fs.existsSync(filePath)) {
    res.sendStatus(404);
    return;
  }

  res.setHeader("Cache-Control", "public, max-age=300");
  res.type(row.approvedMime || "image/jpeg").sendFile(filePath);
});

// GET /api/admin/tutors/:tutorId/profile-picture/pending — admin-only preview of pending photo
router.get("/admin/tutors/:tutorId/profile-picture/pending", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  try {
    const tutorId = parseTutorId(req.params.tutorId);
    const [tutor] = await db
      .select({
        pendingPath: tutorsTable.pendingProfilePicturePath,
        pendingMime: tutorsTable.pendingProfilePictureMimeType,
      })
      .from(tutorsTable)
      .where(eq(tutorsTable.id, tutorId))
      .limit(1);

    if (!tutor?.pendingPath) {
      res.status(404).json({ error: "No pending profile picture for this tutor" });
      return;
    }

    const filePath = safeResolveUploadPath(uploadsDir, tutor.pendingPath);
    if (!filePath || !fs.existsSync(filePath)) {
      res.status(404).json({ error: "The uploaded profile picture file is no longer available." });
      return;
    }

    res.type(tutor.pendingMime || "image/jpeg").sendFile(filePath);
  } catch (err) {
    handleError(err, res);
  }
});

// POST /api/admin/tutors/:tutorId/profile-picture — approve or reject pending profile picture
router.post("/admin/tutors/:tutorId/profile-picture", requireAdmin, async (req, res) => {
  try {
    const tutorId = parseTutorId(req.params.tutorId);
    const actor = (req as AuthRequest).user;
    const { action, expectedSubmittedAt, notes } = (req.body ?? {}) as {
      action?: unknown;
      expectedSubmittedAt?: unknown;
      notes?: unknown;
    };

    if (action !== "approve" && action !== "reject") {
      res.status(400).json({ error: "action must be 'approve' or 'reject'" });
      return;
    }
    if (typeof expectedSubmittedAt !== "string" || Number.isNaN(Date.parse(expectedSubmittedAt))) {
      res.status(400).json({ error: "expectedSubmittedAt is required" });
      return;
    }
    if (notes !== undefined && (typeof notes !== "string" || notes.length > 1000)) {
      res.status(400).json({ error: "notes must be text of at most 1,000 characters" });
      return;
    }

    let filesToDelete: string[] = [];
    let tutorUserId = 0;

    const updated = await db.transaction(async (tx) => {
      const [tutor] = await tx
        .select()
        .from(tutorsTable)
        .where(eq(tutorsTable.id, tutorId))
        .limit(1)
        .for("update");
      if (!tutor) throw new ProfilePictureError("Tutor not found", 404);

      const decision = profilePictureDecision(tutor, {
        action,
        expectedSubmittedAt,
        notes: typeof notes === "string" ? notes : undefined,
      });
      filesToDelete = decision.filesToDelete;
      tutorUserId = tutor.userId;

      const [row] = await tx
        .update(tutorsTable)
        .set(decision.updates)
        .where(eq(tutorsTable.id, tutorId))
        .returning();

      const [target] = await tx
        .select({ email: usersTable.email })
        .from(usersTable)
        .where(eq(usersTable.id, tutor.userId))
        .limit(1);

      await tx.insert(adminUserActionsTable).values({
        actorUserId: actor.id,
        targetUserId: tutor.userId,
        targetEmail: target?.email ?? null,
        action: action === "approve" ? "profile_picture_approved" : "profile_picture_rejected",
        reason: typeof notes === "string" && notes.trim() ? notes.trim().slice(0, 1000) : null,
      });

      return row;
    });

    for (const file of filesToDelete) {
      deleteUploadedFileSafe(uploadsDir, file);
    }

    if (tutorUserId) {
      const trimmedNotes = typeof notes === "string" ? notes.trim() : "";
      await createNotification({
        userId: tutorUserId,
        type: action === "approve" ? "session_completed" : "action_upload_notes",
        title: action === "approve" ? "Profile picture approved" : "Profile picture not approved",
        message: action === "approve"
          ? "Your profile picture has been approved and is now displayed on your public tutor profile."
          : trimmedNotes
            ? `Your profile picture was not approved: ${trimmedNotes}`
            : "Your profile picture was not approved. Please upload a different photo from My Profile.",
        actionUrl: "/tutor/profile",
        actionLabel: "View profile",
      });
    }

    res.json(serializeProfilePicture(updated));
  } catch (err) {
    handleError(err, res);
  }
});

export default router;
