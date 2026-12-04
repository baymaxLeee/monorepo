-- Responses disappear through their owning interactions. Check the delivery
-- reference after both branches of the session deletion have finished.
ALTER TABLE public.session_responses
    ALTER CONSTRAINT fk_session_responses_2 DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE public.session_approval_grants
    ADD CONSTRAINT fk_session_approval_grants_session
    FOREIGN KEY (session_id) REFERENCES public.sessions (id) ON DELETE CASCADE;
