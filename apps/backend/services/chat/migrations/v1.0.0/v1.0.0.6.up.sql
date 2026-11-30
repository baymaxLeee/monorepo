ALTER TABLE conversations
    ADD COLUMN plugin_bindings_source varchar(32);

UPDATE conversations
SET plugin_bindings_source = CASE
    WHEN jsonb_array_length(plugin_selections_json) = 0 THEN 'none'
    ELSE 'legacy-untrusted'
END;

ALTER TABLE conversations
    ALTER COLUMN plugin_bindings_source SET DEFAULT 'none',
    ALTER COLUMN plugin_bindings_source SET NOT NULL,
    ADD CONSTRAINT conversations_plugin_bindings_source_check CHECK (
        plugin_bindings_source IN ('none', 'trusted-canvas-host', 'legacy-untrusted')
    ),
    ADD CONSTRAINT conversations_plugin_bindings_provenance_check CHECK (
        (jsonb_array_length(plugin_selections_json) = 0 AND plugin_bindings_source = 'none')
        OR (jsonb_array_length(plugin_selections_json) > 0 AND plugin_bindings_source <> 'none')
    );
