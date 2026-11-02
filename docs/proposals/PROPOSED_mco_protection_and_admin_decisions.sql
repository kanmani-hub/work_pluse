-- =============================================================================================
-- PROPOSED (NOT APPLIED) — Missing clock-out protection and Admin-only ₹ decisions (2026-11-02)
-- =============================================================================================
-- Apply AFTER docs/proposals/PROPOSED_missing_clock_out_workflow.sql (it redefines two of its functions)
-- and after supabase/migrations up to 20261102090000. Staging first. Rollback at the end of this file.
--
-- Fixes (audit 2026-11-02):
--  * System-caused missing clock-outs are never chargeable. Evidence per incident, never employee codes:
--      CLOCK_OUT_ATTEMPT_NOT_COMPLETED          a CLOCK_OUT location check (made just before every clock-out
--                                               request) exists in the session, but no clock-out was saved;
--      CLOCK_OUT_BLOCKED_DURING_AUTOMATIC_BREAK the day ended inside an automatic break (still open, or closed
--                                               by the server at shift end / clock-out) on a date covered by a
--                                               recorded system incident window (attendance_system_incidents).
--    Same rule as src/services/attendance/missingClockOutRules.systemCausedMissingClockOut.
--  * The ₹ deduction is an Admin decision: apply_missing_clock_out_deduction is ADMIN-only; an HR rejection
--    records the rejection but no deduction ("awaiting an Admin decision"); an Admin then applies it.
--  * No double charge: a day decided in a payroll flag (Apply / Waive) cannot be charged by the workflow,
--    and a payroll flag cannot APPLY a day the workflow already charged (MCO-DED reference exists).
--  * Payroll review decisions (payroll.remarks.reviewResolutions: Apply / Waive of any flag) can be added or
--    changed only by an ADMIN, in their own name, with a note — also through the API and inside
--    replace_payroll_calculation. Trusted server code without a signed-in user is not restricted.
-- =============================================================================================

BEGIN;

-- ---------------------------------------------------------------------------- 12. system incident windows
CREATE TABLE IF NOT EXISTS public.attendance_system_incidents (
  id           UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  kind         TEXT NOT NULL CHECK (kind IN ('CLOCK_OUT_UNAVAILABLE_DURING_AUTOMATIC_BREAK')),
  starts_on    DATE NOT NULL,
  ends_on      DATE,
  description  TEXT NOT NULL CHECK (length(trim(description)) > 0),
  recorded_by  UUID REFERENCES public.employees(id),
  recorded_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_on IS NULL OR ends_on >= starts_on)
);
ALTER TABLE public.attendance_system_incidents ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "View system incidents" ON public.attendance_system_incidents;
CREATE POLICY "View system incidents" ON public.attendance_system_incidents FOR SELECT TO authenticated
  USING (public.get_auth_role() IN ('ADMIN', 'HR'));
DROP POLICY IF EXISTS "Admin records system incidents" ON public.attendance_system_incidents;
CREATE POLICY "Admin records system incidents" ON public.attendance_system_incidents FOR INSERT TO authenticated
  WITH CHECK (public.get_auth_role() = 'ADMIN');
DROP POLICY IF EXISTS "Admin closes system incidents" ON public.attendance_system_incidents;
CREATE POLICY "Admin closes system incidents" ON public.attendance_system_incidents FOR UPDATE TO authenticated
  USING (public.get_auth_role() = 'ADMIN') WITH CHECK (public.get_auth_role() = 'ADMIN');
GRANT SELECT, INSERT, UPDATE ON public.attendance_system_incidents TO authenticated;
-- No DELETE policy: incident history is kept.

