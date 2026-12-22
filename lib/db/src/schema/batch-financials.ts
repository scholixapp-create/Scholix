import { sql } from "drizzle-orm";
import {
  check,
  boolean,
  date,
  foreignKey,
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type { BatchCommissionTier } from "./booking-batches";
import { batchPaymentsTable, bookingBatchProposalsTable, bookingBatchesTable } from "./booking-batches";
import { sessionsTable } from "./sessions";
import { tutorsTable } from "./tutors";
import { usersTable } from "./users";

export const sessionFinancialSnapshotsTable = pgTable("session_financial_snapshots", {
  id: serial("id").primaryKey(),
  sessionId: integer("session_id").notNull(),
  batchId: integer("batch_id").notNull(),
  batchPosition: integer("batch_position").notNull(),
  proposalVersion: integer("proposal_version").notNull(),
  currency: text("currency").notNull().default("AUD"),
  ordinaryPriceCents: integer("list_price_cents").notNull(),
  parentSavingsCents: integer("discount_cents").notNull().default(0),
  bulkPriceCents: integer("parent_payable_cents").notNull(),
  normalCommissionRateBps: integer("normal_commission_rate_bps").notNull(),
  effectiveCommissionRateBps: integer("commission_rate_bps").notNull(),
  commissionTier: text("commission_tier").$type<BatchCommissionTier>().notNull(),
  commissionExempt: boolean("commission_exempt").notNull().default(false),
  scholixCommissionCents: integer("scholix_commission_cents").notNull(),
  tutorEarningsCents: integer("tutor_earnings_cents").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  foreignKey({
    name: "session_financial_snapshots_session_batch_fk",
    columns: [table.sessionId, table.batchId, table.batchPosition],
    foreignColumns: [sessionsTable.id, sessionsTable.batchId, sessionsTable.batchPosition],
  }).onDelete("restrict"),
  foreignKey({
    name: "session_financial_snapshots_proposal_fk",
    columns: [table.batchId, table.proposalVersion],
    foreignColumns: [bookingBatchProposalsTable.batchId, bookingBatchProposalsTable.version],
  }).onDelete("restrict"),
  uniqueIndex("session_financial_snapshots_session_uidx").on(table.sessionId),
  index("session_financial_snapshots_batch_idx").on(table.batchId, table.batchPosition),
  check("session_financial_snapshots_position_check", sql`${table.batchPosition} > 0`),
  check("session_financial_snapshots_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
  check("session_financial_snapshots_amounts_check", sql`
    ${table.ordinaryPriceCents} >= 0
    AND ${table.parentSavingsCents} >= 0
    AND ${table.bulkPriceCents} >= 0
    AND ${table.scholixCommissionCents} >= 0
    AND ${table.tutorEarningsCents} >= 0
    AND ${table.ordinaryPriceCents} = ${table.parentSavingsCents} + ${table.bulkPriceCents}
    AND ${table.bulkPriceCents} = ${table.scholixCommissionCents} + ${table.tutorEarningsCents}
  `),
  check("session_financial_snapshots_normal_commission_check", sql`${table.normalCommissionRateBps} BETWEEN 0 AND 10000`),
  check("session_financial_snapshots_commission_check", sql`${table.effectiveCommissionRateBps} BETWEEN 0 AND ${table.normalCommissionRateBps}`),
  check("session_financial_snapshots_commission_tier_check", sql`${table.commissionTier} IN ('first_student_free', 'first_session_free', 'standard', 'growth', 'established', 'expert')`),
  check("session_financial_snapshots_exempt_commission_check", sql`NOT ${table.commissionExempt} OR ${table.effectiveCommissionRateBps} = 0`),
  check("session_financial_snapshots_free_tier_check", sql`${table.commissionTier} NOT IN ('first_student_free', 'first_session_free') OR ${table.commissionExempt}`),
]);

// Signed amounts make balances reconstructable by summing immutable ledger entries.
export const parentCreditLedgerTable = pgTable("parent_credit_ledger", {
  id: serial("id").primaryKey(),
  parentUserId: integer("parent_user_id").notNull().references(() => usersTable.id, { onDelete: "restrict" }),
  batchId: integer("batch_id").references(() => bookingBatchesTable.id, { onDelete: "restrict" }),
  sessionId: integer("session_id").references(() => sessionsTable.id, { onDelete: "restrict" }),
  paymentId: integer("payment_id").references(() => batchPaymentsTable.id, { onDelete: "restrict" }),
  entryType: text("entry_type").notNull(),
  amountCents: integer("amount_cents").notNull(),
  currency: text("currency").notNull().default("AUD"),
  reason: text("reason"),
  actorUserId: integer("actor_user_id"),
  expiresAt: timestamp("expires_at", { withTimezone: true }),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("parent_credit_ledger_parent_created_idx").on(table.parentUserId, table.createdAt),
  index("parent_credit_ledger_batch_idx").on(table.batchId, table.createdAt),
  check("parent_credit_ledger_type_check", sql`${table.entryType} IN ('issued', 'reserved', 'reservation_released', 'redeemed', 'restored', 'admin_adjustment')`),
  check("parent_credit_ledger_amount_check", sql`${table.amountCents} <> 0`),
  check("parent_credit_ledger_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
  check("parent_credit_ledger_direction_check", sql`
    (${table.entryType} IN ('issued', 'reservation_released', 'restored') AND ${table.amountCents} > 0)
    OR (${table.entryType} IN ('reserved', 'redeemed') AND ${table.amountCents} < 0)
    OR ${table.entryType} = 'admin_adjustment'
  `),
]);

export const tutorEarningsLedgerTable = pgTable("tutor_earnings_ledger", {
  id: serial("id").primaryKey(),
  tutorId: integer("tutor_id").notNull().references(() => tutorsTable.id, { onDelete: "restrict" }),
  batchId: integer("batch_id").references(() => bookingBatchesTable.id, { onDelete: "restrict" }),
  sessionId: integer("session_id").references(() => sessionsTable.id, { onDelete: "restrict" }),
  entryType: text("entry_type").notNull(),
  amountCents: integer("amount_cents").notNull(),
  currency: text("currency").notNull().default("AUD"),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex("tutor_earnings_ledger_id_tutor_uidx").on(table.id, table.tutorId),
  index("tutor_earnings_ledger_tutor_created_idx").on(table.tutorId, table.createdAt),
  index("tutor_earnings_ledger_batch_idx").on(table.batchId, table.createdAt),
  check("tutor_earnings_ledger_type_check", sql`${table.entryType} IN ('lesson_earned', 'late_cancel_earned', 'no_show_earned', 'transfer_debit', 'transfer_reversal', 'admin_adjustment')`),
  check("tutor_earnings_ledger_amount_check", sql`${table.amountCents} <> 0`),
  check("tutor_earnings_ledger_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
  check("tutor_earnings_ledger_direction_check", sql`
    (${table.entryType} IN ('lesson_earned', 'late_cancel_earned', 'no_show_earned', 'transfer_reversal') AND ${table.amountCents} > 0)
    OR (${table.entryType} = 'transfer_debit' AND ${table.amountCents} < 0)
    OR ${table.entryType} = 'admin_adjustment'
  `),
]);

export const batchRefundsTable = pgTable("batch_refunds", {
  id: serial("id").primaryKey(),
  batchId: integer("batch_id").notNull(),
  paymentId: integer("payment_id").notNull(),
  sessionId: integer("session_id"),
  batchPosition: integer("batch_position"),
  amountCents: integer("amount_cents").notNull(),
  currency: text("currency").notNull().default("AUD"),
  status: text("status").notNull().default("pending"),
  reason: text("reason").notNull(),
  providerReference: text("provider_reference"),
  stripeRefundId: text("stripe_refund_id"),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  actorUserId: integer("actor_user_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  foreignKey({
    name: "batch_refunds_payment_batch_fk",
    columns: [table.paymentId, table.batchId],
    foreignColumns: [batchPaymentsTable.id, batchPaymentsTable.batchId],
  }).onDelete("restrict"),
  foreignKey({
    name: "batch_refunds_session_batch_fk",
    columns: [table.sessionId, table.batchId, table.batchPosition],
    foreignColumns: [sessionsTable.id, sessionsTable.batchId, sessionsTable.batchPosition],
  }).onDelete("restrict"),
  index("batch_refunds_batch_status_idx").on(table.batchId, table.status),
  uniqueIndex("batch_refunds_stripe_refund_id_uidx").on(table.stripeRefundId).where(sql`${table.stripeRefundId} IS NOT NULL`),
  check("batch_refunds_session_position_check", sql`(${table.sessionId} IS NULL) = (${table.batchPosition} IS NULL)`),
  check("batch_refunds_position_check", sql`${table.batchPosition} IS NULL OR ${table.batchPosition} > 0`),
  check("batch_refunds_amount_check", sql`${table.amountCents} > 0`),
  check("batch_refunds_status_check", sql`${table.status} IN ('pending', 'succeeded', 'failed')`),
  check("batch_refunds_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
]);

export const batchFinancialAdjustmentsTable = pgTable("batch_financial_adjustments", {
  id: serial("id").primaryKey(),
  batchId: integer("batch_id").notNull().references(() => bookingBatchesTable.id, { onDelete: "restrict" }),
  sessionId: integer("session_id"),
  batchPosition: integer("batch_position"),
  paymentId: integer("payment_id"),
  adjustmentType: text("adjustment_type").notNull(),
  amountCents: integer("amount_cents").notNull(),
  currency: text("currency").notNull().default("AUD"),
  reason: text("reason").notNull(),
  actorUserId: integer("actor_user_id"),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  foreignKey({
    name: "batch_financial_adjustments_session_batch_fk",
    columns: [table.sessionId, table.batchId, table.batchPosition],
    foreignColumns: [sessionsTable.id, sessionsTable.batchId, sessionsTable.batchPosition],
  }).onDelete("restrict"),
  foreignKey({
    name: "batch_financial_adjustments_payment_batch_fk",
    columns: [table.paymentId, table.batchId],
    foreignColumns: [batchPaymentsTable.id, batchPaymentsTable.batchId],
  }).onDelete("restrict"),
  index("batch_financial_adjustments_batch_idx").on(table.batchId, table.createdAt),
  index("batch_financial_adjustments_session_idx").on(table.sessionId, table.createdAt),
  check("batch_financial_adjustments_session_position_check", sql`(${table.sessionId} IS NULL) = (${table.batchPosition} IS NULL)`),
  check("batch_financial_adjustments_position_check", sql`${table.batchPosition} IS NULL OR ${table.batchPosition} > 0`),
  check("batch_financial_adjustments_type_check", sql`${table.adjustmentType} IN ('refund', 'parent_credit', 'tutor_earning', 'commission', 'processing_cost', 'admin_adjustment')`),
  check("batch_financial_adjustments_amount_check", sql`${table.amountCents} <> 0`),
  check("batch_financial_adjustments_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
]);

export const fortnightlyPayoutBatchesTable = pgTable("fortnightly_payout_batches", {
  id: serial("id").primaryKey(),
  periodStart: date("period_start").notNull(),
  periodEnd: date("period_end").notNull(),
  status: text("status").notNull().default("prepared"),
  totalAmountCents: integer("total_amount_cents").notNull().default(0),
  tutorCount: integer("tutor_count").notNull().default(0),
  currency: text("currency").notNull().default("AUD"),
  preparedByUserId: integer("prepared_by_user_id"),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex("fortnightly_payout_batches_period_uidx").on(table.periodStart, table.periodEnd),
  check("fortnightly_payout_batches_period_check", sql`${table.periodEnd} >= ${table.periodStart}`),
  check("fortnightly_payout_batches_status_check", sql`${table.status} IN ('prepared', 'transfers_simulated', 'completed')`),
  check("fortnightly_payout_batches_amount_check", sql`${table.totalAmountCents} >= 0`),
  check("fortnightly_payout_batches_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
]);

export const tutorPayoutTransfersTable = pgTable("tutor_payout_transfers", {
  id: serial("id").primaryKey(),
  payoutBatchId: integer("payout_batch_id").references(() => fortnightlyPayoutBatchesTable.id, { onDelete: "restrict" }),
  tutorId: integer("tutor_id").notNull().references(() => tutorsTable.id, { onDelete: "restrict" }),
  periodStart: date("period_start").notNull(),
  periodEnd: date("period_end").notNull(),
  amountCents: integer("amount_cents").notNull(),
  currency: text("currency").notNull().default("AUD"),
  status: text("status").notNull().default("pending"),
  bankPayoutStatus: text("bank_payout_status").notNull().default("not_paid"),
  bankPaidAt: timestamp("bank_paid_at", { withTimezone: true }),
  providerReference: text("provider_reference"),
  stripeTransferId: text("stripe_transfer_id"),
  stripeReversalId: text("stripe_reversal_id"),
  stripePayoutId: text("stripe_payout_id"),
  failureReason: text("failure_reason"),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex("tutor_payout_transfers_id_tutor_uidx").on(table.id, table.tutorId),
  uniqueIndex("tutor_payout_transfers_period_uidx").on(table.tutorId, table.periodStart, table.periodEnd),
  index("tutor_payout_transfers_tutor_status_idx").on(table.tutorId, table.status),
  uniqueIndex("tutor_payout_transfers_stripe_transfer_id_uidx").on(table.stripeTransferId).where(sql`${table.stripeTransferId} IS NOT NULL`),
  check("tutor_payout_transfers_period_check", sql`${table.periodEnd} >= ${table.periodStart}`),
  check("tutor_payout_transfers_amount_check", sql`${table.amountCents} > 0`),
  check("tutor_payout_transfers_status_check", sql`${table.status} IN ('pending', 'initiated', 'succeeded', 'failed', 'reversed')`),
  check("tutor_payout_transfers_bank_status_check", sql`${table.bankPayoutStatus} IN ('not_paid', 'pending', 'paid', 'failed')`),
  check("tutor_payout_transfers_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
]);

export const tutorPayoutTransferItemsTable = pgTable("tutor_payout_transfer_items", {
  id: serial("id").primaryKey(),
  transferId: integer("transfer_id").notNull(),
  tutorId: integer("tutor_id").notNull(),
  earningsLedgerId: integer("earnings_ledger_id").notNull(),
  amountCents: integer("amount_cents").notNull(),
  currency: text("currency").notNull().default("AUD"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  foreignKey({
    name: "tutor_payout_transfer_items_transfer_tutor_fk",
    columns: [table.transferId, table.tutorId],
    foreignColumns: [tutorPayoutTransfersTable.id, tutorPayoutTransfersTable.tutorId],
  }).onDelete("restrict"),
  foreignKey({
    name: "tutor_payout_transfer_items_earning_tutor_fk",
    columns: [table.earningsLedgerId, table.tutorId],
    foreignColumns: [tutorEarningsLedgerTable.id, tutorEarningsLedgerTable.tutorId],
  }).onDelete("restrict"),
  uniqueIndex("tutor_payout_transfer_items_earning_uidx").on(table.earningsLedgerId),
  check("tutor_payout_transfer_items_amount_check", sql`${table.amountCents} > 0`),
  check("tutor_payout_transfer_items_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
]);

export const tutorPayoutTransferEventsTable = pgTable("tutor_payout_transfer_events", {
  id: serial("id").primaryKey(),
  transferId: integer("transfer_id").notNull().references(() => tutorPayoutTransfersTable.id, { onDelete: "restrict" }),
  eventType: text("event_type").notNull(),
  providerReference: text("provider_reference"),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("tutor_payout_transfer_events_transfer_idx").on(table.transferId, table.createdAt),
  check("tutor_payout_transfer_events_type_check", sql`${table.eventType} IN ('initiated', 'succeeded', 'failed', 'reversed')`),
]);

export const sessionRescheduleRequestsTable = pgTable("session_reschedule_requests", {
  id: serial("id").primaryKey(),
  sessionId: integer("session_id").notNull().references(() => sessionsTable.id, { onDelete: "restrict" }),
  batchId: integer("batch_id").notNull().references(() => bookingBatchesTable.id, { onDelete: "restrict" }),
  proposerUserId: integer("proposer_user_id").notNull(),
  proposerRole: text("proposer_role").notNull(),
  previousScheduledAt: timestamp("previous_scheduled_at", { withTimezone: true }).notNull(),
  proposedScheduledAt: timestamp("proposed_scheduled_at", { withTimezone: true }).notNull(),
  durationMinutes: integer("duration_minutes").notNull(),
  status: text("status").notNull().default("pending"),
  reason: text("reason"),
  respondedByUserId: integer("responded_by_user_id"),
  respondedAt: timestamp("responded_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("session_reschedule_requests_session_idx").on(table.sessionId, table.createdAt),
  index("session_reschedule_requests_batch_idx").on(table.batchId, table.createdAt),
  uniqueIndex("session_reschedule_requests_pending_uidx").on(table.sessionId).where(sql`${table.status} = 'pending'`),
  check("session_reschedule_requests_proposer_role_check", sql`${table.proposerRole} IN ('parent', 'tutor')`),
  check("session_reschedule_requests_status_check", sql`${table.status} IN ('pending', 'accepted', 'declined', 'cancelled')`),
  check("session_reschedule_requests_duration_check", sql`${table.durationMinutes} >= 15 AND ${table.durationMinutes} <= 480`),
]);

export const sessionNoShowDisputesTable = pgTable("session_no_show_disputes", {
  id: serial("id").primaryKey(),
  sessionId: integer("session_id").notNull().references(() => sessionsTable.id, { onDelete: "restrict" }),
  batchId: integer("batch_id").notNull().references(() => bookingBatchesTable.id, { onDelete: "restrict" }),
  parentUserId: integer("parent_user_id").notNull().references(() => usersTable.id, { onDelete: "restrict" }),
  status: text("status").notNull().default("open"),
  parentReason: text("parent_reason").notNull(),
  adminResolutionNotes: text("admin_resolution_notes"),
  resolvedByUserId: integer("resolved_by_user_id"),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("session_no_show_disputes_batch_idx").on(table.batchId, table.createdAt),
  uniqueIndex("session_no_show_disputes_open_session_uidx").on(table.sessionId).where(sql`${table.status} = 'open'`),
  check("session_no_show_disputes_status_check", sql`${table.status} IN ('open', 'upheld_no_show', 'overturned_credit', 'overturned_refund')`),
]);

export const tutorReceivablesTable = pgTable("tutor_receivables", {
  id: serial("id").primaryKey(),
  tutorId: integer("tutor_id").notNull().references(() => tutorsTable.id, { onDelete: "restrict" }),
  transferId: integer("transfer_id").references(() => tutorPayoutTransfersTable.id, { onDelete: "restrict" }),
  batchId: integer("batch_id").references(() => bookingBatchesTable.id, { onDelete: "restrict" }),
  sessionId: integer("session_id").references(() => sessionsTable.id, { onDelete: "restrict" }),
  originalAmountCents: integer("original_amount_cents").notNull(),
  remainingAmountCents: integer("remaining_amount_cents").notNull(),
  currency: text("currency").notNull().default("AUD"),
  status: text("status").notNull().default("open"),
  reason: text("reason").notNull(),
  actorUserId: integer("actor_user_id"),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("tutor_receivables_tutor_status_idx").on(table.tutorId, table.status, table.createdAt),
  check("tutor_receivables_original_check", sql`${table.originalAmountCents} > 0`),
  check("tutor_receivables_remaining_check", sql`${table.remainingAmountCents} >= 0 AND ${table.remainingAmountCents} <= ${table.originalAmountCents}`),
  check("tutor_receivables_status_check", sql`${table.status} IN ('open', 'partially_offset', 'settled')`),
  check("tutor_receivables_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
]);

export const batchChargebacksTable = pgTable("batch_chargebacks", {
  id: serial("id").primaryKey(),
  batchId: integer("batch_id").notNull().references(() => bookingBatchesTable.id, { onDelete: "restrict" }),
  paymentId: integer("payment_id").notNull().references(() => batchPaymentsTable.id, { onDelete: "restrict" }),
  sessionId: integer("session_id").references(() => sessionsTable.id, { onDelete: "restrict" }),
  amountCents: integer("amount_cents").notNull(),
  feeCents: integer("fee_cents").notNull().default(0),
  currency: text("currency").notNull().default("AUD"),
  status: text("status").notNull().default("open"),
  reason: text("reason").notNull(),
  providerReference: text("provider_reference"),
  stripeDisputeId: text("stripe_dispute_id"),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  actorUserId: integer("actor_user_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("batch_chargebacks_batch_idx").on(table.batchId, table.createdAt),
  uniqueIndex("batch_chargebacks_stripe_dispute_id_uidx").on(table.stripeDisputeId).where(sql`${table.stripeDisputeId} IS NOT NULL`),
  check("batch_chargebacks_amount_check", sql`${table.amountCents} > 0`),
  check("batch_chargebacks_fee_check", sql`${table.feeCents} >= 0`),
  check("batch_chargebacks_status_check", sql`${table.status} IN ('open', 'won', 'lost')`),
  check("batch_chargebacks_currency_check", sql`${table.currency} ~ '^[A-Z]{3}$'`),
]);

export const stripeWebhookEventsTable = pgTable("stripe_webhook_events", {
  id: serial("id").primaryKey(),
  stripeEventId: text("stripe_event_id").notNull().unique(),
  eventType: text("event_type").notNull(),
  eventFormat: text("event_format").notNull(),
  livemode: boolean("livemode").notNull().default(false),
  status: text("status").notNull().default("received"),
  relatedObjectId: text("related_object_id"),
  errorMessage: text("error_message"),
  processedAt: timestamp("processed_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  index("stripe_webhook_events_type_created_idx").on(table.eventType, table.createdAt),
  check("stripe_webhook_events_format_check", sql`${table.eventFormat} IN ('snapshot', 'thin')`),
  check("stripe_webhook_events_status_check", sql`${table.status} IN ('received', 'processed', 'ignored', 'failed')`),
]);
