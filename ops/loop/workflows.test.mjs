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

it("builds the web app and server only in jobs that can't write or publish", () => {
  // Their build runs code from files on the loop's list: CSS can load a plugin.
  const building = jobs.filter((job) => /\bpnpm (run )?build\b/.test(job.text));
  expect(building.map((job) => job.id)).toEqual(["release.yml test"]);
});

it("names a PR's CI run after the PR and its base, which the gate reads", () => {
  const ci = readFileSync(new URL("ci.yml", WORKFLOWS), "utf8");
  expect(ci).toContain(
    "format('PR #{0} into {1}: {2}', github.event.pull_request.number, github.event.pull_request.base.ref, github.event.pull_request.title)",
  );
});