CREATE OR REPLACE FUNCTION public.guard_attendance_system_incident()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.recorded_by := public.get_auth_employee_id();
    NEW.recorded_at := now();
  ELSE
    -- only the end date (closing the window) and the description may change
    NEW.kind := OLD.kind; NEW.starts_on := OLD.starts_on; NEW.recorded_by := OLD.recorded_by; NEW.recorded_at := OLD.recorded_at;
  END IF;
  INSERT INTO audit_logs (actor_employee_id, action, module, entity_type, entity_id, description, new_values, source)
  VALUES (public.get_auth_employee_id(), CASE WHEN TG_OP = 'INSERT' THEN 'SYSTEM_INCIDENT_RECORDED' ELSE 'SYSTEM_INCIDENT_UPDATED' END,
          'ATTENDANCE', 'attendance_system_incidents', NEW.id,
          format('%s %s – %s: %s', NEW.kind, NEW.starts_on, COALESCE(NEW.ends_on::text, 'open'), NEW.description),
          jsonb_build_object('kind', NEW.kind, 'starts_on', NEW.starts_on, 'ends_on', NEW.ends_on), 'WEB');
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_guard_attendance_system_incident ON public.attendance_system_incidents;
CREATE TRIGGER trg_guard_attendance_system_incident BEFORE INSERT OR UPDATE ON public.attendance_system_incidents
  FOR EACH ROW EXECUTE FUNCTION public.guard_attendance_system_incident();

-- ---------------------------------------------------------------------------- 13. system-caused rule + payroll decisions
CREATE OR REPLACE FUNCTION public.mco_system_cause(p_attendance_id UUID)
RETURNS TEXT LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE a attendance%ROWTYPE; v_next TIMESTAMPTZ;
BEGIN
  SELECT * INTO a FROM attendance WHERE id = p_attendance_id;
  IF a.id IS NULL OR a.clock_in_at IS NULL OR a.clock_out_at IS NOT NULL THEN RETURN NULL; END IF;
  -- employees may only ask about their own days
  IF auth.uid() IS NOT NULL AND COALESCE(public.get_auth_role(), '') NOT IN ('ADMIN', 'HR')
     AND a.employee_id IS DISTINCT FROM public.get_auth_employee_id() THEN RETURN NULL; END IF;
  SELECT min(n.clock_in_at) INTO v_next FROM attendance n WHERE n.employee_id = a.employee_id AND n.clock_in_at > a.clock_in_at;
  IF EXISTS (SELECT 1 FROM location_verification_events v
             WHERE v.employee_id = a.employee_id AND v.verification_type = 'CLOCK_OUT'
               AND v.verified_at >= a.clock_in_at
               AND v.verified_at < LEAST(a.clock_in_at + interval '24 hours', COALESCE(v_next, 'infinity'::timestamptz))) THEN
    RETURN 'CLOCK_OUT_ATTEMPT_NOT_COMPLETED';
  END IF;
  IF EXISTS (SELECT 1 FROM attendance_breaks b
             WHERE b.attendance_id = a.id AND upper(COALESCE(b.break_type, '')) IN ('AUTO_GPS', 'AUTO_TRACKING')
               AND (b.ended_at IS NULL OR upper(COALESCE(b.ended_reason, '')) IN ('SHIFT_END', 'CLOCK_OUT')))
     AND EXISTS (SELECT 1 FROM attendance_system_incidents i
                 WHERE i.kind = 'CLOCK_OUT_UNAVAILABLE_DURING_AUTOMATIC_BREAK'
                   AND i.starts_on <= a.attendance_date AND (i.ends_on IS NULL OR i.ends_on >= a.attendance_date)) THEN
    RETURN 'CLOCK_OUT_BLOCKED_DURING_AUTOMATIC_BREAK';
  END IF;
  RETURN NULL;
END $$;

-- Apply / Waive decisions stored with a payroll calculation (payroll.remarks JSON, key reviewResolutions)
CREATE OR REPLACE FUNCTION public.payroll_review_decisions(p_remarks TEXT)
RETURNS TABLE (work_date TEXT, flag_type TEXT, decision TEXT, decided_by TEXT, note TEXT)
LANGUAGE plpgsql IMMUTABLE SET search_path = public, pg_temp AS $$
DECLARE j JSONB;
BEGIN
  IF p_remarks IS NULL OR left(ltrim(p_remarks), 1) <> '{' THEN RETURN; END IF;
  BEGIN j := p_remarks::jsonb; EXCEPTION WHEN others THEN RETURN; END;
  IF jsonb_typeof(j->'reviewResolutions') IS DISTINCT FROM 'array' THEN RETURN; END IF;
  RETURN QUERY SELECT r->>'date', r->>'type', r->>'decision', r->>'by', r->>'note' FROM jsonb_array_elements(j->'reviewResolutions') r;
END $$;

