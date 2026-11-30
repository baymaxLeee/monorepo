CREATE TABLE agent_plugin_catalog_state (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    generation bigint NOT NULL CHECK (generation > 0),
    updated_at timestamptz NOT NULL
);

INSERT INTO agent_plugin_catalog_state (singleton, generation, updated_at)
VALUES (true, 1, now());
