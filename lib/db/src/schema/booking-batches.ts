import { sql } from "drizzle-orm";
import {
  check,
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { studentsTable } from "./students";
import { tutorsTable } from "./tutors";
import { usersTable } from "./users";

export type BatchCommissionTier =
  | "first_student_free"
  | "first_session_free"
  | "standard"
  | "growth"
  | "established"
  | "expert";
export type BatchBaseCommissionTier = Exclude<BatchCommissionTier, "first_session_free">;

export type BatchProposalLesson = {
  position: number;
  subject: string;
  scheduledAt: string;
  durationMinutes: number;
  lessonMode: "online" | "in_person";
  location?: string | null;
};

export type BatchProposalPricing = {
  ordinarySubtotalCents: number;
  parentSavingsCents: number;
  totalCents: number;
  normalCommissionRateBps: number;
  effectiveCommissionRateBps: number;
  commissionTier: BatchBaseCommissionTier;
  commissionExempt: boolean;
  tutorEarningsCents: number;
  scholixCommissionCents: number;
  lessons: Array<{
    position: number;
    ordinaryPriceCents: number;
    bulkPriceCents: number;
    parentSavingsCents: number;
    normalCommissionRateBps: number;
    effectiveCommissionRateBps: number;
    commissionTier: BatchCommissionTier;
    commissionExempt: boolean;
    tutorEarningsCents: number;
    scholixCommissionCents: number;
  }>;
};

export const bookingBatchesTable = pgTable("booking_batches", {
  id: serial("id").primaryKey(),
  parentUserId: integer("parent_user_id").notNull().references(() => usersTable.id, { onDelete: "restrict" }),
  studentId: integer("student_id").notNull().references(() => studentsTable.id, { onDelete: "restrict" }),
  tutorId: integer("tutor_id").notNull().references(() => tutorsTable.id, { onDelete: "restrict" }),
  createdByUserId: integer("created_by_user_id").notNull(),
  createdByRole: text("created_by_role").notNull(),
  idempotencyKey: text("idempotency_key"),
  status: text("status").notNull().default("negotiating"),
  activeProposalVersion: integer("active_proposal_version"),
  creditAppliedCents: integer("credit_applied_cents").notNull().default(0),
  currency: text("currency").notNull().default("AUD"),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  check("booking_batches_creator_role_check", sql`${table.createdByRole} IN ('parent', 'tutor')`),
  check("booking_batches_status_check", sql`${table.status} IN ('negotiating', 'confirmed', 'declined', 'withdrawn', 'expired', 'cancelled')`),
  check("booking_batches_active_proposal_version_check", sql`${table.activeProposalVersion} IS NULL OR ${table.activeProposalVersion} > 0`),
  check("booking_batches_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
  uniqueIndex("booking_batches_id_parent_uidx").on(table.id, table.parentUserId),
  uniqueIndex("booking_batches_idempotency_key_uidx").on(table.idempotencyKey),
  index("booking_batches_parent_status_idx").on(table.parentUserId, table.status),
  index("booking_batches_tutor_status_idx").on(table.tutorId, table.status),
  index("booking_batches_student_status_idx").on(table.studentId, table.status),
  index("booking_batches_expiry_idx").on(table.expiresAt),
]);

export const bookingBatchProposalsTable = pgTable("booking_batch_proposals", {
  id: serial("id").primaryKey(),
  batchId: integer("batch_id").notNull().references(() => bookingBatchesTable.id, { onDelete: "restrict" }),
  version: integer("version").notNull(),
  proposerUserId: integer("proposer_user_id").notNull(),
  proposerRole: text("proposer_role").notNull(),
  schedule: jsonb("schedule").$type<BatchProposalLesson[]>().notNull(),
  priceBreakdown: jsonb("price_breakdown").$type<BatchProposalPricing>().notNull(),
  totalAmountCents: integer("total_amount_cents").notNull(),
  currency: text("currency").notNull().default("AUD"),
  normalCommissionRateBps: integer("commission_rate_bps").notNull(),
  effectiveCommissionRateBps: integer("effective_commission_rate_bps").notNull(),
  commissionTier: text("commission_tier").$type<BatchBaseCommissionTier>().notNull(),
  commissionExempt: boolean("commission_exempt").notNull().default(false),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex("booking_batch_proposals_batch_version_uidx").on(table.batchId, table.version),
  index("booking_batch_proposals_expiry_idx").on(table.expiresAt),
  check("booking_batch_proposals_version_check", sql`${table.version} > 0`),
  check("booking_batch_proposals_proposer_role_check", sql`${table.proposerRole} IN ('parent', 'tutor')`),
  check("booking_batch_proposals_schedule_check", sql`
    CASE WHEN jsonb_typeof(${table.schedule}) = 'array'
      THEN jsonb_array_length(${table.schedule}) >= 2
      ELSE false
    END
  `),
  check("booking_batch_proposals_price_breakdown_check", sql`
    CASE
      WHEN jsonb_typeof(${table.schedule}) = 'array'
        AND jsonb_typeof(${table.priceBreakdown}) = 'object'
        AND jsonb_typeof(${table.priceBreakdown}->'lessons') = 'array'
      THEN jsonb_array_length(${table.priceBreakdown}->'lessons') >= 2
        AND jsonb_array_length(${table.priceBreakdown}->'lessons') = jsonb_array_length(${table.schedule})
        AND ${table.priceBreakdown}->>'totalCents' = ${table.totalAmountCents}::text
        AND ${table.priceBreakdown}->>'normalCommissionRateBps' = ${table.normalCommissionRateBps}::text
        AND ${table.priceBreakdown}->>'effectiveCommissionRateBps' = ${table.effectiveCommissionRateBps}::text
        AND ${table.priceBreakdown}->>'commissionTier' = ${table.commissionTier}
        AND ${table.priceBreakdown}->>'commissionExempt' = ${table.commissionExempt}::text
        AND CASE
          WHEN ${table.priceBreakdown}->>'ordinarySubtotalCents' ~ '^[0-9]+$'
            AND ${table.priceBreakdown}->>'parentSavingsCents' ~ '^[0-9]+$'
            AND ${table.priceBreakdown}->>'tutorEarningsCents' ~ '^[0-9]+$'
            AND ${table.priceBreakdown}->>'scholixCommissionCents' ~ '^[0-9]+$'
          THEN (${table.priceBreakdown}->>'ordinarySubtotalCents')::bigint
              = ${table.totalAmountCents}::bigint + (${table.priceBreakdown}->>'parentSavingsCents')::bigint
            AND ${table.totalAmountCents}::bigint
              = (${table.priceBreakdown}->>'tutorEarningsCents')::bigint + (${table.priceBreakdown}->>'scholixCommissionCents')::bigint
          ELSE false
        END
      ELSE false
    END
  `),
  check("booking_batch_proposals_total_check", sql`${table.totalAmountCents} >= 0`),
  check("booking_batch_proposals_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
  check("booking_batch_proposals_commission_check", sql`${table.normalCommissionRateBps} BETWEEN 0 AND 10000`),
  check("booking_batch_proposals_effective_commission_check", sql`${table.effectiveCommissionRateBps} BETWEEN 0 AND ${table.normalCommissionRateBps}`),
  check("booking_batch_proposals_commission_tier_check", sql`${table.commissionTier} IN ('first_student_free', 'standard', 'growth', 'established', 'expert')`),
  check("booking_batch_proposals_exempt_commission_check", sql`NOT ${table.commissionExempt} OR ${table.effectiveCommissionRateBps} = 0`),
  check("booking_batch_proposals_first_student_free_check", sql`${table.commissionTier} <> 'first_student_free' OR ${table.commissionExempt}`),
  check("booking_batch_proposals_bulk_commission_check", sql`
    (${table.commissionExempt} AND ${table.effectiveCommissionRateBps} = 0)
    OR
    (NOT ${table.commissionExempt} AND (
      (jsonb_array_length(${table.schedule}) < 4 AND ${table.effectiveCommissionRateBps} = ${table.normalCommissionRateBps})
      OR
      (jsonb_array_length(${table.schedule}) >= 4 AND ${table.effectiveCommissionRateBps} * 2 = ${table.normalCommissionRateBps})
    ))
  `),
]);

export const bookingBatchEventsTable = pgTable("booking_batch_events", {
  id: serial("id").primaryKey(),
  batchId: integer("batch_id").notNull().references(() => bookingBatchesTable.id, { onDelete: "restrict" }),
  proposalVersion: integer("proposal_version"),
  actorUserId: integer("actor_user_id"),
  actorRole: text("actor_role").notNull(),
  eventType: text("event_type").notNull(),
  reason: text("reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  foreignKey({
    name: "booking_batch_events_proposal_fk",
    columns: [table.batchId, table.proposalVersion],
    foreignColumns: [bookingBatchProposalsTable.batchId, bookingBatchProposalsTable.version],
  }).onDelete("restrict"),
  index("booking_batch_events_batch_created_idx").on(table.batchId, table.createdAt),
  index("booking_batch_events_actor_idx").on(table.actorUserId, table.createdAt),
  check("booking_batch_events_actor_role_check", sql`${table.actorRole} IN ('parent', 'tutor', 'admin', 'system')`),
  check("booking_batch_events_type_check", sql`${table.eventType} IN (
    'batch_created', 'proposal_submitted', 'proposal_accepted', 'proposal_declined',
    'proposal_superseded', 'withdrawn', 'expired', 'confirmed', 'cancelled',
    'lesson_cancelled', 'payment_authorized', 'payment_captured', 'payment_released',
    'payment_refunded', 'refund_recorded', 'adjustment_recorded'
  )`),
]);

export const batchPaymentsTable = pgTable("batch_payments", {
  id: serial("id").primaryKey(),
  batchId: integer("batch_id").notNull().references(() => bookingBatchesTable.id, { onDelete: "restrict" }),
  payerUserId: integer("payer_user_id").notNull(),
  provider: text("provider").notNull().default("beta"),
  providerReference: text("provider_reference"),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  status: text("status").notNull().default("authorization_pending"),
  amountCents: integer("amount_cents").notNull(),
  authorizedAmountCents: integer("authorized_amount_cents").notNull().default(0),
  capturedAmountCents: integer("captured_amount_cents").notNull().default(0),
  creditAppliedCents: integer("credit_applied_cents").notNull().default(0),
  processingFeeCents: integer("processing_fee_cents").notNull().default(0),
  stripePaymentIntentId: text("stripe_payment_intent_id"),
  stripeClientSecret: text("stripe_client_secret"),
  stripeChargeId: text("stripe_charge_id"),
  authorizationExpiresAt: timestamp("authorization_expires_at", { withTimezone: true }),
  lastErrorMessage: text("last_error_message"),
  currency: text("currency").notNull().default("AUD"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  foreignKey({
    name: "batch_payments_payer_parent_fk",
    columns: [table.batchId, table.payerUserId],
    foreignColumns: [bookingBatchesTable.id, bookingBatchesTable.parentUserId],
  }).onDelete("restrict"),
  check("batch_payments_status_check", sql`${table.status} IN ('authorization_pending', 'authorized', 'capture_pending', 'captured', 'cancelled', 'failed', 'expired', 'released', 'refunded')`),
  check("batch_payments_amounts_check", sql`${table.amountCents} >= 0 AND ${table.authorizedAmountCents} >= 0 AND ${table.capturedAmountCents} >= 0`),
  check("batch_payments_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
  index("batch_payments_status_idx").on(table.status, table.updatedAt),
  uniqueIndex("batch_payments_batch_id_uidx").on(table.batchId),
  uniqueIndex("batch_payments_id_batch_uidx").on(table.id, table.batchId),
  uniqueIndex("batch_payments_stripe_pi_uidx").on(table.stripePaymentIntentId).where(sql`${table.stripePaymentIntentId} IS NOT NULL`),
]);

export const batchPaymentEventsTable = pgTable("batch_payment_events", {
  id: serial("id").primaryKey(),
  paymentId: integer("payment_id").notNull().references(() => batchPaymentsTable.id, { onDelete: "restrict" }),
  eventType: text("event_type").notNull(),
  amountCents: integer("amount_cents").notNull(),
  currency: text("currency").notNull().default("AUD"),
  providerReference: text("provider_reference"),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("batch_payment_events_payment_created_idx").on(table.paymentId, table.createdAt),
  check("batch_payment_events_type_check", sql`${table.eventType} IN ('authorization_pending', 'authorized', 'capture_pending', 'captured', 'cancelled', 'failed', 'expired', 'released', 'refunded')`),
  check("batch_payment_events_amount_check", sql`${table.amountCents} >= 0`),
  check("batch_payment_events_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
]);
