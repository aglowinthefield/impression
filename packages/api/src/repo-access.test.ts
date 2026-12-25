import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import { createApp } from "./app.js";
import { createToken } from "./auth.js";
import type { GithubConfig } from "./config.js";
import {
  concepts,
  dreamRuns,
  memories,
  projects,
  sessions,
  users,
  waitlist,
} from "./db/schema.js";
import { GithubAuthError, type GithubClient } from "./github.js";
import { renameOwner } from "./owner-rename.js";
import { RepoAccess } from "./repo-access.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";
import { tokenCipher } from "./token-cipher.js";
import { approve, remove } from "./waitlist.js";

const cfg: GithubConfig = {
  clientId: "cid",
  clientSecret: "secret",
  allowedAccounts: ["acme", "kim"],
  appSlug: null,
  publicUrl: null,
};

type Install = { id: number; account: string; repos: string[] };
/** What GitHub says each access token can reach. Tests change it to simulate revocation. */
const world: Record<
  string,
  { id: number; login: string; installs: Install[] }
> = {
  "tok-sam": {
    id: 1,
    login: "sam",
    installs: [{ id: 10, account: "acme", repos: ["acme/app", "acme/secret"] }],
  },
  "tok-kim": {
    id: 2,
    login: "kim",
    installs: [
      { id: 10, account: "acme", repos: ["acme/app"] },
      { id: 11, account: "kim", repos: ["kim/own"] },
    ],
  },
  "tok-taken": {
    id: 3,
    login: "Legacy",
    installs: [{ id: 10, account: "acme", repos: [] }],
  },
};
let refreshFails = false;
let githubCalls = 0;
let githubDown = false;

const repoIds = new Map<string, number>();
function githubRepo(name: string) {
  const key = name.toLowerCase();
  const id = repoIds.get(key) ?? repoIds.size + 1;
  repoIds.set(key, id);
  return { id, name };
}

const github: GithubClient = {
  authorizeUrl: () => "",
  exchangeCode: async (code) => ({
    accessToken: code,
    refreshToken: `refresh-${code}`,
    expiresAt: new Date(Date.now() + 3600_000),
  }),
  refresh: async (r) => {
    if (refreshFails) throw new GithubAuthError("revoked");
    const code = r.replace("refresh-", "");
    return {
      accessToken: code,
      refreshToken: r,
      expiresAt: new Date(Date.now() + 3600_000),
    };
  },
  startDevice: async () => {
    throw new Error("unused");
  },
  pollDevice: async () => ({ status: "pending" }),
  getUser: async (t) => ({
    ...(world[t] as { id: number; login: string }),
    email: null,
  }),
  listInstallations: async (t) => {
    githubCalls++;
    if (githubDown) throw new Error("github down");
    if (!world[t]) throw new GithubAuthError("bad credentials");
    return world[t].installs.map(({ id, account }) => ({
      id,
      account,
    }));
  },
  listInstallationRepos: async (t, id) =>
    world[t]?.installs.find((i) => i.id === id)?.repos.map(githubRepo) ?? [],
};

let t: Awaited<ReturnType<typeof createTestDb>>;
let app: ReturnType<typeof createApp>;
let sam: string;
let kim: string;
let admin: string;

