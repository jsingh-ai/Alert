-- What the technician chose when closing a work-order call (their catalog's section and failure type).
ALTER TABLE "andon_alerts" ADD COLUMN "wo_section_id" INTEGER;
ALTER TABLE "andon_alerts" ADD COLUMN "wo_section_name" TEXT;
ALTER TABLE "andon_alerts" ADD COLUMN "wo_failure_reason" TEXT;
ALTER TABLE "andon_alerts" ADD COLUMN "wo_failure_name" TEXT;
