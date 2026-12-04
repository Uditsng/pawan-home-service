-- ════════════════════════════════════════════════════════════════════════════
-- Migration: Fix Admin Payouts Reconciliation, Security Hardening & Reversal
-- File: supabase/migrations/20261126000000_fix_admin_payouts_reconciliation_and_security.sql
--
-- Fixes:
--   1. get_payout_reconciliation():
--      - Replace invalid PostgreSQL call row_to_jsonb(...) with to_jsonb(...),
--        which previously threw ERROR 42883 and caused /admin/payouts to show 0 rows.
--      - Order partner_payment_details by is_primary DESC, created_at DESC.
--      - Enforce strict caller authorization (admin, service_role, or postgres).
--   2. Payouts RLS & Single-Active-Payout Invariant:
--      - Drop permissive payouts_insert_own policy so payouts can ONLY be inserted
--        via SECURITY DEFINER request_partner_payout().
--      - Add partial unique index uq_payouts_partner_active enforcing at most one
--        active payout per partner at the database schema level.
--   3. RPC Caller Authorization Hardening:
--      - Never trust caller-supplied p_admin_id / p_partner_id from authenticated
--        sessions; always bind authorization to auth.uid() unless running as
--        service_role / postgres / supabase_admin.
--   4. handle_partner_earning_reverse():
--      - Fix post-paid reversal check from (v_alloc.status = 'allocated') to
--        (v_alloc.status IN ('allocated', 'paid')) so cancelled/refunded bookings
--        after payout completion accurately generate a clawback adjustment.
--   5. get_partner_payout_summary() & request_partner_payout():
--      - Align available balance formula: GREATEST(0, (eligible + restitution) - clawback_due).
--      - Return both 'amount' and 'requested_amount' from request_partner_payout().
--      - Restore reserved earnings and un-settle adjustments if post-allocation
--        minimum check fails before deleting provisional payout.
-- ════════════════════════════════════════════════════════════════════════════

-- ─── 1. RLS & SCHEMA HARDENING ───────────────────────────────────────────────

DROP POLICY IF EXISTS payouts_insert_own ON public.payouts;

CREATE UNIQUE INDEX IF NOT EXISTS uq_payouts_partner_active
  ON public.payouts (partner_id)
  WHERE status IN ('requested', 'approved', 'processing');


-- ─── 2. FIX get_payout_reconciliation() ──────────────────────────────────────

CREATE OR REPLACE FUNCTION public.get_payout_reconciliation()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller    UUID;
  v_auth_role TEXT;
  v_is_priv   BOOLEAN;
  v_rows      JSONB;
BEGIN
  BEGIN
    v_caller    := auth.uid();
    v_auth_role := auth.role();
  EXCEPTION WHEN OTHERS THEN
    v_caller    := NULL;
    v_auth_role := NULL;
  END;

  v_is_priv := (COALESCE(v_auth_role, '') = 'service_role' OR session_user IN ('postgres', 'supabase_admin'));

  IF NOT v_is_priv AND (v_caller IS NULL OR NOT public.is_admin(v_caller)) THEN
    RAISE EXCEPTION 'Administrative access required.';
  END IF;

  SELECT COALESCE(jsonb_agg(
    jsonb_build_object(
      'payout', to_jsonb(po),
      'partner', jsonb_build_object(
        'id', pr.id,
        'full_name', pr.full_name,
        'phone', pr.phone,
        'email', pr.email,
        'kyc_status', pr.kyc_status,
        'kyc_documents', pr.kyc_documents
      ),
      'payment_details', COALESCE((
        SELECT jsonb_agg(to_jsonb(det) ORDER BY det.is_primary DESC, det.created_at DESC)
          FROM public.partner_payment_details det
         WHERE det.partner_id = po.partner_id AND det.is_active
      ), '[]'::jsonb),
      'allocations_count', (
        SELECT COUNT(*) FROM public.payout_allocations a WHERE a.payout_id = po.id
      ),
      'event_count', (
        SELECT COUNT(*) FROM public.payout_events e WHERE e.payout_id = po.id
      )
    ) ORDER BY po.created_at DESC), '[]'::jsonb)
    INTO v_rows
    FROM public.payouts po
    JOIN public.profiles pr ON pr.id = po.partner_id;

  RETURN jsonb_build_object('rows', v_rows);
END;
$$;

REVOKE ALL ON FUNCTION public.get_payout_reconciliation() FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.get_payout_reconciliation() TO authenticated, service_role;


-- ─── 3. ALIGN get_partner_payout_summary() ───────────────────────────────────

