import { and, asc, sql } from "drizzle-orm";
import { Hono } from "hono";
import { projectIdCond } from "./access.js";
import type { AuthEnv } from "./auth.js";
import type { Db } from "./db/client.js";
import { projects } from "./db/schema.js";

/**
 * Lists the projects this request may see that hold at least one memory: every one for
 * admin tokens, else the person's repos. Sessions alone don't count, so a folder an agent
 * once ran in doesn't clutter the list. Most recently active first.
 */
// Latest memory or session upload. greatest() skips nulls, so either one alone counts.
// Sessions keep the project's key, not its id, and count only the caller's own, as the
// sessions list shows them: anyone may upload under a `path:` key, so another person's
// sessions there would tell the caller when that person was working.
// Written as raw SQL because drizzle leaves columns unqualified inside a subquery,
// which would make "id" resolve to the inner table.
const lastActiveFor = (owner: string) => sql<string | null>`greatest(
  (select max(m.created_at) from memories m where m.project_id = "projects"."id"),
  (select max(s.created_at) from sessions s where s.project_key = "projects"."key" and s.owner = ${owner})
)`;

export function projectRoutes(db: Db) {
  const app = new Hono<AuthEnv>();
  app.get("/", async (c) => {
    const lastActive = lastActiveFor(c.get("principal"));
    const rows = await db
      .select({ key: projects.key, name: projects.name, lastActive })
      .from(projects)
      .where(
        and(
          await projectIdCond(db, c.get("access"), projects.id),
          sql`exists (select 1 from memories m where m.project_id = "projects"."id")`,
        ),
      )
      .orderBy(sql`${lastActive} desc nulls last`, asc(projects.name));
    return c.json({
      items: rows.map((r) => ({
        ...r,
        lastActive: r.lastActive ? new Date(r.lastActive).toISOString() : null,
      })),
    });
  });
  return app;
}
