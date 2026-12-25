import { readFileSync } from "node:fs";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createApp } from "./app.js";
import { type GithubConfig, loadConfig } from "./config.js";
import { createToken } from "./auth.js";
import {
  apiTokens,
  evalTurns,
  memories,
  sessions,
  userSettings,
  users,
  waitlist,
  webhooks,
} from "./db/schema.js";
import type { DevicePoll, GithubClient } from "./github.js";
import { freeOwner } from "./owner-rename.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";
import { approve, remove } from "./waitlist.js";

const cfg: GithubConfig = {
  clientId: "cid",
  clientSecret: "secret",
  allowedAccounts: ["acme", "solo"],
  appSlug: "impression-app",
  publicUrl: null,
};

/** Access tokens map to a GitHub user and the accounts that installed the app for them. */
const people: Record<
  string,
  { id: number; login: string; email?: string | null; installs: string[] }
> = {
  "tok-sam": { id: 1, login: "sam", installs: ["Acme"] },
  "tok-solo": { id: 2, login: "solo", installs: ["solo"] },
  "tok-new": { id: 3, login: "solo", installs: [] },
  "tok-out": {
    id: 4,
    login: "mallory",
    email: "mallory@example.com",
    installs: ["mallory"],
  },
  // Approved through the waitlist, with the app on her own account.
  "tok-ann": {
    id: 5,
    login: "ann",
    email: "ann@example.com",
    installs: ["ann"],
  },
  // Can use only Ann's installation.
  "tok-bob": { id: 6, login: "bob", installs: ["ann"] },
  // Approved, with no installation anywhere.
  "tok-cy": { id: 7, login: "cy", installs: [] },
  // Not allowed, and their login is a token:create name.
  "tok-ops": { id: 8, login: "Ops", installs: [] },
  // Allowlisted through Acme, and their login is a token:create name.
  "tok-dev": { id: 10, login: "Dev", installs: ["acme"] },
  // Approved later, with the app on her own account, and her login is a token:create name.
  "tok-eve": { id: 11, login: "eve", installs: ["eve"] },
};

const tokens = (accessToken: string) => ({
  accessToken,
  refreshToken: null,
  expiresAt: null,
});

let devicePoll: DevicePoll = { status: "pending" };
const github: GithubClient = {
  authorizeUrl: (state, redirect) =>
    `https://github.test/authorize?state=${state}&redirect=${encodeURIComponent(redirect)}`,
  exchangeCode: async (code) => {
    if (!(code in people)) throw new Error("bad code");
    return { accessToken: code, refreshToken: null, expiresAt: null };
  },
  refresh: async () => {
    throw new Error("not used");
  },
  startDevice: async () => ({
    deviceCode: "dev1",
    userCode: "ABCD-1234",
    verificationUri: "https://github.test/device",
    interval: 5,
    expiresIn: 900,
  }),
  pollDevice: async () => devicePoll,
  getUser: async (t) => {
    const p = people[t] as { id: number; login: string; email?: string | null };
    return { id: p.id, login: p.login, email: p.email ?? null };
  },
  listInstallations: async (t) =>
    (people[t]?.installs ?? []).map((account, id) => ({ id, account })),
  listInstallationRepos: async () => [],
};

let t: Awaited<ReturnType<typeof createTestDb>>;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  t = await createTestDb();
  app = createApp(t.db, fakeProviders(), { github: cfg, githubClient: github });
});
afterAll(() => t.drop());

/** Runs the browser flow and returns the callback response. */
async function callback(
  code: string,
  state = "s1",
  cookie = "imp_oauth_state=s1",
) {
  return app.request(`/auth/github/callback?code=${code}&state=${state}`, {
    headers: { cookie },
  });
}

const tokenFrom = (res: Response) =>
  decodeURIComponent(
    (res.headers.get("location") ?? "").split("#token=")[1] ?? "",
  );

