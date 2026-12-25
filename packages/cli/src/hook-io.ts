/**
 * What differs between agents' hooks: how a hook learns its directory and prompt,
 * how it hands context back, and whether it is running in the agent it was written for.
 */

export const AGENTS = [
  "claude",
  "codex",
  "gemini",
  "cursor",
  "copilot",
  "pi",
] as const;
export type Agent = (typeof AGENTS)[number];

export function isAgent(v: unknown): v is Agent {
  return AGENTS.includes(v as Agent);
}

/** The value of `--agent`, or undefined when it is missing or unknown. */
export function agentArg(argv: string[]): Agent | undefined {
  const i = argv.indexOf("--agent");
  const v = i >= 0 ? argv[i + 1] : undefined;
  return isAgent(v) ? v : undefined;
}

/**
 * Cursor and Copilot also run Claude Code's plugins and hooks. A hook written for one
 * agent that finds itself in another stays silent, so each agent's own plugin is the
 * only one that acts. Returns the agent the environment belongs to when it isn't
 * `agent`, else undefined.
 */
export function foreignHost(
  agent: Agent,
  env: NodeJS.ProcessEnv = process.env,
): Agent | undefined {
  const markers: [Agent, boolean][] = [["cursor", !!env.CURSOR_VERSION]];
  for (const [host, present] of markers)
    if (present && host !== agent) return host;
  return undefined;
}

/**
 * `IMPRESSION_SESSION`, for agents another tool starts: `read` gives the session
 * memories but sends nothing back, and `off` turns every hook off. Any other value,
 * or none, is a normal session.
 */
export type SessionMode = "full" | "read" | "off";

export function sessionMode(env: NodeJS.ProcessEnv = process.env): SessionMode {
  const v = env.IMPRESSION_SESSION?.trim().toLowerCase();
  return v === "read" || v === "off" ? v : "full";
}

/** The fields hooks read from their stdin JSON, across agents. */
export interface HookInput {
  cwd?: string;
  /** Why the session started, in Claude Code and Codex: startup, resume, clear or compact. */
  source?: string;
  prompt?: string;
  transcript_path?: string | null;
  transcriptPath?: string | null;
  workspace_roots?: string[];
  workspacePaths?: string[];
  /** Claude Code, Codex and Gemini CLI. Cursor sends it too, equal to conversation_id. */
  session_id?: string;
  /** Cursor's id for the chat, sent with every hook. */
  conversation_id?: string;
  /** Copilot CLI. */
  sessionId?: string;
  /** After a tool ran, in Claude Code: its arguments. */
  tool_input?: { file_path?: unknown };
}

export function parseHookInput(text: string): HookInput {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** The project directory: the hook's cwd field, else the agent's workspace root, else our cwd. */
export function hookCwd(
  input: HookInput,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return (
    input.cwd ||
    input.workspace_roots?.[0] ||
    input.workspacePaths?.[0] ||
    env.CURSOR_PROJECT_DIR ||
    env.CLAUDE_PROJECT_DIR ||
    process.cwd()
  );
}

export function hookTranscript(input: HookInput): string | undefined {
  return input.transcript_path || input.transcriptPath || undefined;
}

/** The agent's own id for this session, or undefined when its hook input has none. */
export function hookSessionId(input: HookInput): string | undefined {
  for (const v of [input.conversation_id, input.session_id, input.sessionId])
    if (typeof v === "string" && v.trim()) return v.trim().slice(0, 200);
  return undefined;
}

/**
 * Context for the agent, in the shape its hook reads. pi takes plain text. Claude and
 * Codex take `hookSpecificOutput`; Gemini the same as pure JSON; Cursor and Copilot a
 * top-level field.
 */
export function formatContext(
  agent: Agent,
  event: "SessionStart" | "UserPromptSubmit" | "PostToolUse",
  context: string,
): string {
  switch (agent) {
    case "pi":
      return context;
    case "cursor":
      return JSON.stringify({ additional_context: context });
    case "copilot":
      return JSON.stringify({ additionalContext: context });
    default:
      return JSON.stringify({
        hookSpecificOutput: {
          hookEventName:
            agent === "gemini" && event === "UserPromptSubmit"
              ? "BeforeAgent"
              : event,
          additionalContext: context,
        },
      });
  }
}

/** Agents that show a hook's `systemMessage` to the person: Claude Code and Codex. */
export function showsNotice(agent: Agent): boolean {
  return agent === "claude" || agent === "codex";
}

/**
 * Session-start output: the context for the agent, plus a notice for the person in
 * agents that show one (Claude Code and Codex read `systemMessage`). Null when
 * there is nothing to say.
 */
export function formatSessionStart(
  agent: Agent,
  context: string | null,
  notice: string | null,
): string | null {
  if (showsNotice(agent) && notice) {
    return JSON.stringify({
      systemMessage: notice,
      ...(context
        ? {
            hookSpecificOutput: {
              hookEventName: "SessionStart",
              additionalContext: context,
            },
          }
        : {}),
    });
  }
  return context ? formatContext(agent, "SessionStart", context) : null;
}

/**
 * Prompt output: the matching memories for the agent, plus a line for the person
 * in agents that show one, so they see when Impression helped. Null when there is
 * nothing to say.
 */
export function formatPrompt(
  agent: Agent,
  context: string | null,
  notice: string | null,
): string | null {
  const out = context
    ? formatContext(agent, "UserPromptSubmit", context)
    : null;
  if (!showsNotice(agent) || !notice) return out;
  return JSON.stringify({
    systemMessage: notice,
    ...(out ? JSON.parse(out) : {}),
  });
}

/** After an edit: a note for the agent, and one for the person in agents that show it. */
export function formatAfterEdit(
  agent: Agent,
  context: string,
  notice: string,
): string {
  const out = formatContext(agent, "PostToolUse", context);
  return showsNotice(agent)
    ? JSON.stringify({ systemMessage: notice, ...JSON.parse(out) })
    : out;
}

/** The name sessions are stored under. */
export function sessionAgent(agent: Agent): string {
  return agent === "claude" ? "claude-code" : agent;
}
