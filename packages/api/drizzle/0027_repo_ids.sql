ALTER TABLE "projects" ADD COLUMN "repo_id" bigint;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_repoId_unique" UNIQUE("repo_id");