describe("browser flow", () => {
  test("redirects to GitHub with a state cookie", async () => {
    const res = await app.request("http://impression.test/auth/github");
    expect(res.status).toBe(302);
    const loc = new URL(res.headers.get("location") as string);
    const state = loc.searchParams.get("state");
    expect(res.headers.get("set-cookie")).toContain(`imp_oauth_state=${state}`);
    expect(res.headers.get("set-cookie")).toContain("HttpOnly");
    expect(loc.searchParams.get("redirect")).toBe(
      "http://impression.test/auth/github/callback",
    );
  });

  test("signs in an allowlisted org member and the token works", async () => {
    const res = await callback("tok-sam");
    expect(res.status).toBe(302);
    const token = tokenFrom(res);
    expect(token).toMatch(/^imp_/);
    const who = await app.request("/api/whoami", {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(await who.json()).toEqual({ name: "sam", admin: false });
  });

  test("a second sign-in revokes the previous browser token", async () => {
    const first = tokenFrom(await callback("tok-solo"));
    const second = tokenFrom(await callback("tok-solo"));
    const check = (tok: string) =>
      app.request("/api/whoami", {
        headers: { authorization: `Bearer ${tok}` },
      });
    expect((await check(first)).status).toBe(401);
    expect((await check(second)).status).toBe(200);
    const [user] = await t.db.select().from(users).where(eq(users.githubId, 2));
    const live = await t.db
      .select()
      .from(apiTokens)
      .where(
        and(
          eq(apiTokens.userId, user?.id as string),
          isNull(apiTokens.revokedAt),
        ),
      );
    expect(live).toHaveLength(1);
  });

  test("refuses someone whose installs aren't on the allowlist", async () => {
    const res = await callback("tok-out");
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("waitlist");
    expect(
      await t.db.select().from(users).where(eq(users.githubId, 4)),
    ).toHaveLength(0);
  });

  test("points an allowlisted user with no install at the install page", async () => {
    const res = await callback("tok-new");
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(
      "https://github.com/apps/impression-app/installations/new",
    );
  });

  test("rejects a callback whose state doesn't match the cookie", async () => {
    expect((await callback("tok-sam", "other")).status).toBe(400);
    expect((await callback("tok-sam", "s1", "")).status).toBe(400);
  });

  test("reports a GitHub failure without leaking details", async () => {
    const res = await callback("bad-code");
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain("bad code");
  });
});

describe("device flow", () => {
  const poll = () =>
    app.request("/auth/github/device/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceCode: "dev1" }),
    });

  test("starts a device login", async () => {
    const res = await app.request("/auth/github/device", { method: "POST" });
    expect(await res.json()).toMatchObject({
      deviceCode: "dev1",
      userCode: "ABCD-1234",
    });
  });

  test("answers 202 while the user hasn't approved", async () => {
    devicePoll = { status: "pending" };
    const res = await poll();
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ status: "pending" });
  });

  test("mints a CLI token on approval and keeps earlier CLI tokens", async () => {
    devicePoll = { status: "ok", tokens: tokens("tok-sam") };
    const a = (await (await poll()).json()) as { token: string; name: string };
    const b = (await (await poll()).json()) as { token: string };
    expect(a.name).toBe("sam");
    for (const tok of [a.token, b.token]) {
      const res = await app.request("/api/whoami", {
        headers: { authorization: `Bearer ${tok}` },
      });
      expect(res.status).toBe(200);
    }
  });

  test("refuses a user who isn't allowed", async () => {
    devicePoll = { status: "ok", tokens: tokens("tok-out") };
    expect((await poll()).status).toBe(403);
  });

  test("gives an allowlisted user with no install the install link", async () => {
    devicePoll = { status: "ok", tokens: tokens("tok-new") };
    const res = await poll();
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toContain(
      "https://github.com/apps/impression-app/installations/new",
    );
  });

  test("refuses when the user denied or the code expired", async () => {
    devicePoll = { status: "denied" };
    expect((await poll()).status).toBe(403);
  });

  test("requires a deviceCode", async () => {
    const res = await app.request("/auth/github/device/poll", {
      method: "POST",
      body: "{}",
    });
    expect(res.status).toBe(400);
  });
});

