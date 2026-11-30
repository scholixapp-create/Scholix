-- Additive foundation for negotiated multi-lesson batches.
-- Existing single-session, payment, and invoice rows are left unchanged.
-- All monetary values added here are integer cents; no live payment behavior is enabled.
BEGIN;

CREATE TABLE IF NOT EXISTS "booking_batches" (
  "id" serial PRIMARY KEY,
  "parent_user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT,
  "student_id" integer NOT NULL REFERENCES "students"("id") ON DELETE RESTRICT,
  "tutor_id" integer NOT NULL REFERENCES "tutors"("id") ON DELETE RESTRICT,
  "created_by_user_id" integer NOT NULL,
  "created_by_role" text NOT NULL,
  "status" text NOT NULL DEFAULT 'negotiating',
  "active_proposal_version" integer,
  "currency" text NOT NULL DEFAULT 'AUD',
  "expires_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "booking_batches_creator_role_check" CHECK ("created_by_role" IN ('parent', 'tutor')),
  CONSTRAINT "booking_batches_status_check" CHECK ("status" IN ('negotiating', 'confirmed', 'declined', 'withdrawn', 'expired', 'cancelled')),
  CONSTRAINT "booking_batches_active_proposal_version_check" CHECK ("active_proposal_version" IS NULL OR "active_proposal_version" > 0),
  CONSTRAINT "booking_batches_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
  CONSTRAINT "booking_batches_id_parent_uidx" UNIQUE ("id", "parent_user_id")
);

CREATE TABLE IF NOT EXISTS "booking_batch_proposals" (
  "id" serial PRIMARY KEY,
  "batch_id" integer NOT NULL REFERENCES "booking_batches"("id") ON DELETE RESTRICT,
  "version" integer NOT NULL,
  "proposer_user_id" integer NOT NULL,
  "proposer_role" text NOT NULL,
  "schedule" jsonb NOT NULL,
  "price_breakdown" jsonb NOT NULL,
  "total_amount_cents" integer NOT NULL,
  "currency" text NOT NULL DEFAULT 'AUD',
  "commission_rate_bps" integer NOT NULL,
  "commission_exempt" boolean NOT NULL DEFAULT false,
  "expires_at" timestamptz NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "booking_batch_proposals_batch_version_uidx" UNIQUE ("batch_id", "version"),
  CONSTRAINT "booking_batch_proposals_version_check" CHECK ("version" > 0),
  CONSTRAINT "booking_batch_proposals_proposer_role_check" CHECK ("proposer_role" IN ('parent', 'tutor')),
  CONSTRAINT "booking_batch_proposals_schedule_check" CHECK (CASE
    WHEN jsonb_typeof("schedule") = 'array' THEN jsonb_array_length("schedule") >= 2
    ELSE false
  END),
  CONSTRAINT "booking_batch_proposals_price_breakdown_check" CHECK (CASE
    WHEN jsonb_typeof("price_breakdown") = 'object'
      AND jsonb_typeof("price_breakdown"->'lessons') = 'array'
    THEN jsonb_array_length("price_breakdown"->'lessons') >= 2
      AND "price_breakdown"->>'totalCents' = "total_amount_cents"::text
    ELSE false
  END),
  CONSTRAINT "booking_batch_proposals_total_check" CHECK ("total_amount_cents" >= 0),
  CONSTRAINT "booking_batch_proposals_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
  CONSTRAINT "booking_batch_proposals_commission_check" CHECK ("commission_rate_bps" BETWEEN 0 AND 10000),
  CONSTRAINT "booking_batch_proposals_exempt_commission_check" CHECK (NOT "commission_exempt" OR "commission_rate_bps" = 0)
);

CREATE TABLE IF NOT EXISTS "booking_batch_events" (
  "id" serial PRIMARY KEY,
  "batch_id" integer NOT NULL REFERENCES "booking_batches"("id") ON DELETE RESTRICT,
  "proposal_version" integer,
  "actor_user_id" integer,
  "actor_role" text NOT NULL,
  "event_type" text NOT NULL,
  "reason" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "booking_batch_events_proposal_fk"
    FOREIGN KEY ("batch_id", "proposal_version")
    REFERENCES "booking_batch_proposals"("batch_id", "version") ON DELETE RESTRICT,
  CONSTRAINT "booking_batch_events_actor_role_check" CHECK ("actor_role" IN ('parent', 'tutor', 'admin', 'system')),
  CONSTRAINT "booking_batch_events_type_check" CHECK ("event_type" IN (
    'batch_created', 'proposal_submitted', 'proposal_accepted', 'proposal_declined',
    'proposal_superseded', 'withdrawn', 'expired', 'confirmed', 'cancelled',
    'lesson_cancelled', 'payment_authorized', 'payment_captured', 'payment_released',
    'payment_refunded', 'refund_recorded', 'adjustment_recorded'
  ))
);

