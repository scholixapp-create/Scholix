-- Phase 6: Stripe Connect V2 Test-Mode Integration (separate charges and transfers)

ALTER TABLE tutors
  ADD COLUMN IF NOT EXISTS stripe_account_id text,
  ADD COLUMN IF NOT EXISTS stripe_account_country text NOT NULL DEFAULT 'AU',
  ADD COLUMN IF NOT EXISTS stripe_entity_type text NOT NULL DEFAULT 'individual',
  ADD COLUMN IF NOT EXISTS stripe_onboarding_status text NOT NULL DEFAULT 'not_connected',
  ADD COLUMN IF NOT EXISTS stripe_transfers_capability_status text NOT NULL DEFAULT 'inactive',
  ADD COLUMN IF NOT EXISTS stripe_requirements_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS stripe_liability_arrangement text NOT NULL DEFAULT 'fees:application,losses:stripe';

CREATE UNIQUE INDEX IF NOT EXISTS tutors_stripe_account_id_uidx
  ON tutors (stripe_account_id)
  WHERE stripe_account_id IS NOT NULL;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tutors_stripe_entity_type_check') THEN
    ALTER TABLE tutors ADD CONSTRAINT tutors_stripe_entity_type_check
      CHECK (stripe_entity_type IN ('individual', 'company'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tutors_stripe_onboarding_status_check') THEN
    ALTER TABLE tutors ADD CONSTRAINT tutors_stripe_onboarding_status_check
      CHECK (stripe_onboarding_status IN ('not_connected', 'pending', 'restricted', 'complete'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tutors_stripe_transfers_capability_check') THEN
    ALTER TABLE tutors ADD CONSTRAINT tutors_stripe_transfers_capability_check
      CHECK (stripe_transfers_capability_status IN ('inactive', 'pending', 'active', 'restricted'));
  END IF;
END $$;

ALTER TABLE batch_payments
  ADD COLUMN IF NOT EXISTS stripe_client_secret text,
  ADD COLUMN IF NOT EXISTS stripe_charge_id text,
  ADD COLUMN IF NOT EXISTS authorization_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_error_message text;

CREATE UNIQUE INDEX IF NOT EXISTS batch_payments_stripe_pi_uidx
  ON batch_payments (stripe_payment_intent_id)
  WHERE stripe_payment_intent_id IS NOT NULL;

ALTER TABLE batch_refunds
  ADD COLUMN IF NOT EXISTS stripe_refund_id text;

CREATE UNIQUE INDEX IF NOT EXISTS batch_refunds_stripe_refund_id_uidx
  ON batch_refunds (stripe_refund_id)
  WHERE stripe_refund_id IS NOT NULL;

ALTER TABLE tutor_payout_transfers
  ADD COLUMN IF NOT EXISTS stripe_reversal_id text,
  ADD COLUMN IF NOT EXISTS stripe_payout_id text,
  ADD COLUMN IF NOT EXISTS failure_reason text;

CREATE UNIQUE INDEX IF NOT EXISTS tutor_payout_transfers_stripe_transfer_id_uidx
  ON tutor_payout_transfers (stripe_transfer_id)
  WHERE stripe_transfer_id IS NOT NULL;

ALTER TABLE batch_chargebacks
  ADD COLUMN IF NOT EXISTS stripe_dispute_id text;

CREATE UNIQUE INDEX IF NOT EXISTS batch_chargebacks_stripe_dispute_id_uidx
  ON batch_chargebacks (stripe_dispute_id)
  WHERE stripe_dispute_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS stripe_webhook_events (
  id serial PRIMARY KEY,
  stripe_event_id text NOT NULL UNIQUE,
  event_type text NOT NULL,
  event_format text NOT NULL,
  livemode boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'received',
  related_object_id text,
  error_message text,
  processed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT stripe_webhook_events_format_check CHECK (event_format IN ('snapshot', 'thin')),
  CONSTRAINT stripe_webhook_events_status_check CHECK (status IN ('received', 'processed', 'ignored', 'failed'))
);

CREATE INDEX IF NOT EXISTS stripe_webhook_events_type_created_idx
  ON stripe_webhook_events (event_type, created_at);