const call = (token: string, method: string, path: string, body?: unknown) =>
  app.request(`/api${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function signIn(code: string) {
  const res = await app.request(`/auth/github/callback?code=${code}&state=s`, {
    headers: { cookie: "imp_oauth_state=s" },
  });
  return decodeURIComponent(
    (res.headers.get("location") ?? "").split("#token=")[1] ?? "",
  );
}

const secret = { key: "github.com/acme/secret" };
const shared = { key: "github.com/acme/app" };

beforeAll(async () => {
  t = await createTestDb();
  // ttl 0: every request asks GitHub, so revocation shows up immediately.
  app = createApp(t.db, fakeProviders(), {
    github: cfg,
    githubClient: github,
    repoAccess: new RepoAccess(t.db, github, cfg, { ttlMs: 0 }),
  });
  sam = await signIn("tok-sam");
  kim = await signIn("tok-kim");
  admin = await createToken(t.db, "ops");
});
afterAll(() => t.drop());

describe("repo access", () => {
  test("projects list only the repos a person can reach, admin tokens see all", async () => {
    await call(sam, "POST", "/memories", {
      scope: "project",
      project: secret,
      content: "secret thing",
    });
    const names = async (tok: string) =>
      (
        (await (await call(tok, "GET", "/projects")).json()) as {
          items: { key: string }[];
        }
      ).items.map((p) => p.key);
    expect(await names(sam)).toContain("github.com/acme/secret");
    expect(await names(kim)).not.toContain("github.com/acme/secret");
    expect(await names(admin)).toContain("github.com/acme/secret");
  });

  test("a project you can't reach is a 404, not a 403", async () => {
    const make = await call(kim, "POST", "/memories", {
      scope: "project",
      project: secret,
      content: "probe",
    });
    expect(make.status).toBe(404);
    expect(
      (await call(kim, "GET", "/memories?project=github.com/acme/secret"))
        .status,
    ).toBe(200);
    const list = (await (
      await call(kim, "GET", "/memories?project=github.com/acme/secret")
    ).json()) as { items: unknown[] };
    expect(list.items).toEqual([]);
    expect(
      (
        await call(kim, "POST", "/sessions", {
          project: secret,
          transcript: "x",
        })
      ).status,
    ).toBe(404);
  });

  test("repo names match case-insensitively", async () => {
    const res = await call(kim, "POST", "/memories", {
      scope: "project",
      project: { key: "github.com/Acme/App" },
      content: "case check",
    });
    expect(res.status).toBe(201);
  });

  test("team memories reach everyone on the repo and vanish when access does", async () => {
    const m = (await (
      await call(sam, "POST", "/memories", {
        scope: "project",
        project: shared,
        content: "team note",
      })
    ).json()) as { id: string };
    expect((await call(kim, "GET", `/memories/${m.id}`)).status).toBe(404);
    await call(sam, "PATCH", `/memories/${m.id}`, { scope: "team" });
    expect((await call(kim, "GET", `/memories/${m.id}`)).status).toBe(200);
    const found = (await (
      await call(kim, "POST", "/search", {
        query: "team note",
        project: shared.key,
      })
    ).json()) as { results: { id: string }[] };
    expect(found.results.map((r) => r.id)).toContain(m.id);

    const kimApp = world["tok-kim"]?.installs[0] as Install;
    const original = kimApp.repos;
    kimApp.repos = [];
    expect((await call(kim, "GET", `/memories/${m.id}`)).status).toBe(404);
    const core = (await (
      await call(kim, "GET", `/core?project=${shared.key}`)
    ).json()) as { items: unknown[] };
    expect(core.items).toEqual([]);
    kimApp.repos = original;
  });

  test("team memories in a repo you can't reach stay hidden", async () => {
    // Sam keeps access to acme/secret, so a team memory there is invisible to Kim.
    const m = (await (
      await call(sam, "POST", "/memories", {
        scope: "project",
        project: secret,
        content: "secret team note",
      })
    ).json()) as { id: string };
    await call(sam, "PATCH", `/memories/${m.id}`, { scope: "team" });
    expect((await call(kim, "GET", `/memories/${m.id}`)).status).toBe(404);
  });

  test("path: projects belong to their creator", async () => {
    const p = { key: "path:/home/sam/scratch" };
    expect(
      (
        await call(sam, "POST", "/memories", {
          scope: "project",
          project: p,
          content: "local",
        })
      ).status,
    ).toBe(201);
    const keys = async (tok: string) =>
      (
        (await (await call(tok, "GET", "/projects")).json()) as {
          items: { key: string }[];
        }
      ).items.map((x) => x.key);
    expect(await keys(sam)).toContain(p.key);
    expect(await keys(kim)).not.toContain(p.key);
    expect(
      (
        await call(kim, "POST", "/memories", {
          scope: "project",
          project: p,
          content: "hijack",
        })
      ).status,
    ).toBe(404);
  });

  test("sessions and proposals follow project access", async () => {
    const s = await call(sam, "POST", "/sessions", {
      project: secret,
      transcript: "hello",
    });
    expect(s.status).toBe(201);
    const { id } = (await s.json()) as { id: string };
    expect((await call(sam, "GET", `/sessions/${id}`)).status).toBe(200);
    // Sam loses the repo: his own session is no longer reachable.
    const inst = world["tok-sam"]?.installs[0] as Install;
    const original = inst.repos;
    inst.repos = ["acme/app"];
    expect((await call(sam, "GET", `/sessions/${id}`)).status).toBe(404);
    expect(
      (await call(sam, "POST", `/sessions/${id}/extract`, {})).status,
    ).toBe(404);
    inst.repos = original;
    expect(
      await t.db.select().from(sessions).where(eq(sessions.id, id)),
    ).toHaveLength(1);
  });

  test("a session for a repo you can't reach is refused and nothing is stored", async () => {
    const key = "github.com/kim/own";
    const before = await t.db.select({ id: sessions.id }).from(sessions);
    const res = await call(sam, "POST", "/sessions", {
      project: { key },
      transcript: "not yours",
    });
    expect(res.status).toBe(404);
    expect(await t.db.select({ id: sessions.id }).from(sessions)).toEqual(
      before,
    );
    expect(
      await t.db.select().from(projects).where(eq(projects.key, key)),
    ).toEqual([]);
    // Kim can reach it: her session is stored, still with no project.
    const ok = await call(kim, "POST", "/sessions", {
      project: { key },
      transcript: "mine",
    });
    expect(ok.status).toBe(201);
    expect(
      await t.db.select().from(projects).where(eq(projects.key, key)),
    ).toEqual([]);
    // Listing by key still checks access on the key.
    const listed = async (tok: string) =>
      (
        (await (
          await call(tok, "GET", `/sessions?project=${encodeURIComponent(key)}`)
        ).json()) as { items: unknown[] }
      ).items.length;
    expect(await listed(kim)).toBe(1);
    expect(await listed(sam)).toBe(0);
  });

  test("manual tokens keep seeing everything and own their data", async () => {
    const list = (await (
      await call(admin, "GET", "/memories?scope=project")
    ).json()) as {
      items: unknown[];
    };
    // Admin sees project projects but not other people's private memories.
    expect(list.items).toEqual([]);
    const res = await call(admin, "POST", "/memories", {
      scope: "project",
      project: secret,
      content: "ops note",
    });
    expect(res.status).toBe(201);
  });
});

describe("GitHub session", () => {
  test("asks to sign in again when GitHub revoked the session", async () => {
    const tok = await signIn("tok-sam");
    await t.db
      .update(users)
      .set({ accessExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(users.githubId, 1));
    refreshFails = true;
    const res = await call(tok, "GET", "/memories");
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toMatch(
      /sign in again/,
    );
    refreshFails = false;
    // The stored tokens are gone, so even a working GitHub can't revive them.
    expect((await call(tok, "GET", "/memories")).status).toBe(401);
    sam = await signIn("tok-sam");
    expect((await call(sam, "GET", "/memories")).status).toBe(200);
  });

  test("refreshes an expiring token and keeps working", async () => {
    await t.db
      .update(users)
      .set({ accessExpiresAt: new Date(Date.now() + 5000) })
      .where(eq(users.githubId, 1));
    expect((await call(sam, "GET", "/memories")).status).toBe(200);
    const [u] = await t.db.select().from(users).where(eq(users.githubId, 1));
    expect((u?.accessExpiresAt?.getTime() ?? 0) > Date.now() + 60_000).toBe(
      true,
    );
  });

  test("drops someone who is no longer on an allowlisted installation", async () => {
    const inst = world["tok-kim"]?.installs as Install[];
    const original = [...inst];
    world["tok-kim"]?.installs.splice(0, 2, {
      id: 99,
      account: "other",
      repos: ["other/x"],
    });
    expect((await call(kim, "GET", "/memories")).status).toBe(401);
    world["tok-kim"]?.installs.splice(0, 1, ...original);
  });

  test("stores GitHub tokens sealed, not in plain text", async () => {
    const [u] = await t.db.select().from(users).where(eq(users.githubId, 2));
    expect(u?.accessTokenEnc).toBeTruthy();
    expect(u?.accessTokenEnc).not.toContain("tok-kim");
    expect(tokenCipher("secret").open(u?.accessTokenEnc ?? null)).toBe(
      "tok-kim",
    );
    expect(tokenCipher("other").open(u?.accessTokenEnc ?? null)).toBeNull();
  });
});

describe("RepoAccess cache", () => {
  test("serves from cache within the ttl and falls back to it when GitHub fails", async () => {
    let now = 1_000_000;
    const ra = new RepoAccess(t.db, github, cfg, {
      ttlMs: 1000,
      now: () => now,
    });
    const [u] = await t.db.select().from(users).where(eq(users.githubId, 2));
    const id = u?.id as string;
    githubCalls = 0;
    const first = await ra.reposFor(id);
    expect(first.has("github.com/kim/own")).toBe(true);
    const calls = githubCalls;
    await ra.reposFor(id);
    expect(githubCalls).toBe(calls);
    now += 5000;
    const broken = {
      ...github,
      listInstallations: async () => {
        throw new Error("github down");
      },
    };
    const ra2 = new RepoAccess(t.db, broken, cfg, {
      ttlMs: 1000,
      now: () => now,
    });
    await expect(ra2.reposFor(id)).rejects.toThrow("github down");
    const stale = new RepoAccess(t.db, github, cfg, {
      ttlMs: 1000,
      now: () => now,
    });
    await stale.reposFor(id);
    (stale as unknown as { github: GithubClient }).github = broken;
    now += 5000;
    expect((await stale.reposFor(id)).has("github.com/kim/own")).toBe(true);
  });
});

describe("GET /whoami?projects=fresh", () => {
  let now = Date.now();
  let cached: ReturnType<typeof createApp>;
  let token: string;
  const get = (path: string) =>
    cached.request(`/api${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
  const fresh = () => get("/whoami?projects=fresh");
  /** The repos an ordinary request sees, from the cache. */
  const cachedRepos = async () =>
    ((await (await get("/setup")).json()) as { repos: number }).repos;
  const grant = (...repos: string[]) => {
    world["tok-probe"] = {
      id: 60,
      login: "probe",
      installs: [{ id: 10, account: "acme", repos }],
    };
  };

  /** A server that has cached nothing yet. */
  const start = (githubClient = github) =>
    createApp(t.db, fakeProviders(), {
      github: cfg,
      githubClient,
      repoAccess: new RepoAccess(t.db, githubClient, cfg, { now: () => now }),
    });

  beforeEach(async () => {
    grant();
    cached = start();
    const res = await cached.request(
      "/auth/github/callback?code=tok-probe&state=s",
      { headers: { cookie: "imp_oauth_state=s" } },
    );
    token = decodeURIComponent(
      (res.headers.get("location") ?? "").split("#token=")[1] ?? "",
    );
    await cachedRepos();
  });
  afterEach(() => {
    githubDown = false;
  });

  test("shows a repo granted right after the cache was filled", async () => {
    grant("acme/new");
    expect(await cachedRepos()).toBe(0);
    expect(await (await fresh()).json()).toEqual({
      name: "probe",
      admin: false,
      projects: ["github.com/acme/new"],
    });
  });

  test("lists your own path project after its last memory is retired", async () => {
    const [me] = await t.db.select().from(users).where(eq(users.githubId, 60));
    const [project] = await t.db
      .insert(projects)
      .values({ key: "path:probe-own", name: "own", createdBy: me?.id })
      .returning();
    await t.db.insert(memories).values({
      owner: "probe",
      author: "probe",
      scope: "project",
      projectId: project?.id,
      content: "Old.",
      status: "retired",
    });
    expect(await (await fresh()).json()).toMatchObject({
      projects: ["path:probe-own"],
    });
  });

  test("asks GitHub at most every 10 s, and never answers from the cache instead", async () => {
    expect((await fresh()).status).toBe(200);
    const calls = githubCalls;
    now += 9_000;
    expect((await fresh()).status).toBe(503);
    expect(githubCalls).toBe(calls);
    now += 1_000;
    expect((await fresh()).status).toBe(200);
  });

  test("counts a failed refresh towards the 10 s, and keeps the cache for other requests", async () => {
    githubDown = true;
    expect((await fresh()).status).toBe(503);
    githubDown = false;
    const calls = githubCalls;
    expect((await fresh()).status).toBe(503);
    expect(githubCalls).toBe(calls);
    expect(await cachedRepos()).toBe(0);
    now += 10_000;
    expect((await fresh()).status).toBe(200);
  });

  test("asks GitHub once, whether or not anything is cached", async () => {
    for (const age of ["warm", "expired", "none"]) {
      now += age === "expired" ? 11 * 60_000 : 10_000;
      if (age === "none") cached = start();
      const calls = githubCalls;
      expect((await fresh()).status).toBe(200);
      expect(githubCalls).toBe(calls + 1);
    }
  });

  test.each(["expired", "none"])(
    "doesn't ask GitHub again within 10 s of a failure (cache: %s)",
    async (cache) => {
      if (cache === "expired") now += 11 * 60_000;
      else cached = start();
      githubDown = true;
      const calls = githubCalls;
      expect((await fresh()).status).toBe(503);
      expect((await fresh()).status).toBe(503);
      expect(githubCalls).toBe(calls + 1);
    },
  );

  test("refuses while another lookup runs, whose answer may be older", async () => {
    let stalling = false;
    let finish = () => {};
    const stalled = new Promise<void>((resolve) => (finish = resolve));
    let reached = () => {};
    const stalledNow = new Promise<void>((resolve) => (reached = resolve));
    grant();
    world["tok-probe"]?.installs.push({ id: 11, account: "kim", repos: [] });
    cached = start({
      ...github,
      listInstallationRepos: async (token, id) => {
        const repos = await github.listInstallationRepos(token, id);
        if (stalling && id === 11) {
          reached();
          await stalled;
        }
        return repos;
      },
    });
    expect(await cachedRepos()).toBe(0);
    stalling = true;
    const first = fresh();
    await stalledNow;
    world["tok-probe"]?.installs[0]?.repos.push("acme/new");
    now += 10_000;
    const second = fresh();
    // Lets a second request that joined the first one finish too.
    setTimeout(finish, 200);
    expect((await second).status).toBe(503);
    await first;
  });

  test("answers 503 when the server has no GitHub sign-in to ask", async () => {
    cached = createApp(t.db, fakeProviders());
    expect((await get("/whoami")).status).toBe(200);
    expect((await fresh()).status).toBe(503);
  });

  test("answers 401 when GitHub refuses the sign-in, and drops the cache", async () => {
    delete world["tok-probe"];
    expect((await fresh()).status).toBe(401);
    expect((await get("/setup")).status).toBe(401);
  });
});

