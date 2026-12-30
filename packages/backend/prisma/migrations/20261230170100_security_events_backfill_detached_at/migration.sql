-- Mark the events whose account or workspace was deleted before the trigger of the
-- previous migration existed. Only where that is certain: in doubt a row stays
-- unmarked, and only the general period applies to it.
--
-- An empty workspace column proves nothing: most event types were also written for
-- people who belonged to no workspace at that moment. The proof is an empty account
-- column on an event that no version ever wrote without an account: only the
-- foreign key (ON DELETE SET NULL) can have emptied it, so the account is gone.
-- The list below was checked against every version since the table exists. An event
-- type that is not on it stays unmarked, also one added later.
--
-- When the deletion happened is not known, only that it was after the event was
-- written. The event's own time is therefore used: a period counted from it never
-- ends later than one counted from the deletion.
UPDATE "security_events" AS e
SET "detached_at" = e."created_at"
WHERE e."detached_at" IS NULL
  AND e."organization_id" IS NULL
  AND e."actor_user_id" IS NULL
  AND e."target_user_id" IS NULL
  AND (
    -- Always written with the account that did it.
    e."event" IN (
      'CONNECTOR_INSTALLED_VIA_MCP',
      'INVOICE_EMAIL_CHANGED',
      'LEARNING_CHANGED',
      'MCP_GRANT_CHANGED',
      'MCP_GRANT_REVOKED',
      'PASSWORD_LOGIN_SUCCESS',
      'SOCIAL_ACCOUNT_RECLAIMED',
      'SOCIAL_IDENTITY_LINKED',
      'SOCIAL_IDENTITY_UNLINKED',
      'SOCIAL_LOGIN_SUCCESS',
      'SOCIAL_SIGNUP'
    )
    OR (
      e."event" = 'SESSIONS_REVOKED'
      AND e."metadata" ->> 'reason' IN ('password_reset', 'sign_out_everywhere')
    )
    -- USER: the account of the token was known. ANONYMOUS: it was not.
    OR (e."event" = 'TOKEN_REJECTED' AND e."actor_type" = 'USER')
    -- Written either with the account or, without one, with a hash of the address.
    OR (
      e."event" IN ('PASSWORD_LOGIN_FAILED', 'SIGN_IN_PAUSED')
      AND e."metadata" ->> 'surface' IS NOT NULL
      AND e."metadata" ->> 'emailHash' IS NULL
    )
    -- Never has an account, but always the workspace whose trial it is.
    OR e."event" = 'TRIAL_EXTENDED'
  )
  -- An event whose links could not be stored keeps the ids in its metadata, and
  -- one of them may still exist.
  AND NOT EXISTS (
    SELECT 1 FROM "organizations" o
    WHERE o."id" IN (e."metadata" ->> 'organizationId', e."metadata" -> 'unresolved' ->> 'organizationId')
  )
  AND NOT EXISTS (
    SELECT 1 FROM "users" u
    WHERE u."id" IN (e."metadata" -> 'unresolved' ->> 'actorUserId', e."metadata" -> 'unresolved' ->> 'targetUserId')
  );
