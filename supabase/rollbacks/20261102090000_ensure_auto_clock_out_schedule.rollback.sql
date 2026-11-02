-- Rollback of 20261102090000: removes the scheduled job only (the function stays).
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    BEGIN PERFORM cron.unschedule('auto-clock-out'); EXCEPTION WHEN others THEN NULL; END;
  END IF;
END $$;
