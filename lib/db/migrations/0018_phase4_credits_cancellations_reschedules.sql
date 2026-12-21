-- Phase 4: Post-confirmation cancellations, parent credits, rescheduling, no-show disputes, and admin controls.
-- Preserves all append-only ledger triggers and existing single-session behavior.
BEGIN;

ALTER TABLE public.parent_credit_ledger
  ADD COLUMN IF NOT EXISTS "payment_id" integer REFERENCES public.batch_payments("id") ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS "reason" text,
  ADD COLUMN IF NOT EXISTS "actor_user_id" integer,
  ADD COLUMN IF NOT EXISTS "expires_at" timestamptz;

ALTER TABLE public.booking_batches
  ADD COLUMN IF NOT EXISTS "credit_applied_cents" integer NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'booking_batches_credit_applied_check'
      AND conrelid = 'public.booking_batches'::regclass
  ) THEN
    ALTER TABLE public.booking_batches
      ADD CONSTRAINT "booking_batches_credit_applied_check"
      CHECK ("credit_applied_cents" >= 0);
  END IF;
END;
$$;

ALTER TABLE public.batch_payments
  ADD COLUMN IF NOT EXISTS "credit_applied_cents" integer NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'batch_payments_credit_applied_check'
      AND conrelid = 'public.batch_payments'::regclass
  ) THEN
    ALTER TABLE public.batch_payments
      ADD CONSTRAINT "batch_payments_credit_applied_check"
      CHECK ("credit_applied_cents" >= 0);
  END IF;
END;
$$;

CREATE TABLE IF NOT EXISTS public.session_reschedule_requests (
  "id" serial PRIMARY KEY,
  "session_id" integer NOT NULL REFERENCES public.sessions("id") ON DELETE RESTRICT,
  "batch_id" integer NOT NULL REFERENCES public.booking_batches("id") ON DELETE RESTRICT,
  "proposer_user_id" integer NOT NULL,
  "proposer_role" text NOT NULL,
  "previous_scheduled_at" timestamptz NOT NULL,
  "proposed_scheduled_at" timestamptz NOT NULL,
  "duration_minutes" integer NOT NULL,
  "status" text NOT NULL DEFAULT 'pending',
  "reason" text,
  "responded_by_user_id" integer,
  "responded_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "session_reschedule_requests_proposer_role_check" CHECK ("proposer_role" IN ('parent', 'tutor')),
  CONSTRAINT "session_reschedule_requests_status_check" CHECK ("status" IN ('pending', 'accepted', 'declined', 'cancelled')),
  CONSTRAINT "session_reschedule_requests_duration_check" CHECK ("duration_minutes" >= 15 AND "duration_minutes" <= 480)
);

CREATE INDEX IF NOT EXISTS "session_reschedule_requests_session_idx"
  ON public.session_reschedule_requests ("session_id", "created_at");
CREATE INDEX IF NOT EXISTS "session_reschedule_requests_batch_idx"
  ON public.session_reschedule_requests ("batch_id", "created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "session_reschedule_requests_pending_uidx"
  ON public.session_reschedule_requests ("session_id")
  WHERE "status" = 'pending';

CREATE TABLE IF NOT EXISTS public.session_no_show_disputes (
  "id" serial PRIMARY KEY,
  "session_id" integer NOT NULL REFERENCES public.sessions("id") ON DELETE RESTRICT,
  "batch_id" integer NOT NULL REFERENCES public.booking_batches("id") ON DELETE RESTRICT,
  "parent_user_id" integer NOT NULL REFERENCES public.users("id") ON DELETE RESTRICT,
  "status" text NOT NULL DEFAULT 'open',
  "parent_reason" text NOT NULL,
  "admin_resolution_notes" text,
  "resolved_by_user_id" integer,
  "resolved_at" timestamptz,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "session_no_show_disputes_status_check" CHECK ("status" IN ('open', 'upheld_no_show', 'overturned_credit', 'overturned_refund'))
);

CREATE INDEX IF NOT EXISTS "session_no_show_disputes_batch_idx"
  ON public.session_no_show_disputes ("batch_id", "created_at");
CREATE UNIQUE INDEX IF NOT EXISTS "session_no_show_disputes_open_session_uidx"
  ON public.session_no_show_disputes ("session_id")
  WHERE "status" = 'open';

COMMENT ON COLUMN public.parent_credit_ledger.expires_at IS
  'Null by default: parent account credits do not expire unless an explicit statutory or policy override sets an expiry.';
COMMENT ON COLUMN public.booking_batches.credit_applied_cents IS
  'Amount of parent account credit applied to this batch after any bulk discount.';

COMMIT;