CREATE OR REPLACE FUNCTION public.get_partner_payout_summary(p_partner_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller        UUID;
  v_auth_role     TEXT;
  v_is_priv       BOOLEAN;
  v_total_earned  NUMERIC(10, 2) := 0;
  v_paid          NUMERIC(10, 2) := 0;
  v_paid_bank     NUMERIC(10, 2) := 0;
  v_paid_cash     NUMERIC(10, 2) := 0;
  v_processing    NUMERIC(10, 2) := 0;
  v_eligible      NUMERIC(10, 2) := 0;
  v_clawback_due  NUMERIC(10, 2) := 0;
  v_restitution   NUMERIC(10, 2) := 0;
  v_net_clawback  NUMERIC(10, 2) := 0;
  v_available     NUMERIC(10, 2) := 0;
  v_min           NUMERIC(10, 2);
  v_enabled       BOOLEAN;
  v_current       JSONB;
  v_earnings      JSONB;
  v_payouts       JSONB;
BEGIN
  BEGIN
    v_caller    := auth.uid();
    v_auth_role := auth.role();
  EXCEPTION WHEN OTHERS THEN
    v_caller    := NULL;
    v_auth_role := NULL;
  END;

  v_is_priv := (COALESCE(v_auth_role, '') = 'service_role' OR session_user IN ('postgres', 'supabase_admin'));

  IF NOT v_is_priv AND (
    v_caller IS NULL
    OR (v_caller IS DISTINCT FROM p_partner_id AND NOT public.is_admin(v_caller))
  ) THEN
    RAISE EXCEPTION 'Unauthorized: cannot view another professional''s payout summary.';
  END IF;

  SELECT pc.min_amount, pc.enabled
    INTO v_min, v_enabled
    FROM public.get_payout_config() AS pc;

  -- 1. Total Earned (excludes reversed snapshots; includes both bookings and referral rewards)
  SELECT COALESCE(SUM(partner_earning_amount), 0) INTO v_total_earned
    FROM public.partner_earnings
   WHERE partner_id = p_partner_id AND status <> 'reversed';

  -- 2. Paid: bank payouts disbursed via allocations + cash earnings received directly
  SELECT COALESCE(SUM(amount), 0) INTO v_paid_bank
    FROM public.payout_allocations
   WHERE partner_id = p_partner_id AND status = 'paid';

  SELECT COALESCE(SUM(partner_earning_amount), 0) INTO v_paid_cash
    FROM public.partner_earnings
   WHERE partner_id = p_partner_id AND is_cash = TRUE AND status = 'paid';

  v_paid := v_paid_bank + v_paid_cash;

  -- 3. Processing (live allocations on requested/approved/processing payouts)
  SELECT COALESCE(SUM(pa.amount), 0) INTO v_processing
    FROM public.payout_allocations pa
    JOIN public.payouts po ON po.id = pa.payout_id
   WHERE pa.partner_id = p_partner_id
     AND pa.status = 'allocated'
     AND po.status IN ('requested', 'approved', 'processing');

  -- 4. Eligible (unreserved earnings ready for withdrawal)
  SELECT COALESCE(SUM(partner_earning_amount), 0) INTO v_eligible
    FROM public.partner_earnings
   WHERE partner_id = p_partner_id AND status = 'eligible';

  -- 5. Pending Clawbacks & Restitutions
  SELECT COALESCE(SUM(ABS(amount)), 0) INTO v_clawback_due
    FROM public.payout_adjustments
   WHERE partner_id = p_partner_id
     AND amount < 0
     AND (status = 'pending' OR (status IS NULL AND settled_at IS NULL));

  SELECT COALESCE(SUM(amount), 0) INTO v_restitution
    FROM public.payout_adjustments
   WHERE partner_id = p_partner_id
     AND amount > 0
     AND (status = 'pending' OR (status IS NULL AND settled_at IS NULL));

  v_net_clawback := GREATEST(0, v_clawback_due - v_restitution);

  -- 6. Available = GREATEST(0, (eligible + restitution) - clawback_due)
  --    Matches request_partner_payout() exactly.
  v_available := GREATEST(0, (v_eligible + v_restitution) - v_clawback_due);

  -- Current pending payout, if any
  SELECT jsonb_build_object(
    'id', po.id,
    'payout_number', po.payout_number,
    'status', po.status,
    'requested_amount', po.requested_amount,
    'gross_amount', po.gross_amount,
    'deductions_amount', po.deductions_amount,
    'requested_at', po.requested_at,
    'payment_method', po.payment_method,
    'rejection_reason', po.rejection_reason
  ) INTO v_current
    FROM public.payouts po
   WHERE po.partner_id = p_partner_id
     AND po.status IN ('requested', 'approved', 'processing')
   ORDER BY po.created_at DESC
   LIMIT 1;

  -- Recent earnings (last 20, includes bookings and referrals)
  SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY e.completed_at DESC), '[]'::jsonb) INTO v_earnings
    FROM (
      SELECT id, booking_id, referral_id, earning_type, description, total_amount, gst_amount, service_revenue,
             commission_percent, platform_commission_amount,
             partner_earning_amount, status, completed_at, payment_method, is_cash
        FROM public.partner_earnings
       WHERE partner_id = p_partner_id
       ORDER BY completed_at DESC
       LIMIT 20
    ) e;

  -- Recent payouts (last 20)
  SELECT COALESCE(jsonb_agg(to_jsonb(p) ORDER BY p.created_at DESC), '[]'::jsonb) INTO v_payouts
    FROM (
      SELECT id, payout_number, requested_amount, gross_amount, deductions_amount,
             status, payment_method, payment_reference, requested_at, approved_at,
             processed_at, paid_at, rejected_at, cancelled_at, rejection_reason,
             cancellation_reason, admin_note, created_at
        FROM public.payouts
       WHERE partner_id = p_partner_id
       ORDER BY created_at DESC
       LIMIT 20
    ) p;

  RETURN jsonb_build_object(
    'partner_id',      p_partner_id,
    'payouts_enabled', v_enabled,
    'min_payout',      v_min,
    'total_earned',    v_total_earned,
    'paid',            v_paid,
    'paid_bank',       v_paid_bank,
    'paid_cash',       v_paid_cash,
    'processing',      v_processing,
    'eligible',        v_eligible,
    'clawback_due',    v_net_clawback,
    'restitution_due', v_restitution,
    'available',       v_available,
    'current_payout',  v_current,
    'earnings',        v_earnings,
    'payouts',         v_payouts
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_partner_payout_summary(UUID) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.get_partner_payout_summary(UUID) TO authenticated, service_role;


-- ─── 4. HARDEN request_partner_payout() ──────────────────────────────────────

CREATE OR REPLACE FUNCTION public.request_partner_payout(p_partner_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller           UUID;
  v_auth_role        TEXT;
  v_is_priv          BOOLEAN;
  v_enabled          BOOLEAN;
  v_min              NUMERIC(10, 2);
  v_eligible         NUMERIC(10, 2) := 0;
  v_clawback_due     NUMERIC(10, 2) := 0;
  v_restitution      NUMERIC(10, 2) := 0;
  v_net_deductions   NUMERIC(10, 2) := 0;
  v_available        NUMERIC(10, 2) := 0;
  v_payout_id        UUID;
  v_payout_number    TEXT;
  v_gross_allocated  NUMERIC(10, 2) := 0;
  v_earning          RECORD;
  v_adj              RECORD;
BEGIN
  BEGIN
    v_caller    := auth.uid();
    v_auth_role := auth.role();
  EXCEPTION WHEN OTHERS THEN
    v_caller    := NULL;
    v_auth_role := NULL;
  END;

  v_is_priv := (COALESCE(v_auth_role, '') = 'service_role' OR session_user IN ('postgres', 'supabase_admin'));

  IF NOT v_is_priv AND (v_caller IS NULL OR v_caller IS DISTINCT FROM p_partner_id) THEN
    RAISE EXCEPTION 'Unauthorized: cannot request a payout for another professional.';
  END IF;

  SELECT pc.enabled, pc.min_amount INTO v_enabled, v_min
    FROM public.get_payout_config() AS pc;

  IF NOT COALESCE(v_enabled, TRUE) THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payouts are currently disabled. Please try later.');
  END IF;

  -- 1. Strictly serialize concurrent requests for the same partner via row-level lock
  PERFORM 1 FROM public.profiles WHERE id = p_partner_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Professional profile not found.');
  END IF;

  -- 2. Single active payout per partner
  IF EXISTS (
    SELECT 1 FROM public.payouts
     WHERE partner_id = p_partner_id AND status IN ('requested', 'approved', 'processing')
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'You already have a payout in progress.');
  END IF;

  -- 3. Lock eligible earning rows and unsettled adjustment rows
  PERFORM 1 FROM public.partner_earnings
    WHERE partner_id = p_partner_id AND status = 'eligible'
    FOR UPDATE;

  PERFORM 1 FROM public.payout_adjustments
    WHERE partner_id = p_partner_id
      AND (status = 'pending' OR (status IS NULL AND settled_at IS NULL))
    FOR UPDATE;

  SELECT COALESCE(SUM(partner_earning_amount), 0) INTO v_eligible
    FROM public.partner_earnings
   WHERE partner_id = p_partner_id AND status = 'eligible';

  -- Calculate unsettled deductions and restitutions
  SELECT COALESCE(SUM(ABS(amount)), 0) INTO v_clawback_due
    FROM public.payout_adjustments
   WHERE partner_id = p_partner_id
     AND amount < 0
     AND (status = 'pending' OR (status IS NULL AND settled_at IS NULL));

  SELECT COALESCE(SUM(amount), 0) INTO v_restitution
    FROM public.payout_adjustments
   WHERE partner_id = p_partner_id
     AND amount > 0
     AND (status = 'pending' OR (status IS NULL AND settled_at IS NULL));

  -- Available balance: eligible earnings + restitution - clawback_due
  v_available      := GREATEST(0, (v_eligible + v_restitution) - v_clawback_due);
  v_net_deductions := GREATEST(0, v_clawback_due - v_restitution);

  IF v_available <= 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'No available earnings to withdraw.');
  END IF;

  IF v_available < v_min THEN
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Minimum payout is ₹' || TRIM(TO_CHAR(v_min, 'FM999G999G999G999')) ||
               '. You have ₹' || TRIM(TO_CHAR(v_available, 'FM999G999G999G999')) || ' available.'
    );
  END IF;

  v_payout_number := 'PAY-' || LPAD(nextval('public.payout_number_seq')::TEXT, 6, '0');

  INSERT INTO public.payouts (
    payout_number, partner_id, requested_amount, gross_amount, deductions_amount, status
  ) VALUES (
    v_payout_number, p_partner_id, v_available, v_eligible, v_net_deductions, 'requested'
  )
  RETURNING id INTO v_payout_id;

  -- Allocate all eligible earnings to this payout
  FOR v_earning IN
    SELECT id, partner_earning_amount
      FROM public.partner_earnings
     WHERE partner_id = p_partner_id AND status = 'eligible'
     ORDER BY completed_at ASC NULLS LAST, id ASC
  LOOP
    INSERT INTO public.payout_allocations (payout_id, earning_id, partner_id, amount, status)
    VALUES (v_payout_id, v_earning.id, p_partner_id, v_earning.partner_earning_amount, 'allocated');

    UPDATE public.partner_earnings
       SET status = 'reserved'
     WHERE id = v_earning.id;

    v_gross_allocated := v_gross_allocated + v_earning.partner_earning_amount;
  END LOOP;

  -- Settle ALL pending adjustments (both restitution and clawback) against this payout
  FOR v_adj IN
    SELECT id, amount
      FROM public.payout_adjustments
     WHERE partner_id = p_partner_id
       AND (status = 'pending' OR (status IS NULL AND settled_at IS NULL))
     ORDER BY created_at ASC
  LOOP
    UPDATE public.payout_adjustments
       SET status = 'settled',
           settled_at = now(),
           settled_payout_id = v_payout_id
     WHERE id = v_adj.id;
  END LOOP;

  -- Recalculate final net payout amount
  v_available := GREATEST(0, (v_gross_allocated + v_restitution) - v_clawback_due);

  IF v_available < v_min THEN
    -- Restore reserved earnings and un-settle adjustments before deleting provisional payout
    UPDATE public.partner_earnings pe
       SET status = 'eligible'
      FROM public.payout_allocations pa
     WHERE pa.payout_id = v_payout_id
       AND pa.earning_id = pe.id
       AND pe.status = 'reserved';

    UPDATE public.payout_adjustments
       SET status = 'pending',
           settled_at = NULL,
           settled_payout_id = NULL
     WHERE settled_payout_id = v_payout_id;

    DELETE FROM public.payouts WHERE id = v_payout_id;
    RETURN jsonb_build_object(
      'success', false,
      'error', 'Unable to withdraw: available balance after adjustments is below the minimum payout of ₹' ||
               TRIM(TO_CHAR(v_min, 'FM999G999G999G999')) || '.'
    );
  END IF;

  UPDATE public.payouts
     SET requested_amount  = v_available,
         gross_amount      = v_gross_allocated,
         deductions_amount = v_net_deductions
   WHERE id = v_payout_id;

  INSERT INTO public.payout_events (payout_id, event_type, actor_id, actor_role, metadata)
  VALUES (v_payout_id, 'requested', p_partner_id, 'partner',
          jsonb_build_object(
            'requested_amount', v_available,
            'gross_allocated', v_gross_allocated,
            'restitution', v_restitution,
            'clawback_due', v_clawback_due,
            'payout_number', v_payout_number
          ));

  RETURN jsonb_build_object(
    'success', true,
    'payout_id', v_payout_id,
    'payout_number', v_payout_number,
    'amount', v_available,
    'requested_amount', v_available,
    'gross_amount', v_gross_allocated,
    'deductions_amount', v_net_deductions
  );
