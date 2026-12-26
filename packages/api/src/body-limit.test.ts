import { randomUUID } from "node:crypto";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { type ServerType, serve } from "@hono/node-server";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createApp, MAX_BODY_BYTES } from "./app.js";
import { createToken } from "./auth.js";
import { MAX_TRANSCRIPT_CHARS } from "./sessions.js";
import { createTestDb } from "./test-db.js";
import { fakeProviders } from "./test-providers.js";

// Over a real socket: whether a body has a length or comes in chunks is decided there.
let t: Awaited<ReturnType<typeof createTestDb>>;
let server: ServerType;
let port: number;
let token: string;

beforeAll(async () => {
  t = await createTestDb();
  token = await createToken(t.db, "alice");
  const app = createApp(t.db, fakeProviders(), {
    github: {
      clientId: "cid",
      clientSecret: "secret",
      allowedAccounts: ["acme"],
      appSlug: null,
      publicUrl: null,
    },
    githubClient: {} as never,
  });
  await new Promise<void>((ready) => {
    server = serve({ fetch: app.fetch, port: 0 }, () => ready());
  });
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise((done) => server.close(done));
  await t.drop();
});

/**
 * `refused` is for a body the server should turn away part way: it leaves the
 * request open, so the answer can't be to its end, and sends no more than the
 * server needs to see. That is the length alone, or the chunks up to the limit.
 */
function post(
  path: string,
  body: string,
  { chunked = false, auth = true, refused = false } = {},
) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    const req = request(
      {
        port,
        path,
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(auth ? { authorization: `Bearer ${token}` } : {}),
          ...(chunked
            ? { "transfer-encoding": "chunked" }
            : { "content-length": Buffer.byteLength(body) }),
        },
      },
      (res) => {
        let text = "";
        res.on("data", (d) => (text += d));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, text });
          if (refused) req.destroy();
        });
      },
    );
    req.on("error", reject);
    if (!refused) req.end(body);
    else if (chunked) req.write(body);
    else req.flushHeaders();
  });
}

/** Valid JSON of `bytes` bytes. */
const filler = (bytes: number) => `{"x":"${"x".repeat(bytes - 8)}"}`;

describe("request body limit", () => {
  test.each([false, true])(
    "refuses a larger body before reading it as JSON (chunked: %s)",
    async (chunked) => {
      for (const path of [
        "/api/memories/import",
        "/api/sessions",
        "/api/memories",
      ]) {
        const over = await post(path, filler(MAX_BODY_BYTES + 1), {
          chunked,
          refused: true,
        });
        expect([path, over.status]).toEqual([path, 413]);
        expect(JSON.parse(over.text).error).toContain("16 MB");
        const at = await post(path, filler(MAX_BODY_BYTES), { chunked });
        expect([path, at.status]).toEqual([path, 400]);
      }
    },
  );

  test("takes the longest transcript, in three-byte characters", async () => {
    const res = await post(
      "/api/sessions",
      JSON.stringify({
        project: { key: "github.com/acme/app" },
        transcript: "語".repeat(MAX_TRANSCRIPT_CHARS),
      }),
    );
    expect(res.status).toBe(201);
  });

  test("takes a full import batch of the longest memories, in three-byte characters", async () => {
    const memories = Array.from({ length: 200 }, (_, i) => ({
      id: randomUUID(),
      scope: "user",
      project: null,
      owner: "alice",
      content: `${i} `.padEnd(10_000, "語"),
      pathPrefix: null,
      tags: [],
      confidence: null,
      status: "active",
      staleReason: "語".repeat(1000),
      supersededBy: null,
      agent: "pi",
      anchors: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      checkedAt: null,
    }));
    const res = await post(
      "/api/memories/import",
      JSON.stringify({
        format: "impression-memories",
        version: 1,
        principal: "alice",
        memories,
      }),
      { chunked: true },
    );
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toMatchObject({ imported: 200 });
  });

  test("tells older CLIs eval push is gone without waiting for a large upload", async () => {
    const path = "/api/evals/turns";
    const res = await post(path, '{"turns":[]}');
    expect(res.status).toBe(410);
    expect(JSON.parse(res.text).error).toMatch(/eval push.*no longer/i);
    const large = await post(path, filler(MAX_BODY_BYTES + 1), {
      refused: true,
    });
    expect(large).toEqual(res);
  });

  test("keeps the sign-in poll, which needs no token, to a small body", async () => {
    const path = "/auth/github/device/poll";
    const over = await post(path, filler(20_000), {
      auth: false,
      refused: true,
    });
    expect(over.status).toBe(413);
    expect((await post(path, "{}", { auth: false })).status).toBe(400);
  });
});
