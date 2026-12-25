import { createHash } from "node:crypto";
import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type ApiClient,
  gitLine,
  readPlainFile,
  resolveProject,
} from "@impression/shared";
import { projectCandidates } from "./candidates.js";
import { type FormTurn, formReader } from "./form-answers.js";

/** Keep well under the API's 2M character limit. */
const MAX_CHARS = 1_500_000;

type Role = "user" | "assistant";
type Entry = Record<string, unknown> & {
  type?: string;
  role?: string;
  message?: { role?: string; content?: unknown };
  payload?: { type?: string; role?: string; content?: unknown };
  data?: { content?: unknown };
  content?: unknown;
  id?: string;
};

/** Text from string content or an array of `{type?, text}` blocks, skipping tool blocks. */
function blockText(content: unknown, types: string[] = ["text"]): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((b: { type?: string; text?: unknown }) =>
      typeof b?.text === "string" &&
      (b.type === undefined || types.includes(b.type))
        ? [b.text]
        : [],
    )
    .join("\n")
    .trim();
}

/** Codex puts instruction files and environment notes into user messages. */
const CODEX_INJECTED =
  /^(# AGENTS\.md instructions|<environment_context>|<user_instructions>)/;

/** One line of any supported transcript, as a role and its text, or null for noise. */
function turn(entry: Entry): [Role, string] | null {
  // Codex rollout: `{type: "response_item", payload: {type: "message", role, content}}`.
  if (entry.type === "response_item") {
    const p = entry.payload;
    if (p?.type !== "message" || (p.role !== "user" && p.role !== "assistant"))
      return null;
    const blocks = Array.isArray(p.content)
      ? p.content.filter(
          (b: { text?: unknown }) =>
            !(typeof b?.text === "string" && CODEX_INJECTED.test(b.text)),
        )
      : p.content;
    return [p.role, blockText(blocks, ["input_text", "output_text"])];
  }
  // Copilot CLI events: `{type: "user.message"|"assistant.message", data: {content}}`.
  if (entry.type === "user.message" || entry.type === "assistant.message") {
    return [
      entry.type === "user.message" ? "user" : "assistant",
      blockText(entry.data?.content),
    ];
  }
  // Gemini CLI: `{type: "user"|"gemini", content}` with no `message`.
  if (
    entry.type === "gemini" ||
    (entry.type === "user" && !entry.message && "content" in entry)
  ) {
    return [
      entry.type === "gemini" ? "assistant" : "user",
      blockText(entry.content),
    ];
  }
  // pi `{type: "message", message: {role}}`, Claude Code `{type: "user"|"assistant"}`,
  // Cursor `{role, message}` with no type.
  const role =
    entry.type === "message" ? entry.message?.role : (entry.type ?? entry.role);
  if (role !== "user" && role !== "assistant") return null;
  return [role, blockText(entry.message?.content)];
}

/**
 * Lines of a JSONL transcript, or the messages of Gemini's older single-JSON file.
 * Gemini's JSONL rewrites earlier lines with `{$patch: {id, ...}}` and drops later
 * ones, that id included, with `{$rewindTo: id}`; both are applied here.
 */
export function entries(raw: string): Entry[] {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith("{") && !trimmed.includes("\n{")) {
    try {
      const doc = JSON.parse(trimmed);
      if (Array.isArray(doc?.messages)) return doc.messages;
    } catch {}
  }
  const out: Entry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let e: Entry;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!e || typeof e !== "object") continue;
    const patch = e.$patch as Entry | undefined;
    if (patch?.id) {
      const i = out.findLastIndex((x) => x.id === patch.id);
      if (i >= 0) out[i] = { ...out[i], ...patch };
      continue;
    }
    if (typeof e.$rewindTo === "string") {
      const i = out.findLastIndex((x) => x.id === e.$rewindTo);
      out.length = Math.max(i, 0);
      continue;
    }
    if (e.id && e.type) {
      const i = out.findLastIndex((x) => x.id === e.id);
      if (i >= 0) {
        out[i] = e;
        continue;
      }
    }
    out.push(e);
  }
  return out;
}

const joined = (turns: string[]) => {
  const all = turns.join("\n\n");
  return all.length > MAX_CHARS ? all.slice(-MAX_CHARS) : all;
};

/**
 * Flattens an agent's transcript to "role: text" lines, skipping tool noise. Reads
 * Claude Code, pi, Codex, Cursor, Gemini CLI and Copilot CLI transcripts. Leaves out
 * question forms: backfill knows the pieces it already sent by this exact text.
 */
export function transcriptText(raw: string): string {
  return joined(
    entries(raw).flatMap((e) => {
      const t = turn(e);
      return t?.[1] ? [`${t[0]}: ${t[1]}`] : [];
    }),
  );
}

/**
 * The text a session upload sends: `transcriptText` with the answers given in
 * question forms. `forms` is the id that marks those turns, so the server can tell
 * them from text that only looks like a form. It is a hash of the whole session:
 * nothing in the session can know it, and sending the session again gives the
 * same text, which the server needs to spot the repeat.
 */
export function sessionTranscript(raw: string): {
  transcript: string;
  forms?: string;
} {
  const read = formReader();
  const turns = entries(raw).flatMap((e): (string | FormTurn)[] => {
    const t = turn(e);
    return [...read(e), ...(t?.[1] ? [`${t[0]}: ${t[1]}`] : [])];
  });
  const id = createHash("sha256")
    .update(JSON.stringify(turns))
    .digest("hex")
    .slice(0, 16);
  const transcript = joined(
    turns.map((t) =>
      typeof t === "string"
        ? t
        : `assistant: (question form ${id}) ${t.question}\n\nuser: ${t.answer}`,
    ),
  );
  return turns.some((t) => typeof t !== "string")
    ? { transcript, forms: id }
    : { transcript };
}

