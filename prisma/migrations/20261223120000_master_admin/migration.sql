-- The master admin can open every company, switch between them, and add companies.
-- Adds one column (every existing user gets false), then makes the existing "admin" account the master admin.
-- Nothing else changes: no rows are removed, and company admins keep exactly what they have.
ALTER TABLE "users" ADD COLUMN "is_master_admin" BOOLEAN NOT NULL DEFAULT false;

UPDATE "users" SET "is_master_admin" = true WHERE "username" = 'admin';
