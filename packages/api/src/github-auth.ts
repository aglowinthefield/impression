import { randomBytes } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { createToken } from "./auth.js";
import type { GithubConfig } from "./config.js";
import type { Db, Queryer } from "./db/client.js";
import {
  apiTokens,
  concepts,
  dreamRuns,
  evalTurns,
  memories,
  memoryRatings,
  sessions,
  users,
  userSettings,
  webhooks,
} from "./db/schema.js";
import type { GithubClient, GithubTokens } from "./github.js";
import { tokenCipher } from "./token-cipher.js";
import { join } from "./waitlist.js";

/** Where refused people write. The same address as `packages/web/src/contact.ts`. */
const CONTACT = "tom@somewhere.garden";

export type SignInResult =
  | { ok: true; token: string; name: string }
  | {
      ok: false;
      reason: "needs_install" | "name_taken" | "removed";
      login: string;
    }
  | {
      ok: false;
      /** `waitlisted`: this sign-in added them. `waiting`: they were already on it. */
      reason: "waitlisted" | "waiting";
      login: string;
      since: Date;
      email: string | null;
    };

/**
 * Whether `login` is a name this GitHub account may not sign in under. What a
 * name wrote belongs to the name, so whoever signs in under it sees that data,
 * and GitHub lets anyone take a login its holder gave up. `api_tokens` keeps
 * every name anyone signed in with or `token:create` made, since nothing deletes
 * its rows. This account held the name if it has such a row, or its user row has
 * that login. The name is taken when any of these is so, ignoring case:
 *
 * - another GitHub account signed in under it, or an account no longer known;
 * - an active token from `token:create` has it;
 * - a revoked one had it, or data is saved under it, and this account never held
 *   it. A database restored without its tokens has data and no record of whose.
 */
async function nameTaken(
  db: Queryer,
  githubId: number,
  login: string,
): Promise<boolean> {
  const name = login.toLowerCase();
  const [held] = await db.execute<{
    others: boolean | null;
    active_manual: boolean | null;
    manual: boolean | null;
    own: boolean | null;
  }>(sql`
    SELECT
      bool_or(t.source <> 'manual' AND u.github_id IS DISTINCT FROM ${githubId}) AS others,
      bool_or(t.source = 'manual' AND t.revoked_at IS NULL) AS active_manual,
      bool_or(t.source = 'manual') AS manual,
      bool_or(t.source <> 'manual' AND u.github_id = ${githubId}) AS own
    FROM api_tokens t LEFT JOIN users u ON u.id = t.user_id
    WHERE lower(t.name) = ${name}`);
  if (held?.others || held?.active_manual) return true;
  // A database restored without its tokens still has each person's last login.
  const rows = await db
    .select({ githubId: users.githubId })
    .from(users)
    .where(sql`lower(${users.login}) = ${name}`);
  if (rows.some((r) => r.githubId !== githubId)) return true;
  if (held?.own || rows.length > 0) return false;
  return Boolean(held?.manual) || (await hasData(db, name));
}

/** Whether anything is saved under a name, given in lower case. */
async function hasData(db: Queryer, name: string): Promise<boolean> {
  const tables = [
    memories,
    sessions,
    webhooks,
    evalTurns,
    memoryRatings,
    userSettings,
    concepts,
    dreamRuns,
  ];
  const [r] = await db.execute<{ found: boolean }>(
    sql`SELECT ${sql.join(
      tables.map(
        (t) =>
          sql`EXISTS (SELECT 1 FROM ${t} WHERE lower(${t.owner}) = ${name})`,
      ),
      sql` OR `,
    )} AS found`,
  );
  return Boolean(r?.found);
}

/**
 * Turns a GitHub user token into an Impression token, if the person may use this server.
 * They may if at least one account that installed the app, and that they can use it on,
 * is on the allowlist, or if their own waitlist entry is approved and they can use any
 * installation. Anyone else lands on the waitlist. A browser sign-in replaces the
 * user's previous browser token. CLI tokens are kept, so a second machine doesn't sign
 * the first one out.
 */