const MAX_INSTRUCTION_CHARS = 8_000;

/**
 * Instruction files the agent loads for this directory: project and global
 * AGENTS.md / CLAUDE.md. Missing files are skipped. Each is cut to a cap.
 */
export function readInstructions(
  cwd: string,
  home: string = homedir(),
): string | undefined {
  const parts: string[] = [];
  // Global files are the person's own and may link to their dotfiles. The
  // checkout can't choose a target. Bound bytes too, even for sparse files.
  for (const [file, root] of [
    [join(cwd, "AGENTS.md"), cwd],
    [join(cwd, "CLAUDE.md"), cwd],
    [join(home, ".pi", "agent", "AGENTS.md"), undefined],
    [join(home, ".claude", "CLAUDE.md"), undefined],
  ] as const) {
    const text = readPlainFile(file, 4 * MAX_INSTRUCTION_CHARS, root, true)
      ?.toString("utf8")
      .trim();
    if (text) parts.push(`# ${file}\n${text.slice(0, MAX_INSTRUCTION_CHARS)}`);
  }
  return parts.length ? parts.join("\n\n") : undefined;
}

/** How much of a transcript's end holds the last few turns, in bytes. */
const TAIL_BYTES = 1024 * 1024;

/** The last entries of a transcript, for a hook every prompt waits on. Empty when it can't be read. */
export function lastEntries(file: string | undefined): unknown[] {
  if (!file) return [];
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const { size } = fstatSync(fd);
    const bytes = Buffer.alloc(Math.min(size, TAIL_BYTES));
    const read = readSync(fd, bytes, 0, bytes.length, size - bytes.length);
    // A line cut in half isn't JSON, so `entries` leaves it out.
    return entries(bytes.toString("utf8", 0, read));
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function headSha(cwd: string): string | undefined {
  const sha = gitLine(cwd, "rev-parse", "HEAD");
  return sha && /^[0-9a-f]{7,40}$/i.test(sha) ? sha : undefined;
}

/** Candidates are a bonus: if working them out fails, the session still uploads. */
export function safeCandidates(
  raw: string,
  cwd: string,
  key: string,
  at?: number,
) {
  try {
    return projectCandidates(entries(raw), cwd, key, undefined, at);
  } catch {
    return [];
  }
}

export interface SessionEndInput {
  transcript_path?: string;
  cwd?: string;
  /** The agent's own session id, sent as `sessionKey`. */
  session_id?: string;
}

/** What POST /sessions/:id/extract reports. */
export interface ExtractSummary {
  accepted?: number;
  skippedDuplicates?: number;
  skippedEmpty?: number;
  skippedRepeats?: number;
  skippedBelowFloor?: number;
  skippedNoAccess?: number;
}

export interface UploadOptions {
  extract?: boolean;
  agent?: string;
  sendInstructions?: boolean;
  /** Extract even when the server already had the chunk, for a retry whose first reply got lost. */
  extractDuplicate?: boolean;
}

export interface UploadResult {
  id: string;
  duplicate: boolean;
  /** Set when extraction ran. */
  extracted?: ExtractSummary;
}

/**
 * Uploads one transcript chunk to ingest and, with extract, asks the API to
 * propose memories from it. Returns null when the chunk has no conversation
 * text. Throws on any API or network error; `sendSession` is the hook-safe
 * wrapper.
 */
export async function uploadSession(
  client: ApiClient,
  input: { raw: string; cwd: string; sessionKey?: string },
  opts: UploadOptions = {},
): Promise<UploadResult | null> {
  const { raw, cwd } = input;
  const { transcript, forms } = sessionTranscript(raw);
  if (!transcript) return null;
  const p = resolveProject(cwd);
  const candidates = safeCandidates(raw, cwd, p.key);
  const { id, duplicate } = (await client.post("/sessions", {
    project: { key: p.key, name: p.name },
    // Older servers ignore this; extraction there files everything under `project`.
    ...(candidates.length ? { candidates } : {}),
    transcript,
    commitSha: headSha(cwd),
    agent: opts.agent ?? "claude-code",
    ...(input.sessionKey ? { sessionKey: input.sessionKey } : {}),
  })) as { id: string; duplicate?: boolean };
  const result: UploadResult = { id, duplicate: duplicate === true };
  // The server already had this chunk, and extracted it then if asked.
  if (opts.extract && (!duplicate || opts.extractDuplicate)) {
    const instructions = opts.sendInstructions
      ? readInstructions(cwd)
      : undefined;
    const summary = await client.post(`/sessions/${id}/extract`, {
      ...(instructions ? { instructions } : {}),
      // Older servers ignore this and read the forms as ordinary turns.
      ...(forms ? { forms } : {}),
    });
    result.extracted =
      summary && typeof summary === "object" ? (summary as ExtractSummary) : {};
  }
  return result;
}

/**
 * Sends the finished session to ingest. Returns the session id, or null when
 * there is nothing to send or anything fails: a hook must never break exit.
 * With extract, also asks the API to propose memories from it, and with
 * sendInstructions attaches the instruction files so it skips what they say.
 */
export async function sendSession(
  client: ApiClient,
  input: SessionEndInput,
  opts: { extract?: boolean; agent?: string; sendInstructions?: boolean } = {},
): Promise<string | null> {
  try {
    if (!input.transcript_path) return null;
    const raw = readFileSync(input.transcript_path, "utf8");
    const result = await uploadSession(
      client,
      {
        raw,
        cwd: input.cwd ?? process.cwd(),
        ...(input.session_id ? { sessionKey: input.session_id } : {}),
      },
      opts,
    );
    return result?.id ?? null;
  } catch {
    return null;
  }
}
