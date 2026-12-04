import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { waitlist } from "./db/schema.js";
import type { GithubClient } from "./github.js";
import { signInWithGithub } from "./github-auth.js";
import { createTestDb } from "./test-db.js";
import {
  approve,
  join,
  list,
  remove,
  WaitlistError,
  waitlistCommand,
} from "./waitlist.js";

const cfg = { allowedAccounts: ["acme"], clientSecret: "secret" };

/** Access token to GitHub user. Everyone here can use an installation on their own account. */
const people: Record<
  string,
  { id: number; login: string; email: string | null }
> = {};
const github = {
  getUser: async (tok: string) => people[tok],
  listInstallations: async (tok: string) => [
    { id: 1, account: people[tok]?.login },
  ],
} as unknown as GithubClient;

let t: Awaited<ReturnType<typeof createTestDb>>;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t.drop());

let nextId = 100;
/** A new GitHub account with a fresh id. */
function person(login: string, email: string | null = null) {
  const id = nextId++;
  people[`tok-${login}`] = { id, login, email };
  return id;
}
const signIn = (login: string) =>
  signInWithGithub(
    t.db,
    github,
    cfg,
    { accessToken: `tok-${login}`, refreshToken: null, expiresAt: null },
    "cli",
  );
const entry = async (id: number) =>
  (await t.db.select().from(waitlist).where(eq(waitlist.githubId, id)))[0];

describe("joining at the same moment as another write (AC6)", () => {
  test("two refused sign-ins leave one entry and one says joined", async () => {
    const id = person("twin");
    const results = await Promise.all([signIn("twin"), signIn("twin")]);
    const reasons = results.map((r) => (r.ok ? "ok" : r.reason)).sort();
    expect(reasons).toEqual(["waiting", "waitlisted"]);
    expect(
      await t.db.select().from(waitlist).where(eq(waitlist.githubId, id)),
    ).toHaveLength(1);
  });

  test("a sign-in racing an approval or a removal never sets the entry back to waiting", async () => {
    for (let i = 0; i < 5; i++) {
      const login = `racer${i}`;
      const id = person(login);
      await signIn(login);
      const [r] = await Promise.all([signIn(login), approve(t.db, login)]);
      expect((await entry(id))?.state).toBe("approved");
      // Its answer matches what its own write saw: waiting or let in, never joined.
      expect(r.ok || r.reason === "waiting").toBe(true);
      const [r2] = await Promise.all([signIn(login), remove(t.db, login)]);
      expect((await entry(id))?.state).toBe("removed");
      expect(r2.ok || r2.reason === "removed").toBe(true);
    }
  });

  test("a join after an approval answers as approved", async () => {
    const id = person("late");
    await join(t.db, { githubId: id, login: "late", email: null });
    await approve(t.db, "late");
    expect(
      (await join(t.db, { githubId: id, login: "late", email: null })).state,
    ).toBe("approved");
    expect((await signIn("late")).ok).toBe(true);
  });
});

