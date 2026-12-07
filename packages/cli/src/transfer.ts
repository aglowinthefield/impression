import type { ApiClient } from "@impression/shared";

// `impression export` and `impression import`: moving a person's memories
// between servers through one JSON file. The server's /memories/export and
// /memories/import do the work; this pages, orders and batches.

const FORMAT = "impression-memories";
const VERSION = 1;
const PAGE = 500;
/** The most memories the server takes in one import request. */
export const IMPORT_BATCH = 200;

interface ExportedMemory {
  id: string;
  supersededBy?: string | null;
  [field: string]: unknown;
}

export interface ExportFile {
  format: typeof FORMAT;
  version: typeof VERSION;
  server: string;
  principal: string;
  exportedAt: string;
  memories: ExportedMemory[];
}

interface Summary {
  imported: number;
  alreadyThere: number;
  duplicate: number;
  noAccess: number;
  notYours: number;
  notEmbedded: number;
}

/** Where a command's output goes: the document or result, and the side notes. */
export interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

/**
 * Writes every memory the caller can see on `server`, every status, as one JSON
 * document to `out`, and a summary line to `err`, so redirecting stdout to a
 * file leaves only the document in it.
 */
export async function exportMemories(
  client: ApiClient,
  server: string,
  io: Io,
  opts: { project?: string; now?: () => Date } = {},
) {
  const who = (await client.get("/whoami")) as { name: string };
  const memories: ExportedMemory[] = [];
  let after: string | null = null;
  do {
    const qs = new URLSearchParams({
      limit: String(PAGE),
      ...(opts.project ? { project: opts.project } : {}),
      ...(after ? { after } : {}),
    });
    const page = (await client.get(`/memories/export?${qs}`)) as {
      items: ExportedMemory[];
      next: string | null;
    };
    memories.push(...page.items);
    after = page.next;
  } while (after);
  const file: ExportFile = {
    format: FORMAT,
    version: VERSION,
    server,
    principal: who.name,
    exportedAt: (opts.now?.() ?? new Date()).toISOString(),
    memories,
  };
  io.out(`${JSON.stringify(file, null, 2)}\n`);
  io.err(
    `Exported ${memories.length} ${memories.length === 1 ? "memory" : "memories"}${opts.project ? ` in ${opts.project}` : ""} from ${server}`,
  );
}

/** Checks `text` is an export this version reads, and says what is wrong when it isn't. */
export function parseExport(text: string): ExportFile {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error("Not an Impression memory export: the file isn't JSON.");
  }
  const d = doc as Partial<ExportFile> | null;
  if (!d || typeof d !== "object" || d.format !== FORMAT)
    throw new Error(
      "Not an Impression memory export: it has no `format: impression-memories`.",
    );
  if (d.version !== VERSION)
    throw new Error(
      `This export is format version ${String(d.version)}; this impression reads version ${VERSION}. Update impression and try again.`,
    );
  if (
    typeof d.principal !== "string" ||
    !Array.isArray(d.memories) ||
    !d.memories.every(
      (m) => m && typeof m === "object" && typeof m.id === "string",
    )
  )
    throw new Error(
      "Not an Impression memory export: it needs a principal and a list of memories with ids.",
    );
  return d as ExportFile;
}

/**
 * Orders memories so a successor comes before what it superseded. A
 * superseded memory keeps its link only if its successor is already on the
 * server when it lands.
 */
export function successorsFirst(memories: ExportedMemory[]): ExportedMemory[] {
  const byId = new Map(memories.map((m) => [m.id, m]));
  const placed = new Set<string>();
  const out: ExportedMemory[] = [];
  for (const m of memories) {
    const chain: ExportedMemory[] = [];
    for (
      let at: ExportedMemory | undefined = m;
      at && !placed.has(at.id);
      at = at.supersededBy ? byId.get(at.supersededBy) : undefined
    ) {
      placed.add(at.id);
      chain.push(at);
    }
    out.push(...chain.reverse());
  }
  return out;
}

const COUNTS: [keyof Summary, string][] = [
  ["imported", "imported"],
  ["alreadyThere", "already there"],
  ["duplicate", "duplicate"],
  ["noAccess", "no access"],
  ["notYours", "not yours"],
  ["notEmbedded", "not embedded"],
];

/**
 * Loads an export into `server` as the caller's memories, in batches. Each
 * batch commits as it lands, so after a failure running it again imports only
 * the rest. Prints a count for each outcome.
 */
export async function importMemories(
  client: ApiClient,
  server: string,
  text: string,
  io: Io,
) {
  const file = parseExport(text);
  const ordered = successorsFirst(file.memories);
  const sum: Summary = {
    imported: 0,
    alreadyThere: 0,
    duplicate: 0,
    noAccess: 0,
    notYours: 0,
    notEmbedded: 0,
  };
  for (let i = 0; i < ordered.length; i += IMPORT_BATCH) {
    let r: Summary;
    try {
      r = (await client.post("/memories/import", {
        format: file.format,
        version: file.version,
        principal: file.principal,
        memories: ordered.slice(i, i + IMPORT_BATCH),
      })) as Summary;
    } catch (e) {
      throw new Error(
        `${(e as Error).message}\nStopped after ${i} of ${ordered.length} memories. What landed stays; run the import again to load the rest.`,
      );
    }
    for (const [k] of COUNTS) sum[k] += r[k] ?? 0;
    if (ordered.length > IMPORT_BATCH)
      io.err(
        `${Math.min(i + IMPORT_BATCH, ordered.length)} of ${ordered.length}`,
      );
  }
  io.out(
    [
      `Imported into ${server} from ${file.server}:`,
      ...COUNTS.map(([k, label]) => `  ${label}: ${sum[k]}`),
    ].join("\n"),
  );
}
