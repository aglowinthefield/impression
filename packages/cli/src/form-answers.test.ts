import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { toPieces } from "./backfill.js";
import {
  sendSession,
  sessionTranscript,
  transcriptText,
} from "./session-end.js";
import { chunkTranscript } from "./transcripts.js";

const jsonl = (...lines: unknown[]) =>
  lines.map((l) => JSON.stringify(l)).join("\n");
/** What an upload sends, without the id that marks its forms. */
const read = (...lines: unknown[]) => {
  const { transcript, forms } = sessionTranscript(jsonl(...lines));
  return transcript.replaceAll(`(question form ${forms})`, "(question form)");
};

const question = "How should prices be stored?";
const labels = ["Whole cents (Recommended)", "Decimals", "Text"];
const options = labels.map((label) => ({ label, description: "why" }));
const asked = `assistant: (question form) ${question}\nOptions: Whole cents (Recommended) | Decimals | Text`;

/** Claude Code: the call, then the answer beside the tool result. */
const claude = (
  answers: Record<string, unknown>,
  {
    q = {},
    result = {},
    name = "AskUserQuestion",
    more = [],
  }: { q?: object; result?: object; name?: string; more?: unknown[] } = {},
) => {
  const input = {
    questions: [{ question, header: "Prices", options, ...q }, ...more],
  };
  return [
    {
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "t1", name, input }] },
    },
    {
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: "answered" },
        ],
      },
      toolUseResult: { ...input, answers, ...result },
    },
  ];
};

const piCall = (toolName: string, input: unknown) => ({
  type: "message",
  message: {
    role: "assistant",
    content: [{ type: "toolCall", id: "c1", name: toolName, arguments: input }],
  },
});
const piResult = (toolName: string, details: unknown, isError = false) => ({
  type: "message",
  message: {
    role: "toolResult",
    toolCallId: "c1",
    toolName,
    content: [{ type: "text", text: "User selected: 2" }],
    details,
    isError,
  },
});
const pi = (toolName: string, input: unknown, details: unknown) => [
  piCall(toolName, input),
  piResult(toolName, details),
];

const codex = (answers: unknown, q: object = {}, more: unknown[] = []) => [
  {
    type: "response_item",
    payload: {
      type: "function_call",
      name: "request_user_input",
      call_id: "x1",
      arguments: JSON.stringify({
        questions: [
          { id: "prices", header: "Prices", question, options, ...q },
          ...more,
        ],
      }),
    },
  },
  {
    type: "response_item",
    payload: {
      type: "function_call_output",
      call_id: "x1",
      output: JSON.stringify({ answers }),
    },
  },
];

test("AC1: a Claude Code form is the agent's question and the person's answer", () => {
  expect(read(...claude({ [question]: "Decimals" }))).toBe(
    `${asked}\n\nuser: (picked an option the agent did not recommend) Decimals`,
  );
});

test("AC1: a note on an option is part of the answer", () => {
  expect(
    read(
      ...claude(
        { [question]: "Decimals" },
        {
          result: {
            annotations: { [question]: { notes: "the till needs them" } },
          },
        },
      ),
    ),
  ).toContain("Decimals\n(added in their own words) the till needs them");
});

test("AC1: each answered question of a form gets its turns, a skipped one none", () => {
  const more = [
    { question: "Which\nlinter?", options: [{ label: "oxlint" }] },
    { question: "Skipped?", options: [{ label: "x" }] },
  ];
  const text = read(
    ...claude({ [question]: "Text", "Which\nlinter?": "oxlint" }, { more }),
  );
  expect(text).toContain(
    "assistant: (question form) Which linter?\nOptions: oxlint\n\nuser: (picked from the options) oxlint",
  );
  expect(text).not.toContain("Skipped?");
});

const picked = `${asked}\n\nuser: (picked an option the agent did not recommend) Decimals`;
const titles = labels.map((title) => ({ title }));
const selection = { kind: "selection", selections: ["Decimals"] };