export async function signInWithGithub(
  db: Db,
  github: GithubClient,
  cfg: Pick<GithubConfig, "allowedAccounts" | "clientSecret">,
  tokens: GithubTokens,
  source: "web" | "cli",
): Promise<SignInResult> {
  const user = await github.getUser(tokens.accessToken);
  const installs = await github.listInstallations(tokens.accessToken);
  const allowed = new Set(cfg.allowedAccounts);
  const passes = installs.some((i) => allowed.has(i.account.toLowerCase()));
  // Allowlisted people who haven't installed the app yet get a way forward.
  if (
    !passes &&
    installs.length === 0 &&
    allowed.has(user.login.toLowerCase())
  ) {
    return { ok: false, reason: "needs_install", login: user.login };
  }
  if (!passes) {
    // The answer comes from the upsert's own result, so it matches what this
    // sign-in left, even when an approval or removal ran at the same moment.
    const entry = await join(db, {
      githubId: user.id,
      login: user.login,
      email: user.email,
    });
    const base = { ok: false as const, login: user.login };
    if (entry.inserted || entry.state === "waiting") {
      return {
        ...base,
        reason: entry.inserted ? "waitlisted" : "waiting",
        since: entry.joinedAt,
        email: user.email,
      };
    }
    if (entry.state === "removed") return { ...base, reason: "removed" };
    if (installs.length === 0) return { ...base, reason: "needs_install" };
  }
  const cipher = tokenCipher(cfg.clientSecret);
  const sealed = {
    accessTokenEnc: cipher.seal(tokens.accessToken),
    refreshTokenEnc: tokens.refreshToken
      ? cipher.seal(tokens.refreshToken)
      : null,
    accessExpiresAt: tokens.expiresAt,
  };
  return db.transaction(async (tx) => {
    // Two accounts signing in under one login at once take turns, so the
    // second sees the first's token.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`sign-in:${user.login.toLowerCase()}`}, 0))`,
    );
    // Before anything is written. Only people about to get a token are checked,
    // so a stranger can't use sign-in to learn which names exist.
    if (await nameTaken(tx, user.id, user.login))
      return { ok: false, reason: "name_taken", login: user.login };
    const [row] = await tx
      .insert(users)
      .values({ githubId: user.id, login: user.login, ...sealed })
      .onConflictDoUpdate({
        target: users.githubId,
        set: { login: user.login, lastLoginAt: new Date(), ...sealed },
      })
      .returning({ id: users.id });
    const userId = (row as { id: string }).id;
    if (source === "web") {
      await tx
        .update(apiTokens)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(apiTokens.userId, userId),
            eq(apiTokens.source, "web"),
            isNull(apiTokens.revokedAt),
          ),
        );
    }
    const token = await createToken(tx, user.login, { userId, source });
    return { ok: true, token, name: user.login };
  });
}

const STATE_COOKIE = "imp_oauth_state";

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The sign-in card on the meadow, matching the dashboard's login page. */
const PAGE_CSS = `
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:1rem;box-sizing:border-box;
font-family:"IBM Plex Sans",ui-sans-serif,system-ui,sans-serif;color:#262a30;
background:#f0efeb url(/login-bg.png) center/cover;image-rendering:pixelated}
main{image-rendering:auto;background:#f7f6f3;border-radius:.5rem;box-shadow:0 10px 25px -5px rgb(0 0 0/.25);
padding:1.5rem;width:100%;max-width:24rem;display:grid;gap:1rem;line-height:1.5}
h1{font-size:1rem;font-weight:500;margin:0}p{margin:0}
.btn{display:block;text-align:center;background:#4a685a;color:#f0efeb;border-radius:.375rem;
padding:.4rem .75rem;font-size:.875rem;font-weight:600;text-decoration:none}
.back{font-size:.875rem}.back a{color:#4a685a}`;

function page(message: string, link?: { href: string; text: string }) {
  const a = link
    ? `<a class="btn" href="${escapeHtml(link.href)}">${escapeHtml(link.text)}</a>`
    : "";
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" type="image/png" href="/favicon.png"><title>Impression</title><style>${PAGE_CSS}</style><main><h1>Impression</h1><p>${escapeHtml(message)}</p>${a}<p class="back"><a href="/">Back to sign in</a> · <a href="/start">Get started</a></p></main>`;
}

