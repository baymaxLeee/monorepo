-- Align persisted Runtime model identifiers with the Admin provider contract.

ALTER TABLE public.threads ALTER COLUMN model TYPE varchar(128);
ALTER TABLE public.thread_turns ALTER COLUMN model TYPE varchar(128);
