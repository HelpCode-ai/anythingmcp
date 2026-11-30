-- Server-side dashboard sign-out (#1949): the `jti` of a dashboard token ended
-- by POST /api/auth/logout, kept until the token would have expired.
-- Additive: a new table, its indexes and foreign key. No existing row changes.
CREATE TABLE "revoked_dashboard_tokens" (
    "jti" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "revoked_dashboard_tokens_pkey" PRIMARY KEY ("jti")
);

CREATE INDEX "revoked_dashboard_tokens_user_id_idx" ON "revoked_dashboard_tokens"("user_id");

CREATE INDEX "revoked_dashboard_tokens_expires_at_idx" ON "revoked_dashboard_tokens"("expires_at");

ALTER TABLE "revoked_dashboard_tokens" ADD CONSTRAINT "revoked_dashboard_tokens_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
