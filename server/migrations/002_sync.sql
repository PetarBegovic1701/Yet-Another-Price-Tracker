-- Sync support.
--
-- 1. Commit-ordered revs. Every write to a synced table takes one transaction-level
--    advisory lock before it draws its rev, and holds it until commit. So revs become
--    visible in increasing order: a reader that has seen rev N will never later find a
--    newly committed row with a rev below N. Writers are serialized, which is fine for
--    a single-household server.
-- 2. `_rev` is the client's copy of the row's rev. It never belongs in stored data.

CREATE OR REPLACE FUNCTION touch_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(7302215);
  NEW.data := NEW.data - '_rev';
  NEW.rev := nextval('change_rev');
  NEW.updated_at := now();
  RETURN NEW;
END $$;
