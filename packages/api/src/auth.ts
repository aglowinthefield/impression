import { createHash, randomBytes } from "node:crypto";
import { getConnInfo } from "@hono/node-server/conninfo";
import { eq, sql } from "drizzle-orm";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { Access, ADMIN_ACCESS } from "./access.js";
import type { Db, Queryer } from "./db/client.js";
import { apiTokens } from "./db/schema.js";
import {
  ReauthRequired,
  RefreshTooSoon,
  type RepoAccess,
} from "./repo-access.js";

export const TOKEN_PREFIX = "imp_";

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** Names the end user a request acts for, on a token from `token:create`. */
export const END_USER_HEADER = "X-Impression-End-User";
const END_USER_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Creates a token for `name` and returns it. The plaintext is not recoverable
 * afterwards. A name can't hold `/`, since `<name>/<id>` is an end user's owner.
 */
export async function createToken(
  db: Queryer,
  name: string,
  opts: { userId?: string; source?: "manual" | "web" | "cli" } = {},
): Promise<string> {
  if (name.includes("/"))
    throw new Error(`a token name can't contain "/": ${name}`);
  const token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
  await db.insert(apiTokens).values({
    name,
    tokenHash: hashToken(token),
    userId: opts.userId,
    source: opts.source ?? "manual",
  });
  return token;
}

export type AuthEnv = {
  Variables: {
    principal: string;
    access: Access;
    tokenId: string;
    /** The end user from the header, or null when the request acts as the token. */
    endUser: string | null;
  };
};

/** Record a token's last use at most this often, unless its client or IP changed. */
const USAGE_EVERY_MS = 60_000;

/** Fly's view of the caller's IP, else the socket's. */
function clientIp(c: Context): string | null {
  const fly = c.req.header("fly-client-ip");
  if (fly) return fly;
  try {
    return getConnInfo(c).remote.address ?? null;
  } catch {
    return null;
  }
}

/** Whether the request's access must come from GitHub now, not from the cache. */
export const wantsFreshAccess = (c: Context) =>
  c.req.query("projects") === "fresh";

/**
 * Requires `Authorization: Bearer <token>` matching an unrevoked token. Sets
 * `principal` to its name, or with the end-user header to `<name>/<id>`, so
 * everything keyed on the principal is that end user's own.
 */
export function requireAuth(db: Db, repoAccess?: RepoAccess) {
  return createMiddleware<AuthEnv>(async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const match = header.match(/^Bearer\s+(\S+)$/i);
    if (!match) return c.json({ error: "missing bearer token" }, 401);
    // Checked before the token is looked up, so a bad id reads and writes nothing.
    const endUser = c.req.header(END_USER_HEADER) ?? null;
    if (endUser !== null && !END_USER_ID.test(endUser))
      return c.json(
        {
          error: `${END_USER_HEADER} must be 1 to 128 letters, digits, ".", "_", ":" or "-"`,
        },
        400,
      );
    const [row] = await db
      .select({
        id: apiTokens.id,
        name: apiTokens.name,
        userId: apiTokens.userId,
        revokedAt: apiTokens.revokedAt,
        lastUsedAt: apiTokens.lastUsedAt,
        lastClient: apiTokens.lastClient,
        lastIp: apiTokens.lastIp,
      })
      .from(apiTokens)
      .where(eq(apiTokens.tokenHash, hashToken(match[1] as string)))
      .limit(1);
    if (!row) return c.json({ error: "invalid token" }, 401);
    // Older clients don't name themselves, so their user agent stands in.
    const client = (
      c.req.header("x-impression-client") ??
      c.req.header("user-agent") ??
      "unknown"
    ).slice(0, 200);
    const ip = clientIp(c);
    if (row.revokedAt) {
      await db
        .update(apiTokens)
        .set({
          lastRejectedAt: sql`now()`,
          lastRejectedClient: client,
          lastRejectedIp: ip,
        })
        .where(eq(apiTokens.id, row.id));
      return c.json({ error: "invalid token" }, 401);
    }
    if (
      !row.lastUsedAt ||
      Date.now() - row.lastUsedAt.getTime() > USAGE_EVERY_MS ||
      row.lastClient !== client ||
      row.lastIp !== ip
    ) {
      await db
        .update(apiTokens)
        .set({ lastUsedAt: sql`now()`, lastClient: client, lastIp: ip })
        .where(eq(apiTokens.id, row.id));
    }
    // A GitHub login could match a token's name and reach its end users.
    if (endUser !== null && row.userId)
      return c.json(
        {
          error: `only tokens made with token:create may send ${END_USER_HEADER}`,
        },
        403,
      );
    c.set("principal", endUser === null ? row.name : `${row.name}/${endUser}`);
    c.set("endUser", endUser);
    c.set("tokenId", row.id);
    if (!row.userId) {
      c.set("access", ADMIN_ACCESS());
    } else {
      const fresh = wantsFreshAccess(c);
      if (fresh && !repoAccess)
        return c.json({ error: "GitHub sign-in isn't configured" }, 503);
      try {
        // Without GitHub sign-in configured, a GitHub user's token reaches nothing.
        const repos = !repoAccess
          ? new Map<string, number>()
          : fresh
            ? await repoAccess.freshReposFor(row.userId)
            : await repoAccess.reposFor(row.userId);
        c.set("access", new Access(false, row.userId, repos));
      } catch (err) {
        if (err instanceof ReauthRequired) {
          return c.json(
            { error: "GitHub sign-in expired, sign in again" },
            401,
          );
        }
        if (err instanceof RefreshTooSoon)
          return c.json({ error: err.message }, 503);
        return c.json({ error: "couldn't check GitHub access" }, 503);
      }
    }
    await next();
  });
}
