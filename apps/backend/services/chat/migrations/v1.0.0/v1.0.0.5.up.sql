-- Desktop inference accepts model identifiers up to 200 characters.

ALTER TABLE message_feedback ALTER COLUMN model TYPE varchar(200);
