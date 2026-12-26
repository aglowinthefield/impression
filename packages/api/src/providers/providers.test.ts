import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, test } from "vitest";
import { EMBEDDING_DIM } from "../db/schema.js";
import { anthropicLlm } from "./anthropic.js";
import {
  createProviders,
  type Fetch,
  type LlmProvider,
  ProviderError,
} from "./index.js";
import { ollamaEmbeddings, ollamaLlm } from "./ollama.js";
import { openaiEmbeddings } from "./openai.js";

function fakeFetch(reply: unknown, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn: Fetch = async (url, init) => {
    calls.push({ url: String(url), init: init as RequestInit });
    return new Response(
      typeof reply === "string" ? reply : JSON.stringify(reply),
      { status },
    );
  };
  return { fn, calls, body: () => JSON.parse(String(calls[0]?.init.body)) };
}

describe("openaiEmbeddings", () => {
  test("sends the model, dimensions and key, and returns vectors in input order", async () => {
    const f = fakeFetch({
      data: [
        { index: 1, embedding: [2] },
        { index: 0, embedding: [1] },
      ],
    });
    const p = openaiEmbeddings({ apiKey: "k", fetch: f.fn });
    expect(await p.embed(["a", "b"])).toEqual([[1], [2]]);
    expect(f.calls[0]?.url).toBe("https://api.openai.com/v1/embeddings");
    expect(new Headers(f.calls[0]?.init.headers).get("authorization")).toBe(
      "Bearer k",
    );
    expect(f.body()).toMatchObject({
      model: "text-embedding-3-small",
      dimensions: 768,
      input: ["a", "b"],
    });
    expect([p.model, p.dimensions]).toEqual(["text-embedding-3-small", 768]);
  });

  test("makes no request for empty input", async () => {
    const f = fakeFetch({});
    expect(
      await openaiEmbeddings({ apiKey: "k", fetch: f.fn }).embed([]),
    ).toEqual([]);
    expect(f.calls).toHaveLength(0);
  });

  test("turns an HTTP error into a ProviderError with the status", async () => {
    const f = fakeFetch("bad key", 401);
    await expect(
      openaiEmbeddings({ apiKey: "k", fetch: f.fn }).embed(["a"]),
    ).rejects.toThrow(/openai: HTTP 401 bad key/);
  });

  test("rejects a response with the wrong number of vectors", async () => {
    const f = fakeFetch({ data: [] });
    await expect(
      openaiEmbeddings({ apiKey: "k", fetch: f.fn }).embed(["a"]),
    ).rejects.toBeInstanceOf(ProviderError);
  });
});

describe("anthropicLlm", () => {
  test("posts a message and joins text blocks", async () => {
    const f = fakeFetch({
      content: [
        { type: "text", text: "hel" },
        { type: "text", text: "lo" },
      ],
    });
    const llm = anthropicLlm({ apiKey: "k", fetch: f.fn });
    expect(
      await llm.complete({ system: "s", prompt: "p", maxTokens: 50 }),
    ).toBe("hello");
    const h = new Headers(f.calls[0]?.init.headers);
    expect(h.get("x-api-key")).toBe("k");
    expect(h.get("anthropic-version")).toBe("2023-06-01");
    expect(f.body()).toEqual({
      model: "claude-haiku-5-5",
      max_tokens: 50,
      system: "s",
      messages: [{ role: "user", content: "p" }],
    });
  });
});

