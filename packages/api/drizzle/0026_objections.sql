ALTER TYPE "public"."memory_event_kind" ADD VALUE 'objected';--> statement-breakpoint
ALTER TABLE "memories" ADD COLUMN "objection" text;