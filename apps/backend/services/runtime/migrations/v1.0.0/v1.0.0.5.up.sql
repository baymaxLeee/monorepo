ALTER TABLE public.thread_turns ADD COLUMN duration_ms bigint CHECK (duration_ms >= 0);

UPDATE public.thread_turns
SET duration_ms = GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (completed_at - started_at)) * 1000))::bigint
WHERE completed_at IS NOT NULL;

UPDATE public.thread_items
SET content = jsonb_set(content, '{metadata,durationMs}', to_jsonb(
    GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (
      (content #>> '{metadata,completedAt}')::timestamptz - (content #>> '{metadata,startedAt}')::timestamptz
    )) * 1000))::bigint
))
WHERE turn_id IS NULL AND content->'metadata' ?& ARRAY['fork','startedAt','completedAt'];
