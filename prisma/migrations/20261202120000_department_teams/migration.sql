-- Per-department Microsoft Teams updates: an on/off switch, and the department's own flow link (a secret, kept apart).
ALTER TABLE "departments" ADD COLUMN "teams_enabled" BOOLEAN NOT NULL DEFAULT false;
-- Maintenance already posts to Teams through the server settings: keep it on.
UPDATE "departments" SET "teams_enabled" = true WHERE lower("name") = 'maintenance';

CREATE TABLE "department_teams_links" (
    "department_id" TEXT NOT NULL,
    "webhook_url" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "department_teams_links_pkey" PRIMARY KEY ("department_id")
);

ALTER TABLE "department_teams_links" ADD CONSTRAINT "department_teams_links_department_id_fkey" FOREIGN KEY ("department_id") REFERENCES "departments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
