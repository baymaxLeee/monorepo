ALTER TABLE public.session_calls
    DROP CONSTRAINT fk_session_calls_3,
    DROP COLUMN output_of_call_id;

ALTER TABLE public.session_deliveries
    ADD COLUMN request_digest text;

ALTER TABLE public.session_turn_attempts
    ADD COLUMN recovery_snapshot_json jsonb;
