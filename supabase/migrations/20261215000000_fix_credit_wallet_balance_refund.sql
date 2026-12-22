-- ════════════════════════════════════════════════════════════════════════════
-- Migration: Add missing public.credit_wallet_balance() wrapper
-- File: 20261215000000_fix_credit_wallet_balance_refund.sql
--
-- Purpose:
--   handle_booking_cancellation_refund() (20261101000200_quote_extension_reconciliation.sql)
--   calls public.credit_wallet_balance(...), which did not exist in the schema,
--   causing admin/customer paid-booking cancellations to fail with SQLSTATE 42883.
--   This wrapper delegates cash and bonus credits to public.credit_wallet().
--
-- Hardening:
--   If an inner credit fails (e.g. user row missing), RAISE so the whole
--   cancellation transaction rolls back instead of silently marking the booking
--   refunded without money being credited. Both writes are atomic.
-- ════════════════════════════════════════════════════════════════════════════

CREATE OR REPLACE FUNCTION public.credit_wallet_balance(
  p_user_id      UUID,
  p_cash_amount  NUMERIC DEFAULT 0,
  p_bonus_amount NUMERIC DEFAULT 0,
  p_source       TEXT DEFAULT 'refund',
  p_description  TEXT DEFAULT NULL,
  p_reference_id UUID DEFAULT NULL,
  p_metadata     JSONB DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_cash_amount  NUMERIC := COALESCE(p_cash_amount, 0);
  v_bonus_amount NUMERIC := COALESCE(p_bonus_amount, 0);
  v_cash_res     JSONB := NULL;
  v_bonus_res    JSONB := NULL;
BEGIN
  IF v_cash_amount < 0 OR v_bonus_amount < 0 THEN
    RAISE EXCEPTION 'credit_wallet_balance: amounts must not be negative';
  END IF;

  IF v_cash_amount > 0 THEN
    v_cash_res := public.credit_wallet(
      p_user_id      := p_user_id,
      p_amount       := v_cash_amount,
      p_source       := p_source,
      p_reference_id := p_reference_id,
      p_metadata     := p_metadata,
      p_description  := p_description,
      p_balance_type := 'cash'
    );
    IF COALESCE((v_cash_res ->> 'success')::BOOLEAN, FALSE) IS NOT TRUE THEN
      RAISE EXCEPTION 'credit_wallet_balance (cash) failed: %',
        COALESCE(v_cash_res ->> 'error', 'unknown');
    END IF;
  END IF;

  IF v_bonus_amount > 0 THEN
    v_bonus_res := public.credit_wallet(
      p_user_id      := p_user_id,
      p_amount       := v_bonus_amount,
      p_source       := p_source,
      p_reference_id := p_reference_id,
      p_metadata     := p_metadata,
      p_description  := p_description,
      p_balance_type := 'bonus'
    );
    IF COALESCE((v_bonus_res ->> 'success')::BOOLEAN, FALSE) IS NOT TRUE THEN
      RAISE EXCEPTION 'credit_wallet_balance (bonus) failed: %',
        COALESCE(v_bonus_res ->> 'error', 'unknown');
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'cash_result', v_cash_res,
    'bonus_result', v_bonus_res
  );
END;
$$;

REVOKE ALL ON FUNCTION public.credit_wallet_balance(UUID, NUMERIC, NUMERIC, TEXT, TEXT, UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.credit_wallet_balance(UUID, NUMERIC, NUMERIC, TEXT, TEXT, UUID, JSONB) TO service_role;
