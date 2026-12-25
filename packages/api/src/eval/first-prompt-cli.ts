import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "../app.js";
import { createToken } from "../auth.js";
import * as schema from "../db/schema.js";
import { PRACTICE_TAG } from "../extract.js";
import { createProviders } from "../providers/index.js";
import { createTestDb } from "../test-db.js";

// What one prompt gets: how often the memory that matters arrives, how much else comes
// with it and how long the prompt waits. Runs the real pi extension against a real
// server with the invented memories and prompts in first-prompt.txt. Kept to choose
// ELSEWHERE_LIMIT, and a floor for practice triggers, with production's embedding model.
//
//   pnpm build && pnpm --filter @impression/api eval:first-prompt [--slow 3000] [--show]
//
// Needs an embedding provider, as `eval` does. --slow holds each search that long, as
// a server that was asleep does, and "by then" counts what came after the prompt began.
const args = process.argv.slice(2);
const at = args.indexOf("--slow");
const slow = at < 0 ? 0 : Number(args[at + 1]);

const text = readFileSync(new URL("first-prompt.txt", import.meta.url), "utf8");
const [memories = [], prompts = []] = text.split("=====\n").map((part) =>
  part
    .trim()
    .split("\n")
    .map((l) => l.split(" | ")),
);
const idOf = new Map(
  memories.map(([id, , content]) => [content, id as string]),
);
const ids = (s = "") =>
  s.split("\n").flatMap((l) => {
    const m = /^- (?:In \S+: )?(.*)$/.exec(l);
    return m ? [idOf.get(m[1]) ?? l] : [];
  });

const home = mkdtempSync(join(tmpdir(), "imp-first-prompt-"));
const repos = [...new Set(memories.map((m) => m[1]?.split(" ")[0] as string))];
for (const name of repos) {
  const dir = join(home, name);
  mkdirSync(dir);
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  git("init", "-q");
  git("remote", "add", "origin", `https://github.com/robin/${name}.git`);
  writeFileSync(join(dir, "notes.txt"), "notes\n");
}

const real = createProviders({
  ...process.env,
  // Only the embedder is called; the rest only have to be constructed.
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? "unused",
});
const embed = async (texts: string[]) => {
  await new Promise((r) => setTimeout(r, slow));
  return real.embeddings.embed(texts);
};
const t = await createTestDb();
const app = createApp(t.db, {
  ...real,
  embeddings: { ...real.embeddings, embed },
});
const server = serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 0) });
await new Promise((r) => server.once("listening", r));

const vectors = await real.embeddings.embed(
  memories.map((m) => m[2] as string),
);
for (const name of repos) {
  const key = `github.com/robin/${name}`;
  const [p] = await t.db
    .insert(schema.projects)
    .values({ key, name })
    .returning();
  const [s] = await t.db
    .insert(schema.sessions)
    .values({ projectKey: key, owner: "robin", transcript: "" })
    .returning();
  for (const [i, [, repo, content]] of memories.entries()) {
    const practice = repo === `${name} practice`;
    if (repo !== name && !practice) continue;
    await t.db.insert(schema.memories).values({
      scope: practice ? "user" : "project",
      projectId: practice ? null : p?.id,
      sessionId: s?.id,
      owner: "robin",
      author: "robin",
      content: content as string,
      confidence: 0.9,
      tags: practice ? [PRACTICE_TAG] : [],
      embedding: vectors[i],
      embeddingModel: real.embeddings.model,
      embeddingDim: real.embeddings.dimensions,
      createdAt: new Date(Date.UTC(2026, 0, 1) + i * 3_600_000),
    });
  }
}
Object.assign(process.env, {
  IMPRESSION_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  IMPRESSION_TOKEN: await createToken(t.db, "robin"),
  XDG_CONFIG_HOME: join(home, "config"),
});
delete process.env.IMPRESSION_SESSION;

const lib = await import(
  new URL("../../../cli/dist/lib.js", import.meta.url).href
);
const pi = await import(
  new URL("../../../pi/impression.ts", import.meta.url).href
);

/** One session in the bakery whose last tool call read a file in `repo`, then `prompt`. */
async function run(n: number, repo: string, prompt: string) {
  type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
  const on: Record<string, Handler> = {};
  const late: string[] = [];
  pi.default(
    {
      on: (name: string, fn: Handler) => (on[name] = fn),
      sendMessage: (m: { content: string }) => late.push(...ids(m.content)),
    },
    { loadCli: async () => ({ ...lib, startRecheck: () => {} }) },
  );
  const path = join(home, repo, "notes.txt");
  const call = {
    type: "toolCall",
    id: "c1",
    name: "read",
    arguments: { path },
  };
  const branch = [
    { message: { role: "assistant", content: [call] } },
    { message: { role: "toolResult", toolCallId: "c1", isError: false } },
  ];
  const ctx = {
    cwd: join(home, "harbor-bakery"),
    hasUI: false,
    ui: {},
    sessionManager: {
      getEntries: () => branch,
      getBranch: () => branch,
      getSessionId: () => `pi-${n}`,
    },
  };
  await on.session_start?.({}, ctx);
  const from = performance.now();
  const r = (await on.before_agent_start?.(
    { prompt, messageType: "user" },
    ctx,
  )) as { message?: { content: string } } | undefined;
  const ms = performance.now() - from;
  const [start, found] = (r?.message?.content ?? "").split(
    "match this prompt:",
  );
  if (slow) await new Promise((r) => setTimeout(r, slow + 1000 - ms));
  return { start: ids(start), found: ids(found), late, ms };
}

console.log(`${real.embeddings.model}, each search held ${slow} ms`);
console.log("prompts     right at start  by then  others/prompt  p50 ms");
const rows = [];
for (const [n, [kind, repo, want = "", q]] of prompts.entries()) {
  const o = await run(n, repo as string, q as string);
  const wanted = want.split(" ").filter(Boolean);
  const got = [...o.found, ...o.late];
  const others = got.filter((id) => !wanted.includes(id));
  const has = (have: string[]) =>
    wanted.filter((id) => have.includes(id)).length;
  const before = has([...o.start, ...o.found]);
  const byThen = has([...o.start, ...got]);
  rows.push({
    kind,
    wanted: wanted.length,
    before,
    byThen,
    others: others.length,
    ms: o.ms,
  });
  if (args.includes("--show"))
    console.log(`  ${q} | want: ${wanted} | also: ${others}`);
}
for (const kind of new Set(rows.map((r) => r.kind))) {
  const of = rows.filter((r) => r.kind === kind);
  const sum = (k: "wanted" | "before" | "byThen" | "others") =>
    of.reduce((n, r) => n + r[k], 0);
  const pct = (n: number) =>
    (sum("wanted")
      ? `${Math.round((100 * n) / sum("wanted"))}%`
      : "-"
    ).padStart(6);
  const p50 = of.map((r) => r.ms).sort((a, b) => a - b)[of.length >> 1] ?? 0;
  console.log(
    `${kind?.padEnd(12)} ${pct(sum("before"))}         ${pct(sum("byThen"))}  ${(sum("others") / of.length).toFixed(2).padStart(8)}  ${p50.toFixed(0).padStart(10)}`,
  );
}
server.close();
await t.drop();
rmSync(home, { recursive: true, force: true });
process.exit(0);
