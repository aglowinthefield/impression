import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createApp } from "./app.js";
import { createToken } from "./auth.js";
import * as schema from "./db/schema.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";

let t: Awaited<ReturnType<typeof createTestDb>>;
let token: string;
let app: ReturnType<typeof createApp>;
let queries: string[] = [];

beforeAll(async () => {
  t = await createTestDb();
  token = await createToken(t.db, "tom");
  const db = drizzle(t.sql, {
    schema,
    casing: "snake_case",
    logger: { logQuery: (q) => queries.push(q) },
  });
  app = createApp(db, fakeProviders());
});
afterAll(() => t.drop());

/** Queries sent while `path` was answered that read a vector back, and the answer. */
async function run(method: string, path: string, body?: unknown) {
  queries = [];
  const res = await app.request(`/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  expect(res.ok).toBe(true);
  expect(queries.length).toBeGreaterThan(0);
  // Drizzle quotes the columns it reads back, after `select` or `returning`.
  const readBack = queries.filter((q) =>
    /(^select|\breturning)\b[^;]*?"(embedding|search)"/i.test(
      q.replace(/ from [\s\S]*$/i, ""),
    ),
  );
  return { readBack, json: await res.json() };
}

// Each vector is about 9 KB on the wire, and session start ranks up to 400 rows.
test("no request reads a memory's embedding or search vector back", async () => {
  const project = { key: "github.com/acme/app" };
  const made = await run("POST", "/memories", {
    scope: "project",
    project,
    content: "Deploys need the staging flag.",
    anchors: [{ path: "src/a.ts", commitSha: "abcdef1" }],
  });
  const id = (made.json as { id: string }).id;
  const q = `project=${encodeURIComponent(project.key)}`;
  const all = {
    create: made,
    core: await run("GET", `/core?${q}`),
    search: await run("POST", "/search", {
      query: "staging flag deploys",
      project: project.key,
    }),
    list: await run("GET", `/memories?${q}`),
    get: await run("GET", `/memories/${id}`),
    anchored: await run("GET", `/memories/anchored?${q}`),
    export: await run("GET", `/memories/export?${q}`),
    edit: await run("PATCH", `/memories/${id}`, {
      content: "Deploys need the staging flag set.",
    }),
    flag: await run("PUT", `/memories/${id}/staleness`, {
      stale: true,
      reason: "the flag is gone",
    }),
    review: await run("GET", "/memories/review"),
    retire: await run("DELETE", `/memories/${id}`),
  };
  expect(
    Object.entries(all).flatMap(([name, r]) =>
      r.readBack.length ? [name] : [],
    ),
  ).toEqual([]);
});
