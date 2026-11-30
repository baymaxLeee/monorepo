-- Admission starts a logical Turn. The (thread_id, ordinal) index orders its history.
ALTER TABLE public.thread_turns DROP COLUMN created_at;

-- Detached fork messages own their snapshots. Attached messages read the Turn timestamps.
UPDATE public.thread_items
SET content = content #- '{metadata,startedAt}' #- '{metadata,finishedAt}'
WHERE turn_id IS NOT NULL AND content->'metadata' ?| ARRAY['startedAt', 'finishedAt'];
