import { relative } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { activityRoutes } from "./activity.js";
import { type AuthEnv, requireAuth, wantsFreshAccess } from "./auth.js";
import { EXTRACT_DEADLINE_MS, backfillRoutes } from "./backfill.js";
import { BACKFILL_BUDGET_USD, type GithubConfig } from "./config.js";
import { coreRoutes } from "./core.js";
import type { Db } from "./db/client.js";
import { dreamRoutes } from "./dream.js";
import { endUserRoutes } from "./end-user.js";
import { evalRoutes } from "./evals.js";
import { createGithubClient, type GithubClient } from "./github.js";
import { githubAuthRoutes } from "./github-auth.js";
import { memoryRoutes } from "./memories.js";
import { projectRoutes } from "./projects.js";
import type { Providers } from "./providers/index.js";
import { recheckRoutes } from "./recheck.js";
import { RepoAccess } from "./repo-access.js";
import { RequestLog } from "./request-log.js";
import { searchRoutes } from "./search.js";
import { sessionRoutes } from "./sessions.js";
import { settingsRoutes } from "./settings.js";
import { setupStatusRoutes } from "./setup-status.js";
import { tokenRoutes } from "./tokens.js";
import { transferRoutes } from "./transfer.js";
import { usageContext } from "./usage.js";
import { villageRoutes } from "./village.js";
import { webhookRoutes } from "./webhook-routes.js";
import { Webhooks } from "./webhook-sender.js";

/**
 * The most a request body may hold, checked before it is parsed. The largest
 * the CLI sends fit well inside: a 2,000,000-character transcript is 6 MB in
 * three-byte characters, and so is an import batch of 200 memories of 10,000
 * characters.
 */
export const MAX_BODY_BYTES = 16 * 1024 * 1024;
/**
 * The most an eval push may hold. The CLI sends 200 turns at once, each with a
 * prompt of 20,000 characters, a reply of 2,000 and usually up to five memories
 * of 3,000: 22 MB in three-byte characters.
 */
const MAX_EVAL_PUSH_BYTES = 32 * 1024 * 1024;

const limitBody = (maxSize: number) =>
  bodyLimit({
    maxSize,
    onError: (c) =>
      c.json(
        {
          error: `a request body can hold at most ${maxSize / 1024 / 1024} MB`,
        },
        413,
      ),
  });

export function createApp(
  db: Db,
  providers: Providers,
  opts: {
    /** Directory of the built web UI. Served at / when set. */
    webDir?: string;
    /** Turns on GitHub sign-in. */
    github?: GithubConfig | null;
    /** Replaces the real GitHub client, for tests. */
    githubClient?: GithubClient;
    /** Replaces the default 10-minute repo access cache, for tests. */
    repoAccess?: RepoAccess;
    /** Lifetime backfill spend allowed per person, in US dollars. */
    backfillBudgetUsd?: number;
    /** How long a backfill extraction's model call may take. Tests shorten it. */
    backfillDeadlineMs?: number;
    /**
     * Sends webhooks; index.ts shares it with the sweep, tests with their
     * receiver. Made from the GitHub client secret when left out. Without
     * GitHub sign-in there is no key to seal URLs with, so no webhook routes.
     */
    webhooks?: Webhooks;
    /** Called after each signed-in API request, when what it wrote is committed. */
    onRequest?: () => void;
  } = {},
) {
  const backfillBudgetUsd = opts.backfillBudgetUsd ?? BACKFILL_BUDGET_USD;
  const app = new Hono<AuthEnv>();

  // Unauthenticated: used by load balancers and `doctor`-style checks.
  app.get("/health", (c) => c.json({ ok: true }));

  // Lets the login page decide whether to show the GitHub button.
  // Also gives the Get started page the GitHub app's install link.
  app.get("/auth/config", (c) =>
    c.json({
      github: Boolean(opts.github),
      ...(opts.github?.appSlug
        ? {
            installUrl: `https://github.com/apps/${opts.github.appSlug}/installations/new`,
          }
        : {}),
    }),
  );
  const github = opts.github
    ? (opts.githubClient ?? createGithubClient(opts.github))
    : null;
  if (opts.github && github) {
    app.route("/auth", githubAuthRoutes(db, github, opts.github));
  }
  const repoAccess =
    opts.repoAccess ??
    (opts.github && github
      ? new RepoAccess(db, github, opts.github)
      : undefined);

  const log = new RequestLog();
  const api = new Hono<AuthEnv>();
  // Before auth, so rejected tokens show up in the log too.
  api.use(log.middleware());
  api.use(requireAuth(db, repoAccess));
  // After auth, so a stranger's body is never read.
  const limit = limitBody(MAX_BODY_BYTES);
  const evalPushLimit = limitBody(MAX_EVAL_PUSH_BYTES);
  api.use((c, next) =>
    (c.req.path === "/api/evals/turns" ? evalPushLimit : limit)(c, next),
  );
  // After auth, so a stranger's request can't wake the sweeps.
  api.use(async (_c, next) => {
    await next();
    opts.onRequest?.();
  });
  api.use(usageContext());
  api.route("/debug", log.routes());
  api.route("/memories", recheckRoutes(db, providers));
  api.route("/memories", transferRoutes(db, providers));
  api.route("/memories", memoryRoutes(db, providers));
  api.route("/core", coreRoutes(db));
  api.route("/search", searchRoutes(db, providers));
  api.route(
    "/sessions",
    sessionRoutes(db, providers, {
      backfillBudgetUsd,
      backfillDeadlineMs: opts.backfillDeadlineMs ?? EXTRACT_DEADLINE_MS,
    }),
  );
  api.route(
    "/backfill",
    backfillRoutes(db, providers, { budgetUsd: backfillBudgetUsd }),
  );
  api.route("/projects", projectRoutes(db));
  api.route("/end-user", endUserRoutes(db));
  api.route("/evals", evalRoutes(db));
  api.route("/dream", dreamRoutes(db, providers));
  api.route("/village", villageRoutes(db));
  api.route("/activity", activityRoutes(db, providers));
  if (opts.github)
    api.route(
      "/settings/webhooks",
      webhookRoutes(
        db,
        opts.webhooks ??
          new Webhooks(db, opts.github.clientSecret, { repoAccess }),
      ),
    );
  api.route("/settings", settingsRoutes(db));
  api.route("/tokens", tokenRoutes(db));
  api.route("/setup", setupStatusRoutes(db));
  api.get("/whoami", async (c) => {
    const access = c.get("access");
    const me = { name: c.get("principal"), admin: access.admin };
    // `?projects=fresh` adds every project the caller can reach, which requireAuth
    // has just asked GitHub about. For the deploy job of #187, which checks that its
    // probe user reaches only its own.
    if (access.admin || !wantsFreshAccess(c)) return c.json(me);
    return c.json({ ...me, projects: await access.reachableKeys(db) });
  });
  app.route("/api", api);

  if (opts.webDir) {
    const root = relative(process.cwd(), opts.webDir) || ".";
    app.use("/*", serveStatic({ root }));
    // Single-page app: unknown non-API paths get index.html.
    app.get("*", serveStatic({ root, path: "index.html" }));
  }

  return app;
}
