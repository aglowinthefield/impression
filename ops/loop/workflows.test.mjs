import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";

const WORKFLOWS = new URL("../../.github/workflows/", import.meta.url);

/** Each workflow job as `<file> <job>` and its text. */
const jobs = readdirSync(WORKFLOWS).flatMap((file) => {
  const text = readFileSync(new URL(file, WORKFLOWS), "utf8");
  return text
    .split(/^jobs:\n/m)[1]
    .split(/^(?= {2}[\w-]+:\n)/m)
    .filter((job) => /^ {2}[\w-]+:\n/.test(job))
    .map((job) => ({ id: `${file} ${job.match(/[\w-]+/)[0]}`, text: job }));
});

it("runs tests only in jobs without secrets, write access or npm", () => {
  const testing = jobs.filter((job) => /\bpnpm (run )?test\b/.test(job.text));
  expect(testing.map((job) => job.id)).toEqual([
    "ci.yml check",
    "release.yml test",
  ]);
  for (const { text } of testing) {
    expect(text).toContain("\n    permissions: { contents: read }\n");
    expect(text).not.toMatch(/secrets\.|github\.token/);
  }
});

it("holds the model key only in the job that can't write", () => {
  const holding = jobs.filter((job) => job.text.includes("OPENAI_LOOP_KEY"));
  expect(holding.map((job) => job.id)).toEqual(["loop-merge.yml review"]);
  expect(holding[0].text).not.toMatch(/: write/);
});
