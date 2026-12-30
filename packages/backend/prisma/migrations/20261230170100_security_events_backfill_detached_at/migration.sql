-- Mark the events whose workspace or account was deleted before the trigger of the
-- previous migration existed.
--
-- When that happened is not known, only that it was after the event was written.
-- The event's own time is therefore used: a period counted from it never ends
-- later than one counted from the deletion.
--
-- Most event types are always written with a workspace, so a missing one means it
-- was deleted (or that the user belonged to no workspace at that moment, which
-- cannot be told apart). The exceptions:
UPDATE "security_events" AS e
SET "detached_at" = e."created_at"
WHERE e."organization_id" IS NULL
  AND e."detached_at" IS NULL
  AND CASE
    -- Never has a workspace: the person is not known yet.
    WHEN e."event" = 'SOCIAL_LOGIN_FAILED' THEN false
    -- An address without an account carries its hash; with an account, the workspace.
    WHEN e."event" IN ('PASSWORD_LOGIN_FAILED', 'SIGN_IN_PAUSED')
      THEN e."metadata" ->> 'emailHash' IS NULL
    -- Has a workspace once the identity provider is known.
    WHEN e."event" IN ('SSO_LOGIN_FAILED', 'SCIM_AUTH_FAILED')
      THEN e."metadata" ->> 'providerId' IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM "identity_providers" p WHERE p."id" = e."metadata" ->> 'providerId'
        )
    -- Written without a workspace on purpose, about an account: detached once
    -- that account is gone.
    WHEN e."event" = 'TOKEN_REJECTED'
      OR (e."event" = 'SESSIONS_REVOKED' AND e."metadata" ->> 'reason' = 'password_reset')
      THEN e."actor_type" = 'USER' AND e."actor_user_id" IS NULL AND e."target_user_id" IS NULL
    ELSE true
  END;
