import { eq, sql } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { createApp } from "./app.js";
import { createToken } from "./auth.js";
import {
  conceptLinks,
  conceptMemories,
  concepts,
  dreamRuns,
  memories,
  projects,
  usageEvents,
} from "./db/schema.js";
import {
  askDream,
  buildDreamPrompt,
  type DreamPlan,
  type ExistingConcept,
  parseDream,
  resolvePlan,
} from "./dream.js";
import { removeTeamTopics } from "./memories.js";
import type { LlmProvider } from "./providers/index.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";
import { UsageRecorder } from "./usage.js";

describe("parseDream", () => {
  test("reads the JSON object out of a reply", () => {
    const plan = parseDream(
      'Here:\n{"concepts":[{"ref":"n1","parent":"","name":"Auth","summary":"s","memories":["m1"]}]}',
    );
    expect(plan).toEqual({
      concepts: [
        {
          ref: "n1",
          parent: null,
          name: "Auth",
          summary: "s",
          memories: ["m1"],
        },
      ],
      links: [],
    });
  });

  test("rejects replies that aren't a plan", () => {
    expect(parseDream("no idea")).toBeNull();
    expect(parseDream('{"concepts":"x"}')).toBeNull();
    expect(parseDream("{not json}")).toBeNull();
    // Reading missing memories as none would empty every concept.
    expect(parseDream('{"concepts":[{"ref":"c1","parent":null}]}')).toBeNull();
  });
});