CREATE TABLE IF NOT EXISTS "batch_payments" (
  "id" serial PRIMARY KEY,
  "batch_id" integer NOT NULL UNIQUE REFERENCES "booking_batches"("id") ON DELETE RESTRICT,
  "payer_user_id" integer NOT NULL,
  "provider" text NOT NULL DEFAULT 'beta',
  "provider_reference" text,
  "idempotency_key" text NOT NULL UNIQUE,
  "status" text NOT NULL DEFAULT 'authorization_pending',
  "amount_cents" integer NOT NULL,
  "authorized_amount_cents" integer NOT NULL DEFAULT 0,
  "captured_amount_cents" integer NOT NULL DEFAULT 0,
  "currency" text NOT NULL DEFAULT 'AUD',
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "batch_payments_batch_id_uidx" UNIQUE ("batch_id"),
  CONSTRAINT "batch_payments_payer_parent_fk"
    FOREIGN KEY ("batch_id", "payer_user_id")
    REFERENCES "booking_batches"("id", "parent_user_id") ON DELETE RESTRICT,
  CONSTRAINT "batch_payments_status_check" CHECK ("status" IN (
    'authorization_pending', 'authorized', 'capture_pending', 'captured',
    'cancelled', 'failed', 'expired', 'released', 'refunded'
  )),
  CONSTRAINT "batch_payments_amounts_check" CHECK (
    "amount_cents" >= 0 AND "authorized_amount_cents" >= 0 AND "captured_amount_cents" >= 0
  ),
  CONSTRAINT "batch_payments_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
  CONSTRAINT "batch_payments_id_batch_uidx" UNIQUE ("id", "batch_id")
);

CREATE TABLE IF NOT EXISTS "batch_payment_events" (
  "id" serial PRIMARY KEY,
  "payment_id" integer NOT NULL REFERENCES "batch_payments"("id") ON DELETE RESTRICT,
  "event_type" text NOT NULL,
  "amount_cents" integer NOT NULL,
  "currency" text NOT NULL DEFAULT 'AUD',
  "provider_reference" text,
  "idempotency_key" text NOT NULL UNIQUE,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "batch_payment_events_type_check" CHECK ("event_type" IN (
    'authorization_pending', 'authorized', 'capture_pending', 'captured',
    'cancelled', 'failed', 'expired', 'released', 'refunded'
  )),
  CONSTRAINT "batch_payment_events_amount_check" CHECK ("amount_cents" >= 0),
  CONSTRAINT "batch_payment_events_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$')
);

ALTER TABLE "sessions"
  ADD COLUMN IF NOT EXISTS "batch_id" integer REFERENCES "booking_batches"("id") ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS "batch_position" integer;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sessions_batch_fields_check' AND conrelid = 'sessions'::regclass) THEN
    ALTER TABLE "sessions" ADD CONSTRAINT "sessions_batch_fields_check"
      CHECK (("batch_id" IS NULL) = ("batch_position" IS NULL));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'sessions_batch_position_check' AND conrelid = 'sessions'::regclass) THEN
    ALTER TABLE "sessions" ADD CONSTRAINT "sessions_batch_position_check"
      CHECK ("batch_position" IS NULL OR "batch_position" > 0);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "booking_batches_parent_status_idx" ON "booking_batches" ("parent_user_id", "status");
