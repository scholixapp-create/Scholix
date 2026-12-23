import { Router } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import { db, tutorsTable, tutorDocumentsTable, usersTable } from "@workspace/db";
import { eq, and } from "drizzle-orm";
import { requireAdmin, requireAuth, type AuthRequest } from "../lib/authMiddleware";
import { createNotification } from "../lib/notify";
import { verificationInfoRequestedEmailHtml } from "../lib/email";
import { config } from "../lib/config";
import { prepareUploadsDirectory } from "../lib/uploadStorage";
import { educationProposal, EducationError } from "../lib/tutorEducation";
import { approvedProfilePictureUrl } from "../lib/tutorProfilePicture";

const router = Router();

const uploadsDir = prepareUploadsDirectory();

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadsDir),
  filename: (_req, file, cb) => {
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const safe = file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
    cb(null, `${unique}-${safe}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ["application/pdf", "image/jpeg", "image/png", "image/jpg", "image/webp"];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error("Only PDF and image files are allowed"));
  },
});

// ── Tutor-facing routes ──────────────────────────────────────────────────────

// GET /api/tutors/me  — own profile with verification status (includes WWCC for own use)
router.get("/tutors/me", requireAuth, async (req, res) => {
  const userId = (req as AuthRequest).user.id;

  const [row] = await db
    .select()
    .from(tutorsTable)
    .innerJoin(usersTable, eq(tutorsTable.userId, usersTable.id))
    .where(eq(tutorsTable.userId, userId))
    .limit(1);

  if (!row) { res.status(404).json({ error: "Tutor profile not found" }); return; }

  const docs = await db
    .select()
    .from(tutorDocumentsTable)
    .where(eq(tutorDocumentsTable.tutorId, row.tutors.id));

  res.json({
    id: row.tutors.id,
    userId: row.tutors.userId,
    firstName: row.users.firstName,
    lastName: row.users.lastName,
    email: row.users.email,
    bio: row.tutors.bio,
    subjects: row.tutors.subjects,
    hourlyRate: row.tutors.hourlyRate,
    isApproved: row.tutors.isApproved,
    verificationStatus: row.tutors.verificationStatus,
    // WWCC data is returned to the tutor for their own profile view only
    wwccNumber: row.tutors.wwccNumber,
    wwccExpiry: row.tutors.wwccExpiry,
    educationDetails: row.tutors.educationDetails,
    pendingEducationDetails: row.tutors.pendingEducationDetails,
    educationReviewStatus: row.tutors.educationReviewStatus,
    educationReviewNotes: row.tutors.educationReviewNotes,
    educationSubmittedAt: row.tutors.educationSubmittedAt?.toISOString() ?? null,
    profilePictureUrl: approvedProfilePictureUrl(row.tutors.id, row.tutors.profilePicturePath),
    hasPendingProfilePicture: Boolean(row.tutors.pendingProfilePicturePath && row.tutors.profilePictureReviewStatus === "pending"),
    profilePictureReviewStatus: row.tutors.profilePictureReviewStatus,
    profilePictureReviewNotes: row.tutors.profilePictureReviewNotes,
    profilePictureSubmittedAt: row.tutors.profilePictureSubmittedAt?.toISOString() ?? null,
    abn: row.tutors.abn ?? null,
    documents: docs.map((d) => ({
      id: d.id,
      docType: d.docType,
      originalName: d.originalName,
      uploadedAt: d.uploadedAt.toISOString(),
    })),
  });
});

// PUT /api/tutors/me/details  — update WWCC + education info
router.put("/tutors/me/details", requireAuth, async (req, res) => {
  const userId = (req as AuthRequest).user.id;

  const { wwccNumber, wwccExpiry, educationDetails, abn, teachingMode, travelBufferMinutes } = req.body as Record<string, unknown>;

  const [tutor] = await db
    .select()
    .from(tutorsTable)
    .where(eq(tutorsTable.userId, userId))
    .limit(1);

  if (!tutor) { res.status(404).json({ error: "Tutor not found" }); return; }

  if ((req as AuthRequest).user.role !== "tutor") {
    res.status(403).json({ error: "Tutor access required" }); return;
  }
  if (educationDetails !== undefined && (
    typeof educationDetails !== "string" || educationDetails.length > 5000
  )) {
    res.status(400).json({ error: "Qualifications must be text of at most 5,000 characters" }); return;
  }
  if (tutor.isApproved && (
    (wwccNumber !== undefined && wwccNumber !== tutor.wwccNumber) ||
    (wwccExpiry !== undefined && wwccExpiry !== tutor.wwccExpiry)
  )) {
    res.status(409).json({ error: "Contact support to update an approved Working With Children Check" }); return;
  }
  const updates: Partial<typeof tutorsTable.$inferInsert> = {
    wwccNumber: wwccNumber as string | undefined,
    wwccExpiry: wwccExpiry as string | undefined,
  };
  if (abn !== undefined) updates.abn = abn as string;
  if (typeof teachingMode === "string" && ["online", "in_person", "both"].includes(teachingMode)) {
    updates.teachingMode = teachingMode;
  }
  if (typeof travelBufferMinutes === "number" && travelBufferMinutes >= 0) {
    updates.travelBufferMinutes = travelBufferMinutes;
  }

  try {
    await db.transaction(async (tx) => {
    const [current] = await tx.select().from(tutorsTable)
      .where(eq(tutorsTable.id, tutor.id)).limit(1).for("update");
    if (!current) throw new EducationError("Tutor not found", 404);
    if (current.isApproved && (
      (wwccNumber !== undefined && wwccNumber !== current.wwccNumber) ||
      (wwccExpiry !== undefined && wwccExpiry !== current.wwccExpiry)
    )) throw new EducationError("Contact support to update an approved Working With Children Check", 409);
    // Legacy onboarding must use the same staged path as the new qualification editor.
    const proposal = typeof educationDetails === "string" && educationDetails.trim()
      ? educationProposal(educationDetails, current.educationSubmittedAt) : {};
    if (Object.values(updates).some((v) => v !== undefined) || Object.keys(proposal).length) {
      await tx.update(tutorsTable).set({ ...updates, ...proposal }).where(eq(tutorsTable.id, tutor.id));
    }
    });
  } catch (error) {
    if (!(error instanceof EducationError)) throw error;
    res.status(error.status).json({ error: error.message }); return;
  }

  res.json({ success: true });
});

// POST /api/tutors/me/documents  — upload a document
router.post("/tutors/me/documents", requireAuth, upload.single("file"), async (req, res) => {
  const userId = (req as AuthRequest).user.id;

  if (!req.file) { res.status(400).json({ error: "No file uploaded" }); return; }

  const { docType } = req.body as { docType?: string };
  if (!docType || !["wwcc", "education"].includes(docType)) {
    res.status(400).json({ error: "docType must be 'wwcc' or 'education'" });
    return;
  }

  const [tutor] = await db
    .select({ id: tutorsTable.id })
    .from(tutorsTable)
    .where(eq(tutorsTable.userId, userId))
    .limit(1);

  if (!tutor) { res.status(404).json({ error: "Tutor not found" }); return; }

  const [doc] = await db
    .insert(tutorDocumentsTable)
    .values({
      tutorId: tutor.id,
      docType,
      originalName: req.file.originalname,
      filePath: req.file.filename,
    })
    .returning();

  res.status(201).json({ id: doc.id, docType: doc.docType, originalName: doc.originalName });
});

// POST /api/tutors/me/submit-verification  — mark as submitted for admin review
router.post("/tutors/me/submit-verification", requireAuth, async (req, res) => {
  const userId = (req as AuthRequest).user.id;

  const [tutor] = await db
    .select({ id: tutorsTable.id, isApproved: tutorsTable.isApproved })
    .from(tutorsTable)
    .where(eq(tutorsTable.userId, userId))
    .limit(1);

  if (!tutor) { res.status(404).json({ error: "Tutor not found" }); return; }

  if (tutor.isApproved) {
    res.status(409).json({ error: "Already approved. Submit qualification updates from My Profile without restarting verification." });
    return;
  }

  const submitted = await db
    .update(tutorsTable)
    .set({ verificationStatus: "pending", isApproved: false })
    .where(and(eq(tutorsTable.id, tutor.id), eq(tutorsTable.isApproved, false)))
    .returning({ id: tutorsTable.id });
  if (!submitted.length) {
    res.status(409).json({ error: "Your account was already approved. Refresh to see the current status." }); return;
  }

  res.json({ success: true, verificationStatus: "pending", isApproved: false });
});

// ── Admin routes (require admin role) ───────────────────────────────────────

// GET /api/admin/tutors/all  — all tutors with full WWCC details + audit trail (admin only)
router.get("/admin/tutors/all", requireAdmin, async (_req, res) => {
  const tutors = await db
    .select()
    .from(tutorsTable)
    .innerJoin(usersTable, eq(tutorsTable.userId, usersTable.id));

  const withDocs = await Promise.all(
    tutors.map(async (row) => {
      const docs = await db
        .select()
        .from(tutorDocumentsTable)
        .where(eq(tutorDocumentsTable.tutorId, row.tutors.id));

      // Resolve verifier name if present
      let verifiedByName: string | null = null;
      if (row.tutors.wwccVerifiedBy) {
        const [verifier] = await db
          .select({ firstName: usersTable.firstName, lastName: usersTable.lastName })
          .from(usersTable)
          .where(eq(usersTable.id, row.tutors.wwccVerifiedBy))
          .limit(1);
        if (verifier) verifiedByName = `${verifier.firstName} ${verifier.lastName}`;
      }

      return {
        id: row.tutors.id,
        userId: row.tutors.userId,
        firstName: row.users.firstName,
        lastName: row.users.lastName,
        email: row.users.email,
        isActive: row.users.isActive,
        bio: row.tutors.bio,
        subjects: row.tutors.subjects,
        hourlyRate: row.tutors.hourlyRate,
        commissionWaived: row.tutors.commissionWaived,
        isApproved: row.tutors.isApproved,
        verificationStatus: row.tutors.verificationStatus,
        // WWCC data — admin-only sensitive fields
        wwccNumber: row.tutors.wwccNumber,
        wwccExpiry: row.tutors.wwccExpiry,
        educationDetails: row.tutors.educationDetails,
        pendingEducationDetails: row.tutors.pendingEducationDetails,
        educationReviewStatus: row.tutors.educationReviewStatus,
        educationReviewNotes: row.tutors.educationReviewNotes,
        educationSubmittedAt: row.tutors.educationSubmittedAt?.toISOString() ?? null,
        profilePictureUrl: approvedProfilePictureUrl(row.tutors.id, row.tutors.profilePicturePath),
        hasPendingProfilePicture: Boolean(row.tutors.pendingProfilePicturePath && row.tutors.profilePictureReviewStatus === "pending"),
        profilePictureReviewStatus: row.tutors.profilePictureReviewStatus,
        profilePictureReviewNotes: row.tutors.profilePictureReviewNotes,
        profilePictureSubmittedAt: row.tutors.profilePictureSubmittedAt?.toISOString() ?? null,
        abn: row.tutors.abn ?? null,
        // Audit trail
        wwccVerifiedBy: row.tutors.wwccVerifiedBy ?? null,
        wwccVerifiedByName: verifiedByName,
        wwccVerifiedAt: row.tutors.wwccVerifiedAt?.toISOString() ?? null,
        wwccVerificationMethod: row.tutors.wwccVerificationMethod ?? null,
        wwccVerificationNotes: row.tutors.wwccVerificationNotes ?? null,
        createdAt: row.tutors.createdAt.toISOString(),
        documents: docs.map((d) => ({
          id: d.id,
          docType: d.docType,
          originalName: d.originalName,
          uploadedAt: d.uploadedAt.toISOString(),
        })),
      };
    })
  );

  res.json(withDocs);
});

// POST /api/admin/tutors/:tutorId/verify  — approve or reject with notes + audit trail
router.post("/admin/tutors/:tutorId/verify", requireAdmin, async (req, res) => {
  const tutorId = parseInt(req.params["tutorId"] as string, 10);
  const { action, notes, method } = req.body as {
    action: "approve" | "reject" | "request_info";
    notes?: string;
    method?: string;
  };

  if (!["approve", "reject", "request_info"].includes(action)) {
    res.status(400).json({ error: "action must be 'approve', 'reject', or 'request_info'" });
    return;
  }

  const adminUserId = (req as AuthRequest).user.id;

  const verificationStatus =
    action === "approve" ? "verified" :
    action === "request_info" ? "info_requested" :
    "rejected";
  const isApproved = action === "approve";

  await db
    .update(tutorsTable)
    .set({
      verificationStatus,
      isApproved,
      wwccVerifiedBy: adminUserId,
      wwccVerifiedAt: new Date(),
      wwccVerificationMethod: method ?? "manual_review",
      wwccVerificationNotes: notes ?? null,
    })
    .where(eq(tutorsTable.id, tutorId));

  // Notify the tutor of the decision
  const [tutorRow] = await db
    .select({
      userId: tutorsTable.userId,
      firstName: usersTable.firstName,
    })
    .from(tutorsTable)
    .innerJoin(usersTable, eq(tutorsTable.userId, usersTable.id))
    .where(eq(tutorsTable.id, tutorId))
    .limit(1);

  if (tutorRow?.userId) {
    const notifTitle =
      action === "approve" ? "Account approved ✓" :
      action === "request_info" ? "More information required" :
      "Verification update";
    const notifMessage =
      action === "approve"
        ? "Your tutor account has been verified. You can now appear in search results and accept bookings."
        : action === "request_info"
        ? notes ? `Our team needs more information: ${notes}` : "Our team has requested additional information to complete your verification."
        : notes ? `Your application was not approved: ${notes}` : "Your verification application was not approved. Please resubmit with updated documents.";
    const actionUrl = action === "approve" ? "/tutor/dashboard" : "/tutor/onboarding";
    await createNotification({
      userId: tutorRow.userId,
      type: action === "request_info" ? "verification_info_requested" : action === "approve" ? "session_completed" : "action_upload_notes",
      title: notifTitle,
      message: notifMessage,
      actionUrl,
      actionLabel: action === "approve" ? "Go to dashboard" : "Update application",
      ...(action === "request_info"
        ? {
            emailSubject: "More information required for your Scholix tutor application",
            emailHtml: verificationInfoRequestedEmailHtml({
              recipientName: tutorRow.firstName,
              notes,
              actionUrl: new URL(actionUrl, config.frontendUrl).toString(),
            }),
          }
        : {}),
    });
  }

  res.json({ success: true, verificationStatus });
});

// POST /api/admin/tutors/:tutorId/approve  — legacy endpoint (kept for backward compat)
router.post("/admin/tutors/:tutorId/approve", requireAdmin, async (req, res) => {
  const tutorId = parseInt(req.params["tutorId"] as string, 10);
  const { approved } = req.body as { approved: boolean };

  await db
    .update(tutorsTable)
    .set({
      isApproved: approved,
      verificationStatus: approved ? "verified" : "rejected",
    })
    .where(eq(tutorsTable.id, tutorId));

  res.json({ success: true });
});

// GET /api/admin/documents/:docId  — download document (admin only)
router.get("/admin/documents/:docId", requireAdmin, async (req, res) => {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  const docId = parseInt(req.params["docId"] as string, 10);

  const [doc] = await db
    .select()
    .from(tutorDocumentsTable)
    .where(eq(tutorDocumentsTable.id, docId))
    .limit(1);

  if (!doc) { res.status(404).json({ error: "Document not found" }); return; }

  const filePath = path.resolve(uploadsDir, doc.filePath);
  if (!fs.existsSync(filePath)) {
    res.status(404).json({ error: "The uploaded file is no longer available. Ask the tutor to upload this document again." });
    return;
  }

  res.download(filePath, doc.originalName);
});

export default router;
