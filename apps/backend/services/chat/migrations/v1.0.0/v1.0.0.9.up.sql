-- An empty product title allows the shared Runtime title to be displayed.
ALTER TABLE conversations ALTER COLUMN title SET DEFAULT '';
