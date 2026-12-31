-- For the retention job. Built without locking security_events for writes.
-- CONCURRENTLY cannot run inside a transaction block, so this migration holds this
-- one statement only.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "security_events_detached_at_idx" ON "security_events"("detached_at");