const deviceAs = async (tok: string) => {
  devicePoll = { status: "ok", tokens: tokens(tok) };
  const res = await app.request("/auth/github/device/poll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceCode: "dev1" }),
  });
  return { status: res.status, body: (await res.json()) as never };
};
const whoami = async (tok: string) =>
  (await (
    await app.request("/api/whoami", {
      headers: { authorization: `Bearer ${tok}` },
    })
  ).json()) as { name: string };

describe("waitlist", () => {
  const entry = (githubId: number) =>
    t.db.select().from(waitlist).where(eq(waitlist.githubId, githubId));
  /** A refused sign-in leaves no users row and mints no token. */
  const noAccount = async (githubId: number, login: string) => {
    expect(
      await t.db.select().from(users).where(eq(users.githubId, githubId)),
    ).toEqual([]);
    expect(
      await t.db
        .select()
        .from(apiTokens)
        .where(
          and(
            sql`lower(${apiTokens.name}) = ${login.toLowerCase()}`,
            ne(apiTokens.source, "manual"),
          ),
        ),
    ).toEqual([]);
  };
  const install = "https://github.com/apps/impression-app/installations/new";

  test("a refused browser sign-in joins and says they'll hear by email (AC1, AC4)", async () => {
    people["tok-jo"] = {
      id: 20,
      login: "jo",
      email: "jo@example.com",
      installs: [],
    };
    const res = await callback("tok-jo");
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(text).toContain("You&#39;ve joined the waitlist");
    expect(text).toContain("jo@example.com");
    const [row, ...more] = await entry(20);
    expect(more).toEqual([]);
    expect(row).toMatchObject({ login: "jo", state: "waiting" });
    expect(row?.joinedAt).toBeInstanceOf(Date);
    expect(row?.decidedAt).toBeNull();
    await noAccount(20, "jo");
  });

  test("a refused device sign-in joins and, with no public email, says to sign in again (AC1)", async () => {
    people["tok-kit"] = { id: 21, login: "kit", installs: ["kit"] };
    const res = await deviceAs("tok-kit");
    expect(res.status).toBe(403);
    const { error } = res.body as { error: string };
    expect(error).toContain("You've joined the waitlist");
    expect(error).toContain("sign in again later");
    expect(await entry(21)).toMatchObject([{ state: "waiting", email: null }]);
    await noAccount(21, "kit");
  });

  test("signing in again keeps one entry, takes the new login and gives the join date (AC2)", async () => {
    const before = (await entry(20))[0] as typeof waitlist.$inferSelect;
    (people["tok-jo"] as { login: string }).login = "jo2";
    const res = await callback("tok-jo");
    expect(res.status).toBe(403);
    const date = before.joinedAt.toLocaleDateString("en-GB", {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    });
    expect(await res.text()).toContain(
      `You&#39;re on the waitlist for this server, since ${date}.`,
    );
    expect(await entry(20)).toEqual([{ ...before, login: "jo2" }]);
    await noAccount(20, "jo2");
  });

  test("a removed person is refused with the contact address and stays removed (AC3, AC4)", async () => {
    await remove(t.db, "jo2");
    (people["tok-jo"] as { login: string }).login = "jo3";
    const res = await deviceAs("tok-jo");
    expect(res.status).toBe(403);
    const { error } = res.body as { error: string };
    expect(error).toContain("jo3 doesn't have access to this server");
    expect(error).toContain("tom@somewhere.garden");
    const page = await callback("tok-jo");
    expect(await page.text()).toContain("doesn&#39;t have access");
    expect(await entry(20)).toMatchObject([{ state: "removed", login: "jo3" }]);
    await noAccount(20, "jo3");
  });

  test("allowlisted people sign in whatever their entry says, and the earlier refusals add no entry (AC5)", async () => {
    await t.db
      .insert(waitlist)
      .values({ githubId: 1, login: "sam", state: "removed" });
    expect((await callback("tok-sam")).status).toBe(302);
    expect((await deviceAs("tok-sam")).status).toBe(200);
    expect((await callback("tok-solo")).status).toBe(302);
    expect(await entry(2)).toEqual([]);
    const res = await callback("tok-new");
    expect(await res.text()).toContain(install);
    expect(await entry(3)).toEqual([]);
    await createToken(t.db, "dev");
    const clash = await callback("tok-dev");
    expect(clash.status).toBe(403);
    expect(await clash.text()).toContain("already used by an API token");
    expect(await entry(10)).toEqual([]);
  });

  test("a stranger whose login is a token's name gets the waitlist, not the token refusal (gh-180 AC1)", async () => {
    await createToken(t.db, "ops");
    const joined = await callback("tok-ops");
    expect(joined.status).toBe(403);
    const text = await joined.text();
    expect(text).toContain("You&#39;ve joined the waitlist");
    expect(text).not.toContain("API token");
    expect(await entry(8)).toMatchObject([{ state: "waiting", login: "Ops" }]);
    const waiting = await deviceAs("tok-ops");
    expect(waiting.status).toBe(403);
    const { error } = waiting.body as { error: string };
    expect(error).toContain("You're on the waitlist");
    expect(error).not.toContain("API token");
    await remove(t.db, "Ops");
    const removed = await callback("tok-ops");
    const gone = await removed.text();
    expect(gone).toContain("doesn&#39;t have access");
    expect(gone).not.toContain("API token");
    await noAccount(8, "Ops");
  });

  test("people who would get a token are still refused when their login is a token's name (gh-180 AC2)", async () => {
    const cli = await deviceAs("tok-dev");
    expect(cli.status).toBe(403);
    expect((cli.body as { error: string }).error).toContain(
      "already used by an API token",
    );
    await noAccount(10, "dev");
    expect((await callback("tok-eve")).status).toBe(403);
    await approve(t.db, "eve");
    await createToken(t.db, "EVE");
    const page = await callback("tok-eve");
    expect(page.status).toBe(403);
    expect(await page.text()).toContain("already used by an API token");
    const device = await deviceAs("tok-eve");
    expect(device.status).toBe(403);
    expect((device.body as { error: string }).error).toContain(
      "already used by an API token",
    );
    expect(await entry(11)).toMatchObject([{ state: "approved" }]);
    await noAccount(11, "eve");
  });

  test("an approved person with an installation signs in, and approval admits only them (AC12)", async () => {
    expect((await callback("tok-ann")).status).toBe(403);
    expect((await approve(t.db, "ann")).changed).toBe(true);
    const res = await callback("tok-ann");
    expect(res.status).toBe(302);
    expect(await whoami(tokenFrom(res))).toMatchObject({ name: "ann" });
    const cli = await deviceAs("tok-ann");
    expect(cli.status).toBe(200);
    expect(await whoami((cli.body as { token: string }).token)).toMatchObject({
      name: "ann",
    });
    // Bob can use Ann's installation, but approval is Ann's, not her account's.
    const bob = await callback("tok-bob");
    expect(bob.status).toBe(403);
    expect(await bob.text()).toContain("joined the waitlist");
    expect(await entry(6)).toMatchObject([{ state: "waiting" }]);
    await noAccount(6, "bob");
  });

  test("an approved person with no installation gets the install link and no token (AC13)", async () => {
    await callback("tok-cy");
    await approve(t.db, "cy");
    const res = await callback("tok-cy");
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(install);
    const cli = await deviceAs("tok-cy");
    expect(cli.status).toBe(403);
    expect((cli.body as { error: string }).error).toContain(install);
    await noAccount(7, "cy");
  });

  test("approval follows the GitHub account through a rename, not the login (AC15)", async () => {
    (people["tok-ann"] as { login: string }).login = "ann-renamed";
    const res = await callback("tok-ann");
    expect(res.status).toBe(302);
    expect(await whoami(tokenFrom(res))).toMatchObject({
      name: "ann-renamed",
    });
    expect(await entry(5)).toMatchObject([
      { state: "approved", login: "ann-renamed" },
    ]);
    people["tok-new-ann"] = { id: 9, login: "ann", installs: ["ann"] };
    const taker = await callback("tok-new-ann");
    expect(taker.status).toBe(403);
    expect(await taker.text()).toContain("joined the waitlist");
    expect(await entry(9)).toMatchObject([{ state: "waiting" }]);
  });
});

