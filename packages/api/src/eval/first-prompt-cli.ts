import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createApp } from "../app.js";
import { createToken } from "../auth.js";
import { createDb } from "../db/client.js";
import {
  memories as memoryRows,
  projects,
  sessions as sessionRows,
} from "../db/schema.js";
import { PRACTICE_TAG } from "../extract.js";
import { createProviders } from "../providers/index.js";
import { createTestDb } from "../test-db.js";
import {
  BAKERY,
  type FirstPromptCase,
  memories,
  type PromptKind,
  prompts,
} from "./first-prompt-fixture.js";
import { sleepingDb } from "./sleeping-db.js";

// How often the memory that matters reaches the agent with a prompt, how much else
// comes along, and how long the prompt waits. Runs the real pi extension and the real
// Claude Code hooks against a real server, with invented memories (first-prompt-fixture.ts)
// and a database that can be asleep (sleeping-db.ts).
//
//   pnpm build && pnpm --filter @impression/api eval:first-prompt [--wake 1500,3000] [--embed-ms 250] [--show]
//
// Needs an embedding provider, as `eval` does. `--embed-ms` adds a wait to each
// embedding call, for a local model standing in for a remote one. `--show` lists what
// each prompt missed and what noise it got. "Before" is what the agent has when it starts
// on the prompt. "By then" adds what reaches it while it works.
const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? undefined : args[i + 1];
};
const wakes = (flag("wake") ?? "1500,3000").split(",").map(Number);
const embedMs = Number(flag("embed-ms") ?? 0);
const show = args.includes("--show");
/** How long after the wake an agent is taken to be still working. */
const WORKING_MS = 3000;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lines = (text: string) =>
  text.split("\n").flatMap((l) => (l.startsWith("- ") ? [l.slice(2)] : []));
const idOf = new Map(memories.map((m) => [m.content, m.id]));
/** A line about another repo starts by naming it. */
const ids = (text: string) =>
  lines(text).map((l) => idOf.get(l.replace(/^In [\w-]+: /, "")) ?? l);

const home = mkdtempSync(join(tmpdir(), "imp-first-prompt-"));
/** A checkout of an invented repo, with one file to touch. */
const checkout = (key: string) => {
  const dir = join(home, key.replaceAll("/", "_"));
  mkdirSync(dir);
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir });
  git("init", "-q");
  git("remote", "add", "origin", `https://${key}.git`);
  writeFileSync(join(dir, "notes.txt"), "notes\n");
  return dir;
};
const dirs = new Map(
  [...new Set(memories.map((m) => m.repo))].map((k) => [k, checkout(k)]),
);
const cwd = dirs.get(BAKERY) as string;

const real = createProviders({
  ...process.env,
  // No model but the embedder is called; the rest only have to be constructed.
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? "unused",
});
const vectors = await real.embeddings.embed(memories.map((m) => m.content));
const providers = {
  ...real,
  embeddings: {
    ...real.embeddings,
    embed: async (texts: string[]) => {
      await wait(embedMs);
      return real.embeddings.embed(texts);
    },
  },
};

const t = await createTestDb();
let wakeMs = 0;
const relay = await sleepingDb(t.url, () => wakeMs);
const served = createDb(relay.url);
const api = createApp(served.db, providers);
const server = serve({ fetch: api.fetch, port: Number(process.env.PORT ?? 0) });
await new Promise((r) => server.once("listening", r));

async function seed() {
  const projectIds = new Map<string, string>();
  const sessionIds = new Map<string, string>();
  for (const key of dirs.keys()) {
    const [p] = await t.db
      .insert(projects)
      .values({ key, name: key.split("/").at(-1) as string })
      .returning();
    const [s] = await t.db
      .insert(sessionRows)
      .values({ projectKey: key, owner: "robin", transcript: "" })
      .returning();
    projectIds.set(key, p?.id as string);
    sessionIds.set(key, s?.id as string);
  }
  await t.db.insert(memoryRows).values(
    memories.map((m, i) => ({
      scope: m.practice ? ("user" as const) : ("project" as const),
      projectId: m.practice ? null : projectIds.get(m.repo),
      sessionId: sessionIds.get(m.repo),
      owner: "robin",
      author: "robin",
      content: m.content,
      confidence: 0.9,
      tags: m.practice ? [PRACTICE_TAG] : [],
      embedding: vectors[i],
      embeddingModel: providers.embeddings.model,
      embeddingDim: providers.embeddings.dimensions,
      createdAt: new Date(Date.UTC(2026, 0, 1) + i * 3_600_000),
    })),
  );
}
await seed();