CREATE INDEX IF NOT EXISTS "booking_batches_tutor_status_idx" ON "booking_batches" ("tutor_id", "status");
CREATE INDEX IF NOT EXISTS "booking_batches_student_status_idx" ON "booking_batches" ("student_id", "status");
CREATE INDEX IF NOT EXISTS "booking_batches_expiry_idx" ON "booking_batches" ("expires_at");
CREATE INDEX IF NOT EXISTS "booking_batch_proposals_expiry_idx" ON "booking_batch_proposals" ("expires_at");
CREATE INDEX IF NOT EXISTS "booking_batch_events_batch_created_idx" ON "booking_batch_events" ("batch_id", "created_at");
CREATE INDEX IF NOT EXISTS "booking_batch_events_actor_idx" ON "booking_batch_events" ("actor_user_id", "created_at");
CREATE INDEX IF NOT EXISTS "batch_payments_status_idx" ON "batch_payments" ("status", "updated_at");
CREATE INDEX IF NOT EXISTS "batch_payment_events_payment_created_idx" ON "batch_payment_events" ("payment_id", "created_at");
CREATE INDEX IF NOT EXISTS "sessions_batch_id_idx" ON "sessions" ("batch_id");
CREATE UNIQUE INDEX IF NOT EXISTS "sessions_batch_position_uidx"
  ON "sessions" ("batch_id", "batch_position") WHERE "batch_id" IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS "sessions_batch_identity_uidx"
  ON "sessions" ("id", "batch_id", "batch_position");

CREATE TABLE IF NOT EXISTS "session_financial_snapshots" (
  "id" serial PRIMARY KEY,
  "session_id" integer NOT NULL,
  "batch_id" integer NOT NULL,
  "batch_position" integer NOT NULL,
  "proposal_version" integer NOT NULL,
  "currency" text NOT NULL DEFAULT 'AUD',
  "list_price_cents" integer NOT NULL,
  "discount_cents" integer NOT NULL DEFAULT 0,
  "parent_payable_cents" integer NOT NULL,
  "commission_rate_bps" integer NOT NULL,
  "commission_exempt" boolean NOT NULL DEFAULT false,
  "scholix_commission_cents" integer NOT NULL,
  "tutor_earnings_cents" integer NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "session_financial_snapshots_session_batch_fk"
    FOREIGN KEY ("session_id", "batch_id", "batch_position")
    REFERENCES "sessions"("id", "batch_id", "batch_position") ON DELETE RESTRICT,
  CONSTRAINT "session_financial_snapshots_proposal_fk"
    FOREIGN KEY ("batch_id", "proposal_version")
    REFERENCES "booking_batch_proposals"("batch_id", "version") ON DELETE RESTRICT,
  CONSTRAINT "session_financial_snapshots_session_uidx" UNIQUE ("session_id"),
  CONSTRAINT "session_financial_snapshots_position_check" CHECK ("batch_position" > 0),
  CONSTRAINT "session_financial_snapshots_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
  CONSTRAINT "session_financial_snapshots_amounts_check" CHECK (
    "list_price_cents" >= 0
    AND "discount_cents" >= 0
    AND "parent_payable_cents" >= 0
    AND "scholix_commission_cents" >= 0
    AND "tutor_earnings_cents" >= 0
    AND "list_price_cents" = "discount_cents" + "parent_payable_cents"
    AND "parent_payable_cents" = "scholix_commission_cents" + "tutor_earnings_cents"
  ),
  CONSTRAINT "session_financial_snapshots_commission_check" CHECK ("commission_rate_bps" BETWEEN 0 AND 10000),
  CONSTRAINT "session_financial_snapshots_exempt_commission_check" CHECK (NOT "commission_exempt" OR "commission_rate_bps" = 0)
);

CREATE TABLE IF NOT EXISTS "parent_credit_ledger" (
  "id" serial PRIMARY KEY,
  "parent_user_id" integer NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT,
  "batch_id" integer REFERENCES "booking_batches"("id") ON DELETE RESTRICT,
  "session_id" integer REFERENCES "sessions"("id") ON DELETE RESTRICT,
  "entry_type" text NOT NULL,
  "amount_cents" integer NOT NULL,
  "currency" text NOT NULL DEFAULT 'AUD',
  "idempotency_key" text NOT NULL UNIQUE,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "parent_credit_ledger_type_check" CHECK ("entry_type" IN (
    'issued', 'reserved', 'reservation_released', 'redeemed', 'restored', 'admin_adjustment'
  )),
  CONSTRAINT "parent_credit_ledger_amount_check" CHECK ("amount_cents" <> 0),
  CONSTRAINT "parent_credit_ledger_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
  CONSTRAINT "parent_credit_ledger_direction_check" CHECK (
    ("entry_type" IN ('issued', 'reservation_released', 'restored') AND "amount_cents" > 0)
    OR ("entry_type" IN ('reserved', 'redeemed') AND "amount_cents" < 0)
    OR "entry_type" = 'admin_adjustment'
  )
);

