-- When a security event lost what it belonged to, so that the events of a deleted
-- workspace can be deleted a fixed time after it.
--
-- The foreign keys are ON DELETE SET NULL: without this mark, an event of a
-- deleted workspace looks like one that never had a workspace.
--
-- A trigger rather than application code: the link is cut by the database, so
-- the mark is set in the same place for every way a workspace or an account is
-- deleted (dashboard, account deletion, SQL by hand, and a backend of the
-- previous version that is still running during an update).
--
-- This migration only marks. What is deleted, and when, is decided by
-- SecurityEventRetentionService; self-hosted keeps everything by default.
ALTER TABLE "security_events" ADD COLUMN "detached_at" TIMESTAMP(3);

CREATE FUNCTION "security_events_mark_detached"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.detached_at IS NULL AND NEW.organization_id IS NULL AND (
    -- The workspace was deleted.
    OLD.organization_id IS NOT NULL
    -- Written without a workspace, and the last account it points at was deleted.
    OR (
      (OLD.actor_user_id IS NOT NULL OR OLD.target_user_id IS NOT NULL)
      AND NEW.actor_user_id IS NULL AND NEW.target_user_id IS NULL
    )
  ) THEN
    -- Prisma stores UTC in timestamps without a time zone.
    NEW.detached_at := now() AT TIME ZONE 'UTC';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "security_events_mark_detached"
  BEFORE UPDATE OF "organization_id", "actor_user_id", "target_user_id" ON "security_events"
  FOR EACH ROW EXECUTE FUNCTION "security_events_mark_detached"();
