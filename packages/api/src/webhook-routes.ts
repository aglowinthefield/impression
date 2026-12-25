import { and, count, eq, isNull, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { type Access, findProject, projectIdCond } from "./access.js";
import type { AuthEnv } from "./auth.js";
import type { Db } from "./db/client.js";
import { projects, webhooks } from "./db/schema.js";
import { WEBHOOK_EVENTS } from "./events.js";
import { checkWebhookUrl } from "./webhook-address.js";
import {
  cancelPending,
  newSecret,
  stopDeliveries,
  type Webhooks,
} from "./webhook-sender.js";

/** A person may have this many webhooks. */
export const WEBHOOK_LIMIT = 5;

const events = z
  .array(z.enum(WEBHOOK_EVENTS))
  .min(1, "pick at least one event")
  .transform((e) => [...new Set(e)]);

const createBody = z.object({
  url: z.string().trim().min(1).max(2000),
  events,
  /** A project key. Leave out for all of your memories, practices included. */
  project: z.string().min(1).optional(),
});

const patchBody = z
  .object({
    events,
    project: z.string().min(1).nullable(),
    enabled: z.boolean(),
  })
  .partial()
  .refine((b) => Object.keys(b).length > 0, "nothing to update");

type WebhookRow = typeof webhooks.$inferSelect;

/** A webhook as the API shows it: its host, never the URL or the secret. */
function toDto(w: WebhookRow, project: string | null) {
  return {
    id: w.id,
    host: w.urlHost,
    events: w.events,
    project,
    enabled: w.state === "active",
    disabledReason: w.state === "active" ? null : w.disabledReason,
    lastSuccessAt: w.lastSuccessAt,
    lastFailureAt: w.lastFailureAt,
    lastStatus: w.lastStatus,
    lastError: w.lastError,
    createdAt: w.createdAt,
  };
}

/** The signed-in person's webhooks, under /settings/webhooks. Only their owner sees or changes one. */
export function webhookRoutes(db: Db, hooks: Webhooks) {
  const app = new Hono<AuthEnv>();
  const bad = (error: string) => ({ error });

  async function visible(access: Access) {
    if (access.admin) return undefined;
    return or(
      isNull(webhooks.projectId),
      await projectIdCond(db, access, webhooks.projectId),
    );
  }

  async function keyOf(projectId: string | null) {
    if (!projectId) return null;
    const [p] = await db
      .select({ key: projects.key })
      .from(projects)
      .where(eq(projects.id, projectId));
    return p?.key ?? null;
  }

  async function mine(id: string, owner: string, access: Access) {
    if (!z.uuid().safeParse(id).success) return null;
    const [w] = await db
      .select()
      .from(webhooks)
      .where(
        and(
          eq(webhooks.id, id),
          eq(webhooks.owner, owner),
          await visible(access),
        ),
      );
    return w ?? null;
  }

  app.get("/", async (c) => {
    const rows = await db
      .select({ w: webhooks, key: projects.key })
      .from(webhooks)
      .leftJoin(projects, eq(projects.id, webhooks.projectId))
      .where(
        and(
          eq(webhooks.owner, c.get("principal")),
          await visible(c.get("access")),
        ),
      )
      .orderBy(webhooks.createdAt, webhooks.id);
    return c.json({ items: rows.map((r) => toDto(r.w, r.key)) });
  });

  app.post("/", async (c) => {
    const parsed = createBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(bad(z.prettifyError(parsed.error)), 400);
    const b = parsed.data;
    const owner = c.get("principal");
    const checked = await checkWebhookUrl(b.url, hooks.opts);
    if ("error" in checked) return c.json(bad(checked.error), 400);
    let projectId: string | null = null;
    if (b.project) {
      const p = await findProject(db, c.get("access"), b.project);
      if (!p) return c.json(bad("project not found"), 404);
      projectId = p.id;
    }
    const secret = newSecret();
    const row = await db.transaction(async (tx) => {
      // One person's creates queue here, so two at once can't pass the limit.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`webhooks:${owner}`}))`,
      );
      const [n] = await tx
        .select({ n: count() })
        .from(webhooks)
        .where(eq(webhooks.owner, owner));
      if ((n?.n ?? 0) >= WEBHOOK_LIMIT) return null;
      const [w] = await tx
        .insert(webhooks)
        .values({
          owner,
          urlSealed: hooks.seal(checked.url.toString()),
          urlHost: checked.url.host,
          secretSealed: hooks.seal(secret),
          events: b.events,
          projectId,
        })
        .returning();
      return w as WebhookRow;
    });
    if (!row)
      return c.json(
        bad(`you have ${WEBHOOK_LIMIT} webhooks, the most allowed`),
        409,
      );
    return c.json({ ...toDto(row, b.project ?? null), secret }, 201);
  });

  app.patch("/:id", async (c) => {
    const owner = c.get("principal");
    const w = await mine(c.req.param("id"), owner, c.get("access"));
    if (!w) return c.json(bad("not found"), 404);
    const parsed = patchBody.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json(bad(z.prettifyError(parsed.error)), 400);
    const b = parsed.data;
    let projectId: string | null | undefined;
    if (b.project === null) projectId = null;
    else if (b.project !== undefined) {
      const p = await findProject(db, c.get("access"), b.project);
      if (!p) return c.json(bad("project not found"), 404);
      projectId = p.id;
    }
    const row = await db.transaction(async (tx) => {
      const [u] = await tx
        .update(webhooks)
        .set({
          ...(b.events ? { events: b.events } : {}),
          ...(projectId !== undefined ? { projectId } : {}),
          ...(b.enabled === true
            ? { state: "active", disabledReason: null }
            : {}),
          ...(b.enabled === false
            ? { state: "disabled", disabledReason: "by_you" }
            : {}),
        })
        .where(and(eq(webhooks.id, w.id), eq(webhooks.owner, owner)))
        .returning();
      // Disabling stops what waits, and marks what is being sent so it is
      // never retried. Enabling sends only changes made from now: anything
      // queued while it was off is dropped, not replayed.
      if (b.enabled === false) await stopDeliveries(tx, w.id);
      if (b.enabled === true) await cancelPending(tx, w.id);
      return u;
    });
    if (!row) return c.json(bad("not found"), 404);
    return c.json(toDto(row, await keyOf(row.projectId)));
  });

  app.post("/:id/rotate", async (c) => {
    const owner = c.get("principal");
    const w = await mine(c.req.param("id"), owner, c.get("access"));
    if (!w) return c.json(bad("not found"), 404);
    const secret = newSecret();
    const [row] = await db
      .update(webhooks)
      .set({ secretSealed: hooks.seal(secret) })
      .where(and(eq(webhooks.id, w.id), eq(webhooks.owner, owner)))
      .returning();
    if (!row) return c.json(bad("not found"), 404);
    return c.json({ ...toDto(row, await keyOf(row.projectId)), secret });
  });

  app.post("/:id/test", async (c) => {
    const w = await mine(
      c.req.param("id"),
      c.get("principal"),
      c.get("access"),
    );
    if (!w) return c.json(bad("not found"), 404);
    return c.json(await hooks.sendTest(w));
  });

  app.delete("/:id", async (c) => {
    const owner = c.get("principal");
    const w = await mine(c.req.param("id"), owner, c.get("access"));
    if (!w) return c.json(bad("not found"), 404);
    // Its deliveries go with it; one being sent finishes, and nothing retries it.
    await db
      .delete(webhooks)
      .where(and(eq(webhooks.id, w.id), eq(webhooks.owner, owner)));
    return c.body(null, 204);
  });

  return app;
}