/** Each pi tool's call and result, as the tool writes them, with "Decimals" picked. */
const PI_FORMS: [string, object, object][] = [
  [
    "question",
    { question, options },
    { question, options: labels, answer: "Decimals", wasCustom: false },
  ],
  [
    "questionnaire",
    { questions: [{ id: "p", prompt: question, options }] },
    {
      questions: [{ id: "p", label: "Q1", prompt: question, options }],
      answers: [
        {
          id: "p",
          value: "dec",
          label: "Decimals",
          wasCustom: false,
          index: 2,
        },
      ],
      cancelled: false,
    },
  ],
  [
    "ask_question",
    { question, options: labels },
    {
      questions: [
        { id: "question_1", question, options: labels, multiSelect: false },
      ],
      answers: [
        { id: "question_1", question, answer: "Decimals", wasCustom: false },
      ],
      cancelled: false,
      timedOut: false,
    },
  ],
  [
    "ask_user_question",
    { questions: [{ question, header: "Prices", options }] },
    {
      answers: [
        { questionIndex: 0, question, kind: "option", answer: "Decimals" },
      ],
      cancelled: false,
    },
  ],
  [
    "ask_user",
    { question, options: titles },
    { question, options: titles, response: selection, cancelled: false },
  ],
  [
    "ask_user",
    {
      questions: [
        { question, options: titles },
        { question: "Skipped?", options: [] },
      ],
    },
    {
      kind: "batch",
      questions: [
        { question, options: titles },
        { question: "Skipped?", options: [] },
      ],
      answers: [
        { status: "answered", response: selection },
        { status: "skipped" },
      ],
      cancelled: false,
    },
  ],
];

test.each(PI_FORMS)(
  "AC2: pi's %s tool reads the same",
  (name, call, result) => {
    expect(read(...pi(name, call, result))).toBe(picked);
  },
);

test("AC2: ticked options and words typed beside them in a pi form", () => {
  const both = "Text\n(added in their own words) and log it";
  const multi = { question, options: labels, multiSelect: true };
  expect(
    read(
      ...pi(
        "ask_user_question",
        { questions: [multi] },
        {
          answers: [
            {
              question,
              kind: "multi",
              answer: "and log it",
              selected: ["Text"],
            },
          ],
          cancelled: false,
        },
      ),
    ),
  ).toContain(both);
  const answer = {
    question,
    answer: "",
    selectedOptions: ["Text", "and log it"],
    wasCustom: true,
  };
  expect(
    read(
      ...pi("ask_question", multi, {
        answers: [answer],
        cancelled: false,
        timedOut: false,
      }),
    ),
  ).toContain(both);
});

test("AC3: Codex answers are found by the question's id", () => {
  expect(read(...codex({ prices: { answers: ["Decimals"] } }))).toBe(picked);
  expect(
    read(
      ...codex({
        prices: { answers: ["None of the above", "user_note: use a library"] },
      }),
    ),
  ).toContain("user: (answered in their own words) use a library");
  expect(
    read(...codex({ prices: { answers: ["user_note: use a library"] } })),
  ).toContain("user: (answered in their own words) use a library");
});

test("AC3: an answer to a secret question stays on the machine", () => {
  expect(
    read(
      ...codex(
        { prices: { answers: ["user_note: hunter2"] } },
        { isSecret: true },
      ),
    ),
  ).toBe("");
});

test("AC3: a public question whose text is a secret question's id takes only its own answer", () => {
  const text = read(
    ...codex(
      {
        api_key: { answers: ["user_note: hunter2"] },
        pub: { answers: ["Decimals"] },
      },
      { id: "pub", question: "api_key" },
      [{ id: "api_key", question: "Key?", options, isSecret: true }],
    ),
  );
  expect(text).not.toContain("hunter2");
  expect(text).toContain("assistant: (question form) api_key\n");
  expect(text).toMatch(/\) Decimals$/);
});

test("AC3: a form with a password field, or any field these tools don't have, is dropped", () => {
  const secret = { question, answer: "hunter2", wasCustom: true };
  for (const extra of [{ type: "password" }, { secret: true }, { isSecret: 1 }])
    expect(
      read(...pi("question", { question, options, ...extra }, secret)),
    ).toBe("");
  expect(
    read(...claude({ [question]: "hunter2" }, { q: { type: "password" } })),
  ).toBe("");
});