describe("resolvePlan", () => {
  const refs = new Map([
    ["m1", "id1"],
    ["m2", "id2"],
    ["m3", "id3"],
    ["m4", "id4"],
    ["m5", "id5"],
    ["m6", "id6"],
  ]);
  const c = (
    ref: string,
    memories: string[],
    parent: string | null = null,
    name = ref,
  ) => ({ ref, parent, name, summary: "", memories });

  test("drops unknown memories, empty concepts and links to dropped concepts", () => {
    const r = resolvePlan(
      {
        concepts: [c("n1", ["m1", "m9", "m1"]), c("n2", ["m9"])],
        links: [
          ["n1", "n2"],
          ["n1", "n1"],
        ],
      },
      refs,
      [],
      new Map(),
    );
    expect(r.concepts.map((x) => [x.ref, x.memoryIds])).toEqual([
      ["n1", ["id1"]],
    ]);
    expect(r.links).toEqual([]);
  });

  test("keeps nesting to one level and keeps areas whose subtopics have members", () => {
    const r = resolvePlan(
      {
        concepts: [
          c("area", []),
          c("sub", ["m1"], "area"),
          c("subsub", ["m2"], "sub"),
          c("orphan", ["m3"], "missing"),
        ],
        links: [["subsub", "orphan"]],
      },
      refs,
      [],
      new Map(),
    );
    const parents = Object.fromEntries(
      r.concepts.map((x) => [x.ref, x.parentRef]),
    );
    expect(parents).toEqual({
      area: null,
      sub: "area",
      subsub: null,
      orphan: null,
    });
    expect(r.links).toEqual([["orphan", "subsub"]]);
  });

  test("matches existing concepts by members, not by the ref the model gave", () => {
    const existing: ExistingConcept[] = [
      {
        id: "old-a",
        parentId: null,
        name: "Auth",
        summary: "",
        memoryIds: ["id1", "id2"],
      },
      {
        id: "old-b",
        parentId: null,
        name: "Hooks",
        summary: "",
        memoryIds: ["id3", "id4"],
      },
    ];
    const plan: DreamPlan = {
      concepts: [
        // Swapped refs and a new name: membership wins and the old name stays.
        c("c2", ["m1", "m2"], null, "Authentication"),
        c("c1", ["m3"], null, "Hook failures"),
        c("n1", ["m4"], null, "Something else"),
      ],
      links: [],
    };
    const r = resolvePlan(plan, refs, existing, new Map());
    expect(r.concepts.map((x) => [x.id, x.name])).toEqual([
      ["old-a", "Auth"],
      ["old-b", "Hook failures"],
      [null, "Something else"],
    ]);
  });

  describe("when the plan leaves out names and summaries", () => {
    const old = (id: string, name: string, memoryIds: string[]) => ({
      id,
      parentId: null,
      name,
      summary: `About ${name}`,
      memoryIds,
    });
    const existing = [
      old("old-area", "Platform", []),
      old("old-a", "Auth", ["id1", "id2"]),
      old("old-b", "Hooks", ["id3", "id4"]),
    ];
    const conceptRefs = new Map([
      ["c1", "old-area"],
      ["c2", "old-a"],
      ["c3", "old-b"],
    ]);
    const bare = (
      ref: string,
      memories: string[],
      parent: string | null = null,
    ) => ({ ref, parent, memories });
    const resolve = (concepts: DreamPlan["concepts"]) =>
      resolvePlan(
        { concepts, links: [] },
        refs,
        existing,
        conceptRefs,
      ).concepts.map((x) => [x.id, x.name, x.summary]);

    test("an existing concept keeps its own, an area without memories included", () => {
      expect(
        resolve([
          bare("c1", []),
          { ...bare("c2", ["m1", "m2"], "c1"), summary: "New" },
          bare("c3", ["m3"]),
        ]),
      ).toEqual([
        ["old-area", "Platform", "About Platform"],
        ["old-a", "Auth", "New"],
        ["old-b", "Hooks", "About Hooks"],
      ]);
    });

    test("they come from the concept with the same members when refs are swapped", () => {
      expect(
        resolve([bare("c3", ["m1", "m2"]), bare("c2", ["m3", "m4"])]),
      ).toEqual([
        ["old-a", "Auth", "About Auth"],
        ["old-b", "Hooks", "About Hooks"],
      ]);
    });

    test("the ref doesn't name a concept whose members don't match", () => {
      // c3 holds Auth's memories, so the c2 beside it can't be Auth as well.
      expect(() =>
        resolve([bare("c3", ["m1", "m2"]), bare("c2", ["m5"])]),
      ).toThrow("no name for concept c2");
      expect(resolve([{ ...bare("c2", ["m5"]), name: "Deploys" }])).toEqual([
        [null, "Deploys", ""],
      ]);
      // The same name isn't enough to keep a summary of other memories.
      expect(resolve([{ ...bare("c2", ["m5"]), name: "Auth" }])).toEqual([
        ["old-a", "Auth", ""],
      ]);
      // An area whose ref is taken by the concept with its members.
      expect(() =>
        resolve([
          bare("c3", ["m1", "m2"]),
          bare("c2", []),
          bare("n1", ["m5"], "c2"),
        ]),
      ).toThrow("no name for concept c2");
    });

    test("a topic that grew a lot keeps its own when its ref and half its members agree", () => {
      const grown = ["m1", "m3", "m5", "m6"];
      expect(resolve([bare("c2", grown)])).toEqual([
        ["old-a", "Auth", "About Auth"],
      ]);
      // The ref points elsewhere, to nothing, or to a topic already claimed.
      const lonely = ["m5", "m6"];
      expect(() => resolve([bare("c3", ["m1", ...lonely])])).toThrow("no name");
      expect(() => resolve([bare("n1", grown)])).toThrow("no name");
      expect(() =>
        resolve([bare("c3", ["m1", "m2"]), bare("c2", ["m2", ...lonely])]),
      ).toThrow("no name for concept c2");
      // An area without members of its own can't vouch for new ones.
      expect(() => resolve([bare("c1", lonely)])).toThrow("no name");
    });

    test("less than half of the old members isn't enough", () => {
      expect(() =>
        resolvePlan(
          { concepts: [bare("c1", ["m4"])], links: [] },
          refs,
          [old("old-b", "Hooks", ["id4", "id5", "id6"])],
          new Map([["c1", "old-b"]]),
        ),
      ).toThrow("no name for concept c1");
    });

    test("retired members don't count against a match", () => {
      const r = resolvePlan(
        { concepts: [bare("c1", ["m1"])], links: [] },
        refs,
        [old("old-a", "Auth", ["id1", "gone1", "gone2", "gone3"])],
        new Map([["c1", "old-a"]]),
      );
      expect(r.concepts.map((x) => [x.id, x.name])).toEqual([
        ["old-a", "Auth"],
      ]);
    });

    test("the ref decides between concepts that match equally well", () => {
      const r = resolvePlan(
        { concepts: [bare("c2", ["m1", "m2"])], links: [] },
        refs,
        [
          old("old-a", "Auth", ["id1", "id2", "gone1", "gone2", "gone3"]),
          old("old-b", "Hooks", ["id1", "id2"]),
        ],
        new Map([
          ["c1", "old-a"],
          ["c2", "old-b"],
        ]),
      );
      expect(r.concepts.map((x) => [x.id, x.name])).toEqual([
        ["old-b", "Hooks"],
      ]);
    });

    test("a new concept without a name is an error, without a summary it has none", () => {
      expect(() => resolve([bare("n1", ["m1", "m3"])])).toThrow(
        "no name for concept n1",
      );
      expect(resolve([{ ...bare("n1", ["m1", "m3"]), name: "Login" }])).toEqual(
        [[null, "Login", ""]],
      );
    });
  });
});

