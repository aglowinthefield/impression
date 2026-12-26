import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb } from "./db/client.js";
import { startDreamSchedule } from "./dream-schedule.js";
import { forgetDaily } from "./forget.js";
import { createGithubClient } from "./github.js";
import { RepoAccess } from "./repo-access.js";
import { createProviders } from "./providers/index.js";
import { UsageRecorder } from "./usage.js";
import { Webhooks } from "./webhook-sender.js";

// Node normally re-raises these signals to exit. Linux ignores that default
// action for PID 1, so Docker would have to send SIGKILL after its timeout.
if (process.pid === 1) {
  process.once("SIGTERM", () => process.exit(143));
  process.once("SIGINT", () => process.exit(130));
}

const config = loadConfig();
// The built web UI, if present (`pnpm --filter @impression/web build`).
const webDir =
  process.env.WEB_DIR ??
  fileURLToPath(new URL("../../web/dist", import.meta.url));
const { db } = createDb(config.databaseUrl);
const usage = new UsageRecorder(db);
const providers = createProviders(process.env, undefined, usage.record);
const githubClient = config.github
  ? createGithubClient(config.github)
  : undefined;
const repoAccess =
  config.github && githubClient
    ? new RepoAccess(db, githubClient, config.github)
    : undefined;
// Webhook URLs and secrets are sealed with a key from the GitHub client secret,
// so without GitHub sign-in there are no webhooks.
const webhooks = config.github
  ? new Webhooks(db, config.github.clientSecret, {
      metrics: usage.metrics,
      repoAccess,
    })
  : undefined;
const sweeps = [
  webhooks?.start(),
  process.env.DREAM_SCHEDULE === "off"
    ? undefined
    : startDreamSchedule(db, providers.dreamLlm),
];
const forget = forgetDaily(db);
serve({
  fetch: createApp(db, providers, {
    github: config.github,
    githubClient,
    repoAccess,
    webhooks,
    onRequest: () => {
      for (const s of sweeps) s?.wake();
      forget();
    },
    backfillBudgetUsd: config.backfillBudgetUsd,
    webDir: existsSync(webDir) ? webDir : undefined,
  }).fetch,
  port: config.port,
});
console.log(`impression api listening on :${config.port}`);

// Prometheus metrics on a separate port, so they never reach the public listener.
const metricsPort = Number(process.env.METRICS_PORT ?? 9091);
serve({
  fetch: (req) =>
    new URL(req.url).pathname === "/metrics"
      ? new Response(usage.metrics.render(), {
          headers: { "content-type": "text/plain; version=0.0.4" },
        })
      : new Response("not found", { status: 404 }),
  port: metricsPort,
});
