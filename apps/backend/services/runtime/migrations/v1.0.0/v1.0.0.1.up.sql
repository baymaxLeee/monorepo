CREATE TABLE public.session_program_cursors (
    session_id text NOT NULL,
    call_id text NOT NULL,
    state_json jsonb NOT NULL,
    CONSTRAINT pk_session_program_cursors PRIMARY KEY (session_id, call_id),
    CONSTRAINT fk_session_program_cursors_session FOREIGN KEY (session_id)
        REFERENCES public.sessions (id) ON DELETE CASCADE
);