describe("a name another account or API token has used", () => {
  const taken = "already used by an API token or another account";
  const userRow = (githubId: number) =>
    t.db.select().from(users).where(eq(users.githubId, githubId));
  const tokensNamed = (name: string) =>
    t.db.select().from(apiTokens).where(eq(apiTokens.name, name));
  const revokeAll = (name: string) =>
    t.db
      .update(apiTokens)
      .set({ revokedAt: new Date() })
      .where(eq(apiTokens.name, name));
  const is = (id: number, login: string) => {
    people[`tok-${id}`] = { id, login, installs: ["acme"] };
    return `tok-${id}`;
  };

  test("an allowed account that takes over a login someone else signed in with is refused, and its first holder can come back", async () => {
    expect((await callback(is(20, "first"))).status).toBe(302);
    const renamed = await callback(is(20, "first-renamed"));
    expect(await whoami(tokenFrom(renamed))).toMatchObject({
      name: "first-renamed",
    });
    const before = await tokensNamed("first");

    const page = await callback(is(21, "First"));
    expect(page.status).toBe(403);
    expect(await page.text()).toContain(taken);
    const cli = await deviceAs("tok-21");
    expect(cli.status).toBe(403);
    expect((cli.body as { error: string }).error).toContain(taken);
    expect(await userRow(21)).toEqual([]);
    expect(await tokensNamed("first")).toEqual(before);
    expect(await tokensNamed("First")).toEqual([]);

    const back = await callback(is(20, "first"));
    expect(await whoami(tokenFrom(back))).toMatchObject({ name: "first" });
  });

  test("renaming to a used login is refused before the user row or browser token changes", async () => {
    await callback(is(22, "holder"));
    const mine = tokenFrom(await callback(is(23, "mover")));
    const before = await userRow(23);
    expect((await callback(is(23, "holder"))).status).toBe(403);
    expect(await userRow(23)).toEqual(before);
    expect(await whoami(mine)).toMatchObject({ name: "mover" });
  });

  test("a revoked API token's name is still refused", async () => {
    await createToken(t.db, "oldbot");
    await revokeAll("oldbot");
    const res = await callback(is(24, "OldBot"));
    expect(res.status).toBe(403);
    expect(await res.text()).toContain(taken);
    expect(await userRow(24)).toEqual([]);
  });

  test("someone who signed in under the name before keeps it, though their own revoked API token had it too", async () => {
    await callback(is(25, "tomtom"));
    await createToken(t.db, "tomtom");
    expect((await callback("tok-25")).status).toBe(403); // while it is active, as before
    await revokeAll("tomtom");
    const res = await callback("tok-25");
    expect(res.status).toBe(302);
    expect(await whoami(tokenFrom(res))).toMatchObject({ name: "tomtom" });
  });

  test("a name whose holder is unknown, or known only from the user row, is refused", async () => {
    await callback(is(26, "ghost"));
    await t.db
      .update(apiTokens)
      .set({ userId: null })
      .where(eq(apiTokens.name, "ghost"));
    await t.db.delete(users).where(eq(users.githubId, 26));
    expect((await callback(is(27, "ghost"))).status).toBe(403);
    await t.db.insert(users).values({ githubId: 28, login: "restored" });
    expect((await callback(is(29, "restored"))).status).toBe(403);
    expect((await callback(is(28, "restored"))).status).toBe(302);
  });

  // As after restoring a database without `api_tokens`: rows under a name, and
  // no token that says who held it.
  const remember = (owner: string) =>
    t.db
      .insert(memories)
      .values({ scope: "user", owner, author: owner, content: `${owner}'s` });

  test("a name with data and no record of its holder is refused, whatever kind the data is", async () => {
    const kinds: [string, (owner: string) => PromiseLike<unknown>][] = [
      ["memory", remember],
      [
        "webhook",
        (owner) =>
          t.db.insert(webhooks).values({
            owner,
            urlSealed: "x",
            urlHost: "x",
            secretSealed: "x",
            events: ["saved"],
          }),
      ],
      [
        "session",
        (owner) =>
          t.db
            .insert(sessions)
            .values({ owner, projectKey: "github.com/a/b", transcript: "x" }),
      ],
      [
        "settings",
        (owner) =>
          t.db.insert(userSettings).values({ owner, extractionFloor: 0.5 }),
      ],
      [
        "eval",
        (owner) =>
          t.db.insert(evalTurns).values({
            owner,
            agentSessionId: "s",
            turnIndex: 0,
            prompt: "x",
            reply: "x",
          }),
      ],
    ];
    for (const [i, [kind, add]] of kinds.entries()) {
      await add(`Lost-${kind}`);
      const res = await callback(is(40 + i, `lost-${kind}`));
      expect([kind, res.status]).toEqual([kind, 403]);
      expect(await userRow(40 + i)).toEqual([]);
    }
  });

  test("the account whose user row has the name keeps it, and after it renames nobody gets the old one", async () => {
    await remember("kept");
    await t.db.insert(users).values({ githubId: 50, login: "Kept" });
    expect((await callback(is(50, "kept"))).status).toBe(302);

    await remember("before");
    await t.db.insert(users).values({ githubId: 51, login: "before" });
    expect((await callback(is(51, "after"))).status).toBe(302);
    expect((await callback(is(52, "before"))).status).toBe(403);
  });

  test("the self-hosting guide's steps free a name, and give one to an account", async () => {
    const guide = readFileSync(
      new URL("../../../docs/self-hosting.md", import.meta.url),
      "utf8",
    );
    const run = async (step: string, id: number, login: string) => {
      const block = guide
        .split(`**${step}**`)[1]
        ?.match(/```sql\n([\s\S]*?)```/)?.[1];
      await t.db.execute(
        sql.raw(
          (block as string)
            .replaceAll("<login>", login)
            .replaceAll("<github-id>", String(id)),
        ),
      );
    };
    expect(guide).toContain("owner:rename --free <login>");
    const archives = new Set<string>();
    for (const id of [60, 61]) {
      const token = tokenFrom(await callback(is(id, "usedname")));
      const manual = await createToken(t.db, "UsedName");
      await remember("usedname");
      await t.db
        .insert(userSettings)
        .values({ owner: "usedname", extractionFloor: 0.5 });
      expect((await callback(is(id + 1, "usedname"))).status).toBe(403);
      await freeOwner(t.db, "USEDNAME");
      for (const old of [token, manual])
        expect((await whoami(old)).name).toBeUndefined();
      const login = (await userRow(id))[0]?.login as string;
      archives.add(login);
      expect(
        await t.db.select().from(memories).where(eq(memories.owner, login)),
      ).toHaveLength(1);
    }
    expect(archives.size).toBe(2);
    expect((await callback(is(64, "usedname"))).status).toBe(302);

    await callback(is(62, "given"));
    await remember("given");
    const displaced = await createToken(t.db, "given");
    expect((await callback(is(63, "given"))).status).toBe(403);
    await run("Give a name to an account", 63, "given");
    expect((await whoami(displaced)).name).toBeUndefined();
    expect((await callback("tok-63")).status).toBe(302);
    expect((await callback("tok-62")).status).toBe(403);
  });
});

describe("config and wiring", () => {
  test("/auth/config reports whether GitHub sign-in is on", async () => {
    expect(await (await app.request("/auth/config")).json()).toEqual({
      github: true,
      installUrl: "https://github.com/apps/impression-app/installations/new",
    });
    const off = createApp(t.db, fakeProviders());
    expect(await (await off.request("/auth/config")).json()).toEqual({
      github: false,
    });
    expect((await off.request("/auth/github")).status).toBe(404);
  });

  test("loadConfig parses the allowlist and requires both secrets", () => {
    const base = { GITHUB_CLIENT_ID: "a", GITHUB_CLIENT_SECRET: "b" };
    expect(loadConfig({}).github).toBeNull();
    expect(
      loadConfig({ ...base, GITHUB_ALLOWED_ACCOUNTS: " Acme, Sam ,," }).github
        ?.allowedAccounts,
    ).toEqual(["acme", "sam"]);
    expect(() => loadConfig({ GITHUB_CLIENT_ID: "a" })).toThrow(/together/);
    expect(() => loadConfig(base)).toThrow(/ALLOWED_ACCOUNTS/);
  });
});