CREATE OR REPLACE FUNCTION public.mco_payroll_decided(p_employee UUID, p_date DATE)
RETURNS BOOLEAN LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (SELECT 1 FROM payroll p, public.payroll_review_decisions(p.remarks) d
                 WHERE p.employee_id = p_employee AND d.flag_type = 'MISSING_CLOCK_OUT' AND d.work_date = p_date::text)
$$;

CREATE OR REPLACE FUNCTION public.guard_payroll_review_decisions()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE v_old TEXT; v_me UUID; d RECORD; v_att attendance%ROWTYPE; v_changed INT;
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;          -- trusted server code (no signed-in user)
  IF TG_OP = 'UPDATE' THEN v_old := OLD.remarks; END IF;
  SELECT count(*) INTO v_changed FROM (
    (SELECT work_date, flag_type, decision FROM public.payroll_review_decisions(NEW.remarks)
     EXCEPT SELECT work_date, flag_type, decision FROM public.payroll_review_decisions(v_old))
    UNION ALL
    (SELECT work_date, flag_type, decision FROM public.payroll_review_decisions(v_old)
     EXCEPT SELECT work_date, flag_type, decision FROM public.payroll_review_decisions(NEW.remarks))) x;
  IF v_changed = 0 THEN RETURN NEW; END IF;
  v_me := public.get_auth_employee_id();
  IF COALESCE(public.get_auth_role(), '') <> 'ADMIN' OR v_me IS NULL THEN
    RAISE EXCEPTION 'Only an Admin can apply or waive payroll review decisions.' USING ERRCODE = '42501';
  END IF;
  FOR d IN SELECT n.* FROM public.payroll_review_decisions(NEW.remarks) n
           WHERE NOT EXISTS (SELECT 1 FROM public.payroll_review_decisions(v_old) o
                             WHERE o.work_date = n.work_date AND o.flag_type = n.flag_type AND o.decision = n.decision) LOOP
    IF d.decision NOT IN ('APPLY', 'WAIVE') THEN RAISE EXCEPTION 'A decision is Apply or Waive.' USING ERRCODE = '23514'; END IF;
    IF d.decided_by IS DISTINCT FROM v_me::text THEN RAISE EXCEPTION 'A decision must be recorded in your own name.' USING ERRCODE = '42501'; END IF;
    IF COALESCE(trim(d.note), '') = '' THEN RAISE EXCEPTION 'A note is required for every decision.' USING ERRCODE = '23514'; END IF;
    IF d.flag_type = 'MISSING_CLOCK_OUT' AND d.decision = 'APPLY' THEN
      SELECT * INTO v_att FROM attendance WHERE employee_id = NEW.employee_id AND attendance_date = d.work_date::date;
      IF v_att.id IS NULL OR v_att.clock_in_at IS NULL OR v_att.clock_out_at IS NOT NULL THEN
        RAISE EXCEPTION '% is not a missing clock-out.', d.work_date USING ERRCODE = '23514';
      END IF;
      IF public.mco_system_cause(v_att.id) IS NOT NULL THEN
        RAISE EXCEPTION 'Not chargeable: the system prevented the clock-out on % (%).', d.work_date, public.mco_system_cause(v_att.id) USING ERRCODE = '23514';
      END IF;
      IF EXISTS (SELECT 1 FROM payroll_adjustments WHERE reference = 'MCO-DED:' || v_att.id) THEN
        RAISE EXCEPTION '% is already charged through the correction workflow.', d.work_date USING ERRCODE = '23514';
      END IF;
    END IF;
  END LOOP;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public.guard_payroll_review_decisions() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.guard_attendance_system_incident() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mco_payroll_decided(UUID, DATE) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.mco_system_cause(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mco_system_cause(UUID) TO authenticated;
DROP TRIGGER IF EXISTS trg_guard_payroll_review_decisions ON public.payroll;
CREATE TRIGGER trg_guard_payroll_review_decisions BEFORE INSERT OR UPDATE ON public.payroll
  FOR EACH ROW EXECUTE FUNCTION public.guard_payroll_review_decisions();

-- ---------------------------------------------------------------------------- 14. workflow functions (redefined)
CREATE OR REPLACE FUNCTION public.review_missing_clock_out_request(
  p_request_id UUID, p_decision TEXT, p_verified_clock_out TIMESTAMPTZ, p_approved_hours NUMERIC, p_remarks TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_me UUID := public.get_auth_employee_id();
  r overtime_requests%ROWTYPE; a attendance%ROWTYPE; cfg RECORD; ev RECORD;
  v_ded payroll_adjustments%ROWTYPE; v_locked BOOLEAN; v_break NUMERIC; v_worked NUMERIC; v_req NUMERIC;
  v_out JSONB := '{}'::jsonb;
  v_cause TEXT; v_decided BOOLEAN := false;
  v_is_admin BOOLEAN := COALESCE(public.get_auth_role(), '') = 'ADMIN';
BEGIN
  IF public.get_auth_role() NOT IN ('ADMIN', 'HR') OR v_me IS NULL THEN
    RAISE EXCEPTION 'Only an administrator can review missing clock-out requests.' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO r FROM overtime_requests WHERE id = p_request_id FOR UPDATE;   -- second click waits, then sees the decision
  IF r.id IS NULL OR r.request_type <> 'MISSING_CLOCK_OUT' THEN RAISE EXCEPTION 'Request not found.' USING ERRCODE = '23503'; END IF;
  IF r.employee_id = v_me THEN RAISE EXCEPTION 'You cannot review your own request.' USING ERRCODE = '42501'; END IF;
  IF r.status <> 'PENDING' THEN RAISE EXCEPTION 'This request has already been %.', lower(r.status) USING ERRCODE = '23514'; END IF;
  SELECT * INTO a FROM attendance WHERE id = r.attendance_id FOR UPDATE;
  SELECT * INTO cfg FROM public.mco_settings();
  SELECT * INTO v_ded FROM payroll_adjustments WHERE reference = 'MCO-DED:' || r.attendance_id FOR UPDATE;
  PERFORM set_config('workpulse.mco_rpc', 'on', true);

  IF p_decision = 'REJECTED' THEN
    IF p_remarks IS NULL OR trim(p_remarks) = '' THEN RAISE EXCEPTION 'Please give a reason for rejecting.' USING ERRCODE = '23514'; END IF;
    -- 2026-11-02: no deduction when the system prevented the clock-out, when the day was already decided
    -- in a payroll (no second charge), or when the reviewer is not an Admin (the ₹ decision is Admin-only)
    v_cause := public.mco_system_cause(a.id);
    v_decided := public.mco_payroll_decided(a.employee_id, a.attendance_date);
    UPDATE overtime_requests SET status = 'REJECTED', approved_overtime_hours = 0, admin_remarks = trim(p_remarks),
           reviewed_by = v_me, reviewed_at = now() WHERE id = r.id;
    -- No deduction if the employee has meanwhile recorded a real clock-out (the clock-out is no longer missing)
    IF cfg.deduction_enabled AND cfg.deduction_amount > 0 AND v_ded.id IS NULL AND a.clock_out_at IS NULL
       AND v_cause IS NULL AND NOT v_decided AND v_is_admin THEN
      INSERT INTO payroll_adjustments (reference, kind, employee_id, attendance_id, overtime_request_id, work_date, amount, reason, created_by)
      VALUES ('MCO-DED:' || r.attendance_id, 'MISSING_CLOCK_OUT_DEDUCTION', r.employee_id, r.attendance_id, r.id, r.work_date,
              cfg.deduction_amount, 'Missing clock-out correction rejected: ' || trim(p_remarks), v_me)
      ON CONFLICT (reference) DO NOTHING;
      v_out := v_out || jsonb_build_object('deduction', cfg.deduction_amount);
    ELSIF cfg.deduction_enabled AND cfg.deduction_amount > 0 AND v_ded.id IS NULL AND a.clock_out_at IS NULL THEN
      v_out := v_out || jsonb_build_object('deduction_not_recorded',
        CASE WHEN v_cause IS NOT NULL THEN 'system-caused: ' || v_cause
             WHEN v_decided THEN 'already decided in a payroll'
             ELSE 'awaiting an Admin decision' END);
    END IF;
    INSERT INTO audit_logs (actor_employee_id, action, module, entity_type, entity_id, description, old_values, new_values, source)
    VALUES (v_me, 'MISSING_CLOCK_OUT_REJECTED', 'ATTENDANCE', 'overtime_requests', r.id,
      format('Missing clock-out correction for %s rejected. Deduction: %s.', r.work_date,
             CASE WHEN a.clock_out_at IS NOT NULL THEN 'none (clock-out recorded since)'
                  WHEN v_ded.id IS NOT NULL THEN 'already recorded'
                  WHEN v_cause IS NOT NULL THEN 'none (system-caused: ' || v_cause || ')'
                  WHEN v_decided THEN 'none (already decided in a payroll)'
                  WHEN NOT v_is_admin AND cfg.deduction_enabled THEN 'none yet (awaiting an Admin decision)'
                  WHEN cfg.deduction_enabled AND cfg.deduction_amount > 0 THEN cfg.deduction_amount::TEXT ELSE 'none configured' END),
      jsonb_build_object('status', 'PENDING'), jsonb_build_object('status', 'REJECTED', 'remarks', trim(p_remarks)), 'WEB');
    PERFORM set_config('workpulse.mco_rpc', 'off', true);
    RETURN v_out || jsonb_build_object('status', 'REJECTED');
  END IF;

  IF p_decision <> 'APPROVED' THEN RAISE EXCEPTION 'Choose approve or reject.' USING ERRCODE = '23514'; END IF;
  SELECT * INTO ev FROM public.mco_evaluate(a, p_verified_clock_out, cfg.limit_hours);
  IF NOT ev.ok THEN RAISE EXCEPTION '%', ev.error USING ERRCODE = '23514'; END IF;
  IF p_approved_hours IS NULL OR p_approved_hours < 0 OR p_approved_hours <> ROUND(p_approved_hours, 2) THEN
    RAISE EXCEPTION 'Approved overtime must be 0 or more, with at most 2 decimal places.' USING ERRCODE = '23514';
  END IF;
  IF p_approved_hours > r.requested_overtime_hours THEN
    RAISE EXCEPTION 'Cannot approve more than the requested % hours.', r.requested_overtime_hours USING ERRCODE = '23514';
  END IF;
  IF p_approved_hours > ev.eligible_hours THEN
    RAISE EXCEPTION 'Cannot approve more than % hours for the verified clock-out time (limit % h).', ev.eligible_hours, cfg.limit_hours USING ERRCODE = '23514';
  END IF;

  -- Close the attendance at the VERIFIED time (open breaks end at that time, as at a clock-out)
  UPDATE attendance_breaks SET ended_at = p_verified_clock_out,
         duration_minutes = GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (p_verified_clock_out - started_at)) / 60))
   WHERE attendance_id = a.id AND ended_at IS NULL AND COALESCE(break_type, '') <> 'CANCELLED';
  SELECT COALESCE(SUM(duration_minutes), 0) INTO v_break FROM attendance_breaks
   WHERE attendance_id = a.id AND ended_at IS NOT NULL AND COALESCE(break_type, '') <> 'CANCELLED';
  v_worked := GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (p_verified_clock_out - a.clock_in_at)) / 60) - v_break);
  v_req := ROUND(COALESCE(a.required_hours, 0) * 60);
  UPDATE attendance SET clock_out_at = p_verified_clock_out, clock_out_source = 'CORRECTION', is_auto_logged_out = false,
         worked_hours = ROUND(v_worked / 60.0, 2), break_minutes = v_break,
         early_logout_minutes = GREATEST(0, v_req - v_worked), overtime_minutes = 0,
         is_half_day = (v_req > 0 AND v_worked < v_req * 0.5),
         status = CASE WHEN v_req > 0 AND v_worked < v_req * 0.5 THEN 'HALF_DAY' ELSE 'COMPLETED' END,
         updated_at = now()
   WHERE id = a.id;
  INSERT INTO attendance_events (attendance_id, employee_id, event_type, event_at, source, metadata)
  VALUES (a.id, a.employee_id, 'CLOCK_OUT_CORRECTED', p_verified_clock_out, 'ADMIN',
          jsonb_build_object('request_id', r.id, 'claimed_clock_out_at', r.claimed_clock_out_at, 'verified_by', v_me));

  UPDATE overtime_requests SET status = 'APPROVED', approved_overtime_hours = p_approved_hours, verified_clock_out_at = p_verified_clock_out,
         admin_remarks = NULLIF(trim(COALESCE(p_remarks, '')), ''), reviewed_by = v_me, reviewed_at = now()
   WHERE id = r.id;

  -- A deduction already recorded for this case: cancel if unsettled, reverse ONCE if already paid out
  IF v_ded.id IS NOT NULL AND v_ded.status = 'PENDING' THEN
    UPDATE payroll_adjustments SET status = 'CANCELLED', cancelled_at = now() WHERE id = v_ded.id;
    v_out := v_out || jsonb_build_object('deduction_cancelled', v_ded.amount);
  ELSIF v_ded.id IS NOT NULL AND v_ded.status = 'SETTLED' THEN
    INSERT INTO payroll_adjustments (reference, kind, employee_id, attendance_id, overtime_request_id, work_date, amount, reason, created_by)
    VALUES ('MCO-REV:' || r.attendance_id, 'MISSING_CLOCK_OUT_REVERSAL', r.employee_id, r.attendance_id, r.id, r.work_date,
            v_ded.amount, 'Missing clock-out approved after the deduction was applied', v_me)
    ON CONFLICT (reference) DO NOTHING;
    v_out := v_out || jsonb_build_object('deduction_reversed', v_ded.amount);
  END IF;

  -- Overtime of a month whose payroll is already locked is paid as an adjustment in a later payroll
  SELECT EXISTS (SELECT 1 FROM payroll p WHERE p.employee_id = r.employee_id
                 AND p.payroll_year = EXTRACT(YEAR FROM r.work_date) AND p.payroll_month = EXTRACT(MONTH FROM r.work_date)
                 AND p.status IN ('APPROVED', 'PAYMENT_PENDING', 'PAID', 'CLOSED')) INTO v_locked;
  IF p_approved_hours > 0 AND v_locked THEN
    INSERT INTO payroll_adjustments (reference, kind, employee_id, attendance_id, overtime_request_id, work_date, hours, reason, created_by)
    VALUES ('MCO-OT:' || r.id, 'DEFERRED_OVERTIME', r.employee_id, r.attendance_id, r.id, r.work_date,
            p_approved_hours, 'Approved after the payroll for that month was locked', v_me)
    ON CONFLICT (reference) DO NOTHING;
    v_out := v_out || jsonb_build_object('deferred_overtime_hours', p_approved_hours);
  END IF;

  INSERT INTO audit_logs (actor_employee_id, action, module, entity_type, entity_id, description, old_values, new_values, source)
  VALUES (v_me, 'MISSING_CLOCK_OUT_APPROVED', 'ATTENDANCE', 'overtime_requests', r.id,
    format('Missing clock-out for %s approved: verified clock-out %s (claimed %s), %s h overtime approved of %s requested.',
           r.work_date, p_verified_clock_out, r.claimed_clock_out_at, p_approved_hours, r.requested_overtime_hours),
    jsonb_build_object('status', 'PENDING', 'clock_out_at', NULL),
    jsonb_build_object('status', 'APPROVED', 'clock_out_at', p_verified_clock_out, 'approved_hours', p_approved_hours) || v_out, 'WEB');
  PERFORM set_config('workpulse.mco_rpc', 'off', true);
  RETURN v_out || jsonb_build_object('status', 'APPROVED');
