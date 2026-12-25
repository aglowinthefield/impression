import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { add, edit, keep, list, retire, search, status } from "./commands.js";
import { configPath, loadConfig, saveConfig } from "./config.js";

const repo = () => {
  const dir = mkdtempSync(join(tmpdir(), "imp-cli-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync(
    "git",
    ["remote", "add", "origin", "git@github.com:acme/ex.git"],
    { cwd: dir },
  );
  return dir;
};
const fake = (reply: (path: string) => unknown) => {
  const calls: [string, unknown][] = [];
  const call = async (m: string, p: string, b?: unknown) => {
    calls.push([m === "GET" ? p : `${m} ${p}`, b]);
    return reply(p);
  };
  return {
    calls,
    get: (p: string) => call("GET", p),
    post: (p: string, b: unknown) => call("POST", p, b),
    patch: (p: string, b: unknown) => call("PATCH", p, b),
    put: (p: string, b: unknown) => call("PUT", p, b),
    delete: (p: string) => call("DELETE", p),
  };
};

describe("commands", () => {
  test("search prints ids, flags and stale warnings", async () => {
    const c = fake(() => ({
      results: [
        {
          id: "abcdef123456",
          content: "Use pnpm",
          scope: "project",
          status: "active",
        },
        {
          id: "123456abcdef",
          content: "Fly",
          scope: "project",
          status: "possibly_stale",
          warning: "gone",
        },
      ],
      degraded: true,
    }));
    const out = await search(c, repo(), "install");
    expect(out).toBe(
      "abcdef12  project  Use pnpm\n123456ab  project STALE  Fly (gone)\n(embeddings unavailable: keyword results only)",
    );
    expect(c.calls[0]?.[1]).toMatchObject({
      query: "install",
      project: "github.com/acme/ex",
    });
  });
  test("add sends project scope by default and user scope with --user", async () => {
    const c = fake(() => ({ id: "9", outcome: "created" }));
    expect(await add(c, repo(), "x")).toBe("Saved: 9");
    expect(c.calls[0]?.[1]).toMatchObject({
      scope: "project",
      project: { key: "github.com/acme/ex" },
    });
    await add(c, repo(), "y", { user: true });
    expect(c.calls[1]?.[1]).not.toHaveProperty("project");
    expect(c.calls[1]?.[1]).toMatchObject({ scope: "user" });
  });
  test("add reports duplicates", async () => {
    expect(
      await add(
        fake(() => ({ id: "9", outcome: "duplicate" })),
        repo(),
        "x",
      ),
    ).toBe("Already known: 9");
  });
  test("list and empty list", async () => {
    expect(
      await list(
        fake(() => ({ items: [] })),
        repo(),
      ),
    ).toContain("impression add");
  });
  test("status summarizes server, user, project and queues", async () => {
    const c = fake((p) =>
      p === "/whoami" ? { name: "me" } : { items: [1, 2] },
    );
    expect(await status(c, repo(), "http://h")).toBe(
      "Server:    http://h\nSigned in: me\nProject:   github.com/acme/ex\nReview:    2 possibly stale",
    );
  });
  test("status says when the repo's sessions can't be saved", async () => {
    const c = fake((p) =>
      p === "/whoami"
        ? { name: "me" }
        : p.startsWith("/setup")
          ? { project: { key: "github.com/acme/ex", reachable: false } }
          : { items: [] },
    );
    const out = await status(c, repo(), "http://h/");
    expect(out).toContain("Not reachable");
    expect(out).toContain("http://h/start#repos");
    expect(c.calls.map((x) => x[0])).toContain(
      "/setup?project=github.com%2Facme%2Fex",
    );
  });
});

describe("review commands", () => {
  const ID = "abcdef12-0000-4000-8000-000000000001";
  const OTHER = "abcdef99-0000-4000-8000-000000000002";
  const mem = (id: string) => ({
    id,
    content: "x",
    scope: "project",
    status: "active",
  });
  const reply = (p: string) =>
    p === "/memories/review"
      ? { items: [] }
      : p.startsWith("/memories?")
        ? { items: [mem(ID), mem(OTHER)] }
        : { id: ID };

  test("retire, edit and keep resolve memory prefixes", async () => {
    const c = fake(reply);
    await retire(c, repo(), "abcdef12");
    expect(c.calls.at(-1)?.[0]).toBe(`DELETE /memories/${ID}`);
    await edit(c, repo(), "abcdef12", "new text");
    expect(c.calls.at(-1)).toEqual([
      `PATCH /memories/${ID}`,
      { content: "new text" },
    ]);
    await keep(c, repo(), "abcdef12");
    expect(c.calls.at(-1)).toEqual([
      `PUT /memories/${ID}/staleness`,
      { stale: false },
    ]);
  });

  test("ambiguous and unknown prefixes are errors; full uuids skip lookup", async () => {
    const c = fake(reply);
    await expect(retire(c, repo(), "abcdef")).rejects.toThrow(
      /matches 2 memory entries/,
    );
    await expect(retire(c, repo(), "ffff")).rejects.toThrow(
      /No memory starts with ffff/,
    );
    const n = c.calls.length;
    await retire(c, repo(), OTHER);
    expect(c.calls.length).toBe(n + 1);
  });
});

describe("config", () => {
  test("saves privately and env overrides the file", () => {
    const env = { XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), "imp-cfg-")) };
    saveConfig({ url: "http://a", token: "imp_1" }, env);
    // Windows has no POSIX modes; the file sits in the user's own profile.
    if (process.platform !== "win32")
      // oxlint-disable-next-line vitest/no-conditional-expect -- Windows has no POSIX modes to check
      expect(statSync(configPath(env)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(configPath(env), "utf8")).token).toBe(
      "imp_1",
    );
    expect(loadConfig(env)).toEqual({
      url: "http://a",
      token: "imp_1",
      sendInstructions: false,
      showChanges: true,
      dejaVu: true,
    });
    // Re-login keeps the option; the env var overrides it.
    writeFileSync(
      configPath(env),
      JSON.stringify({ url: "http://a", sendInstructions: true }),
    );
    saveConfig({ url: "http://b", token: "imp_3" }, env);
    expect(loadConfig(env).sendInstructions).toBe(true);
    expect(
      loadConfig({ ...env, IMPRESSION_SEND_INSTRUCTIONS: "0" })
        .sendInstructions,
    ).toBe(false);
    // Change notices are on unless the saved config or the env var turns them off.
    writeFileSync(
      configPath(env),
      JSON.stringify({ url: "http://a", showChanges: false }),
    );
    expect(loadConfig(env).showChanges).toBe(false);
    expect(
      loadConfig({ ...env, IMPRESSION_SHOW_CHANGES: "1" }).showChanges,
    ).toBe(true);
    expect(
      loadConfig({
        XDG_CONFIG_HOME: "/nonexistent",
        IMPRESSION_SHOW_CHANGES: "0",
      }).showChanges,
    ).toBe(false);
    expect(loadConfig({ ...env, IMPRESSION_TOKEN: "imp_2" }).token).toBe(
      "imp_2",
    );
    expect(loadConfig({ XDG_CONFIG_HOME: "/nonexistent" }).url).toBe(
      "https://impression.quest",
    );
  });
});