describe("waitlist approval and the re-check (AC12, AC16)", () => {
  world["tok-ann"] = {
    id: 50,
    login: "ann",
    installs: [
      { id: 50, account: "ann", repos: ["ann/one"] },
      { id: 51, account: "other-org", repos: ["other-org/two"] },
    ],
  };
  world["tok-kai"] = {
    id: 51,
    login: "kai",
    installs: [{ id: 10, account: "acme", repos: ["acme/app"] }],
  };
  let now = Date.now();
  let clocked: ReturnType<typeof createApp>;
  beforeAll(() => {
    // The default 10-minute re-check, on a clock the test moves.
    clocked = createApp(t.db, fakeProviders(), {
      github: cfg,
      githubClient: github,
      repoAccess: new RepoAccess(t.db, github, cfg, { now: () => now }),
    });
  });
  const signInClocked = async (code: string) => {
    const res = await clocked.request(
      `/auth/github/callback?code=${code}&state=s`,
      { headers: { cookie: "imp_oauth_state=s" } },
    );
    return decodeURIComponent(
      (res.headers.get("location") ?? "").split("#token=")[1] ?? "",
    );
  };
  const req = (tok: string, method: string, path: string, body?: unknown) =>
    clocked.request(`/api${path}`, {
      method,
      headers: {
        authorization: `Bearer ${tok}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const tenMinutes = 10 * 60_000 + 1;

  test("an approved person reaches every installation's repos until removed", async () => {
    expect(await signInClocked("tok-ann")).toBe("");
    await approve(t.db, "ann");
    const ann = await signInClocked("tok-ann");
    expect(ann).toMatch(/^imp_/);
    for (const key of ["github.com/ann/one", "github.com/other-org/two"]) {
      const res = await req(ann, "POST", "/memories", {
        scope: "project",
        project: { key },
        content: `ann's note in ${key}`,
      });
      expect(res.status).toBe(201);
    }
    await remove(t.db, "ann");
    // The cached answer stands until the next re-check.
    expect((await req(ann, "GET", "/memories")).status).toBe(200);
    now += tenMinutes;
    // GitHub is down at the re-check, so the last answer stands.
    githubDown = true;
    expect((await req(ann, "GET", "/memories")).status).toBe(200);
    githubDown = false;
    expect((await req(ann, "GET", "/memories")).status).toBe(401);
    const kept = await t.db
      .select()
      .from(memories)
      .where(eq(memories.owner, "ann"));
    expect(kept).toHaveLength(2);
  });

  test("a removed person who is also allowlisted keeps access", async () => {
    const kai = await signInClocked("tok-kai");
    expect(kai).toMatch(/^imp_/);
    await t.db
      .insert(waitlist)
      .values({ githubId: 51, login: "kai", state: "approved" });
    await remove(t.db, "kai");
    now += tenMinutes;
    expect((await req(kai, "GET", "/memories")).status).toBe(200);
  });
});

