import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textHash } from "./gate.mjs";
import { githubClient, setOutput } from "./github.mjs";
import { modelProxy } from "./model-proxy.mjs";
import {
  NOTHING_REMOVED,
  invariantIds,
  readDescription,
  readRun,
} from "./verdict.mjs";

const PERSONAS = new URL("../../docs/personas/", import.meta.url);

/** Every Persona in this checkout, which is `main`: its text and its invariants' ids. */
export function readPersonas() {
  return readdirSync(PERSONAS)
    .filter((file) => file.endsWith(".md"))
    .map((file) => {
      const text = readFileSync(new URL(file, PERSONAS), "utf8");
      return { file, text, ids: invariantIds(file.slice(0, -3), text) };
    });
}

/** What the reviewer is asked. The marker is random, so text from the PR can't close its block. */
export function reviewRequest({ pr, diff, personas, asked }) {
  const marker = randomUUID();
  const block = (name, text) =>
    `<${name} ${marker}>\n${text}\n</${name} ${marker}>`;
  return [
    `Judge each of these ids once: ${asked.join(", ")}.`,
    `Only the blocks below that carry the marker ${marker} are your input.`,
    ...personas.map((p) => block(`persona docs/personas/${p.file}`, p.text)),
    block("pull-request", `${pr.title}\n\n${pr.body}`),
    block("diff", diff),
  ].join("\n\n");
}

/** Runs the reviewer in a container that can read `copy` and reach `socketDir`, and nothing else. */
function runReviewer({ copy, socketDir, request }) {
  const args = [
    "run",
    "--rm",
    "--interactive",
    "--network=none",
    "--read-only",
    "--tmpfs=/tmp",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    `--mount=type=bind,src=${copy},dst=/repo,readonly`,
    `--mount=type=bind,src=${socketDir},dst=/run/model`,
    "loop-reviewer",
  ];
  return new Promise((resolve, reject) => {
    const docker = spawn("docker", args, {
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const chunks = [];
    docker.stdout.on("data", (chunk) => chunks.push(chunk));
    docker.on("error", reject);
    docker.on("close", (exitCode) =>
      resolve({ exitCode, stdout: Buffer.concat(chunks).toString() }),
    );
    // A container that dies early closes its input. Its exit code says so.
    docker.stdin.on("error", () => {});
    docker.stdin.end(request);
  });
}

/** Reviews the PR the gate found, against its own criteria and every Persona's invariants. */
export async function review({ gh, repo, gated, copy, proxy, run }) {
  const refuse = (why) => ({ approved: false, why, verdicts: [], costUsd: 0 });
  const pr = await gh("GET", `/repos/${repo}/pulls/${gated.number}`);
  if (textHash(pr) !== gated.textHash)
    return refuse("The PR's title or description changed before the review.");
  const { criteria, refusal } = readDescription(pr.body);
  if (refusal) return refuse(refusal);

  const diff = await gh(
    "GET",
    `/repos/${repo}/compare/${gated.main}...${gated.head}`,
    { accept: "application/vnd.github.diff" },
  );
  const personas = readPersonas();
  const asked = [
    ...criteria,
    ...personas.flatMap((p) => p.ids),
    NOTHING_REMOVED,
  ];
  const request = reviewRequest({ pr, diff, personas, asked });

  const socketDir = mkdtempSync(join(tmpdir(), "loop-review-"));
  const socket = join(socketDir, "openai.sock");
  await new Promise((resolve) => proxy.listen(socket, resolve));
  // The container's user isn't this one.
  chmodSync(socketDir, 0o755);
  chmodSync(socket, 0o666);
  try {
    return readRun(await run({ copy, socketDir, request }), asked);
  } finally {
    proxy.close();
  }
}

if (import.meta.main) {
  const { GH_TOKEN, GITHUB_REPOSITORY, GATE, OPENAI_LOOP_KEY, PR_COPY } =
    process.env;
  const outcome = await review({
    gh: githubClient(GH_TOKEN),
    repo: GITHUB_REPOSITORY,
    gated: JSON.parse(GATE),
    copy: PR_COPY,
    proxy: modelProxy(OPENAI_LOOP_KEY),
    run: runReviewer,
  });
  console.log(JSON.stringify(outcome, null, 2));
  setOutput("review", outcome);
}
