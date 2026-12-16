-- Canvas owns its session bindings. Keep legacy rows and their provenance.
ALTER TABLE conversations DROP COLUMN canvas_primary;