test("AC4: the turn says how the answer was given", () => {
  const how = (answer: string, q: object = {}) =>
    read(...claude({ [question]: answer }, { q })).split("\n\nuser: ")[1];
  expect(how("Whole cents (Recommended)")).toBe(
    "(accepted the agent's recommendation) Whole cents (Recommended)",
  );
  expect(how("Text, but only in exports")).toBe(
    "(answered in their own words) Text, but only in exports",
  );
  const plain = {
    multiSelect: true,
    options: [{ label: "A" }, { label: "B" }],
  };
  expect(how("A, B", plain)).toBe("(picked from the options) A; B");
  expect(how("C, and D later", plain)).toBe(
    "(answered in their own words) C, and D later",
  );
});

test("AC5: an answer that can be read two ways adds nothing", () => {
  const multi = (label: string) => ({
    q: { multiSelect: true, options: [{ label: "A" }, { label }] },
  });
  // Ticked A beside typed words, or all typed.
  expect(read(...claude({ [question]: "A, and D later" }, multi("B")))).toBe(
    "",
  );
  // Both ticked, or the one option.
  expect(read(...claude({ [question]: "A, B" }, multi("A, B")))).toBe("");
  // Two questions with one name.
  const twice = { id: "prices", question: "Which?", options };
  expect(
    read(...codex({ prices: { answers: ["Decimals"] } }, {}, [twice])),
  ).toBe("");
  expect(
    read(...claude({ [question]: "Text" }, { more: [{ question, options }] })),
  ).toBe("");
});

test("AC5: dismissed, skipped and timed-out forms add nothing", () => {
  expect(read(...claude({}))).toBe("");
  const none = { question, options: labels, answer: null };
  expect(read(...pi("question", { question, options }, none))).toBe("");
  for (const [name, call, result] of PI_FORMS.slice(1))
    expect(read(...pi(name, call, { ...result, cancelled: true }))).toBe("");
  const [name, call, result] = PI_FORMS[2]!;
  expect(read(...pi(name, call, { ...result, timedOut: true }))).toBe("");
});

test("AC5: another tool's result that looks like a form adds nothing", () => {
  expect(
    read(...claude({ [question]: "Text" }, { name: "mcp__quiz__run" })),
  ).toBe("");
  const [, call, result] = PI_FORMS[0]!;
  expect(read(...pi("ask_docs", call, result))).toBe("");
});

test("AC5: a result counts only once, for its own successful call", () => {
  const [name, call, result] = PI_FORMS[0]!;
  expect(read(piResult(name, result))).toBe("");
  expect(read(piCall(name, call), piResult(name, result, true))).toBe("");
  expect(read(piCall("ask_user", call), piResult(name, result))).toBe("");
  const one = pi(name, call, result);
  expect(read(...one, one[1])).toBe(picked);
  expect(read(one[0], ...one)).toBe("");
  const [use, answer] = claude({ [question]: "Text" });
  const failed = {
    type: "tool_result",
    tool_use_id: "t1",
    is_error: true,
  };
  expect(
    read(use, { ...answer, message: { role: "user", content: [failed] } }),
  ).toBe("");
});

