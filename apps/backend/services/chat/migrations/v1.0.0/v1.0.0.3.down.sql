-- A rollback must never silently remove a document.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM memory_documents) THEN
        RAISE EXCEPTION 'Archive the memory documents before rolling back';
    END IF;
END $$;
DROP TABLE memory_documents;
ALTER TABLE retired_user_memories RENAME TO user_memories;