END $$;

CREATE OR REPLACE FUNCTION public.apply_missing_clock_out_deduction(p_attendance_id UUID, p_reason TEXT)
RETURNS JSONB LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_me UUID := public.get_auth_employee_id(); a attendance%ROWTYPE; cfg RECORD; v_flag TIMESTAMPTZ; v_id UUID;
BEGIN
  IF COALESCE(public.get_auth_role(), '') <> 'ADMIN' OR v_me IS NULL THEN
    RAISE EXCEPTION 'Only an Admin can apply a missing clock-out deduction.' USING ERRCODE = '42501';
  END IF;
  IF p_reason IS NULL OR trim(p_reason) = '' THEN RAISE EXCEPTION 'Please give a reason.' USING ERRCODE = '23514'; END IF;
  SELECT * INTO a FROM attendance WHERE id = p_attendance_id FOR UPDATE;
  IF a.id IS NULL THEN RAISE EXCEPTION 'Attendance not found.' USING ERRCODE = '23503'; END IF;
  IF a.employee_id = v_me THEN RAISE EXCEPTION 'You cannot decide on your own attendance.' USING ERRCODE = '42501'; END IF;
  SELECT * INTO cfg FROM public.mco_settings();
  v_flag := public.mco_flag_at(a, cfg.grace_hours);
  IF v_flag IS NULL OR now() < v_flag THEN RAISE EXCEPTION 'This attendance is not a missing clock-out.' USING ERRCODE = '23514'; END IF;
  IF EXISTS (SELECT 1 FROM overtime_requests WHERE attendance_id = a.id AND request_type = 'MISSING_CLOCK_OUT' AND status IN ('PENDING', 'APPROVED')) THEN
    RAISE EXCEPTION 'A correction for this day is pending or approved: review it instead.' USING ERRCODE = '23514';
  END IF;
  IF public.mco_system_cause(a.id) IS NOT NULL THEN
    RAISE EXCEPTION 'Not chargeable: the system prevented this clock-out (%).', public.mco_system_cause(a.id) USING ERRCODE = '23514';
  END IF;
  IF public.mco_payroll_decided(a.employee_id, a.attendance_date) THEN
    RAISE EXCEPTION 'This day was already decided in a payroll (Apply / Waive): it cannot be charged again.' USING ERRCODE = '23514';
  END IF;
  IF NOT cfg.deduction_enabled OR cfg.deduction_amount <= 0 THEN
    RAISE EXCEPTION 'No missing clock-out deduction is configured (Payroll Settings).' USING ERRCODE = '23514';
  END IF;
  INSERT INTO payroll_adjustments (reference, kind, employee_id, attendance_id, work_date, amount, reason, created_by)
  VALUES ('MCO-DED:' || a.id, 'MISSING_CLOCK_OUT_DEDUCTION', a.employee_id, a.id, a.attendance_date, cfg.deduction_amount, trim(p_reason), v_me)
  ON CONFLICT (reference) DO NOTHING RETURNING id INTO v_id;
  IF v_id IS NULL THEN RETURN jsonb_build_object('created', false); END IF;   -- already recorded: nothing new
  INSERT INTO audit_logs (actor_employee_id, action, module, entity_type, entity_id, description, new_values, source)
  VALUES (v_me, 'MISSING_CLOCK_OUT_DEDUCTION_APPLIED', 'PAYROLL', 'payroll_adjustments', v_id,
    format('Missing clock-out deduction %s for %s (no correction): %s', cfg.deduction_amount, a.attendance_date, trim(p_reason)),
    jsonb_build_object('attendance_id', a.id, 'amount', cfg.deduction_amount), 'WEB');
  RETURN jsonb_build_object('created', true, 'amount', cfg.deduction_amount);