CREATE TABLE IF NOT EXISTS "tutor_earnings_ledger" (
  "id" serial PRIMARY KEY,
  "tutor_id" integer NOT NULL REFERENCES "tutors"("id") ON DELETE RESTRICT,
  "batch_id" integer REFERENCES "booking_batches"("id") ON DELETE RESTRICT,
  "session_id" integer REFERENCES "sessions"("id") ON DELETE RESTRICT,
  "entry_type" text NOT NULL,
  "amount_cents" integer NOT NULL,
  "currency" text NOT NULL DEFAULT 'AUD',
  "idempotency_key" text NOT NULL UNIQUE,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "tutor_earnings_ledger_id_tutor_uidx" UNIQUE ("id", "tutor_id"),
  CONSTRAINT "tutor_earnings_ledger_type_check" CHECK ("entry_type" IN (
    'lesson_earned', 'late_cancel_earned', 'no_show_earned', 'transfer_debit', 'transfer_reversal', 'admin_adjustment'
  )),
  CONSTRAINT "tutor_earnings_ledger_amount_check" CHECK ("amount_cents" <> 0),
  CONSTRAINT "tutor_earnings_ledger_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
  CONSTRAINT "tutor_earnings_ledger_direction_check" CHECK (
    ("entry_type" IN ('lesson_earned', 'late_cancel_earned', 'no_show_earned', 'transfer_reversal') AND "amount_cents" > 0)
    OR ("entry_type" = 'transfer_debit' AND "amount_cents" < 0)
    OR "entry_type" = 'admin_adjustment'
  )
);

CREATE TABLE IF NOT EXISTS "batch_refunds" (
  "id" serial PRIMARY KEY,
  "batch_id" integer NOT NULL,
  "payment_id" integer NOT NULL,
  "session_id" integer,
  "batch_position" integer,
  "amount_cents" integer NOT NULL,
  "currency" text NOT NULL DEFAULT 'AUD',
  "status" text NOT NULL DEFAULT 'pending',
  "reason" text NOT NULL,
  "provider_reference" text,
  "idempotency_key" text NOT NULL UNIQUE,
  "actor_user_id" integer,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "batch_refunds_payment_batch_fk"
    FOREIGN KEY ("payment_id", "batch_id")
    REFERENCES "batch_payments"("id", "batch_id") ON DELETE RESTRICT,
  CONSTRAINT "batch_refunds_session_batch_fk"
    FOREIGN KEY ("session_id", "batch_id", "batch_position")
    REFERENCES "sessions"("id", "batch_id", "batch_position") ON DELETE RESTRICT,
  CONSTRAINT "batch_refunds_session_position_check" CHECK (("session_id" IS NULL) = ("batch_position" IS NULL)),
  CONSTRAINT "batch_refunds_position_check" CHECK ("batch_position" IS NULL OR "batch_position" > 0),
  CONSTRAINT "batch_refunds_amount_check" CHECK ("amount_cents" > 0),
  CONSTRAINT "batch_refunds_status_check" CHECK ("status" IN ('pending', 'succeeded', 'failed')),
  CONSTRAINT "batch_refunds_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$')
);

CREATE TABLE IF NOT EXISTS "batch_financial_adjustments" (
  "id" serial PRIMARY KEY,
  "batch_id" integer NOT NULL REFERENCES "booking_batches"("id") ON DELETE RESTRICT,
  "session_id" integer,
  "batch_position" integer,
  "payment_id" integer,
  "adjustment_type" text NOT NULL,
  "amount_cents" integer NOT NULL,
  "currency" text NOT NULL DEFAULT 'AUD',
  "reason" text NOT NULL,
  "actor_user_id" integer,
  "idempotency_key" text NOT NULL UNIQUE,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "batch_financial_adjustments_session_batch_fk"
    FOREIGN KEY ("session_id", "batch_id", "batch_position")
    REFERENCES "sessions"("id", "batch_id", "batch_position") ON DELETE RESTRICT,
  CONSTRAINT "batch_financial_adjustments_payment_batch_fk"
    FOREIGN KEY ("payment_id", "batch_id")
    REFERENCES "batch_payments"("id", "batch_id") ON DELETE RESTRICT,
  CONSTRAINT "batch_financial_adjustments_session_position_check" CHECK (("session_id" IS NULL) = ("batch_position" IS NULL)),
  CONSTRAINT "batch_financial_adjustments_position_check" CHECK ("batch_position" IS NULL OR "batch_position" > 0),
  CONSTRAINT "batch_financial_adjustments_type_check" CHECK ("adjustment_type" IN (
    'refund', 'parent_credit', 'tutor_earning', 'commission', 'processing_cost', 'admin_adjustment'
  )),
  CONSTRAINT "batch_financial_adjustments_amount_check" CHECK ("amount_cents" <> 0),
  CONSTRAINT "batch_financial_adjustments_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$')
);

