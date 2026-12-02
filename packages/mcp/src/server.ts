import { statSync } from "node:fs";
import {
  type ApiClient,
  type FullApiClient,
  resolveProject,
} from "@impression/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

interface SearchResult {
  id: string;
  content: string;
  scope: string;
  pathPrefix: string | null;
  stale: boolean;
  warning: string | null;
}

interface Options {
  client: ApiClient & Pick<FullApiClient, "put">;
  /** Directory the project key is resolved from. */
  cwd: string;
}

declare const __IMPRESSION_VERSION__: string | undefined;
/** Set by the bundler; "dev" when run from a plain tsc build. */
const VERSION =
  typeof __IMPRESSION_VERSION__ === "string" ? __IMPRESSION_VERSION__ : "dev";

/** How long `flag` waits on the API. The agent's turn waits on it. */
export const FLAG_TIMEOUT_MS = 10_000;

const text = (t: string, isError = false) => ({
  content: [{ type: "text" as const, text: t }],
  ...(isError ? { isError: true } : {}),
});

/**
 * The directory the agent is working in. Codex starts plugin MCP servers in the plugin's
 * own directory, but sends the session's workspaces with each tool call.
 */
export function workDir(meta: unknown, cwd: string): string {
  const turn = (meta as Record<string, unknown> | undefined)?.[
    "x-codex-turn-metadata"
  ] as { workspaces?: Record<string, unknown> } | undefined;
  for (const dir of Object.keys(turn?.workspaces ?? {})) {
    try {
      if (statSync(dir).isDirectory()) return dir;
    } catch {}
  }
  return cwd;
}

export function createServer({ client, cwd }: Options): McpServer {
  const server = new McpServer({ name: "impression", version: VERSION });
  const project = (extra: { _meta?: unknown }) =>
    resolveProject(workDir(extra._meta, cwd));

  server.registerTool(
    "search",
    {
      description:
        "Search saved memories about this project (decisions, conventions, gotchas) and the user's own notes. Call before starting work that may depend on earlier decisions.",
      inputSchema: {
        query: z.string().min(1).describe("What you want to know"),
        limit: z.number().int().min(1).max(20).optional(),
      },
    },
    async ({ query, limit }, extra) => {
      try {
        const p = project(extra);
        const body = (await client.post("/search", {
          query,
          project: p.key,
          limit: limit ?? 5,
          ...(p.pathPrefix ? { path: p.pathPrefix } : {}),
        })) as { results: SearchResult[] };
        if (body.results.length === 0) return text("No matching memories.");
        return text(
          body.results
            .map(
              (r) =>
                `- ${r.content}${r.warning ? ` (${r.warning})` : ""} [${r.id}]`,
            )
            .join("\n"),
        );
      } catch (e) {
        return text((e as Error).message, true);
      }
    },
  );

  server.registerTool(
    "add",
    {
      description:
        "Save a durable fact worth remembering: a decision and its reason, a convention, a gotcha. Not for task progress or things obvious from the code.",
      inputSchema: {
        content: z.string().min(1).max(10_000),
        scope: z
          .enum(["project", "user"])
          .optional()
          .describe(
            "project (default) is shared with the team; user is private to you",
          ),
      },
    },
    async ({ content, scope }, extra) => {
      try {
        // A user memory belongs to no project, and the API rejects one that names it.
        const p = scope === "user" ? null : project(extra);
        const r = (await client.post("/memories", {
          scope: scope ?? "project",
          content,
          ...(p
            ? {
                project: { key: p.key, name: p.name },
                ...(p.pathPrefix ? { pathPrefix: p.pathPrefix } : {}),
              }
            : {}),
          agent: "mcp",
        })) as { outcome?: string; id: string; redactions?: unknown[] };
        const note =
          r.outcome === "duplicate"
            ? "Already known, nothing added."
            : r.outcome === "superseded"
              ? "Saved. It replaces an older memory."
              : "Saved.";
        return text(`${note} [${r.id}]`);
      } catch (e) {
        return text((e as Error).message, true);
      }
    },
  );

  server.registerTool(
    "flag",
    {
      description:
        "Flag a memory you were given when the code or the person contradicts it, so later sessions stop relying on it. Takes the id search shows in brackets; a memory from session start or a prompt has none, so search for it first. In reason, say what contradicts it. If you know the correct fact, also save it with add.",
      inputSchema: {
        id: z.uuid({
          error: "Not a memory id. Use the id search shows in brackets.",
        }),
        reason: z
          .string()
          .min(1)
          .max(1000)
          .describe("What contradicts the memory"),
      },
    },
    async ({ id, reason }) => {
      const abort = new AbortController();
      const timer = setTimeout(() => abort.abort(), FLAG_TIMEOUT_MS);
      try {
        await client.put(
          `/memories/${id}/staleness`,
          { stale: true, reason },
          abort.signal,
        );
        return text(
          `Flagged. Session start leaves it out, and search ranks it lower with your reason as a warning, until someone clears it. [${id}]`,
        );
      } catch (e) {
        const msg = (e as Error).message;
        if (abort.signal.aborted)
          return text(
            `Impression didn't answer within ${FLAG_TIMEOUT_MS / 1000} s, so the flag may not have been saved. [${id}]`,
            true,
          );
        if (msg.startsWith("Impression API 404"))
          return text(
            `Not found: no memory you can see has this id. [${id}]`,
            true,
          );
        if (msg.startsWith("Impression API 409"))
          return text(
            `This memory is superseded or retired, so it can't be flagged. [${id}]`,
            true,
          );
        // The API's own refusals, and a missing sign-in, already say what to do.
        if (/^(Impression API|Not signed in)/.test(msg)) return text(msg, true);
        return text(
          `Can't reach the Impression API (${msg}), so the flag wasn't saved.`,
          true,
        );
      } finally {
        clearTimeout(timer);
      }
    },
  );

  return server;
}
