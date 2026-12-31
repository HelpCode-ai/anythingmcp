-- Workspaces that are kept although their contract or trial ended (#2286).
-- Additive: a new, empty table and its foreign key. No existing row changes.
CREATE TABLE "workspace_keep_list" (
    "organization_id" TEXT NOT NULL,
    "keep_until" DATE NOT NULL,
    "reason" TEXT NOT NULL,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "workspace_keep_list_pkey" PRIMARY KEY ("organization_id")
);

ALTER TABLE "workspace_keep_list" ADD CONSTRAINT "workspace_keep_list_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;
