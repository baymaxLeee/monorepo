-- Adopt the new defaults on previously seeded catalogs, keeping explicit restrictions and installations.
WITH changed AS (
    UPDATE agent_plugin_catalog
    SET install_policy = 'installed-by-default', updated_at = now()
    WHERE id IN ('knowledge@platform', 'canvas@platform')
      AND source = 'system' AND trust = 'system'
      AND install_policy = 'available' AND listed AND availability = 'available'
    RETURNING id
)
UPDATE agent_plugin_catalog_state
SET generation = generation + 1, updated_at = now()
WHERE singleton AND EXISTS (SELECT 1 FROM changed);
