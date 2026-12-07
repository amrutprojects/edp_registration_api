-- The follow-up statuses become a list of the Masters (program_options of kind FOLLOW_UP_STATUS), so the program team can
-- add, rename, switch off and delete them. A follow-up keeps the choice's code (a new choice's code is its name: up to 120).

DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'follow_ups'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%status%'
  LOOP
    EXECUTE format('ALTER TABLE follow_ups DROP CONSTRAINT %I', c.conname);
  END LOOP;
END$$;

ALTER TABLE follow_ups ALTER COLUMN status TYPE varchar(120);

-- The four statuses there were, unless the list has them already (the seed adds the same ones to a new database).
INSERT INTO program_options (kind, code, name_en, display_order)
SELECT 'FOLLOW_UP_STATUS', v.code, v.name, v.place
FROM (VALUES ('PENDING', 'Pending follow-up', 10), ('CALLED', 'Follow-up call', 20), ('SECOND_CALL', 'Second follow-up', 30),
             ('FORM_FILLED', 'Form filled', 40)) AS v (code, name, place)
WHERE NOT EXISTS (
  SELECT 1 FROM program_options o
  WHERE o.kind = 'FOLLOW_UP_STATUS' AND (lower(o.code) = lower(v.code) OR lower(o.name_en) = lower(v.name))
);

-- Masters shows whether a status is in use: looked up by it.
CREATE INDEX IF NOT EXISTS ix_follow_ups_status ON follow_ups (status);