describe("a streamed anthropic reply", () => {
  const start = {
    type: "message_start",
    message: { content: [], usage: { input_tokens: 11, output_tokens: 1 } },
  };
  const text = (t: string) => ({
    type: "content_block_delta",
    index: 1,
    delta: { type: "text_delta", text: t },
  });
  const end = (stop_reason: string) => [
    {
      type: "message_delta",
      delta: { stop_reason },
      usage: { output_tokens: 30 },
    },
    { type: "message_stop" },
  ];
  /** Asks for a long reply and answers with these events, 7 bytes at a time. */
  const ask = async (events: { type: string }[]) => {
    const bytes = new TextEncoder().encode(
      events
        .map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
        .join(""),
    );
    const usage: unknown[] = [];
    let cutOff = false;
    let body: unknown;
    const reply = anthropicLlm({
      apiKey: "k",
      onUsage: (u) => usage.push([u.inputTokens, u.outputTokens]),
      fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        return new Response(
          new ReadableStream({
            start(c) {
              for (let i = 0; i < bytes.length; i += 7)
                c.enqueue(bytes.slice(i, i + 7));
              c.close();
            },
          }),
        );
      },
    }).complete({
      prompt: "p",
      maxTokens: 64_000,
      onCutOff: () => {
        cutOff = true;
      },
    });
    const outcome = await reply.catch((e: Error) => e.message);
    return { outcome, usage, cutOff, body };
  };

  test("is asked for when the reply may be long, and joins its text", async () => {
    const r = await ask([
      start,
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "hmm" },
      } as { type: string },
      text("Zoë "),
      { type: "ping" },
      text("says hi"),
      ...end("end_turn"),
    ]);
    expect(r).toMatchObject({
      outcome: "Zoë says hi",
      usage: [[11, 30]],
      cutOff: false,
      body: { stream: true, max_tokens: 64_000 },
    });
  });

  test("reports a cut-off", async () => {
    const r = await ask([start, text("{"), ...end("max_tokens")]);
    expect(r).toMatchObject({ outcome: "{", cutOff: true });
  });

  test("fails when the stream breaks, and still counts what it used", async () => {
    const failed = await ask([
      start,
      text("{"),
      { type: "error", error: { message: "Overloaded" } } as { type: string },
    ]);
    expect(failed).toMatchObject({
      outcome: "anthropic: Overloaded",
      usage: [[11, 1]],
    });
    const ended = await ask([start, text("{")]);
    expect(ended).toMatchObject({
      outcome: "anthropic: the reply stopped midway",
      usage: [[11, 1]],
    });
  });
});

describe("a stream that stays open", () => {
  /** A server that answers with `events`, then pings until the caller hangs up. */
  const open = async (
    events: { type: string }[],
    run: (llm: LlmProvider, usage: number[][]) => Promise<void>,
  ) => {
    let hungUp: () => void;
    const closed = new Promise<void>((ok) => {
      hungUp = ok;
    });
    const send = (res: ServerResponse, e: { type: string }) =>
      res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    const server = createServer((_req, res) => {
      for (const e of events) send(res, e);
      const pings = setInterval(() => send(res, { type: "ping" }), 5);
      res.on("close", () => {
        clearInterval(pings);
        hungUp();
      });
    });
    await new Promise<void>((ok) => {
      server.listen(0, "127.0.0.1", ok);
    });
    try {
      const usage: number[][] = [];
      const { port } = server.address() as AddressInfo;
      await run(
        anthropicLlm({
          apiKey: "k",
          baseUrl: `http://127.0.0.1:${port}`,
          onUsage: (u) => usage.push([u.inputTokens, u.outputTokens]),
        }),
        usage,
      );
      await closed;
    } finally {
      server.closeAllConnections();
      server.close();
    }
  };
  const start = {
    type: "message_start",
    message: { usage: { input_tokens: 11, output_tokens: 1 } },
  };

  test("ends at message_stop", { timeout: 2000 }, () =>
    open(
      [
        start,
        {
          type: "content_block_delta",
          delta: { type: "text_delta", text: "hi" },
        } as { type: string },
        { type: "message_stop" },
      ],
      async (llm) => {
        expect(await llm.complete({ prompt: "p", maxTokens: 64_000 })).toBe(
          "hi",
        );
      },
    ),
  );

  test(
    "ends at the caller's deadline, and still counts what it used",
    {
      timeout: 2000,
    },
    () =>
      open([start], async (llm, usage) => {
        await expect(
          llm.complete({
            prompt: "p",
            maxTokens: 64_000,
            signal: AbortSignal.timeout(100),
          }),
        ).rejects.toThrow("timeout");
        expect(usage).toEqual([[11, 1]]);
      }),
  );
});