END $$;

REVOKE ALL ON FUNCTION public.review_missing_clock_out_request(UUID, TEXT, TIMESTAMPTZ, NUMERIC, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.apply_missing_clock_out_deduction(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.review_missing_clock_out_request(UUID, TEXT, TIMESTAMPTZ, NUMERIC, TEXT) TO authenticated;
GRANT EXECUTE ON FUNCTION public.apply_missing_clock_out_deduction(UUID, TEXT) TO authenticated;

COMMIT;

-- ROLLBACK — staging first; keeps all data and history:
--   BEGIN;
--   DROP TRIGGER IF EXISTS trg_guard_payroll_review_decisions ON public.payroll;
--   DROP FUNCTION IF EXISTS public.guard_payroll_review_decisions();
--   -- restore the two workflow functions: re-run ONLY their CREATE OR REPLACE blocks from
--   -- docs/proposals/PROPOSED_missing_clock_out_workflow.sql (sections 6 and 7), then:
--   DROP FUNCTION IF EXISTS public.mco_payroll_decided(UUID, DATE);
--   DROP FUNCTION IF EXISTS public.payroll_review_decisions(TEXT);
--   DROP FUNCTION IF EXISTS public.mco_system_cause(UUID);
--   DROP TRIGGER IF EXISTS trg_guard_attendance_system_incident ON public.attendance_system_incidents;
--   DROP FUNCTION IF EXISTS public.guard_attendance_system_incident();
--   -- keep public.attendance_system_incidents (history); stop writes: REVOKE INSERT, UPDATE ON public.attendance_system_incidents FROM authenticated;
--   COMMIT;
