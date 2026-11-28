-- Sessions and eval turns keep the project key they were uploaded for, not a
-- reference to a project row: a project is made only when a memory lands in it.
ALTER TABLE "eval_turns" ADD COLUMN "project_key" text;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "project_key" text;--> statement-breakpoint
UPDATE "eval_turns" SET "project_key" = "projects"."key" FROM "projects" WHERE "projects"."id" = "eval_turns"."project_id";--> statement-breakpoint
UPDATE "sessions" SET "project_key" = "projects"."key" FROM "projects" WHERE "projects"."id" = "sessions"."project_id";--> statement-breakpoint
ALTER TABLE "sessions" ALTER COLUMN "project_key" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "eval_turns" DROP CONSTRAINT "eval_turns_project_id_projects_id_fk";
--> statement-breakpoint
ALTER TABLE "sessions" DROP CONSTRAINT "sessions_project_id_projects_id_fk";
--> statement-breakpoint
DROP INDEX "eval_turns_project_idx";--> statement-breakpoint
DROP INDEX "sessions_backfill_piece_idx";--> statement-breakpoint
ALTER TABLE "proposals" ALTER COLUMN "project_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "eval_turns_owner_project_key_idx" ON "eval_turns" USING btree ("owner","project_key");--> statement-breakpoint
CREATE INDEX "sessions_owner_project_key_idx" ON "sessions" USING btree ("owner","project_key","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sessions_backfill_piece_idx" ON "sessions" USING btree ("owner","project_key","piece_hash") WHERE "sessions"."source" = 'backfill';--> statement-breakpoint
ALTER TABLE "eval_turns" DROP COLUMN "project_id";--> statement-breakpoint
ALTER TABLE "sessions" DROP COLUMN "project_id";--> statement-breakpoint
-- Projects nothing references any more held only sessions or eval turns, which
-- keep their key, so nothing is lost with the row.
DELETE FROM "projects" p
WHERE NOT EXISTS (SELECT 1 FROM "memories" WHERE "project_id" = p."id")
  AND NOT EXISTS (SELECT 1 FROM "proposals" WHERE "project_id" = p."id")
  AND NOT EXISTS (SELECT 1 FROM "memory_serves" WHERE "project_id" = p."id")
  AND NOT EXISTS (SELECT 1 FROM "concepts" WHERE "project_id" = p."id")
  AND NOT EXISTS (SELECT 1 FROM "dream_runs" WHERE "project_id" = p."id");
