import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { sendSession, transcriptText } from "./session-end.js";
import { chunkTranscript } from "./transcripts.js";

const jsonl = (...lines: unknown[]) =>
  lines.map((l) => JSON.stringify(l)).join("\n");
const read = (...lines: unknown[]) =>
  transcriptText(jsonl(...lines), { forms: true });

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
  }: { q?: object; result?: object; name?: string } = {},
) => {
  const input = { questions: [{ question, header: "Prices", options, ...q }] };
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

const pi = (toolName: string, details: unknown, input?: unknown) => [
  {
    type: "message",
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", id: "c1", name: toolName, arguments: input },
      ],
    },
  },
  {
    type: "message",
    message: {
      role: "toolResult",
      toolCallId: "c1",
      toolName,
      content: [{ type: "text", text: "User selected: 2" }],
      details,
    },
  },
];

const codex = (answers: unknown, q: object = {}) => [
  {
    type: "response_item",
    payload: {
      type: "function_call",
      name: "request_user_input",
      call_id: "x1",
      arguments: JSON.stringify({
        questions: [
          { id: "prices", header: "Prices", question, options, ...q },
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
  const second = { question: "Which\nlinter?", options: [{ label: "oxlint" }] };
  const third = { question: "Skipped?", options: [{ label: "x" }] };
  const [call, result] = claude({
    [question]: "Text",
    "Which\nlinter?": "oxlint",
  });
  (
    result as { toolUseResult: { questions: unknown[] } }
  ).toolUseResult.questions.push(second, third);
  const text = read(call, result);
  expect(text).toContain(
    "assistant: (question form) Which linter?\nOptions: oxlint\n\nuser: (picked from the options) oxlint",
  );
  expect(text).not.toContain("Skipped?");
});

const picked = `${asked}\n\nuser: (picked an option the agent did not recommend) Decimals`;

test.each([
  [
    "question",
    { question, options: labels, answer: "Decimals", wasCustom: false },
    undefined,
  ],
  [
    "questionnaire",
    {
      questions: [{ id: "p", prompt: question, options }],
      answers: [{ id: "p", value: "dec", label: "Decimals", wasCustom: false }],
      cancelled: false,
    },
    undefined,
  ],
  [
    "ask_user_question",
    {
      answers: [
        { questionIndex: 0, question, kind: "option", answer: "Decimals" },
      ],
      cancelled: false,
    },
    { questions: [{ question, options }] },
  ],
  [
    "ask_user",
    {
      questions: [{ question, options }],
      answers: [{ question, selections: ["Decimals"] }],
    },
    undefined,
  ],
  [
    "ask_user",
    {
      question,
      options: labels.map((title) => ({ title })),
      response: { kind: "selection", selections: ["Decimals"] },
      cancelled: false,
    },
    undefined,
  ],
])("AC2: pi's %s tool reads the same", (name, details, input) => {
  expect(read(...pi(name, details, input))).toBe(picked);
});

test("AC2: ticked options and words typed beside them in a pi form", () => {
  const details = {
    answers: [
      { question, kind: "multi", answer: "and log it", selected: ["Text"] },
    ],
  };
  expect(
    read(
      ...pi("ask_user_question", details, {
        questions: [{ question, options }],
      }),
    ),
  ).toContain("Text\n(added in their own words) and log it");
});

test("AC3: Codex answers are found by the question's id", () => {
  expect(read(...codex({ prices: { answers: ["Decimals"] } }))).toBe(picked);
  expect(
    read(
      ...codex({
        prices: { answers: ["None of the above", "user_note: use a library"] },
      }),
    ),
  ).toContain("None of the above\n(added in their own words) use a library");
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
    options: [{ label: "A" }, { label: "A, B" }, { label: "C" }],
  };
  expect(how("A, B, C", plain)).toBe("(picked from the options) A, B; C");
  expect(how("C, and D later", plain)).toBe(
    "(picked from the options) C\n(added in their own words) and D later",
  );
});

test("AC4: with no options on record it doesn't guess", () => {
  expect(
    read(...pi("ask", { answers: [{ name: "p", question, answer: "Text" }] })),
  ).toBe(`assistant: (question form) ${question}\n\nuser: (answered) Text`);
});

test("AC5: dismissed, skipped and timed-out forms add nothing", () => {
  expect(read(...claude({}))).toBe("");
  expect(
    read(...pi("question", { question, options: labels, answer: null })),
  ).toBe("");
  const answers = [{ question, kind: "option", answer: "Text" }];
  expect(read(...pi("ask_user_question", { answers, cancelled: true }))).toBe(
    "",
  );
  expect(read(...pi("ask", { answers, timedOut: true }))).toBe("");
});

test("AC5: another tool's result that looks like a form adds nothing", () => {
  expect(
    read(...claude({ [question]: "Text" }, { name: "mcp__quiz__run" })),
  ).toBe("");
  expect(read(...pi("ask_docs", { question, answer: "From a model" }))).toBe(
    "",
  );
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
        ...pi("question", details, details),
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
  await sendSession(client, { transcript_path: file, cwd: dir });
  expect(posts).toHaveLength(1);
  expect(posts[0]?.[0]).toBe("/sessions");
  expect(posts[0]?.[1].transcript).toBe(picked);
  expect(Object.keys(posts[0]?.[1] ?? {}).sort()).toEqual([
    "agent",
    "commitSha",
    "project",
    "transcript",
  ]);
});

test("AC7: backfill's text and pieces leave forms out, as before", () => {
  const typed = { type: "user", message: { content: "use tabs" } };
  const raw = jsonl(typed, ...claude({ [question]: "Decimals" }), typed);
  expect(transcriptText(raw)).toBe("user: use tabs\n\nuser: use tabs");
  expect(chunkTranscript(raw, 1_000, 1)).toEqual([{ raw, chars: 30 }]);
});