Object.assign(process.env, {
  IMPRESSION_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  IMPRESSION_TOKEN: await createToken(t.db, "robin"),
  XDG_CONFIG_HOME: join(home, "config"),
});
delete process.env.IMPRESSION_SESSION;

/** What one session's prompt got. */
interface Outcome {
  start: string[];
  /** In the agent's hands when it starts on the prompt. */
  before: string[];
  /** Reached it later, while it worked. */
  late: string[];
  ms: number;
}
/** `asleep` puts the database to sleep between session start and the prompt. */
type Run = (c: FirstPromptCase, n: number, asleep: boolean) => Promise<Outcome>;

/** The transcript of a session whose last tool calls were in the case's repo. */
const toolCalls = (c: FirstPromptCase) =>
  c.worksIn
    ? ["read", "edit", "read"].map((name) => ({
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              name,
              arguments: {
                path: join(
                  dirs.get(c.worksIn as string) as string,
                  "notes.txt",
                ),
              },
            },
          ],
        },
      }))
    : [];

const PI = new URL("../../../pi/impression.ts", import.meta.url).href;
const LIB = new URL("../../../cli/dist/lib.js", import.meta.url).href;
const HOOK = new URL("../../../cli/dist/bin.js", import.meta.url).pathname;
const lib = await import(LIB);
const extension = await import(PI);

const pi: Run = async (c, n, asleep) => {
  type Handler = (event: unknown, ctx: unknown) => Promise<unknown>;
  const handlers: Record<string, Handler> = {};
  const late: string[] = [];
  extension.default(
    {
      on: (name: string, fn: Handler) => {
        handlers[name] = fn;
      },
      sendMessage: (m: { content: string }) => {
        late.push(...ids(m.content));
      },
    },
    { loadCli: async () => ({ ...lib, startRecheck: () => {} }) },
  );
  const ctx = {
    cwd,
    hasUI: false,
    ui: {},
    sessionManager: {
      getEntries: () => toolCalls(c),
      getSessionId: () => `pi-${n}`,
    },
  };
  await handlers.session_start?.({}, ctx);
  if (asleep) await relay.sleep();
  const from = performance.now();
  const r = (await handlers.before_agent_start?.(
    { prompt: c.q, messageType: "user" },
    ctx,
  )) as { message?: { content: string } } | undefined;
  const ms = performance.now() - from;
  const got = ids(r?.message?.content ?? "");
  if (asleep) await wait(wakeMs + WORKING_MS - ms);
  const [start = "", found = ""] = (r?.message?.content ?? "").split(
    "Memories from Impression that match this prompt:",
  );
  return { start: ids(start), before: got.length ? ids(found) : [], late, ms };
};

const hook = (sub: string, input: object) =>
  new Promise<string>((resolve) => {
    const child = execFile(
      process.execPath,
      [HOOK, "hook", sub, "--agent", "claude"],
      { cwd },
      (_e, out) => {
        try {
          resolve(JSON.parse(out).hookSpecificOutput?.additionalContext ?? "");
        } catch {
          resolve("");
        }
      },
    );
    child.stdin?.end(JSON.stringify({ cwd, ...input }));
  });