test("buildDreamPrompt numbers memories and lists last run's concepts", () => {
  const { prompt, memoryRefs } = buildDreamPrompt(
    [
      {
        id: "a",
        content: "Tokens live in\nthe keychain",
        tags: [],
        paths: ["src/auth.ts"],
      },
      { id: "b", content: "x".repeat(700), tags: ["api"], paths: [] },
    ],
    [
      {
        id: "k",
        parentId: null,
        name: "Auth",
        summary: "How auth works",
        memoryIds: ["a", "gone"],
      },
    ],
  );
  expect([...memoryRefs]).toEqual([
    ["m1", "a"],
    ["m2", "b"],
  ]);
  expect(prompt).toContain(
    "m1: Tokens live in the keychain [files: src/auth.ts]",
  );
  expect(prompt).toContain(`m2: ${"x".repeat(600)}… [tags: api]`);
  expect(prompt).toContain(
    "c1: Auth\n  summary: How auth works\n  memories: m1",
  );
});

describe("POST /api/dream", () => {
  let t: Awaited<ReturnType<typeof createTestDb>>;
  let app: ReturnType<typeof createApp>;
  let alice: string;
  let bob: string;
  let usage: UsageRecorder;
  let reply: (prompt: string) => string | Promise<string> = () => "";
  let cutOff = false;
  const prompts: string[] = [];
  const project = { key: "github.com/acme/dream" };
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    t = await createTestDb();
    usage = new UsageRecorder(t.db);
    const providers = fakeProviders();
    providers.dreamLlm = {
      model: "fake",
      async complete(req) {
        prompts.push(req.prompt);
        usage.record({
          kind: "completion",
          provider: "anthropic",
          model: "fake",
          inputTokens: 1,
          outputTokens: 1,
        });
        if (cutOff) req.onCutOff?.();
        return reply(req.prompt);
      },
    };
    app = createApp(t.db, providers);
    alice = await createToken(t.db, "alice");
    bob = await createToken(t.db, "bob");
    const add = async (
      token: string,
      key: string,
      content: string,
      extra: Record<string, unknown> = {},
    ) => {
      const res = await app.request("/api/memories", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          scope: "project",
          project,
          content,
          dedup: false,
          ...extra,
        }),
      });
      expect(res.status).toBe(201);
      ids[key] = (await res.json()).id;
    };
    await add(alice, "login", "Login goes through GitHub's device flow");
    await add(alice, "tokens", "API tokens are hashed with sha256");
    await add(alice, "hooks", "The session-end hook uploads the transcript");
    await add(alice, "practice", "Prefer small commits", {
      scope: "user",
      project: undefined,
      tags: ["practice"],
    });
    await add(bob, "bobs", "Bob's private note about deploys");
    await add(bob, "team", "Deploys go through Fly");
    const shared = await app.request(`/api/memories/${ids.team}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${bob}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ scope: "team" }),
    });
    // oxlint-disable-next-line vitest/no-standalone-expect -- setup check: the share must land before the tests read it
    expect(shared.status).toBe(200);
  });
  afterAll(() => t.drop());
  beforeEach(async () => {
    await t.db.delete(dreamRuns);
    prompts.length = 0;
    cutOff = false;
  });

  const dreamCall = (token = alice, key = project.key) =>
    app.request(`/api/dream?project=${encodeURIComponent(key)}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });

  /** The memory ref the prompt gave a memory, found by a word of its text. */
  const ref = (prompt: string, word: string) =>
    prompt.match(new RegExp(`(m\\d+): [^\\n]*${word}`))?.[1] as string;

  const conceptsOf = async (owner: string) => {
    const rows = await t.db
      .select()
      .from(concepts)
      .where(eq(concepts.owner, owner))
      .orderBy(concepts.name);
    const members = await t.db.select().from(conceptMemories);
    return rows.map((r) => ({
      ...r,
      members: members
        .filter((m) => m.conceptId === r.id)
        .map((m) => m.memoryId)
        .sort(),
    }));
  };

  test("groups the caller's memories and team ones, without practices or others' private ones", async () => {
    reply = (p) =>
      JSON.stringify({
        concepts: [
          {
            ref: "n1",
            parent: null,
            name: "Auth",
            summary: "How sign-in works",
            memories: [ref(p, "Login"), ref(p, "tokens")],
          },
          {
            ref: "n2",
            parent: null,
            name: "Hooks and deploys",
            summary: "s",
            memories: [ref(p, "hook"), ref(p, "Fly")],
          },
        ],
        links: [["n1", "n2"]],
      });
    const res = await dreamCall();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      memories: 4,
      concepts: 2,
      created: 2,
      kept: 0,
      removed: 0,
      uncategorized: 0,
    });
    expect(prompts[0]).toContain("Fly");
    expect(prompts[0]).not.toContain("small commits");
    expect(prompts[0]).not.toContain("private note");
    const cs = await conceptsOf("alice");
    expect(cs.map((c) => [c.name, c.members])).toEqual([
      ["Auth", [ids.login, ids.tokens].sort()],
      ["Hooks and deploys", [ids.hooks, ids.team].sort()],
    ]);
    expect(await t.db.select().from(conceptLinks)).toHaveLength(1);
    await usage.flush();
    const used = await t.db
      .select()
      .from(usageEvents)
      .where(eq(usageEvents.operation, "dream"));
    expect(used).toHaveLength(1);
  });

  test("a rerun keeps ids of concepts whose members barely changed and removes the rest", async () => {
    const before = await conceptsOf("alice");
    reply = (p) => {
      expect(p).toMatch(/c\d: Auth\n/);
      return JSON.stringify({
        concepts: [
          {
            ref: "c1",
            parent: null,
            name: "Signing in",
            summary: "How sign-in works now",
            memories: [ref(p, "Login"), ref(p, "tokens")],
          },
        ],
        links: [],
      });
    };
    const res = await dreamCall();
    expect(await res.json()).toMatchObject({
      concepts: 1,
      created: 0,
      kept: 1,
      removed: 1,
      uncategorized: 2,
    });
    const after = await conceptsOf("alice");
    const auth = after.find((c) => c.id === before[0]?.id);
    expect(auth).toMatchObject({
      name: "Auth",
      summary: "How sign-in works now",
    });
    expect(after).toHaveLength(1);
    expect(await t.db.select().from(conceptLinks)).toHaveLength(0);
  });

  test("lists the caller's concepts and filters memories by them", async () => {
    const get = async (path: string, token = alice) => {
      const res = await app.request(path, {
        headers: { authorization: `Bearer ${token}` },
      });
      return res.json();
    };
    const { items } = await get(
      `/api/dream?project=${encodeURIComponent(project.key)}`,
    );
    expect(items).toMatchObject([{ name: "Auth", count: 2, parentId: null }]);
    const inAuth = await get(
      `/api/memories?project=${encodeURIComponent(project.key)}&concept=${items[0].id}`,
    );
    expect(inAuth.items.map((m: { id: string }) => m.id).sort()).toEqual(
      [ids.login, ids.tokens].sort(),
    );
    const none = await get(
      `/api/memories?project=${encodeURIComponent(project.key)}&concept=none`,
    );
    expect(none.items.map((m: { id: string }) => m.id).sort()).toEqual(
      [ids.hooks, ids.team].sort(),
    );
    // Someone else's concept filters to nothing.
    const asBob = await get(
      `/api/memories?project=${encodeURIComponent(project.key)}&concept=${items[0].id}`,
      bob,
    );
    expect(asBob.items).toEqual([]);
  });

  test("bob's run leaves alice's concepts alone", async () => {
    reply = (p) =>
      JSON.stringify({
        concepts: [
          {
            ref: "n1",
            name: "Deploys",
            summary: "s",
            memories: [ref(p, "Fly"), ref(p, "deploys")],
          },
        ],
      });
    expect((await dreamCall(bob)).status).toBe(200);
    expect(await conceptsOf("alice")).toHaveLength(1);
    expect(await conceptsOf("bob")).toHaveLength(1);
  });

  test("a reply that isn't a plan changes nothing", async () => {
    const before = await conceptsOf("alice");
    reply = () => "sorry";
    const res = await dreamCall();
    expect(res.status).toBe(502);
    expect(await conceptsOf("alice")).toEqual(before);
  });

  test("a plan that would leave no concepts fails and changes nothing", async () => {
    const before = await conceptsOf("alice");
    expect(before).not.toEqual([]);
    for (const plan of [
      { concepts: [{ ref: "c1", memories: ["m99999"] }] },
      { concepts: [] },
    ]) {
      reply = () => JSON.stringify(plan);
      const res = await dreamCall();
      expect(res.status).toBe(502);
      expect((await res.json()).error).toContain("no concepts");
      expect(await conceptsOf("alice")).toEqual(before);
    }
  });

  test("a model that never finishes hits the deadline with its own error", async () => {
    const stuck: LlmProvider = {
      model: "fake",
      complete: ({ signal }) =>
        new Promise((_, fail) => {
          signal?.addEventListener("abort", () => fail(signal.reason));
        }),
    };
    await expect(askDream(stuck, "p", 20)).rejects.toThrow(
      "the model didn't finish its reply within",
    );
  });

  test("a cut-off reply says so and changes nothing, even when it reads as a plan", async () => {
    const before = await conceptsOf("alice");
    reply = () => '{"concepts":[]}';
    cutOff = true;
    const res = await dreamCall();
    expect(res.status).toBe(502);
    expect((await res.json()).error).toContain("cut off");
    expect(await conceptsOf("alice")).toEqual(before);
  });

  test("needs a visible project", async () => {
    expect((await dreamCall(alice, "")).status).toBe(400);
    expect((await dreamCall(alice, "github.com/acme/nope")).status).toBe(404);
  });

  test("two simultaneous requests claim one run before asking the model", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    reply = async () => {
      if (prompts.length === 1) await held;
      return "not a plan";
    };
    const both = [dreamCall(), dreamCall()];
    const refused = await Promise.race(both);
    release();
    await Promise.all(both);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/already grouping/i);
    expect(prompts).toHaveLength(1);
    expect(await t.db.select().from(dreamRuns)).toHaveLength(1);
  });

  test("ten manual runs in 24 hours across projects, including failures, are one person's limit", async () => {
    const [other] = await t.db
      .insert(projects)
      .values({ key: "path:/other", name: "other" })
      .returning();
    const run = {
      projectId: other!.id,
      owner: "alice",
      model: "fake",
      trigger: "manual",
      finishedAt: new Date(),
    };
    await t.db
      .insert(dreamRuns)
      .values([
        ...Array.from({ length: 9 }, () => run),
        { ...run, trigger: "daily" },
        { ...run, startedAt: sql`now() - interval '25 hours'` },
      ]);
    reply = () => "not a plan";
    expect((await dreamCall()).status).toBe(502);
    const refused = await dreamCall();
    expect(refused.status).toBe(429);
    expect((await refused.json()).error).toMatch(/10.*24 hours/);
    expect(prompts).toHaveLength(1);
    expect((await dreamCall(bob)).status).toBe(502);
  });

  const unshare = (id: string) =>
    app.request(`/api/memories/${id}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${bob}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ scope: "project" }),
    });

  const hardDelete = (id: string) =>
    app.request(`/api/memories/${id}?hard=true`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${bob}` },
    });

  async function shippingTopics(owner = "bob") {
    await t.db.delete(concepts);
    const [p] = await t.db
      .select()
      .from(projects)
      .where(eq(projects.key, project.key));
    const projectId = p!.id;
    const [shared] = await t.db
      .insert(memories)
      .values({
        projectId,
        scope: "team",
        owner,
        author: owner,
        content: "Release checklist",
      })
      .returning();
    const id = shared!.id;
    reply = (p) =>
      JSON.stringify({
        concepts: [
          {
            ref: "area",
            name: "Shipping",
            summary: "Release process",
            memories: [],
          },
          {
            ref: "sub",
            parent: "area",
            name: "Deployments",
            summary: "Before releasing",
            memories: [ref(p, "hook"), ref(p, "checklist")],
          },
          {
            ref: "sib",
            parent: "area",
            name: "Login",
            summary: "Sign in",
            memories: [ref(p, "tokens")],
          },
        ],
      });
    if ((await dreamCall()).status !== 200)
      throw new Error("topic setup failed");
    return { id, projectId };
  }

  async function regroupWithoutChecklist(
    owner: string,
    status: "active" | "retired" | "superseded",
  ) {
    const { id } = await shippingTopics(owner);
    const before = await conceptsOf("alice");
    await t.db.update(memories).set({ status }).where(eq(memories.id, id));
    reply = (p) =>
      JSON.stringify({
        concepts: [
          { ref: "area", name: "Releases", memories: [] },
          {
            ref: "sub",
            name: "Hooks",
            parent: "area",
            memories: [ref(p, "hook")],
          },
        ],
      });
    const result = await dreamCall();
    return { id, before, result };
  }

  test("a retired member of your own still allows a match", async () => {
    const { before, result } = await regroupWithoutChecklist(
      "alice",
      "retired",
    );
    expect(result.status).toBe(200);
    expect(prompts.at(-1)).toContain("Before releasing");
    const old = before.find((c) => c.name === "Deployments")!;
    expect(await conceptsOf("alice")).toContainEqual(
      expect.objectContaining({
        id: old.id,
        name: old.name,
        summary: old.summary,
      }),
    );
  });

  test.each([
    ["active", unshare],
    ["superseded", hardDelete],
    ["retired", unshare],
  ] as const)(
    "omitting a teammate's %s memory rebuilds its topic and area",
    async (status, remove) => {
      const { id, result } = await regroupWithoutChecklist("bob", status);
      expect((await remove(id)).ok).toBe(true);
      expect(await result.json()).toMatchObject({ created: 2, kept: 0 });
      expect(prompts.at(-1)).not.toMatch(
        /Shipping|Release process|Deployments|Before releasing/,
      );
      expect(await conceptsOf("alice")).toMatchObject([
        { name: "Hooks", summary: "" },
        { name: "Releases", summary: "" },
      ]);
    },
  );

  test("a private member left by an older server is cleaned up before the next model call", async () => {
    const { id } = await shippingTopics();
    await t.db
      .update(memories)
      .set({ scope: "project" })
      .where(eq(memories.id, id));
    reply = (p) =>
      JSON.stringify({
        concepts: [{ ref: "n1", name: "Hooks", memories: [ref(p, "hook")] }],
      });
    expect((await dreamCall()).status).toBe(200);
    expect(prompts.at(-1)).not.toMatch(
      /Shipping|Release process|Deployments|Before releasing/,
    );
    expect(await conceptsOf("alice")).toMatchObject([
      { name: "Hooks", summary: "" },
    ]);
  });

  test("two unshares in one area take turns removing its topics", async () => {
    const { id, projectId } = await shippingTopics();
    const [second] = await t.db
      .insert(memories)
      .values({
        projectId,
        scope: "team",
        owner: "bob",
        author: "bob",
        content: "Another note",
      })
      .returning();
    const sibling = (await conceptsOf("alice")).find(
      (c) => c.name === "Login",
    )!;
    await t.db
      .insert(conceptMemories)
      .values({ conceptId: sibling.id, memoryId: second!.id });
    const { changes, waits } = await t.db.transaction(async (tx) => {
      await tx.execute(sql`LOCK TABLE concepts IN SHARE MODE`);
      const changes = [unshare(id), unshare(second!.id)];
      const waits = await vi.waitFor(async () => {
        const rows = await t.db.execute(
          sql`SELECT wait_event FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        expect(rows).toHaveLength(2);
        return rows.map((r) => r.wait_event);
      });
      return { changes, waits };
    });
    expect((await Promise.all(changes)).map((r) => r.status)).toEqual([
      200, 200,
    ]);
    expect(waits.sort()).toEqual(["advisory", "relation"]);
    expect(await conceptsOf("alice")).toEqual([]);
  });

  test.each(["unshare", "hard delete", "migration"])(
    "%s removes other people's topics and their areas, but keeps sibling topics",
    async (change) => {
      const { id, projectId } = await shippingTopics();
      const [own] = await t.db
        .insert(concepts)
        .values({
          projectId,
          owner: "bob",
          name: "Mine",
          summary: "Still mine",
        })
        .returning();
      await t.db
        .insert(conceptMemories)
        .values({ conceptId: own!.id, memoryId: id });
      const get = (path: string) =>
        app.request(`/api/${path}`, {
          headers: { authorization: `Bearer ${alice}` },
        });
      const lane = `village/lanes/${(await conceptsOf("alice")).find((c) => c.name === "Shipping")!.id}`;
      expect(await (await get(lane)).json()).toEqual({
        summary: "Release process",
      });
      // The model already saw the shared memory. It must not write it back.
      reply = async (p) => {
        if (change === "migration") {
          await t.db
            .update(memories)
            .set({ scope: "project" })
            .where(eq(memories.id, id));
          await t.sql.file("drizzle/0028_private_topics.sql");
        } else if (change === "unshare") await unshare(id);
        else await hardDelete(id);
        return JSON.stringify({
          concepts: [
            { ref: "c1", name: "Shipping", memories: [ref(p, "hook")] },
          ],
        });
      };
      expect((await dreamCall()).status).toBe(409);
      expect(prompts.at(-1)).toContain("Release checklist");
      expect(await conceptsOf("bob")).toMatchObject([{ name: "Mine" }]);
      expect(await conceptsOf("alice")).toMatchObject([
        { name: "Login", parentId: null },
      ]);
      expect((await get(lane)).status).toBe(404);
      const none = await (
        await get(`memories?project=${project.key}&concept=none`)
      ).json();
      expect(none.items).toContainEqual(
        expect.objectContaining({ id: ids.hooks }),
      );
      reply = (p) =>
        JSON.stringify({
          concepts: [{ ref: "n1", name: "Hooks", memories: [ref(p, "hook")] }],
        });
      expect((await dreamCall()).status).toBe(200);
      expect(prompts.at(-1)).not.toMatch(
        /Shipping|Release process|Deployments|Before releasing/,
      );
      expect(await conceptsOf("alice")).toMatchObject([
        { name: "Hooks", summary: "" },
      ]);
    },
  );

  const waiting = (query: string) =>
    vi.waitFor(async () => {
      const rows = await t.db.execute(
        sql`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE ${query}`,
      );
      expect(rows).toHaveLength(1);
    });

  test("a save waiting for an unshare sees the private scope after it gets the lock", async () => {
    const { id } = await shippingTopics();
    const plan = reply;
    const [group] = await t.db.transaction(async (tx) => {
      reply = async (p) => {
        const affected = eq(memories.id, id);
        await tx.update(memories).set({ scope: "project" }).where(affected);
        await removeTeamTopics(tx, affected);
        return plan(p);
      };
      const group = dreamCall();
      await waiting("%memories%for key share%");
      return [group] as const;
    });
    expect((await group).status).toBe(409);
    expect(await conceptsOf("alice")).toMatchObject([
      { name: "Login", parentId: null },
    ]);
  });

  test("unsharing during the save waits for the new membership before removing the topic", async () => {
    await t.db.delete(concepts);
    const [group, change] = await t.db.transaction(async (tx) => {
      reply = async (p) => {
        await tx.execute(sql`LOCK TABLE concepts IN SHARE MODE`);
        return JSON.stringify({
          concepts: [
            { ref: "n1", name: "Deployments", memories: [ref(p, "Fly")] },
          ],
        });
      };
      const group = dreamCall();
      await waiting('%insert into "concepts"%');
      const change = unshare(ids.team as string);
      await waiting("%memories%for update%");
      return [group, change] as const;
    });
    expect((await group).status).toBe(200);
    expect((await change).status).toBe(200);
    expect(await conceptsOf("alice")).toEqual([]);
  });
});
