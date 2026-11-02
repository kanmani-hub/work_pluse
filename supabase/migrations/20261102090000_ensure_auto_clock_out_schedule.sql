-- =============================================================================================
-- 20261102090000_ensure_auto_clock_out_schedule.sql
-- Root cause (audit 2026-11-02): the live database still runs process_auto_clock_out() from
-- 0015_auto_clock_out.sql, which fails on EVERY run ("settings" is ambiguous) — 0 automatic logouts and
-- 0 missing clock-out flags since go-live. 20261022100000 / 20261028090200 replace the function; this file
-- makes sure the scheduled job exists and calls the schema-qualified function, whatever was (or was not)
-- scheduled by 0015 (0015 scheduled it only if pg_cron was installed at that moment).
-- Idempotent. Without pg_cron nothing is scheduled (NOTICE): run SELECT public.process_auto_clock_out()
-- every 15 minutes as service_role from another scheduler instead.
-- Rollback: supabase/rollbacks/20261102090000_ensure_auto_clock_out_schedule.rollback.sql
-- =============================================================================================
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    BEGIN
      PERFORM cron.unschedule('auto-clock-out');
    EXCEPTION WHEN others THEN NULL;   -- not scheduled yet
    END;
    PERFORM cron.schedule('auto-clock-out', '*/15 * * * *', 'SELECT public.process_auto_clock_out()');
  ELSE
    RAISE NOTICE 'pg_cron is not installed: schedule SELECT public.process_auto_clock_out() every 15 minutes another way';
  END IF;
END $$;
