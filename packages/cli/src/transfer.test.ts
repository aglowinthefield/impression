import { execFile } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, test } from "vitest";
import {
  exportMemories,
  IMPORT_BATCH,
  importMemories,
  successorsFirst,
} from "./transfer.js";

const io = () => {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { out: (t: string) => out.push(t), err: (t: string) => err.push(t) },
  };
};

const mem = (id: string, supersededBy: string | null = null) => ({
  id,
  content: `memory ${id}`,
  supersededBy,
});

const counts = {
  imported: 1,
  alreadyThere: 0,
  duplicate: 0,
  noAccess: 0,
  notYours: 0,
  notEmbedded: 0,
};

const file = (memories: unknown[], over: object = {}) =>
  JSON.stringify({
    format: "impression-memories",
    version: 1,
    server: "https://old.example",
    principal: "alice",
    exportedAt: "2026-01-01T00:00:00.000Z",
    memories,
    ...over,
  });

describe("export", () => {
  test("pages until the server says done, writes only the document to out and a summary to err (AC1, AC2, AC3)", async () => {
    const asked: string[] = [];
    const client = {
      get: async (path: string) => {
        asked.push(path);
        if (path === "/whoami") return { name: "alice" };
        return path.includes("after=b")
          ? { items: [mem("c")], next: null }
          : { items: [mem("a"), mem("b")], next: "b" };
      },
      post: async () => ({}),
    };
    const o = io();
    await exportMemories(client, "https://old.example", o.io, {
      project: "github.com/acme/app",
      now: () => new Date("2026-02-03T04:05:06Z"),
    });
    expect(asked.slice(1)).toEqual([
      "/memories/export?limit=500&project=github.com%2Facme%2Fapp",
      "/memories/export?limit=500&project=github.com%2Facme%2Fapp&after=b",
    ]);
    expect(o.out).toHaveLength(1);
    expect(JSON.parse(o.out[0] ?? "")).toEqual({
      format: "impression-memories",
      version: 1,
      server: "https://old.example",
      principal: "alice",
      exportedAt: "2026-02-03T04:05:06.000Z",
      memories: [mem("a"), mem("b"), mem("c")],
    });
    expect(o.err).toEqual([
      "Exported 3 memories in github.com/acme/app from https://old.example",
    ]);
  });
});

describe("import", () => {
  test("sends successors first, in batches, and prints a count for each outcome (AC5, AC11)", async () => {
    const sent: { principal: string; memories: { id: string }[] }[] = [];
    const client = {
      get: async () => ({}),
      post: async (_p: string, b: unknown) => {
        sent.push(b as (typeof sent)[number]);
        return {
          ...counts,
          imported: (b as (typeof sent)[number]).memories.length,
        };
      },
    };
    // `old` is superseded by `mid`, which `next` superseded in turn.
    const many = Array.from({ length: IMPORT_BATCH }, (_, i) => mem(`m${i}`));
    const o = io();
    await importMemories(
      client,
      "https://new.example",
      file([mem("old", "mid"), mem("mid", "next"), ...many, mem("next")]),
      o.io,
    );
    expect(sent.map((b) => b.memories.length)).toEqual([IMPORT_BATCH, 3]);
    const order = sent.flatMap((b) => b.memories.map((m) => m.id));
    expect(order.slice(0, 3)).toEqual(["next", "mid", "old"]);
    expect(sent[0]?.principal).toBe("alice");
    expect(o.out.join("\n")).toBe(
      [
        "Imported into https://new.example from https://old.example:",
        "  imported: 203",
        "  already there: 0",
        "  duplicate: 0",
        "  no access: 0",
        "  not yours: 0",
        "  not embedded: 0",
      ].join("\n"),
    );
  });

  test("orders a successor first even when the file has it last, and survives a loop", () => {
    expect(
      successorsFirst([
        mem("a", "b"),
        mem("b", "c"),
        mem("c"),
        mem("x", "y"),
      ]).map((m) => m.id),
    ).toEqual(["c", "b", "a", "x"]);
    expect(
      successorsFirst([mem("a", "b"), mem("b", "a")]).map((m) => m.id),
    ).toEqual(["b", "a"]);
  });

  test("a failed batch says how far it got and to run it again (AC14)", async () => {
    let calls = 0;
    const client = {
      get: async () => ({}),
      post: async () => {
        if (++calls === 2) throw new Error("fetch failed");
        return counts;
      },
    };
    const memories = Array.from({ length: IMPORT_BATCH + 5 }, (_, i) =>
      mem(`m${i}`),
    );
    await expect(
      importMemories(client, "https://new.example", file(memories), io().io),
    ).rejects.toThrow(
      `fetch failed\nStopped after ${IMPORT_BATCH} of ${IMPORT_BATCH + 5} memories. What landed stays; run the import again to load the rest.`,
    );
  });

  test.each([
    ["a file that isn't JSON", "not json", /isn't JSON/],
    [
      "another tool's export",
      file([], { format: "mem0" }),
      /no `format: impression-memories`/,
    ],
    [
      "a newer version",
      file([], { version: 2 }),
      /format version 2; this impression reads version 1/,
    ],
    [
      "memories without ids",
      file([{ content: "x" }]),
      /list of memories with ids/,
    ],
  ])(
    "refuses %s before sending anything (AC16)",
    async (_name, text, message) => {
      let posted = false;
      const client = {
        get: async () => ({}),
        post: async () => {
          posted = true;
          return counts;
        },
      };
      await expect(
        importMemories(client, "https://x", text, io().io),
      ).rejects.toThrow(message);
      expect(posted).toBe(false);
    },
  );
});

/** A server that answers what export and import ask, and records each request. */
function fakeServer(seen: { url: string; auth: string; body: string }[]) {
  return createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      seen.push({
        url: req.url ?? "",
        auth: req.headers.authorization ?? "",
        body,
      });
      res.setHeader("content-type", "application/json");
      if (req.url === "/api/whoami")
        return res.end(JSON.stringify({ name: "alice" }));
      if (req.url?.startsWith("/api/memories/export"))
        return res.end(JSON.stringify({ items: [mem("a")], next: null }));
      res.end(JSON.stringify(counts));
    });
  });
}

