import { describe, expect, it } from "vitest";
import { DESCRIPTION } from "./fake-github.mjs";
import {
  invariantIds,
  readDescription,
  readReply,
  readRun,
} from "./verdict.mjs";

const ASKED = ["AC1", "AC2", "memories/I1"];
const yes = (id) => ({ id, verdict: "yes", evidence: "time.ts:4 does it" });
const reply = (verdicts) => JSON.stringify({ verdicts });

describe("readDescription", () => {
  it("refuses a description with an HTML comment, which can hide criteria or a claim", () => {
    for (const body of [
      `<!--\n${DESCRIPTION}\n-->`,
      `<!--\n${DESCRIPTION.split("## Claim")[0]}## Notes\n-->\n\n## Claim\n\nFaster.`,
      DESCRIPTION.replace("the total.", "`<!--` as text."),
    ])
      expect(readDescription(body).refusal).toContain("HTML comment");
  });

  it("doesn't lose a criterion after a lone carriage return", () => {
    expect(
      readDescription(DESCRIPTION.replace("- AC2:", "\r- AC2:")).criteria,
    ).toEqual(["AC1", "AC2"]);
  });

  it("reads the criteria's ids, with GitHub's line endings", () => {
    expect(readDescription(DESCRIPTION.replace(/\n/g, "\r\n"))).toEqual({
      criteria: ["AC1", "AC2"],
    });
  });

  it.each([
    ["no description", null, "claim"],
    ["no claim", DESCRIPTION.split("## Claim")[0], "claim"],
    [
      "an empty claim",
      `${DESCRIPTION.split("## Claim")[0]}## Claim\n`,
      "claim",
    ],
    ["no criteria", "## Claim\n\nFaster.", "criteria"],
    [
      "a criterion without an id",
      DESCRIPTION.replace("- AC2:", "- And"),
      "AC1: <text>",
    ],
    [
      "a criterion indented by one space",
      DESCRIPTION.replace("- AC2:", " - AC2:"),
      "AC1: <text>",
    ],
    [
      "a criterion under another one",
      DESCRIPTION.replace("- AC2:", "  - AC2:"),
      "AC1: <text>",
    ],
    [
      "a criterion as a paragraph",
      DESCRIPTION.replace("- AC2:", "\nAC2:"),
      "AC1: <text>",
    ],
    ["a repeated id", DESCRIPTION.replace("- AC2:", "- AC1:"), "same id"],
  ])("refuses a PR with %s", (_, body, why) => {
    expect(readDescription(body).refusal).toContain(why);
  });
});

describe("invariantIds", () => {
  it("reads the Invariants table and not the proposed ones", () => {
    const persona = `## Invariants\n\n| Id | Rule |\n|---|---|\n| I1 | A |\n| I3 | B |\n\n## Proposed invariants\n\n| I9 | C |\n`;
    expect(invariantIds("memories", persona)).toEqual([
      "memories/I1",
      "memories/I3",
    ]);
  });

  it("throws rather than judge a Persona without any", () => {
    expect(() => invariantIds("memories", "## Scope\n")).toThrow("memories.md");
  });
});

describe("readReply", () => {
  it("approves when every id gets a yes", () => {
    const text = reply(ASKED.map(yes));
    expect(readReply(text, ASKED).approved).toBe(true);
    const quoting = ASKED.map((id) => ({
      ...yes(id),
      evidence: 'returns {"verdict": "yes"}, a \\ and "id":',
    }));
    expect(readReply(reply(quoting), ASKED).approved).toBe(true);
    expect(readReply(`\`\`\`json\n${text}\n\`\`\``, ASKED).approved).toBe(true);
  });

  it.each([
    ["a missing id", reply([yes("AC1"), yes("AC2")])],
    ["an extra id", reply([...ASKED, "AC3"].map(yes))],
    ["an id judged twice", reply([...ASKED, "AC1"].map(yes))],
    [
      "a can't tell",
      reply([
        yes("AC1"),
        yes("AC2"),
        { ...yes("memories/I1"), verdict: "can't tell" },
      ]),
    ],
    [
      "a no",
      reply([yes("AC1"), yes("AC2"), { ...yes("memories/I1"), verdict: "no" }]),
    ],
    [
      "a verdict it doesn't know",
      reply([
        yes("AC1"),
        yes("AC2"),
        { ...yes("memories/I1"), verdict: "n/a" },
      ]),
    ],
    [
      "a verdict without evidence",
      reply([yes("AC1"), yes("AC2"), { ...yes("memories/I1"), evidence: " " }]),
    ],
    [
      "two verdicts in one entry",
      reply(ASKED.map(yes)).replace(
        '"verdict":"yes"',
        '"verdict":"no","verdict":"yes"',
      ),
    ],
    [
      "two verdicts in one entry, one escaped",
      reply(ASKED.map(yes)).replace(
        '"verdict":"yes"',
        '"v\\u0065rdict" : "no","verdict":"yes"',
      ),
    ],
    [
      "two lists of verdicts",
      `{"verdicts":[],${reply(ASKED.map(yes)).slice(1)}`,
    ],
    ["invalid JSON", "All good, approved."],
    ["text around the JSON", `Approved.\n${reply(ASKED.map(yes))}`],
    ["JSON of another shape", '{"approved": true}'],
    ["null", "null"],
  ])("refuses %s", (_, text) => {
    const outcome = readReply(text, ASKED);
    expect(outcome.approved).toBe(false);
    expect(outcome.why).not.toBe("");
  });
});

describe("readRun", () => {
  const message = (text, changes) =>
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "stop",
        content: [{ type: "text", text }],
        usage: { cost: { total: 0.25 } },
        ...changes,
      },
    });
  const stdout = [
    '{"type":"session"}',
    message("", { stopReason: "toolUse" }),
    message(reply(ASKED.map(yes))),
    "",
  ].join("\n");

  it("takes the last message as the reply and adds up the cost", () => {
    expect(readRun({ exitCode: 0, stdout }, ASKED)).toMatchObject({
      approved: true,
      costUsd: 0.5,
    });
  });

  it.each([
    ["a timeout", { exitCode: 124, stdout }],
    ["a crash after the reply", { exitCode: 1, stdout }],
    ["a kill", { exitCode: null, stdout }],
    ["no output", { exitCode: 0, stdout: "" }],
    [
      "a model error",
      { exitCode: 0, stdout: message("", { stopReason: "error" }) },
    ],
    [
      "a reply cut off at the token limit",
      {
        exitCode: 0,
        stdout: message(reply(ASKED.map(yes)), { stopReason: "length" }),
      },
    ],
  ])("refuses %s", (_, run) => {
    expect(readRun(run, ASKED).approved).toBe(false);
  });
});
