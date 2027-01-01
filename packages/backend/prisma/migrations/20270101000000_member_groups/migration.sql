-- Groups of people in usage reports (#2249): a label per person and month,
-- for example a department. Additive: two new tables, no existing row changes.
-- CreateTable
CREATE TABLE "member_groups" (
    "id" TEXT NOT NULL,
    "organization_id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "deleted_from" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "member_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "member_group_assignments" (
    "organization_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "start_month" TEXT NOT NULL,
    "group_id" TEXT,

    CONSTRAINT "member_group_assignments_pkey" PRIMARY KEY ("organization_id","user_id","start_month")
);

-- CreateIndex
CREATE UNIQUE INDEX "member_groups_organization_id_name_key" ON "member_groups"("organization_id", "name");

-- CreateIndex
CREATE INDEX "member_group_assignments_user_id_idx" ON "member_group_assignments"("user_id");

-- CreateIndex
CREATE INDEX "member_group_assignments_group_id_idx" ON "member_group_assignments"("group_id");

-- AddForeignKey
ALTER TABLE "member_groups" ADD CONSTRAINT "member_groups_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "member_group_assignments" ADD CONSTRAINT "member_group_assignments_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "member_group_assignments" ADD CONSTRAINT "member_group_assignments_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "member_group_assignments" ADD CONSTRAINT "member_group_assignments_group_id_fkey" FOREIGN KEY ("group_id") REFERENCES "member_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

