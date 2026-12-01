-- Phase 2: tutor-configured bulk pricing and idempotent batch creation.
-- No existing single-session rows or payment behavior are changed.
BEGIN;

ALTER TABLE public.tutors
  ADD COLUMN IF NOT EXISTS "bulk_hourly_rate_cents" integer;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'tutors_bulk_hourly_rate_positive_check'
      AND conrelid = 'public.tutors'::regclass
  ) THEN
    ALTER TABLE public.tutors
      ADD CONSTRAINT "tutors_bulk_hourly_rate_positive_check"
      CHECK ("bulk_hourly_rate_cents" IS NULL OR "bulk_hourly_rate_cents" > 0);
  END IF;
END;
$$;

ALTER TABLE public.booking_batches
  ADD COLUMN IF NOT EXISTS "idempotency_key" text;

CREATE UNIQUE INDEX IF NOT EXISTS "booking_batches_idempotency_key_uidx"
  ON public.booking_batches ("idempotency_key")
  WHERE "idempotency_key" IS NOT NULL;

COMMENT ON COLUMN public.tutors.bulk_hourly_rate_cents IS
  'Tutor-selected hourly rate for batches of four or more lessons, stored in cents. Each lesson must save at least $5.';
COMMENT ON COLUMN public.booking_batches.idempotency_key IS
  'Client request key preventing duplicate batch creation after retries.';

COMMIT;
