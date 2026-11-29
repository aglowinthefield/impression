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
-- A proposal keeps the repo extraction picked, so a retry of one whose project
-- didn't exist yet files it there rather than guessing from its session.
ALTER TABLE "proposals" ADD COLUMN "project_key" text;--> statement-breakpoint
UPDATE "proposals" SET "project_key" = "projects"."key" FROM "projects" WHERE "projects"."id" = "proposals"."project_id";--> statement-breakpoint
-- A proposal names its project only once the project holds a memory, as new ones
-- do; its key stays. Otherwise a practice's proposal would keep a project alive.
UPDATE "proposals" SET "project_id" = NULL
WHERE "project_id" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "memories" WHERE "memories"."project_id" = "proposals"."project_id");--> statement-breakpoint
-- A serve logged at session start in a folder with no memories (a practice
-- served in ~ or /tmp) named that folder's project. Nothing reads a serve's
-- project, so drop it rather than keep the project alive.
UPDATE "memory_serves" SET "project_id" = NULL
WHERE "project_id" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "memories" WHERE "memories"."project_id" = "memory_serves"."project_id");--> statement-breakpoint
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