END;
$$;

REVOKE ALL ON FUNCTION public.request_partner_payout(UUID) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.request_partner_payout(UUID) TO authenticated, service_role;


-- ─── 5. HARDEN ADMIN TRANSITION RPCs ─────────────────────────────────────────

CREATE OR REPLACE FUNCTION public.approve_partner_payout(p_payout_id UUID, p_admin_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller    UUID;
  v_auth_role TEXT;
  v_is_priv   BOOLEAN;
  v_actor     UUID;
BEGIN
  BEGIN
    v_caller    := auth.uid();
    v_auth_role := auth.role();
  EXCEPTION WHEN OTHERS THEN
    v_caller    := NULL;
    v_auth_role := NULL;
  END;

  v_is_priv := (COALESCE(v_auth_role, '') = 'service_role' OR session_user IN ('postgres', 'supabase_admin'));

  IF NOT v_is_priv THEN
    IF v_caller IS NULL OR NOT public.is_admin(v_caller) THEN
      RAISE EXCEPTION 'Administrative access required.';
    END IF;
    v_actor := v_caller;
  ELSE
    v_actor := COALESCE(v_caller, p_admin_id);
    IF v_actor IS NOT NULL AND NOT public.is_admin(v_actor) THEN
      RAISE EXCEPTION 'Administrative access required.';
    END IF;
  END IF;

  PERFORM 1 FROM public.payouts WHERE id = p_payout_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payout not found.');
  END IF;

  UPDATE public.payouts
     SET status = 'approved',
         approved_by = v_actor,
         approved_at = now(),
         updated_at = now()
   WHERE id = p_payout_id AND status = 'requested';

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payout can only be approved while requested.');
  END IF;

  INSERT INTO public.payout_events (payout_id, event_type, actor_id, actor_role, metadata)
  VALUES (p_payout_id, 'approved', v_actor, 'admin', '{}'::jsonb);

  RETURN jsonb_build_object('success', true, 'payout_id', p_payout_id, 'status', 'approved');
END;
$$;

REVOKE ALL ON FUNCTION public.approve_partner_payout(UUID, UUID) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.approve_partner_payout(UUID, UUID) TO authenticated, service_role;


CREATE OR REPLACE FUNCTION public.reject_partner_payout(p_payout_id UUID, p_admin_id UUID, p_reason TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller    UUID;
  v_auth_role TEXT;
  v_is_priv   BOOLEAN;
  v_actor     UUID;
BEGIN
  BEGIN
    v_caller    := auth.uid();
    v_auth_role := auth.role();
  EXCEPTION WHEN OTHERS THEN
    v_caller    := NULL;
    v_auth_role := NULL;
  END;

  v_is_priv := (COALESCE(v_auth_role, '') = 'service_role' OR session_user IN ('postgres', 'supabase_admin'));

  IF NOT v_is_priv THEN
    IF v_caller IS NULL OR NOT public.is_admin(v_caller) THEN
      RAISE EXCEPTION 'Administrative access required.';
    END IF;
    v_actor := v_caller;
  ELSE
    v_actor := COALESCE(v_caller, p_admin_id);
    IF v_actor IS NOT NULL AND NOT public.is_admin(v_actor) THEN
      RAISE EXCEPTION 'Administrative access required.';
    END IF;
  END IF;

  PERFORM 1 FROM public.payouts WHERE id = p_payout_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payout not found.');
  END IF;

  UPDATE public.payouts
     SET status = 'rejected',
         rejection_reason = COALESCE(p_reason, 'Rejected by administrator'),
         rejected_by = v_actor,
         rejected_at = now(),
         updated_at = now()
   WHERE id = p_payout_id AND status IN ('requested', 'approved');

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payout can only be rejected while requested or approved.');
  END IF;

  -- Release every allocated earning back to eligible
  UPDATE public.payout_allocations
     SET status = 'released',
         updated_at = now()
   WHERE payout_id = p_payout_id AND status = 'allocated';

  UPDATE public.partner_earnings pe
     SET status = 'eligible'
    FROM public.payout_allocations pa
   WHERE pa.payout_id = p_payout_id
     AND pa.earning_id = pe.id
     AND pa.status = 'released'
     AND pe.status = 'reserved';

  -- Un-settle any clawbacks/restitutions linked to this payout back to pending
  UPDATE public.payout_adjustments
     SET status = 'pending',
         settled_at = NULL,
         settled_payout_id = NULL
   WHERE settled_payout_id = p_payout_id;

  INSERT INTO public.payout_events (payout_id, event_type, actor_id, actor_role, metadata)
  VALUES (p_payout_id, 'rejected', v_actor, 'admin',
          jsonb_build_object('reason', COALESCE(p_reason, '')));

  INSERT INTO public.payout_events (payout_id, event_type, actor_id, actor_role, metadata)
  VALUES (p_payout_id, 'released', v_actor, 'admin',
          jsonb_build_object('reason', 'Rejected payout released allocations and un-settled deductions'));

  RETURN jsonb_build_object('success', true, 'payout_id', p_payout_id, 'status', 'rejected');
END;
$$;

REVOKE ALL ON FUNCTION public.reject_partner_payout(UUID, UUID, TEXT) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.reject_partner_payout(UUID, UUID, TEXT) TO authenticated, service_role;


CREATE OR REPLACE FUNCTION public.process_partner_payout(p_payout_id UUID, p_admin_id UUID, p_method TEXT, p_reference TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller    UUID;
  v_auth_role TEXT;
  v_is_priv   BOOLEAN;
  v_actor     UUID;
BEGIN
  BEGIN
    v_caller    := auth.uid();
    v_auth_role := auth.role();
  EXCEPTION WHEN OTHERS THEN
    v_caller    := NULL;
    v_auth_role := NULL;
  END;

  v_is_priv := (COALESCE(v_auth_role, '') = 'service_role' OR session_user IN ('postgres', 'supabase_admin'));

  IF NOT v_is_priv THEN
    IF v_caller IS NULL OR NOT public.is_admin(v_caller) THEN
      RAISE EXCEPTION 'Administrative access required.';
    END IF;
    v_actor := v_caller;
  ELSE
    v_actor := COALESCE(v_caller, p_admin_id);
    IF v_actor IS NOT NULL AND NOT public.is_admin(v_actor) THEN
      RAISE EXCEPTION 'Administrative access required.';
    END IF;
  END IF;

  IF p_method IS NOT NULL AND p_method NOT IN ('BANK_TRANSFER', 'UPI', 'CASH', 'OTHER') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid payment method.');
  END IF;

  PERFORM 1 FROM public.payouts WHERE id = p_payout_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payout not found.');
  END IF;

  UPDATE public.payouts
     SET status = 'processing',
         payment_method = COALESCE(p_method, payment_method),
         payment_reference = COALESCE(p_reference, payment_reference),
         processed_by = v_actor,
         processed_at = now(),
         updated_at = now()
   WHERE id = p_payout_id AND status = 'approved';

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payout can only be processed while approved.');
  END IF;

  INSERT INTO public.payout_events (payout_id, event_type, actor_id, actor_role, metadata)
  VALUES (p_payout_id, 'processing', v_actor, 'admin',
          jsonb_build_object('method', COALESCE(p_method, ''), 'reference', COALESCE(p_reference, '')));

  RETURN jsonb_build_object('success', true, 'payout_id', p_payout_id, 'status', 'processing');
END;
$$;

REVOKE ALL ON FUNCTION public.process_partner_payout(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.process_partner_payout(UUID, UUID, TEXT, TEXT) TO authenticated, service_role;


CREATE OR REPLACE FUNCTION public.mark_partner_payout_paid(p_payout_id UUID, p_admin_id UUID, p_method TEXT, p_reference TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller    UUID;
  v_auth_role TEXT;
  v_is_priv   BOOLEAN;
  v_actor     UUID;
BEGIN
  BEGIN
    v_caller    := auth.uid();
    v_auth_role := auth.role();
  EXCEPTION WHEN OTHERS THEN
    v_caller    := NULL;
    v_auth_role := NULL;
  END;

  v_is_priv := (COALESCE(v_auth_role, '') = 'service_role' OR session_user IN ('postgres', 'supabase_admin'));

  IF NOT v_is_priv THEN
    IF v_caller IS NULL OR NOT public.is_admin(v_caller) THEN
      RAISE EXCEPTION 'Administrative access required.';
    END IF;
    v_actor := v_caller;
  ELSE
    v_actor := COALESCE(v_caller, p_admin_id);
    IF v_actor IS NOT NULL AND NOT public.is_admin(v_actor) THEN
      RAISE EXCEPTION 'Administrative access required.';
    END IF;
  END IF;

  IF p_method IS NOT NULL AND p_method NOT IN ('BANK_TRANSFER', 'UPI', 'CASH', 'OTHER') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid payment method.');
  END IF;

  PERFORM 1 FROM public.payouts WHERE id = p_payout_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payout not found.');
  END IF;

  UPDATE public.payouts
     SET status = 'paid',
         payment_method = COALESCE(p_method, payment_method),
         payment_reference = COALESCE(p_reference, payment_reference),
         paid_by = v_actor,
         paid_at = now(),
         updated_at = now()
   WHERE id = p_payout_id AND status IN ('approved', 'processing');

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payout can only be marked paid while approved or processing.');
  END IF;

  UPDATE public.payout_allocations
     SET status = 'paid',
         updated_at = now()
   WHERE payout_id = p_payout_id AND status = 'allocated';

  UPDATE public.partner_earnings pe
     SET status = 'paid'
    FROM public.payout_allocations pa
   WHERE pa.payout_id = p_payout_id
     AND pa.earning_id = pe.id
     AND pa.status = 'paid'
     AND pe.status = 'reserved';

  INSERT INTO public.payout_events (payout_id, event_type, actor_id, actor_role, metadata)
  VALUES (p_payout_id, 'paid', v_actor, 'admin',
          jsonb_build_object('method', COALESCE(p_method, ''), 'reference', COALESCE(p_reference, '')));

  RETURN jsonb_build_object('success', true, 'payout_id', p_payout_id, 'status', 'paid');
END;
$$;

REVOKE ALL ON FUNCTION public.mark_partner_payout_paid(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.mark_partner_payout_paid(UUID, UUID, TEXT, TEXT) TO authenticated, service_role;


CREATE OR REPLACE FUNCTION public.cancel_partner_payout_request(p_payout_id UUID, p_partner_id UUID, p_reason TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller            UUID;
  v_auth_role         TEXT;
  v_is_priv           BOOLEAN;
  v_actor             UUID;
  v_payout_partner_id UUID;
BEGIN
  BEGIN
    v_caller    := auth.uid();
    v_auth_role := auth.role();
  EXCEPTION WHEN OTHERS THEN
    v_caller    := NULL;
    v_auth_role := NULL;
  END;

  v_is_priv := (COALESCE(v_auth_role, '') = 'service_role' OR session_user IN ('postgres', 'supabase_admin'));

  IF NOT v_is_priv AND v_caller IS NULL THEN
    RAISE EXCEPTION 'Unauthorized.';
  END IF;

  SELECT partner_id INTO v_payout_partner_id
    FROM public.payouts
   WHERE id = p_payout_id
     FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Payout not found.');
  END IF;

  IF NOT v_is_priv THEN
    v_actor := v_caller;
  ELSE
    v_actor := COALESCE(v_caller, p_partner_id);
  END IF;

  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'Unauthorized.';
  END IF;

  IF NOT public.is_admin(v_actor) AND v_payout_partner_id IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'Unauthorized: cannot cancel another professional''s payout.';
  END IF;

  UPDATE public.payouts
     SET status = 'cancelled',
         cancellation_reason = COALESCE(p_reason, 'Cancelled by requester'),
         cancelled_by = v_actor,
         cancelled_at = now(),
         updated_at = now()
   WHERE id = p_payout_id AND status IN ('requested', 'approved');

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'Only requested or approved payouts can be cancelled.');
  END IF;

  -- Release allocations
  UPDATE public.payout_allocations
     SET status = 'released',
         updated_at = now()
   WHERE payout_id = p_payout_id AND status = 'allocated';

  UPDATE public.partner_earnings pe
     SET status = 'eligible'
    FROM public.payout_allocations pa
   WHERE pa.payout_id = p_payout_id
     AND pa.earning_id = pe.id
     AND pa.status = 'released'
     AND pe.status = 'reserved';

  -- Un-settle any clawbacks/restitutions linked to this payout back to pending
  UPDATE public.payout_adjustments
     SET status = 'pending',
         settled_at = NULL,
         settled_payout_id = NULL
   WHERE settled_payout_id = p_payout_id;

  INSERT INTO public.payout_events (payout_id, event_type, actor_id, actor_role, metadata)
  VALUES (p_payout_id, 'cancelled', v_actor,
          CASE WHEN public.is_admin(v_actor) THEN 'admin' ELSE 'partner' END,
          jsonb_build_object('reason', COALESCE(p_reason, '')));

  INSERT INTO public.payout_events (payout_id, event_type, actor_id, actor_role, metadata)
  VALUES (p_payout_id, 'released', v_actor, 'system',
          jsonb_build_object('reason', 'Cancelled payout released allocations and un-settled deductions'));

  RETURN jsonb_build_object('success', true, 'payout_id', p_payout_id, 'status', 'cancelled');
END;
$$;

REVOKE ALL ON FUNCTION public.cancel_partner_payout_request(UUID, UUID, TEXT) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.cancel_partner_payout_request(UUID, UUID, TEXT) TO authenticated, service_role;


CREATE OR REPLACE FUNCTION public.add_partner_payout_adjustment(
  p_partner_id UUID,
  p_payout_id  UUID,
  p_kind       TEXT,
  p_amount     NUMERIC,
  p_reason     TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller    UUID;
  v_auth_role TEXT;
  v_is_priv   BOOLEAN;
  v_actor     UUID;
  v_amount    NUMERIC(10, 2);
  v_adj_id    UUID;
BEGIN
  BEGIN
    v_caller    := auth.uid();
    v_auth_role := auth.role();
  EXCEPTION WHEN OTHERS THEN
    v_caller    := NULL;
    v_auth_role := NULL;
  END;

  v_is_priv := (COALESCE(v_auth_role, '') = 'service_role' OR session_user IN ('postgres', 'supabase_admin'));

  IF NOT v_is_priv AND (v_caller IS NULL OR NOT public.is_admin(v_caller)) THEN
    RAISE EXCEPTION 'Administrative access required.';
  END IF;

  v_actor := v_caller;

  IF p_kind NOT IN ('clawback', 'restitution', 'admin') THEN
    RETURN jsonb_build_object('success', false, 'error', 'Invalid adjustment kind.');
  END IF;

  IF p_amount IS NULL OR p_amount = 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'Amount must be non-zero.');
  END IF;

  IF p_reason IS NULL OR TRIM(p_reason) = '' THEN
    RETURN jsonb_build_object('success', false, 'error', 'A reason is required.');
  END IF;

  -- Normalize: clawbacks are always stored negative; restitution/admin positive.
  IF p_kind = 'clawback' THEN
    v_amount := -ABS(p_amount);
  ELSE
    v_amount := ABS(p_amount);
  END IF;

  INSERT INTO public.payout_adjustments (payout_id, partner_id, kind, amount, reason, status, actor_id)
  VALUES (p_payout_id, p_partner_id, p_kind, v_amount, TRIM(p_reason), 'pending', v_actor)
  RETURNING id INTO v_adj_id;

  IF p_payout_id IS NOT NULL THEN
    INSERT INTO public.payout_events (payout_id, event_type, actor_id, actor_role, metadata)
    VALUES (p_payout_id, 'clawback', v_actor, 'admin',
            jsonb_build_object('kind', p_kind, 'amount', v_amount, 'reason', TRIM(p_reason)));
  END IF;

  RETURN jsonb_build_object('success', true, 'adjustment_id', v_adj_id, 'amount', v_amount);
END;
$$;

REVOKE ALL ON FUNCTION public.add_partner_payout_adjustment(UUID, UUID, TEXT, NUMERIC, TEXT) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.add_partner_payout_adjustment(UUID, UUID, TEXT, NUMERIC, TEXT) TO authenticated, service_role;


-- ─── 6. FIX handle_partner_earning_reverse() POST-PAID CLAWBACK ──────────────

CREATE OR REPLACE FUNCTION public.handle_partner_earning_reverse()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_earning_id     UUID;
  v_earning_status VARCHAR(20);
  v_earning_amount NUMERIC(10, 2);
  v_is_cash        BOOLEAN;
  v_alloc          RECORD;
  v_payout_status  VARCHAR(20);
  v_released_count INT := 0;
  v_adj            RECORD;
BEGIN
  SELECT id, status, partner_earning_amount, is_cash
    INTO v_earning_id, v_earning_status, v_earning_amount, v_is_cash
    FROM public.partner_earnings
   WHERE booking_id = NEW.id;

  IF v_earning_id IS NULL THEN
    RETURN NEW; -- no snapshot
  END IF;

  IF v_earning_status = 'reversed' THEN
    RETURN NEW;
  END IF;

  -- ── Case Cash Booking ──
  IF v_is_cash THEN
    UPDATE public.partner_earnings
       SET status = 'reversed',
           reversal_reason = 'Cash booking ' || NEW.status || ' after completion',
           reversed_at = now()
     WHERE id = v_earning_id;

    -- Handle commission adjustment: cancel pending clawbacks or restitute settled ones
    FOR v_adj IN
      SELECT id, status, amount, settled_at
        FROM public.payout_adjustments
       WHERE booking_id = NEW.id AND kind = 'clawback'
    LOOP
      IF v_adj.status = 'pending' AND v_adj.settled_at IS NULL THEN
        UPDATE public.payout_adjustments
           SET status = 'cancelled',
               reason = reason || ' (Cancelled: booking reversed)'
         WHERE id = v_adj.id;
      ELSIF v_adj.status = 'settled' OR v_adj.settled_at IS NOT NULL THEN
        -- If commission was already deducted from a payout, grant restitution
        INSERT INTO public.payout_adjustments (
          payout_id, partner_id, booking_id, kind, amount, reason, status, actor_id
        ) VALUES (
          NULL,
          NEW.partner_id,
          NEW.id,
          'restitution',
          ABS(v_adj.amount),
          'Restitution of commission for reversed cash booking #' || SUBSTRING(NEW.id::text, 1, 8),
          'pending',
          NULL
        );
      END IF;
    END LOOP;

    RETURN NEW;
  END IF;

  -- ── Case Online Booking: still available (eligible) ──
  IF v_earning_status = 'eligible' THEN
    UPDATE public.partner_earnings
       SET status = 'reversed',
           reversal_reason = 'Booking ' || NEW.status || ' after completion',
           reversed_at = now()
     WHERE id = v_earning_id;
    RETURN NEW;
  END IF;

  -- ── Case Online Booking: reserved or already paid inside a payout ──
  SELECT pa.id, pa.payout_id, pa.status, po.status
    INTO v_alloc.id, v_alloc.payout_id, v_alloc.status, v_payout_status
    FROM public.payout_allocations pa
    JOIN public.payouts po ON po.id = pa.payout_id
   WHERE pa.earning_id = v_earning_id
     AND pa.status IN ('allocated', 'paid')
   ORDER BY pa.created_at DESC
   LIMIT 1;

  IF NOT FOUND THEN
    UPDATE public.partner_earnings
       SET status = 'reversed',
           reversal_reason = 'Booking ' || NEW.status || ' after completion',
           reversed_at = now()
     WHERE id = v_earning_id;
    RETURN NEW;
  END IF;

  UPDATE public.partner_earnings
     SET status = 'reversed',
         reversal_reason = 'Booking ' || NEW.status || ' after completion',
         reversed_at = now()
   WHERE id = v_earning_id;

  UPDATE public.payout_allocations
     SET status = 'reversed',
         updated_at = now()
   WHERE id = v_alloc.id;

  -- Note: mark_partner_payout_paid() transitions allocation status from 'allocated' to 'paid'.
  -- Leave booking_id NULL here (matching 20261001010000) so an online booking that also
  -- generated a booking-scoped cash-quote clawback is not skipped by uq_payout_adjustments_booking_kind.
  -- Idempotency is already enforced by v_earning_status = 'reversed' above.
  IF v_alloc.status IN ('allocated', 'paid') AND v_payout_status = 'paid' THEN
    INSERT INTO public.payout_adjustments (
      payout_id, partner_id, kind, amount, reason, status, actor_id
    ) VALUES (
      v_alloc.payout_id, NEW.partner_id, 'clawback', -v_earning_amount,
      'Clawback — booking ' || SUBSTRING(NEW.id::text, 1, 8) || ' reversed (' || NEW.status || ') after payout was paid',
      'pending',
      NULL
    );

    INSERT INTO public.payout_events (payout_id, event_type, actor_id, actor_role, metadata)
    VALUES (v_alloc.payout_id, 'clawback', NULL, 'system',
            jsonb_build_object('earning_id', v_earning_id, 'amount', v_earning_amount,
                               'reason', 'Booking reversed after paid payout'));

    RETURN NEW;
  END IF;

  IF v_payout_status IN ('requested', 'approved', 'processing') THEN
    UPDATE public.payouts
       SET status = 'cancelled',
           cancellation_reason = 'Booking reversed after payout request',
           cancelled_by = NULL,
           cancelled_at = now(),
           updated_at = now()
     WHERE id = v_alloc.payout_id
       AND status IN ('requested', 'approved', 'processing');

    INSERT INTO public.payout_events (payout_id, event_type, actor_id, actor_role, metadata)
    VALUES (v_alloc.payout_id, 'cancelled', NULL, 'system',
            jsonb_build_object('earning_id', v_earning_id,
                               'reason', 'Booking ' || NEW.status || ' after completion'));

    -- Release unaffected allocations
    SELECT COUNT(*) INTO v_released_count
      FROM public.payout_allocations nick
      JOIN public.partner_earnings pe_nick ON pe_nick.id = nick.earning_id
     WHERE nick.payout_id = v_alloc.payout_id
       AND nick.earning_id <> v_earning_id
       AND nick.status = 'allocated'
       AND pe_nick.status = 'reserved';

    UPDATE public.payout_allocations nick
       SET status = 'released',
           updated_at = now()
      FROM public.partner_earnings pe_nick
     WHERE nick.payout_id = v_alloc.payout_id
       AND nick.earning_id = pe_nick.id
       AND nick.earning_id <> v_earning_id
       AND nick.status = 'allocated'
       AND pe_nick.status = 'reserved';

    UPDATE public.partner_earnings pe
       SET status = 'eligible'
      FROM public.payout_allocations pa
     WHERE pa.payout_id = v_alloc.payout_id
       AND pa.earning_id = pe.id
       AND pa.earning_id <> v_earning_id
       AND pa.status = 'released'
       AND pe.status = 'reserved';

    -- Un-settle any clawbacks/restitutions linked to this cancelled payout
    UPDATE public.payout_adjustments
       SET status = 'pending',
           settled_at = NULL,
           settled_payout_id = NULL
     WHERE settled_payout_id = v_alloc.payout_id;

    IF v_released_count > 0 THEN
      INSERT INTO public.payout_events (payout_id, event_type, actor_id, actor_role, metadata)
      VALUES (v_alloc.payout_id, 'released', NULL, 'system',
              jsonb_build_object('released_allocations', v_released_count));
    END IF;
  END IF;

  RETURN NEW;
END;
$$;
