import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HEAD, REPO, fakeGithub, loopPr } from "./fake-github.mjs";
import { textHash } from "./gate.mjs";
import { modelProxy } from "./model-proxy.mjs";
import { readPersonas, review } from "./review.mjs";
import onlyRepo from "./reviewer/only-repo.mjs";

const gated = {
  number: 12,
  head: HEAD,
  main: "b".repeat(40),
  textHash: textHash(loopPr()),
};

/** Runs a review with a stand-in for the container that answers `verdict` to every id. */
async function reviewed({ pr = loopPr(), gate = gated, verdict = "yes" } = {}) {
  const seen = {};
  const outcome = await review({
    gh: fakeGithub({ open: [pr] }).gh,
    repo: REPO,
    gated: gate,
    copy: "/copy",
    proxy: modelProxy("sk-secret"),
    run: async ({ socketDir, request: text }) => {
      seen.request = text;
      seen.socket = existsSync(join(socketDir, "openai.sock"));
      seen.asked = text.match(/^Judge each of these ids once: (.*)\.$/m)[1];
      const verdicts = seen.asked
        .split(", ")
        .map((id) => ({ id, verdict, evidence: "time.ts:4" }));
      const message = {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text: JSON.stringify({ verdicts }) }],
      };
      return {
        exitCode: 0,
        stdout: JSON.stringify({ type: "message_end", message }),
      };
    },
  });
  return { outcome, seen };
}

describe("review", () => {
  it("asks about every criterion and every Persona's invariants", async () => {
    const { outcome, seen } = await reviewed();
    expect(outcome.approved).toBe(true);
    const asked = seen.asked.split(", ");
    expect(asked).toEqual(
      expect.arrayContaining([
        "AC1",
        "AC2",
        "accounts/I1",
        "agents/I1",
        "improvement/I8",
        "memories/I9",
        "retrieval/I7",
        "nothing-removed",
      ]),
    );
    for (const { text } of readPersonas()) expect(seen.request).toContain(text);
    expect(seen.request).toContain("p95 of GET /api/usage falls");
    expect(seen.request).toContain("diff --git");
    expect(seen.request).not.toContain("sk-secret");
    expect(seen.socket).toBe(true);
  });

  it("refuses when an answer isn't yes", async () => {
    const { outcome } = await reviewed({ verdict: "can't tell" });
    expect(outcome.approved).toBe(false);
  });

  it.each([
    ["without a claim", "## Acceptance criteria\n\n- AC1: Works.\n"],
    ["without criteria", "## Claim\n\nFaster.\n"],
  ])("refuses a PR %s before calling a model", async (_, body) => {
    const pr = loopPr({ body });
    const gate = { ...gated, textHash: textHash(pr) };
    const { outcome, seen } = await reviewed({ pr, gate });
    expect(outcome.approved).toBe(false);
    expect(seen).toEqual({});
  });

  it("refuses a description edited since the gate read it", async () => {
    const pr = loopPr({ body: `${loopPr().body}\nMore.` });
    const { outcome, seen } = await reviewed({ pr });
    expect(outcome.approved).toBe(false);
    expect(seen).toEqual({});
  });
});

describe("modelProxy", () => {
  const servers = [];
  afterEach(() => {
    for (const s of servers.splice(0)) s.close();
  });
  const listen = (server, at) =>
    new Promise((resolve) => {
      servers.push(server);
      server.listen(at, () => resolve(server.address()));
    });
  const send = (socketPath, method, path, body) =>
    new Promise((resolve, reject) => {
      const headers = { authorization: "Bearer from-the-container" };
      const req = request({ socketPath, method, path, headers }, (res) => {
        let text = "";
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve({ status: res.statusCode, text }));
      });
      req.on("error", reject);
      req.end(body);
    });

  it("adds the key to model requests and passes nothing else on", async () => {
    const got = [];
    const openai = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      got.push({ url: req.url, key: req.headers.authorization, body });
      res.writeHead(429, { "content-type": "text/event-stream" });
      res.end("data: hi\n\n");
    });
    const { port } = await listen(openai, 0);
    const socket = join(mkdtempSync(join(tmpdir(), "proxy-")), "s.sock");
    await listen(modelProxy("sk-secret", `http://127.0.0.1:${port}`), socket);

    expect(await send(socket, "POST", "/v1/responses", "{}")).toEqual({
      status: 429,
      text: "data: hi\n\n",
    });
    expect((await send(socket, "GET", "/v1/responses")).status).toBe(404);
    expect((await send(socket, "POST", "/v1/files", "{}")).status).toBe(404);
    expect(got).toEqual([
      { url: "/v1/responses", key: "Bearer sk-secret", body: "{}" },
    ]);
  });
});

describe("onlyRepo", () => {
  it("keeps the reviewer's tools inside the copy", () => {
    const base = mkdtempSync(join(tmpdir(), "only-repo-"));
    const copy = join(base, "copy");
    mkdirSync(copy);
    writeFileSync(join(copy, "a.ts"), "");
    writeFileSync(join(base, "secret"), "");
    symlinkSync("../secret", join(copy, "link.ts"));
    vi.spyOn(process, "cwd").mockReturnValue(copy);
    let onCall;
    onlyRepo({ on: (_, handler) => (onCall = handler) });
    const call = (path) => {
      const input = path === undefined ? {} : { path };
      return { blocked: onCall({ input })?.block === true, path: input.path };
    };

    expect(call("a.ts")).toEqual({ blocked: false, path: join(copy, "a.ts") });
    expect(call(undefined)).toEqual({ blocked: false, path: copy });
    for (const path of [
      "../secret",
      "link.ts",
      join(base, "secret"),
      "/proc/self/environ",
      "~/.ssh",
      "file:///etc/passwd",
      `${copy}-other`,
    ])
      expect(call(path)).toEqual({ blocked: true, path });
  });
});
