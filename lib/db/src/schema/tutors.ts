import { pgTable, serial, integer, text, real, boolean, timestamp, check, jsonb, uniqueIndex } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { usersTable } from "./users";

export type StripeRequirementsSummary = {
  currentlyDue?: string[];
  eventuallyDue?: string[];
  pastDue?: string[];
  disabledReason?: string | null;
  lastSyncedAt?: string | null;
};

export const tutorsTable = pgTable("tutors", {
  id: serial("id").primaryKey(),
  userId: integer("user_id").notNull().references(() => usersTable.id),
  bio: text("bio"),
  subjects: text("subjects").array().notNull().default([]),
  hourlyRate: real("hourly_rate").notNull().default(65),
  bulkHourlyRateCents: integer("bulk_hourly_rate_cents"),
  isApproved: boolean("is_approved").notNull().default(false),
  verificationStatus: text("verification_status").notNull().default("pending"),
  wwccNumber: text("wwcc_number"),
  wwccExpiry: text("wwcc_expiry"),
  educationDetails: text("education_details"),
  pendingEducationDetails: text("pending_education_details"),
  educationReviewStatus: text("education_review_status").notNull().default("none"),
  educationReviewNotes: text("education_review_notes"),
  educationSubmittedAt: timestamp("education_submitted_at", { precision: 3 }),
  profilePicturePath: text("profile_picture_path"),
  profilePictureMimeType: text("profile_picture_mime_type"),
  pendingProfilePicturePath: text("pending_profile_picture_path"),
  pendingProfilePictureMimeType: text("pending_profile_picture_mime_type"),
  profilePictureReviewStatus: text("profile_picture_review_status").notNull().default("none"),
  profilePictureReviewNotes: text("profile_picture_review_notes"),
  profilePictureSubmittedAt: timestamp("profile_picture_submitted_at", { precision: 3 }),
  promotionActions: text("promotion_actions").array().notNull().default([]),
  firstStudentId: integer("first_student_id"),
  commissionWaived: boolean("commission_waived").notNull().default(false),
  abn: text("abn"),
  // Allowed session durations offered by the tutor, stored as JSON array e.g. "[60,90]"
  sessionDurations: text("session_durations"),
  // Teaching mode: "online" | "in_person" | "both"
  teachingMode: text("teaching_mode").notNull().default("online"),
  // Default travel buffer in minutes (0 = none). Only applied when mode is in_person/both.
  travelBufferMinutes: integer("travel_buffer_minutes").notNull().default(0),
  calendarFeedEnabled: boolean("calendar_feed_enabled").notNull().default(false),
  calendarFeedVersion: integer("calendar_feed_version").notNull().default(1),
  // Verification audit trail
  wwccVerifiedBy: integer("wwcc_verified_by"),
  wwccVerifiedAt: timestamp("wwcc_verified_at"),
  wwccVerificationMethod: text("wwcc_verification_method"),
  wwccVerificationNotes: text("wwcc_verification_notes"),
  // Stripe Connect V2 (AU recipient account)
  stripeAccountId: text("stripe_account_id"),
  stripeAccountCountry: text("stripe_account_country").notNull().default("AU"),
  stripeEntityType: text("stripe_entity_type").notNull().default("individual"),
  stripeOnboardingStatus: text("stripe_onboarding_status").notNull().default("not_connected"),
  stripeTransfersCapabilityStatus: text("stripe_transfers_capability_status").notNull().default("inactive"),
  stripeRequirementsSummary: jsonb("stripe_requirements_summary").$type<StripeRequirementsSummary>().notNull().default({}),
  stripeLiabilityArrangement: text("stripe_liability_arrangement").notNull().default("fees:application,losses:stripe"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  check("tutors_bulk_hourly_rate_positive_check", sql`${table.bulkHourlyRateCents} IS NULL OR ${table.bulkHourlyRateCents} > 0`),
  uniqueIndex("tutors_stripe_account_id_uidx").on(table.stripeAccountId).where(sql`${table.stripeAccountId} IS NOT NULL`),
  check("tutors_stripe_entity_type_check", sql`${table.stripeEntityType} IN ('individual', 'company')`),
  check("tutors_stripe_onboarding_status_check", sql`${table.stripeOnboardingStatus} IN ('not_connected', 'pending', 'restricted', 'complete')`),
  check("tutors_stripe_transfers_capability_check", sql`${table.stripeTransfersCapabilityStatus} IN ('inactive', 'pending', 'active', 'restricted')`),
  check("tutors_profile_picture_review_status_check", sql`${table.profilePictureReviewStatus} IN ('none', 'pending', 'approved', 'rejected')`),
]);

export const insertTutorSchema = createInsertSchema(tutorsTable).omit({ id: true, createdAt: true });
export type InsertTutor = z.infer<typeof insertTutorSchema>;
export type Tutor = typeof tutorsTable.$inferSelect;
