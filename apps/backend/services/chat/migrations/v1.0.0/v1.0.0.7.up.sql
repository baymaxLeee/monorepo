-- During a rolling deploy, the previous Chat binary does not write the new
-- provenance column. Classify those inserts in the database so non-empty
-- bindings remain fail-closed instead of either failing the write or becoming
-- trusted implicitly.
CREATE FUNCTION classify_conversation_plugin_bindings_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.plugin_bindings_source IS NULL THEN
        NEW.plugin_bindings_source := CASE
            WHEN jsonb_array_length(NEW.plugin_selections_json) = 0 THEN 'none'
            ELSE 'legacy-untrusted'
        END;
    END IF;
    RETURN NEW;
END
$$;

CREATE TRIGGER conversations_classify_plugin_bindings_source
BEFORE INSERT ON conversations
FOR EACH ROW EXECUTE FUNCTION classify_conversation_plugin_bindings_source();

ALTER TABLE conversations
    ALTER COLUMN plugin_bindings_source DROP DEFAULT;
