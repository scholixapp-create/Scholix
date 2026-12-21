-- Phase 5: Tutor earnings reconciliation, fortnightly payout preparation, negative balances/receivables,
-- chargebacks, and Phase 6 Stripe Connect separate-charges-and-transfers readiness.
BEGIN;

ALTER TABLE public.batch_payments
  ADD COLUMN IF NOT EXISTS "processing_fee_cents" integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "stripe_payment_intent_id" text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'batch_payments_processing_fee_check'
      AND conrelid = 'public.batch_payments'::regclass
  ) THEN
    ALTER TABLE public.batch_payments
      ADD CONSTRAINT "batch_payments_processing_fee_check"
      CHECK ("processing_fee_cents" >= 0);
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS public.fortnightly_payout_batches (
  "id" serial PRIMARY KEY,
  "period_start" date NOT NULL,
  "period_end" date NOT NULL,
  "status" text NOT NULL DEFAULT 'prepared',
  "total_amount_cents" integer NOT NULL DEFAULT 0,
  "tutor_count" integer NOT NULL DEFAULT 0,
  "currency" text NOT NULL DEFAULT 'AUD',
  "prepared_by_user_id" integer,
  "idempotency_key" text NOT NULL UNIQUE,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "fortnightly_payout_batches_period_check" CHECK ("period_end" >= "period_start"),
  CONSTRAINT "fortnightly_payout_batches_status_check" CHECK ("status" IN ('prepared', 'transfers_simulated', 'completed')),
  CONSTRAINT "fortnightly_payout_batches_amount_check" CHECK ("total_amount_cents" >= 0),
  CONSTRAINT "fortnightly_payout_batches_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$')
);

CREATE UNIQUE INDEX IF NOT EXISTS "fortnightly_payout_batches_period_uidx"
  ON public.fortnightly_payout_batches ("period_start", "period_end");

ALTER TABLE public.tutor_payout_transfers
  ADD COLUMN IF NOT EXISTS "payout_batch_id" integer REFERENCES public.fortnightly_payout_batches("id") ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS "bank_payout_status" text NOT NULL DEFAULT 'not_paid',
  ADD COLUMN IF NOT EXISTS "bank_paid_at" timestamptz,
  ADD COLUMN IF NOT EXISTS "stripe_transfer_id" text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tutor_payout_transfers_bank_status_check'
      AND conrelid = 'public.tutor_payout_transfers'::regclass
  ) THEN
    ALTER TABLE public.tutor_payout_transfers
      ADD CONSTRAINT "tutor_payout_transfers_bank_status_check"
      CHECK ("bank_payout_status" IN ('not_paid', 'pending', 'paid', 'failed'));
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS public.tutor_receivables (
  "id" serial PRIMARY KEY,
  "tutor_id" integer NOT NULL REFERENCES public.tutors("id") ON DELETE RESTRICT,
  "transfer_id" integer REFERENCES public.tutor_payout_transfers("id") ON DELETE RESTRICT,
  "batch_id" integer REFERENCES public.booking_batches("id") ON DELETE RESTRICT,
  "session_id" integer REFERENCES public.sessions("id") ON DELETE RESTRICT,
  "original_amount_cents" integer NOT NULL,
  "remaining_amount_cents" integer NOT NULL,
  "currency" text NOT NULL DEFAULT 'AUD',
  "status" text NOT NULL DEFAULT 'open',
  "reason" text NOT NULL,
  "actor_user_id" integer,
  "idempotency_key" text NOT NULL UNIQUE,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "tutor_receivables_original_check" CHECK ("original_amount_cents" > 0),
  CONSTRAINT "tutor_receivables_remaining_check" CHECK ("remaining_amount_cents" >= 0 AND "remaining_amount_cents" <= "original_amount_cents"),
  CONSTRAINT "tutor_receivables_status_check" CHECK ("status" IN ('open', 'partially_offset', 'settled')),
  CONSTRAINT "tutor_receivables_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$')
);

CREATE INDEX IF NOT EXISTS "tutor_receivables_tutor_status_idx"
  ON public.tutor_receivables ("tutor_id", "status", "created_at");

CREATE TABLE IF NOT EXISTS public.batch_chargebacks (
  "id" serial PRIMARY KEY,
  "batch_id" integer NOT NULL REFERENCES public.booking_batches("id") ON DELETE RESTRICT,
  "payment_id" integer NOT NULL REFERENCES public.batch_payments("id") ON DELETE RESTRICT,
  "session_id" integer REFERENCES public.sessions("id") ON DELETE RESTRICT,
  "amount_cents" integer NOT NULL,
  "fee_cents" integer NOT NULL DEFAULT 0,
  "currency" text NOT NULL DEFAULT 'AUD',
  "status" text NOT NULL DEFAULT 'open',
  "reason" text NOT NULL,
  "provider_reference" text,
  "idempotency_key" text NOT NULL UNIQUE,
  "actor_user_id" integer,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "batch_chargebacks_amount_check" CHECK ("amount_cents" > 0),
  CONSTRAINT "batch_chargebacks_fee_check" CHECK ("fee_cents" >= 0),
  CONSTRAINT "batch_chargebacks_status_check" CHECK ("status" IN ('open', 'won', 'lost')),
  CONSTRAINT "batch_chargebacks_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$')
);

CREATE INDEX IF NOT EXISTS "batch_chargebacks_batch_idx"
  ON public.batch_chargebacks ("batch_id", "created_at");

COMMENT ON COLUMN public.tutor_payout_transfers.bank_payout_status IS
  'Tracks bank payout separately from platform-to-connected-account transfer status.';
COMMENT ON TABLE public.tutor_receivables IS
  'Tracks negative tutor balances / failed transfer reversals offset against future earnings without unapproved bank debits.';

COMMIT;