test("AC5: tool output and unknown picks never become the person's words", () => {
  const loose = { question, text: "from a file" };
  expect(read(...pi("question", { question, options }, loose))).toBe("");
  for (const [name, call, result] of PI_FORMS) {
    const other = JSON.parse(
      JSON.stringify(result).replace(
        /("(?:answer|label)":|"selections":\[)"Decimals"(?=[,}\]](?!,"description))/g,
        '$1"Not offered"',
      ),
    );
    expect(other).not.toEqual(result);
    expect(read(...pi(name, call, other))).toBe("");
  }
  expect(read(...codex({ prices: { answers: ["Not offered"] } }))).toBe("");
});

test("AC6: odd shapes add nothing and keep the typed turns", () => {
  const typed = { type: "user", message: { content: "use tabs" } };
  const odd = [
    null,
    7,
    "x",
    [],
    { answers: 3 },
    { answers: [null, 3] },
    { questions: [null], answers: { a: null } },
  ];
  for (const details of odd) {
    const [call, result] = claude({});
    expect(
      read(
        typed,
        call,
        { ...result, toolUseResult: details },
        ...pi("question", { question, options }, details),
        ...pi("ask_user", details, details),
      ),
    ).toBe("user: use tabs");
  }
  const [call, output] = codex({});
  expect(
    read(typed, call, {
      ...output,
      payload: { type: "function_call_output", call_id: "x1", output: "{oops" },
    }),
  ).toBe("user: use tabs");
});

test("AC6: an oversized form is dropped, not repeated or cut", () => {
  const typed = { type: "user", message: { content: "use tabs" } };
  const big = "x".repeat(100_000);
  const many = Array.from({ length: 200 }, () => ({ question, options }));
  const pasted = { question, answer: "x".repeat(4_001), wasCustom: true };
  for (const form of [
    pi("ask_user", { questions: many }, { questions: many, text: big }),
    claude({ [question]: big }),
    pi("question", { question, options }, pasted),
    pi("question", { question, options: Array(13).fill("a") }, pasted),
    claude({ [question]: "Text" }, { more: many }),
  ])
    expect(read(typed, ...form)).toBe("user: use tabs");
});

test("AC6: the upload carries the answers in the fields an older server knows", async () => {
  const dir = mkdtempSync(join(tmpdir(), "imp-form-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  const file = join(dir, "t.jsonl");
  writeFileSync(file, jsonl(...claude({ [question]: "Decimals" })));
  const posts: [string, Record<string, unknown>][] = [];
  const client = {
    get: async () => null,
    post: async (path: string, body: unknown) => {
      posts.push([path, body as Record<string, unknown>]);
      return { id: "s1" };
    },
  };
  await sendSession(
    client,
    { transcript_path: file, cwd: dir },
    { extract: true },
  );
  expect(posts.map((p) => p[0])).toEqual(["/sessions", "/sessions/s1/extract"]);
  const { forms } = posts[1]?.[1] ?? {};
  expect(forms).toMatch(/^[0-9a-f]{16}$/);
  expect(posts[0]?.[1].transcript).toBe(
    picked.replace("(question form)", `(question form ${forms})`),
  );
  expect(Object.keys(posts[0]?.[1] ?? {}).sort()).toEqual([
    "agent",
    "commitSha",
    "project",
    "transcript",
  ]);
});

test("AC8: the mark is the same for the same session and only sent with a form", () => {
  const typed = { type: "user", message: { content: "(question form) x" } };
  const form = claude({ [question]: "Text" });
  const { forms } = sessionTranscript(jsonl(typed, ...form));
  // Sent twice, the text has to match for the server to see the repeat.
  expect(sessionTranscript(jsonl(typed, ...form)).forms).toBe(forms);
  expect(sessionTranscript(jsonl(...form)).forms).not.toBe(forms);
  expect(sessionTranscript(jsonl(typed))).toEqual({
    transcript: "user: (question form) x",
  });
});

test("AC7: backfill's text and pieces leave forms out, as before", () => {
  const typed = { type: "user", message: { content: "use tabs" } };
  const raw = jsonl(typed, ...claude({ [question]: "Decimals" }), typed);
  expect(transcriptText(raw)).toBe("user: use tabs\n\nuser: use tabs");
  expect(chunkTranscript(raw, 1_000, 1)).toEqual([{ raw, chars: 30 }]);
  // Long enough for backfill to take. The hash is of the text servers already hold.
  const long = { type: "user", message: { content: "use tabs ".repeat(500) } };
  const path = join(mkdtempSync(join(tmpdir(), "imp-form-")), "s.jsonl");
  writeFileSync(
    path,
    jsonl(long, ...claude({ [question]: "Decimals" }), typed),
  );
  const session = { path } as Parameters<typeof toPieces>[0][number];
  const text = `user: ${long.message.content.trim()}\n\nuser: use tabs`;
  expect(toPieces([session]).map((p) => p.hash)).toEqual([
    createHash("sha256").update(text).digest("hex"),
  ]);
});