const listen = (s: Server) =>
  new Promise<string>((resolve) =>
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      resolve(`http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`);
    }),
  );

describe("the impression command", () => {
  const servers: Server[] = [];
  const dir = mkdtempSync(join(tmpdir(), "imp-transfer-"));
  afterAll(() => {
    for (const s of servers) s.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("exports from the saved server to stdout, then imports into another named by env vars without touching the saved sign-in (AC1, AC17)", async () => {
    const oldSeen: { url: string; auth: string; body: string }[] = [];
    const newSeen: typeof oldSeen = [];
    const oldServer = fakeServer(oldSeen);
    const newServer = fakeServer(newSeen);
    servers.push(oldServer, newServer);
    const [oldUrl, newUrl] = await Promise.all([
      listen(oldServer),
      listen(newServer),
    ]);
    const configDir = join(dir, "config");
    const configFile = join(configDir, "impression", "config.json");
    const saved = JSON.stringify({ url: oldUrl, token: "imp_old" });
    mkdirSync(join(configDir, "impression"), { recursive: true });
    writeFileSync(configFile, saved);
    const run = (args: string[], env: Record<string, string> = {}) =>
      promisify(execFile)(
        process.execPath,
        ["--import", "tsx", "src/bin.ts", ...args],
        {
          cwd: join(import.meta.dirname, ".."),
          env: {
            PATH: process.env.PATH ?? "",
            XDG_CONFIG_HOME: configDir,
            IMPRESSION_NO_UPDATE_CHECK: "1",
            ...env,
          },
        },
      );

    const exported = await run(["export"]);
    const doc = JSON.parse(exported.stdout);
    expect(doc).toMatchObject({
      server: oldUrl,
      principal: "alice",
      memories: [mem("a")],
    });
    expect(exported.stderr).toContain(`Exported 1 memory from ${oldUrl}`);
    expect(oldSeen.every((r) => r.auth === "Bearer imp_old")).toBe(true);

    const path = join(dir, "memories.json");
    writeFileSync(path, exported.stdout);
    const imported = await run(["import", path], {
      IMPRESSION_URL: newUrl,
      IMPRESSION_TOKEN: "imp_new",
    });
    expect(imported.stdout).toContain(
      `Imported into ${newUrl} from ${oldUrl}:`,
    );
    expect(newSeen).toHaveLength(1);
    expect(newSeen[0]).toMatchObject({
      url: "/api/memories/import",
      auth: "Bearer imp_new",
    });
    expect(JSON.parse(newSeen[0]?.body ?? "")).toMatchObject({
      principal: "alice",
      memories: [mem("a")],
    });
    expect(readFileSync(configFile, "utf8")).toBe(saved);
  }, 30_000);
});