const claude: Run = async (c, n, asleep) => {
  const session_id = `claude-${n}`;
  const transcript_path = join(home, `${session_id}.jsonl`);
  writeFileSync(
    transcript_path,
    toolCalls(c)
      .map((e) => JSON.stringify(e))
      .join("\n"),
  );
  const input = { session_id, transcript_path };
  const start = ids(await hook("session-start", input));
  if (asleep) await relay.sleep();
  const from = performance.now();
  const before = ids(await hook("prompt", { ...input, prompt: c.q }));
  const ms = performance.now() - from;
  let late: string[] = [];
  if (asleep) {
    await wait(wakeMs + WORKING_MS - ms);
    late = ids(
      await hook("after-edit", {
        ...input,
        tool_input: { file_path: join(cwd, "notes.txt") },
      }),
    );
  }
  return { start, before, late, ms };
};

const pct = (n: number, of: number) =>
  of ? `${Math.round((100 * n) / of)}%`.padStart(4) : "   -";
const at = (xs: number[], p: number) =>
  Math.round(
    [...xs].sort((a, b) => a - b)[
      Math.min(xs.length - 1, Math.floor(p * xs.length))
    ] ?? 0,
  );

let n = 0;
async function measure(
  label: string,
  run: Run,
  cases: FirstPromptCase[],
  asleep: boolean,
) {
  const out: { c: FirstPromptCase; o: Outcome }[] = [];
  for (const c of cases) out.push({ c, o: await run(c, n++, asleep) });
  console.log(`\n${label}`);
  console.log("prompts      before  by then  noise/prompt  p50 ms  p95 ms");
  const kinds: PromptKind[] = ["own", "other-repo", "practice", "none"];
  for (const kind of [...kinds, "all"]) {
    const rows = out.filter((r) => kind === "all" || r.c.kind === kind);
    if (!rows.length) continue;
    let wanted = 0;
    let before = 0;
    let byThen = 0;
    let noise = 0;
    for (const { c, o } of rows) {
      const have = [...o.start, ...o.before];
      wanted += c.expect.length;
      before += c.expect.filter((e) => have.includes(e)).length;
      byThen += c.expect.filter((e) => [...have, ...o.late].includes(e)).length;
      noise += [...o.before, ...o.late].filter(
        (i) => !c.expect.includes(i),
      ).length;
    }
    const ms = rows.map((r) => r.o.ms);
    console.log(
      `${kind.padEnd(12)} ${pct(before, wanted)}    ${pct(byThen, wanted)}     ${(noise / rows.length).toFixed(2).padStart(8)}  ${String(at(ms, 0.5)).padStart(6)}  ${String(at(ms, 0.95)).padStart(6)}`,
    );
  }
  const starts = out.map((r) => r.o.start);
  const elsewhere = new Set(
    memories.filter((m) => m.repo !== BAKERY).map((m) => m.id),
  );
  console.log(
    `session start: ${(starts.flat().length / starts.length).toFixed(1)} memories, ${starts.flat().filter((i) => elsewhere.has(i)).length / starts.length} of them from other repos`,
  );
  if (show)
    for (const { c, o } of out) {
      const got = [...o.before, ...o.late];
      const missed = c.expect.filter((e) => ![...o.start, ...got].includes(e));
      const noise = got.filter((i) => !c.expect.includes(i));
      if (missed.length || noise.length)
        console.log(
          `  ${c.q.slice(0, 60)} | missed: ${missed.join(" ") || "-"} | noise: ${noise.join(" ") || "-"}`,
        );
    }
}

try {
  console.log(
    `embeddings: ${providers.embeddings.model}, +${embedMs} ms per call`,
  );
  const own = prompts.filter((c) => c.kind === "own");
  await measure("pi, database awake", pi, prompts, false);
  await measure("Claude Code, database awake", claude, own, false);
  for (wakeMs of wakes) {
    await measure(`pi, database wakes in ${wakeMs} ms`, pi, own, true);
    await measure(
      `Claude Code, database wakes in ${wakeMs} ms`,
      claude,
      own,
      true,
    );
  }
} finally {
  server.close();
  await served.close().catch(() => {});
  await relay.close();
  await t.drop();
  rmSync(home, { recursive: true, force: true });
}
process.exit(0);