CREATE TABLE IF NOT EXISTS "tutor_payout_transfers" (
  "id" serial PRIMARY KEY,
  "tutor_id" integer NOT NULL REFERENCES "tutors"("id") ON DELETE RESTRICT,
  "period_start" date NOT NULL,
  "period_end" date NOT NULL,
  "amount_cents" integer NOT NULL,
  "currency" text NOT NULL DEFAULT 'AUD',
  "status" text NOT NULL DEFAULT 'pending',
  "provider_reference" text,
  "idempotency_key" text NOT NULL UNIQUE,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "tutor_payout_transfers_id_tutor_uidx" UNIQUE ("id", "tutor_id"),
  CONSTRAINT "tutor_payout_transfers_period_uidx" UNIQUE ("tutor_id", "period_start", "period_end"),
  CONSTRAINT "tutor_payout_transfers_period_check" CHECK ("period_end" >= "period_start"),
  CONSTRAINT "tutor_payout_transfers_amount_check" CHECK ("amount_cents" > 0),
  CONSTRAINT "tutor_payout_transfers_status_check" CHECK ("status" IN ('pending', 'initiated', 'succeeded', 'failed', 'reversed')),
  CONSTRAINT "tutor_payout_transfers_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$')
);

CREATE TABLE IF NOT EXISTS "tutor_payout_transfer_items" (
  "id" serial PRIMARY KEY,
  "transfer_id" integer NOT NULL,
  "tutor_id" integer NOT NULL,
  "earnings_ledger_id" integer NOT NULL,
  "amount_cents" integer NOT NULL,
  "currency" text NOT NULL DEFAULT 'AUD',
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "tutor_payout_transfer_items_transfer_tutor_fk"
    FOREIGN KEY ("transfer_id", "tutor_id")
    REFERENCES "tutor_payout_transfers"("id", "tutor_id") ON DELETE RESTRICT,
  CONSTRAINT "tutor_payout_transfer_items_earning_tutor_fk"
    FOREIGN KEY ("earnings_ledger_id", "tutor_id")
    REFERENCES "tutor_earnings_ledger"("id", "tutor_id") ON DELETE RESTRICT,
  CONSTRAINT "tutor_payout_transfer_items_earning_uidx" UNIQUE ("earnings_ledger_id"),
  CONSTRAINT "tutor_payout_transfer_items_amount_check" CHECK ("amount_cents" > 0),
  CONSTRAINT "tutor_payout_transfer_items_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$')
);

CREATE TABLE IF NOT EXISTS "tutor_payout_transfer_events" (
  "id" serial PRIMARY KEY,
  "transfer_id" integer NOT NULL REFERENCES "tutor_payout_transfers"("id") ON DELETE RESTRICT,
  "event_type" text NOT NULL,
  "provider_reference" text,
  "idempotency_key" text NOT NULL UNIQUE,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "tutor_payout_transfer_events_type_check" CHECK ("event_type" IN ('initiated', 'succeeded', 'failed', 'reversed'))
);