describe("the operator's command", () => {
  test("approves and removes from each state, and repeats change nothing (AC8, AC9)", async () => {
    const id = person("dee");
    await signIn("dee");
    const removed = await waitlistCommand(t.db, ["remove", "DEE"]);
    expect(removed).toContain("Removed dee.");
    const decided = (await entry(id))?.decidedAt;
    expect(decided).toBeInstanceOf(Date);
    expect(await waitlistCommand(t.db, ["remove", "dee"])).toBe(
      "dee is already removed.",
    );
    expect((await entry(id))?.decidedAt).toEqual(decided);
    expect(await waitlistCommand(t.db, ["approve", "dee"])).toContain(
      "Approved dee.",
    );
    expect(await waitlistCommand(t.db, ["approve", "dee"])).toContain(
      "dee is already approved.",
    );
    expect((await entry(id))?.state).toBe("approved");
    expect(await waitlistCommand(t.db, ["remove", "dee"])).toContain(
      "Removed dee.",
    );
    // Waiting straight to approved.
    const id2 = person("eve");
    await signIn("eve");
    await approve(t.db, "eve");
    expect((await entry(id2))?.state).toBe("approved");
  });

  test("an unknown login fails, naming it, and creates nothing (AC8)", async () => {
    const count = async () => (await t.db.select().from(waitlist)).length;
    const before = await count();
    await expect(waitlistCommand(t.db, ["approve", "nobody"])).rejects.toThrow(
      "No waitlist entry has the login nobody.",
    );
    await expect(remove(t.db, "nobody")).rejects.toThrow(WaitlistError);
    expect(await count()).toBe(before);
  });

  test("two entries on one login after a rename change neither", async () => {
    const a = person("dup");
    await signIn("dup");
    const b = nextId++;
    await join(t.db, { githubId: b, login: "Dup", email: null });
    await expect(approve(t.db, "dup")).rejects.toThrow(`GitHub ids ${a}, ${b}`);
    expect((await entry(a))?.state).toBe("waiting");
    expect((await entry(b))?.state).toBe("waiting");
  });

  test("an approval reaches the next sign-in without a restart (AC10)", async () => {
    person("fay");
    expect((await signIn("fay")).ok).toBe(false);
    await approve(t.db, "fay");
    expect(await signIn("fay")).toMatchObject({ ok: true, name: "fay" });
    await remove(t.db, "fay");
    expect(await signIn("fay")).toMatchObject({ ok: false, reason: "removed" });
  });

  test("lists waiting entries first, oldest first, with every field (AC7)", async () => {
    await t.db.delete(waitlist);
    const rows = [
      { githubId: 1, login: "newer", joinedAt: new Date("2026-12-03") },
      { githubId: 2, login: "older", joinedAt: new Date("2026-12-01") },
      {
        githubId: 3,
        login: "oldest",
        state: "approved",
        joinedAt: new Date("2026-11-01"),
        decidedAt: new Date("2026-11-02T09:30:00Z"),
        email: "o@example.com",
      },
    ];
    await t.db.insert(waitlist).values(rows);
    expect((await list(t.db)).map((e) => e.login)).toEqual([
      "older",
      "newer",
      "oldest",
    ]);
    expect(await waitlistCommand(t.db, ["list"])).toBe(
      [
        "older  https://github.com/older",
        "  waiting, joined 2026-12-01 00:00 UTC, last approved or removed never",
        "  email: none public",
        "",
        "newer  https://github.com/newer",
        "  waiting, joined 2026-12-03 00:00 UTC, last approved or removed never",
        "  email: none public",
        "",
        "oldest  https://github.com/oldest",
        "  approved, joined 2026-11-01 00:00 UTC, last approved or removed 2026-11-02 09:30 UTC",
        "  email: o@example.com",
      ].join("\n"),
    );
    await t.db.delete(waitlist);
    expect(await waitlistCommand(t.db, ["list"])).toBe(
      "The waitlist is empty.",
    );
  });

  test("keeps the latest public email, prints it on list and approve, and clears it when hidden (AC14)", async () => {
    const id = person("gil", "gil@example.com");
    await signIn("gil");
    expect((await entry(id))?.email).toBe("gil@example.com");
    expect(await waitlistCommand(t.db, ["list"])).toContain(
      "email: gil@example.com",
    );
    expect(await waitlistCommand(t.db, ["approve", "gil"])).toContain(
      "Write to them at gil@example.com",
    );
    await remove(t.db, "gil");
    (people["tok-gil"] as { email: string | null }).email = null;
    await signIn("gil");
    expect((await entry(id))?.email).toBeNull();
    expect(await waitlistCommand(t.db, ["approve", "gil"])).toContain(
      "They have no public GitHub email",
    );
  });

  test("rejects anything else with the usage line", async () => {
    await expect(waitlistCommand(t.db, [])).rejects.toThrow("usage:");
    await expect(waitlistCommand(t.db, ["approve"])).rejects.toThrow("usage:");
  });
});

test("the waitlist alert's query is above zero exactly while someone waits (AC11)", async () => {
  const rules = JSON.parse(
    readFileSync(
      new URL("../../../ops/grafana/alerts.json", import.meta.url),
      "utf8",
    ),
  ).rules as { uid: string; data: { model: { rawSql?: string } }[] }[];
  const query = rules.find((r) => r.uid === "waitlist-waiting")?.data[0]?.model
    .rawSql;
  expect(query).toBeTruthy();
  const value = async () =>
    Number(
      (await t.db.execute<{ value: number }>(sql.raw(query as string)))[0]
        ?.value,
    );
  await t.db.delete(waitlist);
  expect(await value()).toBe(0);
  person("hal");
  await signIn("hal");
  expect(await value()).toBe(1);
  await approve(t.db, "hal");
  expect(await value()).toBe(0);
});