test("each provider says when a reply was cut off, and only then", async () => {
  const cutOff = async (
    llm: typeof anthropicLlm | typeof ollamaLlm,
    reply: unknown,
  ) => {
    let cut = false;
    await llm({ apiKey: "k", model: "m", fetch: fakeFetch(reply).fn }).complete(
      {
        prompt: "p",
        onCutOff: () => {
          cut = true;
        },
      },
    );
    return cut;
  };
  const content = [{ type: "text", text: "x" }];
  const message = { content: "x" };
  expect([
    await cutOff(anthropicLlm, { content, stop_reason: "max_tokens" }),
    await cutOff(anthropicLlm, {
      content,
      stop_reason: "model_context_window_exceeded",
    }),
    await cutOff(ollamaLlm, { message, done_reason: "length" }),
    await cutOff(anthropicLlm, { content, stop_reason: "end_turn" }),
    await cutOff(ollamaLlm, { message, done_reason: "stop" }),
  ]).toEqual([true, true, true, false, false]);
});

describe("ollama", () => {
  test("embeds through /api/embed", async () => {
    const f = fakeFetch({ embeddings: [[1, 2]] });
    const p = ollamaEmbeddings({ model: "m", dimensions: 2, fetch: f.fn });
    expect(await p.embed(["a"])).toEqual([[1, 2]]);
    expect(f.calls[0]?.url).toBe("http://localhost:11434/api/embed");
  });

  test("completes through /api/chat without streaming", async () => {
    const f = fakeFetch({ message: { content: "hi" } });
    const llm = ollamaLlm({ model: "m", fetch: f.fn });
    expect(await llm.complete({ prompt: "p" })).toBe("hi");
    expect(f.body()).toMatchObject({
      stream: false,
      messages: [{ role: "user", content: "p" }],
    });
  });
});

describe("usage reporting", () => {
  test("each provider reports the tokens from its response", async () => {
    const seen: unknown[] = [];
    const onUsage = (u: unknown) => seen.push(u);
    await openaiEmbeddings({
      apiKey: "k",
      onUsage,
      fetch: fakeFetch({
        data: [{ index: 0, embedding: [1] }],
        usage: { prompt_tokens: 7 },
      }).fn,
    }).embed(["a"]);
    await anthropicLlm({
      apiKey: "k",
      onUsage,
      fetch: fakeFetch({
        content: [{ type: "text", text: "x" }],
        usage: { input_tokens: 11, output_tokens: 3 },
      }).fn,
    }).complete({ prompt: "p" });
    await ollamaLlm({
      model: "m",
      onUsage,
      fetch: fakeFetch({
        message: { content: "x" },
        prompt_eval_count: 4,
        eval_count: 2,
      }).fn,
    }).complete({ prompt: "p" });
    expect(seen).toEqual([
      {
        kind: "embedding",
        provider: "openai",
        model: "text-embedding-3-small",
        inputTokens: 7,
        outputTokens: 0,
      },
      {
        kind: "completion",
        provider: "anthropic",
        model: "claude-haiku-5-5",
        inputTokens: 11,
        outputTokens: 3,
      },
      {
        kind: "completion",
        provider: "ollama",
        model: "m",
        inputTokens: 4,
        outputTokens: 2,
      },
    ]);
  });

  test("reports a failed call too: no tokens without a body, the body's tokens when its shape is wrong", async () => {
    const seen: { inputTokens: number; outputTokens: number }[] = [];
    const onUsage = (u: (typeof seen)[number]) => seen.push(u);
    await expect(
      openaiEmbeddings({
        apiKey: "k",
        onUsage,
        fetch: fakeFetch("down", 500).fn,
      }).embed(["a"]),
    ).rejects.toThrow(ProviderError);
    await expect(
      anthropicLlm({
        apiKey: "k",
        onUsage,
        fetch: async () => {
          throw new Error("network down");
        },
      }).complete({ prompt: "p" }),
    ).rejects.toThrow("network down");
    await expect(
      anthropicLlm({
        apiKey: "k",
        onUsage,
        fetch: fakeFetch({ usage: { input_tokens: 9, output_tokens: 5 } }).fn,
      }).complete({ prompt: "p" }),
    ).rejects.toThrow("unexpected messages response");
    await expect(
      ollamaEmbeddings({
        model: "m",
        dimensions: 1,
        onUsage,
        fetch: fakeFetch({ prompt_eval_count: 6 }).fn,
      }).embed(["a"]),
    ).rejects.toThrow("unexpected embed response");
    expect(seen.map((u) => [u.inputTokens, u.outputTokens])).toEqual([
      [0, 0],
      [0, 0],
      [9, 5],
      [6, 0],
    ]);
  });
});

