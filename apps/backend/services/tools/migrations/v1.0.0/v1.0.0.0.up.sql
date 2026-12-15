CREATE TABLE public.tasks (
    id varchar(32) NOT NULL,
    type varchar(64) NOT NULL,
    status varchar(20) NOT NULL,
    owner_service varchar(40) NOT NULL,
    owner_ref varchar(80) NOT NULL,
    workflow_run_id varchar(64),
    cleanup_pending boolean NOT NULL DEFAULT false,
    payload jsonb NOT NULL,
    result jsonb,
    progress jsonb,
    error text,
    created_at timestamp(6) with time zone NOT NULL,
    updated_at timestamp(6) with time zone NOT NULL,
    finished_at timestamp(6) with time zone,
    CONSTRAINT tasks_pkey PRIMARY KEY (id),
    CONSTRAINT tasks_status_check CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled'))
);

CREATE UNIQUE INDEX ux_tasks_owner ON public.tasks (owner_service, owner_ref);
CREATE INDEX ix_tasks_workflow_run_id ON public.tasks (workflow_run_id);
