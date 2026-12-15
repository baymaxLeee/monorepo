-- Retire the old execution surface only after pending paid work is reconciled.
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM public.tasks WHERE status IN ('queued','running') OR cleanup_pending) THEN
 RAISE EXCEPTION 'Drain tasks and complete provider cleanup before retiring the worker';
 END IF;
END $$;
ALTER TABLE public.tasks RENAME TO archived_generation_tasks;
UPDATE public.archived_generation_tasks SET payload = payload #- '{provider,accessToken}';