CREATE INDEX IF NOT EXISTS "session_financial_snapshots_batch_idx" ON "session_financial_snapshots" ("batch_id", "batch_position");
CREATE INDEX IF NOT EXISTS "parent_credit_ledger_parent_created_idx" ON "parent_credit_ledger" ("parent_user_id", "created_at");
CREATE INDEX IF NOT EXISTS "parent_credit_ledger_batch_idx" ON "parent_credit_ledger" ("batch_id", "created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "tutor_earnings_ledger_id_tutor_uidx" ON "tutor_earnings_ledger" ("id", "tutor_id");
CREATE INDEX IF NOT EXISTS "tutor_earnings_ledger_tutor_created_idx" ON "tutor_earnings_ledger" ("tutor_id", "created_at");
CREATE INDEX IF NOT EXISTS "tutor_earnings_ledger_batch_idx" ON "tutor_earnings_ledger" ("batch_id", "created_at");
CREATE INDEX IF NOT EXISTS "batch_refunds_batch_status_idx" ON "batch_refunds" ("batch_id", "status");
CREATE INDEX IF NOT EXISTS "batch_financial_adjustments_batch_idx" ON "batch_financial_adjustments" ("batch_id", "created_at");
CREATE INDEX IF NOT EXISTS "batch_financial_adjustments_session_idx" ON "batch_financial_adjustments" ("session_id", "created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "tutor_payout_transfers_id_tutor_uidx" ON "tutor_payout_transfers" ("id", "tutor_id");
CREATE UNIQUE INDEX IF NOT EXISTS "tutor_payout_transfers_period_uidx" ON "tutor_payout_transfers" ("tutor_id", "period_start", "period_end");
CREATE INDEX IF NOT EXISTS "tutor_payout_transfers_tutor_status_idx" ON "tutor_payout_transfers" ("tutor_id", "status");
CREATE UNIQUE INDEX IF NOT EXISTS "tutor_payout_transfer_items_earning_uidx" ON "tutor_payout_transfer_items" ("earnings_ledger_id");
CREATE INDEX IF NOT EXISTS "tutor_payout_transfer_events_transfer_idx" ON "tutor_payout_transfer_events" ("transfer_id", "created_at");

CREATE OR REPLACE FUNCTION "scholix_reject_immutable_financial_change"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'Records in % are append-only', TG_TABLE_NAME;
END;
$$;

DROP TRIGGER IF EXISTS "booking_batch_proposals_append_only" ON "booking_batch_proposals";
CREATE TRIGGER "booking_batch_proposals_append_only"
  BEFORE UPDATE OR DELETE ON "booking_batch_proposals"
  FOR EACH ROW EXECUTE FUNCTION "scholix_reject_immutable_financial_change"();

DROP TRIGGER IF EXISTS "booking_batch_events_append_only" ON "booking_batch_events";
CREATE TRIGGER "booking_batch_events_append_only"
  BEFORE UPDATE OR DELETE ON "booking_batch_events"
  FOR EACH ROW EXECUTE FUNCTION "scholix_reject_immutable_financial_change"();

DROP TRIGGER IF EXISTS "batch_payment_events_append_only" ON "batch_payment_events";
CREATE TRIGGER "batch_payment_events_append_only"
  BEFORE UPDATE OR DELETE ON "batch_payment_events"
  FOR EACH ROW EXECUTE FUNCTION "scholix_reject_immutable_financial_change"();

DROP TRIGGER IF EXISTS "session_financial_snapshots_append_only" ON "session_financial_snapshots";
CREATE TRIGGER "session_financial_snapshots_append_only"
  BEFORE UPDATE OR DELETE ON "session_financial_snapshots"
  FOR EACH ROW EXECUTE FUNCTION "scholix_reject_immutable_financial_change"();

DROP TRIGGER IF EXISTS "parent_credit_ledger_append_only" ON "parent_credit_ledger";
CREATE TRIGGER "parent_credit_ledger_append_only"
  BEFORE UPDATE OR DELETE ON "parent_credit_ledger"
  FOR EACH ROW EXECUTE FUNCTION "scholix_reject_immutable_financial_change"();

DROP TRIGGER IF EXISTS "tutor_earnings_ledger_append_only" ON "tutor_earnings_ledger";
CREATE TRIGGER "tutor_earnings_ledger_append_only"
  BEFORE UPDATE OR DELETE ON "tutor_earnings_ledger"
  FOR EACH ROW EXECUTE FUNCTION "scholix_reject_immutable_financial_change"();

DROP TRIGGER IF EXISTS "batch_financial_adjustments_append_only" ON "batch_financial_adjustments";
CREATE TRIGGER "batch_financial_adjustments_append_only"
  BEFORE UPDATE OR DELETE ON "batch_financial_adjustments"
  FOR EACH ROW EXECUTE FUNCTION "scholix_reject_immutable_financial_change"();

DROP TRIGGER IF EXISTS "tutor_payout_transfer_items_append_only" ON "tutor_payout_transfer_items";
CREATE TRIGGER "tutor_payout_transfer_items_append_only"
  BEFORE UPDATE OR DELETE ON "tutor_payout_transfer_items"
  FOR EACH ROW EXECUTE FUNCTION "scholix_reject_immutable_financial_change"();

DROP TRIGGER IF EXISTS "tutor_payout_transfer_events_append_only" ON "tutor_payout_transfer_events";
CREATE TRIGGER "tutor_payout_transfer_events_append_only"
  BEFORE UPDATE OR DELETE ON "tutor_payout_transfer_events"
  FOR EACH ROW EXECUTE FUNCTION "scholix_reject_immutable_financial_change"();

COMMIT;