function refusal(
  r: Extract<SignInResult, { ok: false }>,
  cfg: GithubConfig,
): { message: string; link?: { href: string; text: string } } {
  if (r.reason === "needs_install" && cfg.appSlug) {
    return {
      message: `Hi ${r.login}. One more step: install the Impression GitHub app on your account, then sign in again. Impression works in the repos you give the app, so pick All repositories unless you want to leave some out.`,
      link: {
        href: `https://github.com/apps/${cfg.appSlug}/installations/new`,
        text: "Install the app",
      },
    };
  }
  if (r.reason === "name_taken") {
    return {
      message: `The name ${r.login} was already used by an API token or another account on this server, and the memories saved under it aren't shown to anyone else. Ask the server's owner to free the name, then sign in again.`,
    };
  }
  if (r.reason === "waitlisted" || r.reason === "waiting") {
    const hear = r.email
      ? `The owner will write to ${r.email}, your public GitHub email, when you're let in.`
      : "Your GitHub email isn't public, so sign in again later to see whether you're in.";
    const head =
      r.reason === "waitlisted"
        ? `Hi ${r.login}. You've joined the waitlist for this server.`
        : `Hi ${r.login}. You're on the waitlist for this server, since ${r.since.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })}.`;
    return { message: `${head} ${hear}` };
  }
  if (r.reason === "removed") {
    return {
      message: `${r.login} doesn't have access to this server. To ask about it, write to ${CONTACT}.`,
    };
  }
  // needs_install without GITHUB_APP_SLUG: there's no link to give.
  return {
    message: `Hi ${r.login}. Install the Impression GitHub app on your account, then sign in again.`,
  };
}

/** Sign-in routes, mounted at /auth. Not behind `requireAuth`. */
export function githubAuthRoutes(
  db: Db,
  github: GithubClient,
  cfg: GithubConfig,
) {
  const app = new Hono();
  const redirectUri = (reqUrl: string) =>
    `${cfg.publicUrl ?? new URL(reqUrl).origin}/auth/github/callback`;

  app.get("/github", (c) => {
    const state = randomBytes(16).toString("base64url");
    const uri = redirectUri(c.req.url);
    setCookie(c, STATE_COOKIE, state, {
      httpOnly: true,
      sameSite: "Lax",
      secure: uri.startsWith("https:"),
      path: "/auth",
      maxAge: 600,
    });
    return c.redirect(github.authorizeUrl(state, uri));
  });

  app.get("/github/callback", async (c) => {
    const expected = getCookie(c, STATE_COOKIE);
    deleteCookie(c, STATE_COOKIE, { path: "/auth" });
    const code = c.req.query("code");
    if (!expected || c.req.query("state") !== expected || !code) {
      return c.html(
        page("Sign-in expired or was tampered with. Try again."),
        400,
      );
    }
    let result: SignInResult;
    try {
      const tokens = await github.exchangeCode(code, redirectUri(c.req.url));
      result = await signInWithGithub(db, github, cfg, tokens, "web");
    } catch {
      return c.html(page("GitHub sign-in failed. Try again."), 502);
    }
    if (!result.ok) {
      const r = refusal(result, cfg);
      return c.html(page(r.message, r.link), 403);
    }
    // The fragment never reaches server logs; the SPA stores it and clears it.
    return c.redirect(`/#token=${encodeURIComponent(result.token)}`);
  });

  // Device flow for the CLI: the CLI never sees the GitHub client secret.
  app.post("/github/device", async (c) => {
    try {
      return c.json(await github.startDevice());
    } catch {
      return c.json({ error: "GitHub is unavailable" }, 502);
    }
  });

  app.post(
    "/github/device/poll",
    bodyLimit({ maxSize: 16 * 1024 }),
    async (c) => {
      const body = (await c.req.json().catch(() => null)) as {
        deviceCode?: unknown;
      } | null;
      if (typeof body?.deviceCode !== "string" || !body.deviceCode) {
        return c.json({ error: "deviceCode is required" }, 400);
      }
      try {
        const poll = await github.pollDevice(body.deviceCode);
        if (poll.status === "pending" || poll.status === "slow_down") {
          return c.json({ status: poll.status }, 202);
        }
        if (poll.status !== "ok") {
          return c.json({ error: `sign-in ${poll.status}` }, 403);
        }
        const result = await signInWithGithub(
          db,
          github,
          cfg,
          poll.tokens,
          "cli",
        );
        if (!result.ok) {
          // The CLI prints only the error, so the link goes in the text.
          const r = refusal(result, cfg);
          const error = r.link ? `${r.message} ${r.link.href}` : r.message;
          return c.json({ error }, 403);
        }
        return c.json({ status: "ok", token: result.token, name: result.name });
      } catch {
        return c.json({ error: "GitHub is unavailable" }, 502);
      }
    },
  );

  return app;
}
