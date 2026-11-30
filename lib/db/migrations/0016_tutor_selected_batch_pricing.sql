-- Replace the former commission-funded batch discount with tutor-selected pricing.
-- Migration 0015 is already applied in production; this migration is additive and
-- refuses to proceed if proposals or financial snapshots already need backfilling.
BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.booking_batch_proposals)
    OR EXISTS (SELECT 1 FROM public.session_financial_snapshots) THEN
    RAISE EXCEPTION
      'Migration 0016 requires empty batch proposal and financial snapshot tables; review existing records before applying';
  END IF;
END;
$$;

ALTER TABLE public.booking_batch_proposals
  ADD COLUMN "effective_commission_rate_bps" integer NOT NULL,
  ADD COLUMN "commission_tier" text NOT NULL;

ALTER TABLE public.session_financial_snapshots
  ADD COLUMN "normal_commission_rate_bps" integer NOT NULL,
  ADD COLUMN "commission_tier" text NOT NULL;

ALTER TABLE public.booking_batch_proposals
  DROP CONSTRAINT "booking_batch_proposals_price_breakdown_check",
  DROP CONSTRAINT "booking_batch_proposals_exempt_commission_check",
  ADD CONSTRAINT "booking_batch_proposals_price_breakdown_check"
    CHECK (CASE
      WHEN jsonb_typeof("schedule") = 'array'
        AND jsonb_typeof("price_breakdown") = 'object'
        AND jsonb_typeof("price_breakdown"->'lessons') = 'array'
      THEN jsonb_array_length("price_breakdown"->'lessons') >= 2
        AND jsonb_array_length("price_breakdown"->'lessons') = jsonb_array_length("schedule")
        AND "price_breakdown"->>'totalCents' = "total_amount_cents"::text
        AND "price_breakdown"->>'normalCommissionRateBps' = "commission_rate_bps"::text
        AND "price_breakdown"->>'effectiveCommissionRateBps' = "effective_commission_rate_bps"::text
        AND "price_breakdown"->>'commissionTier' = "commission_tier"
        AND "price_breakdown"->>'commissionExempt' = "commission_exempt"::text
        AND CASE
          WHEN "price_breakdown"->>'ordinarySubtotalCents' ~ '^[0-9]+$'
            AND "price_breakdown"->>'parentSavingsCents' ~ '^[0-9]+$'
            AND "price_breakdown"->>'tutorEarningsCents' ~ '^[0-9]+$'
            AND "price_breakdown"->>'scholixCommissionCents' ~ '^[0-9]+$'
          THEN ("price_breakdown"->>'ordinarySubtotalCents')::bigint
                = "total_amount_cents"::bigint + ("price_breakdown"->>'parentSavingsCents')::bigint
            AND "total_amount_cents"::bigint
                = ("price_breakdown"->>'tutorEarningsCents')::bigint
                + ("price_breakdown"->>'scholixCommissionCents')::bigint
          ELSE false
        END
      ELSE false
    END),
  ADD CONSTRAINT "booking_batch_proposals_exempt_commission_check"
    CHECK (NOT "commission_exempt" OR "effective_commission_rate_bps" = 0),
  ADD CONSTRAINT "booking_batch_proposals_effective_commission_check"
    CHECK ("effective_commission_rate_bps" BETWEEN 0 AND "commission_rate_bps"),
  ADD CONSTRAINT "booking_batch_proposals_commission_tier_check"
    CHECK ("commission_tier" IN (
      'first_student_free', 'standard',
      'growth', 'established', 'expert'
    )),
  ADD CONSTRAINT "booking_batch_proposals_first_student_free_check"
    CHECK ("commission_tier" <> 'first_student_free' OR "commission_exempt"),
  ADD CONSTRAINT "booking_batch_proposals_bulk_commission_check"
    CHECK (CASE
      WHEN "commission_exempt" THEN "effective_commission_rate_bps" = 0
      WHEN jsonb_array_length("schedule") < 4
        THEN "effective_commission_rate_bps" = "commission_rate_bps"
      ELSE "commission_rate_bps" % 2 = 0
        AND "effective_commission_rate_bps" * 2 = "commission_rate_bps"
    END);

ALTER TABLE public.session_financial_snapshots
  DROP CONSTRAINT "session_financial_snapshots_commission_check",
  ADD CONSTRAINT "session_financial_snapshots_normal_commission_check"
    CHECK ("normal_commission_rate_bps" BETWEEN 0 AND 10000),
  ADD CONSTRAINT "session_financial_snapshots_commission_check"
    CHECK ("commission_rate_bps" BETWEEN 0 AND "normal_commission_rate_bps"),
  ADD CONSTRAINT "session_financial_snapshots_commission_tier_check"
    CHECK ("commission_tier" IN (
      'first_student_free', 'first_session_free', 'standard',
      'growth', 'established', 'expert'
    )),
  ADD CONSTRAINT "session_financial_snapshots_free_tier_check"
    CHECK ("commission_tier" NOT IN ('first_student_free', 'first_session_free') OR "commission_exempt");

COMMENT ON COLUMN public.booking_batch_proposals.commission_rate_bps IS
  'Normal commission rate before the batch reduction, snapshotted in basis points.';
COMMENT ON COLUMN public.booking_batch_proposals.effective_commission_rate_bps IS
  'Default effective batch rate: half normal for four or more lessons; otherwise normal. Per-lesson exemptions are in price_breakdown.';
COMMENT ON COLUMN public.session_financial_snapshots.list_price_cents IS
  'Tutor ordinary price for the lesson before any bulk price.';
COMMENT ON COLUMN public.session_financial_snapshots.discount_cents IS
  'Parent saving funded by the tutor-selected bulk price, not by Scholix commission.';
COMMENT ON COLUMN public.session_financial_snapshots.parent_payable_cents IS
  'Tutor-selected bulk price payable by the parent.';
COMMENT ON COLUMN public.session_financial_snapshots.commission_rate_bps IS
  'Effective commission rate after the batch reduction and applicable exemptions.';

COMMIT;
