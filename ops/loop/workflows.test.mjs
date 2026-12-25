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

it("runs only actions pinned to a commit, with their version beside it", () => {
  for (const file of readdirSync(WORKFLOWS)) {
    const text = readFileSync(new URL(file, WORKFLOWS), "utf8");
    const uses = text.match(/\buses:.*/g) ?? [];
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses)
      expect(line).toMatch(/^uses: [\w./-]+@[0-9a-f]{40} # \S+/);
  }
});

it("fetches no tool or script by a name that can move", () => {
  for (const file of readdirSync(WORKFLOWS)) {
    const text = readFileSync(new URL(file, WORKFLOWS), "utf8");
    for (const [line] of text.matchAll(/npm install (-g|--global) .*/g))
      expect(line).toMatch(/@\d+\.\d+\.\d+$/);
    for (const [line] of text.matchAll(/^ +UD_REF: .*/gm))
      expect(line).toMatch(/: [0-9a-f]{40} # /);
    for (const [step] of text.matchAll(/setup-flyctl@.*\n.*/g))
      expect(step).toMatch(/\n +with: \{ version: \d+\.\d+\.\d+ \}$/);
  }
});

it("builds and packs without publishing authority, then publishes only that artifact", () => {
  const job = (name) => jobs.find((j) => j.id === `release.yml ${name}`).text;
  const pack = job("pack");
  expect(pack).toContain("npm pack");
  expect(pack).toContain("actions/upload-artifact@");
  expect(pack).not.toMatch(/id-token|write|cache: pnpm|pnpm test/);
  const publish = job("publish");
  expect(publish).not.toMatch(/pnpm|npm (?:ci|install)\b/);
  expect(publish).toContain("actions/download-artifact@");
  expect(publish).toMatch(/npm publish [^\n]*\.tgz [^\n]*--ignore-scripts/);
});
