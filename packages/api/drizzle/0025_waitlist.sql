CREATE TABLE "waitlist" (
	"github_id" bigint PRIMARY KEY NOT NULL,
	"login" text NOT NULL,
	"state" text DEFAULT 'waiting' NOT NULL,
	"email" text,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	"decided_at" timestamp with time zone,
	CONSTRAINT "waitlist_state_check" CHECK ("waitlist"."state" in ('waiting', 'approved', 'removed'))
);
--> statement-breakpoint
CREATE INDEX "waitlist_waiting" ON "waitlist" USING btree ("joined_at") WHERE "waitlist"."state" = 'waiting';