test("usage bookkeeping never changes a call's outcome", async () => {
  const throwing = () => {
    throw new Error("sink down");
  };
  await expect(
    anthropicLlm({
      apiKey: "k",
      onUsage: throwing,
      fetch: fakeFetch({ content: [{ type: "text", text: "x" }] }).fn,
    }).complete({ prompt: "p" }),
  ).resolves.toBe("x");
  await expect(
    anthropicLlm({
      apiKey: "k",
      onUsage: throwing,
      fetch: fakeFetch("down", 500).fn,
    }).complete({ prompt: "p" }),
  ).rejects.toThrow("HTTP 500");
  const seen: { inputTokens: number; outputTokens: number }[] = [];
  await anthropicLlm({
    apiKey: "k",
    onUsage: (u) => seen.push(u),
    fetch: fakeFetch({
      content: [{ type: "text", text: "x" }],
      usage: { input_tokens: "11", output_tokens: -3 },
    }).fn,
  }).complete({ prompt: "p" });
  expect(seen).toMatchObject([{ inputTokens: 0, outputTokens: 0 }]);
});

describe("createProviders", () => {
  const keys = { OPENAI_API_KEY: "o", ANTHROPIC_API_KEY: "a" };

  test("defaults to OpenAI embeddings and an Anthropic Haiku model", () => {
    const p = createProviders(keys);
    expect(p.embeddings).toMatchObject({
      model: "text-embedding-3-small",
      dimensions: EMBEDDING_DIM,
    });
    expect(p.llm.model).toBe("claude-haiku-5-5");
    expect(p.dreamLlm.model).toBe("claude-sonnet-5-5");
    expect(p.backfillLlm.model).toBe("claude-sonnet-5-5");
  });

  test("BACKFILL_MODEL picks the backfill model and leaves live extraction alone", () => {
    const p = createProviders({ ...keys, BACKFILL_MODEL: "claude-sonnet-4-5" });
    expect([p.llm.model, p.backfillLlm.model]).toEqual([
      "claude-haiku-5-5",
      "claude-sonnet-4-5",
    ]);
    const q = createProviders({ ...keys, LLM_MODEL: "claude-haiku-4-5" });
    expect([q.llm.model, q.backfillLlm.model]).toEqual([
      "claude-haiku-4-5",
      "claude-sonnet-5-5",
    ]);
  });

  test("refuses a backfill model with no price, naming it", () => {
    expect(() =>
      createProviders({ ...keys, BACKFILL_MODEL: "claude-opus-5" }),
    ).toThrow(/BACKFILL_MODEL "claude-opus-5" has no price/);
    // A local Ollama model costs nothing, so it counts as priced.
    expect(
      createProviders({
        ...keys,
        LLM_PROVIDER: "ollama",
        LLM_MODEL: "qwen",
        BACKFILL_MODEL: "anything",
      }).backfillLlm.model,
    ).toBe("anything");
  });

  test("names the missing key", () => {
    expect(() => createProviders({ ANTHROPIC_API_KEY: "a" })).toThrow(
      /OPENAI_API_KEY/,
    );
  });

  test("rejects an unknown provider", () => {
    expect(() => createProviders({ ...keys, LLM_PROVIDER: "nope" })).toThrow(
      /unknown LLM_PROVIDER/,
    );
  });

  test("selects Ollama for both", () => {
    const p = createProviders({
      EMBEDDING_PROVIDER: "ollama",
      EMBEDDING_MODEL: "big-embed",
      EMBEDDING_DIMENSIONS: String(EMBEDDING_DIM),
      LLM_PROVIDER: "ollama",
      LLM_MODEL: "qwen",
    });
    expect([
      p.embeddings.model,
      p.llm.model,
      p.dreamLlm.model,
      p.backfillLlm.model,
    ]).toEqual(["big-embed", "qwen", "qwen", "qwen"]);
  });

  test("rejects an embedding model whose size doesn't match the column", () => {
    expect(() =>
      createProviders({
        ...keys,
        EMBEDDING_PROVIDER: "ollama",
        EMBEDDING_MODEL: "mxbai-embed-large",
        EMBEDDING_DIMENSIONS: "1024",
      }),
    ).toThrow(/1024 dimensions but the database column is 768/);
  });
});
