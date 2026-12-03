-- A call made while the work-order connection is switched off in Admin never gets a work order.
ALTER TABLE "andon_alerts" ADD COLUMN "wo_skipped" BOOLEAN NOT NULL DEFAULT false;