describe("sign-in name clash", () => {
  test("refuses a GitHub login that matches a manual token's name", async () => {
    await createToken(t.db, "legacy");
    const res = await app.request(
      `/auth/github/callback?code=tok-taken&state=s`,
      { headers: { cookie: "imp_oauth_state=s" } },
    );
    expect(res.headers.get("location") ?? "").not.toContain("#token=");
  });
});

describe("owner:rename", () => {
  test("moves memories, authorship and sessions to the new name", async () => {
    const old = await createToken(t.db, "oldname");
    await call(old, "POST", "/memories", { scope: "user", content: "mine" });
    const moved = await renameOwner(t.db, "oldname", "newname");
    expect(moved.memories).toBeGreaterThanOrEqual(1);
    const rows = await t.db
      .select()
      .from(memories)
      .where(eq(memories.owner, "newname"));
    expect(rows.every((r) => r.author === "newname")).toBe(true);
    expect(rows.map((r) => r.content)).toContain("mine");
  });

  test("drops the old name's concepts and dream runs", async () => {
    const [p] = await t.db
      .insert(projects)
      .values({ key: "github.com/acme/rename", name: "rename" })
      .returning();
    const projectId = p?.id as string;
    await t.db
      .insert(concepts)
      .values({ projectId, owner: "gone", name: "Old", summary: "s" });
    await t.db
      .insert(dreamRuns)
      .values({ projectId, owner: "gone", trigger: "manual", model: "x" });
    const moved = await renameOwner(t.db, "gone", "kept");
    expect(moved.concepts).toBe(1);
    expect(
      await t.db.select().from(concepts).where(eq(concepts.owner, "gone")),
    ).toEqual([]);
    expect(
      await t.db.select().from(dreamRuns).where(eq(dreamRuns.owner, "gone")),
    ).toEqual([]);
  });
});
