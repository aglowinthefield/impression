/**
 * Answers people give in an agent's question form. Agents record them as a tool
 * result, which transcripts otherwise skip, though the choice is the person's.
 * Only results in a shape listed here are read. A form that is ambiguous,
 * oversized or unfamiliar in any part is dropped whole.
 */

const MAX_QUESTIONS = 10;
const MAX_OPTIONS = 12;
const MAX_OPTION_CHARS = 200;
const MAX_QUESTION_CHARS = 1_000;
const MAX_ANSWER_CHARS = 4_000;

/** A question put to the person and what they answered, each as one turn's text. */
export interface FormTurn {
  question: string;
  answer: string;
}

interface Question {
  /** What the tool's answers name the question by: its id, or else its text. */
  key: string;
  question: string;
  options: string[];
  multi: boolean;
  secret: boolean;
}

interface Answer {
  key: unknown;
  /** Labels the person took. Each must be one of the question's options. */
  picked: unknown[];
  /** What the person typed. */
  own: unknown[];
}

type Rec = Record<string, unknown>;

/** Drops the form being read: `formReader` catches this. */
function must(ok: boolean): asserts ok {
  if (!ok) throw new Error("not a form we know");
}
function rec(v: unknown): Rec {
  must(typeof v === "object" && v !== null && !Array.isArray(v));
  return v as Rec;
}
function list(v: unknown, max: number): unknown[] {
  must(Array.isArray(v) && v.length <= max);
  return v;
}
function text(v: unknown, max: number): string {
  must(typeof v === "string" && v.length <= max);
  return v.trim();
}
const oneLine = (s: string) => s.replace(/\s+/g, " ");
const line = (v: unknown, max: number) => oneLine(text(v, max));
const onlyKeys = (r: Rec, keys: string[]) =>
  must(Object.keys(r).every((k) => keys.includes(k)));

/** Every field these tools' questions have. Another one, like a password type, may change what the answer is. */
const QUESTION_KEYS =
  "id header label question prompt context options multiSelect allowMultiple allowOther allowFreeform allowComment isOther isSecret".split(
    " ",
  );
const OPTION_KEYS = ["label", "title", "value", "description", "preview"];

/** The questions in a call's input: a list under `questions`, or the input itself. */
function questionsIn(input: unknown, byId: boolean): Question[] {
  const form = rec(input);
  onlyKeys(form, [...QUESTION_KEYS, "questions"]);
  return list(form.questions ?? [form], MAX_QUESTIONS).map((raw) => {
    const q = rec(raw);
    if (q !== form) onlyKeys(q, QUESTION_KEYS);
    must(q.prompt === undefined || q.question === undefined);
    const question = line(q.prompt ?? q.question, MAX_QUESTION_CHARS);
    const options = list(q.options ?? [], MAX_OPTIONS).map((o) => {
      if (typeof o === "string") return line(o, MAX_OPTION_CHARS);
      onlyKeys(rec(o), OPTION_KEYS);
      return line(rec(o).label ?? rec(o).title, MAX_OPTION_CHARS);
    });
    must(question !== "" && !options.includes(""));
    must(new Set(options).size === options.length);
    return {
      key: byId ? line(q.id, MAX_QUESTION_CHARS) : question,
      question,
      options,
      multi: q.multiSelect === true || q.allowMultiple === true,
      secret: [form, q].some((x) => (x.isSecret ?? false) !== false),
    };
  });
}

/** An answer from a tool that says whether the person typed it. */
function flagged(key: unknown, answer: unknown, wasCustom: unknown): Answer {
  must(typeof wasCustom === "boolean");
  return wasCustom
    ? { key, picked: [], own: [answer] }
    : { key, picked: [answer], own: [] };
}

/** An answer from a tool that doesn't say which parts are options and which the person typed. */
function unflagged(q: Question, said: string[], note?: unknown): Answer {
  const isOption = (s: string) => q.options.includes(oneLine(s));
  const own = said.filter((s) => !isOption(s));
  return { key: q.key, picked: said.filter(isOption), own: [...own, note] };
}

/** The answers in a pi form the person submitted. */
function submitted(r: Rec): Rec[] {
  must(r.cancelled === false && !r.timedOut && !r.error);
  return list(r.answers, MAX_QUESTIONS).map(rec);
}

/** Reads a result's answers. `find` gives the question an answer names. */
type Reader = (result: Rec, find: (key: unknown) => Question) => Answer[];

const askUserResponse = (key: unknown, response: unknown): Answer => {
  const r = rec(response);
  must(["selection", "freeform", "combined"].includes(String(r.kind)));
  const picked = r.kind === "freeform" ? [] : list(r.selections, MAX_OPTIONS);
  return { key, picked, own: [r.text, r.comment] };
};

/** Before what the person typed in a Codex form, beside an option or `CODEX_OTHER`, which every form offers. */
const CODEX_NOTE = "user_note: ";
const CODEX_OTHER = "None of the above";

/** How each known tool records answers, by agent and tool name. */
const READERS = new Map<string, Reader>(
  Object.entries({
    "claude AskUserQuestion": (r, find) => {
      onlyKeys(r, ["questions", "answers", "annotations"]);
      const notes = rec(r.annotations ?? {});
      return Object.entries(rec(r.answers)).map(([key, v]) => {
        const q = find(key);
        const said = text(v, MAX_ANSWER_CHARS);
        const note = rec(notes[key] ?? {}).notes;
        if (!q.multi) return unflagged(q, [said], note);
        // Ticked labels and typed words are joined alike, so a mix can't be told apart.
        must(!q.options.some((o) => o.includes(", ")));
        const parts = said.split(", ");
        const labels = parts.filter((p) => q.options.includes(p)).length;
        must(labels === 0 || labels === parts.length);
        return unflagged(q, labels ? parts : [said], note);
      });
    },
    "codex request_user_input": (r, find) => {
      onlyKeys(r, ["answers"]);
      return Object.entries(rec(r.answers)).map(([id, v]) => {
        const said = list(rec(v).answers, MAX_OPTIONS).map((s) =>
          text(s, MAX_ANSWER_CHARS),
        );
        must(!find(id).options.some((o) => o.startsWith(CODEX_NOTE)));
        const typed = said.filter((s) => s.startsWith(CODEX_NOTE));
        return {
          key: id,
          picked: said.filter((s) => !typed.includes(s) && s !== CODEX_OTHER),
          own: typed.map((s) => s.slice(CODEX_NOTE.length)),
        };
      });
    },
    "pi question": (r) =>
      r.answer === null ? [] : [flagged(r.question, r.answer, r.wasCustom)],
    "pi questionnaire": (r) =>
      submitted(r).map((a) => flagged(a.id, a.label, a.wasCustom)),
    // @fitchmultz/pi-ask-question
    "pi ask_question": (r, find) =>
      submitted(r).map((a) => {
        if (a.selectedOptions === undefined)
          return flagged(a.question, a.answer, a.wasCustom);
        const said = list(a.selectedOptions, MAX_OPTIONS + 1);
        return unflagged(
          find(a.question),
          said.map((s) => text(s, MAX_ANSWER_CHARS)),
        );
      }),
    // @juicesharp/rpiv-ask-user-question
    "pi ask_user_question": (r) =>
      submitted(r).map(({ question: key, kind, answer, selected, notes }) => {
        if (kind === "option") return { key, picked: [answer], own: [notes] };
        must(kind === "custom" || kind === "multi");
        const picked = kind === "multi" ? list(selected, MAX_OPTIONS) : [];
        return { key, picked, own: [answer, notes] };
      }),
    // pi-ask-user
    "pi ask_user": (r) => {
      must(r.cancelled === false);
      if (r.kind !== "batch") return [askUserResponse(r.question, r.response)];
      const questions = list(r.questions, MAX_QUESTIONS).map(rec);
      return list(r.answers, questions.length).flatMap((a, i) =>
        rec(a).status === "skipped"
          ? []
          : [askUserResponse(questions[i]?.question, rec(a).response)],
      );
    },
  } satisfies Record<string, Reader>),
);

const recommended = (label: string) => /\(recommended\)/i.test(label);

function howGiven(picked: string[], options: string[]): string {
  if (!picked.length) return "answered in their own words";
  if (picked.every(recommended)) return "accepted the agent's recommendation";
  return options.some(recommended) && !picked.some(recommended)
    ? "picked an option the agent did not recommend"
    : "picked from the options";
}

interface Call {
  tool: unknown;
  read: Reader;
  input: unknown;
}

function formTurns({ tool, read, input }: Call, result: unknown): FormTurn[] {
  const byId = tool === "questionnaire" || tool === "request_user_input";
  const questions = questionsIn(
    // Codex writes a call's input as JSON text.
    typeof input === "string" ? JSON.parse(input) : input,
    byId,
  );
  const open = new Map(questions.map((q) => [q.key, q]));
  must(open.size === questions.length);
  const find = (key: unknown) => {
    const q = open.get(line(key, MAX_QUESTION_CHARS));
    must(q !== undefined);
    return q;
  };
  return read(rec(result), find).flatMap((a) => {
    const q = find(a.key);
    open.delete(q.key);
    const picked = a.picked.map((p) => line(p, MAX_OPTION_CHARS));
    must(picked.every((p) => q.options.includes(p)));
    must(new Set(picked).size === picked.length);
    must(q.multi || picked.length <= 1);
    const own = a.own
      .map((s) => text(s ?? "", MAX_ANSWER_CHARS))
      .filter(Boolean)
      .join("\n");
    if (q.secret || (!picked.length && !own)) return [];
    const words =
      picked.length && own ? `(added in their own words) ${own}` : own;
    return [
      {
        question: [
          q.question,
          ...(q.options.length ? [`Options: ${q.options.join(" | ")}`] : []),
        ].join("\n"),
        answer: `(${howGiven(picked, q.options)}) ${[picked.join("; "), words].filter(Boolean).join("\n")}`,
      },
    ];
  });
}

/**
 * Reads question forms from transcript lines given in order, since a form's
 * question and its answer sit on different lines. The function returned gives
 * the forms answered on a line, and none for any other line.
 */
export function formReader(): (entry: unknown) => FormTurn[] {
  /** Calls waiting for a result by id. Null once answered, or if two calls share the id. */
  const calls = new Map<unknown, Call | null>();
  const ask = (agent: string, tool: unknown, id: unknown, input: unknown) => {
    const read = READERS.get(`${agent} ${tool}`);
    calls.set(id, read && !calls.has(id) ? { tool, read, input } : null);
  };
  const answer = (id: unknown, failed: unknown, result: () => unknown) => {
    const call = calls.get(id);
    calls.set(id, null);
    return call && !failed ? formTurns(call, result()) : [];
  };
  const read = (entry: unknown): FormTurn[] => {
    const e = rec(entry);
    // Codex writes a call's output as JSON text, and a failure as plain text.
    if (e.type === "response_item") {
      const p = rec(e.payload);
      if (p.type === "function_call")
        ask("codex", p.name, p.call_id, p.arguments);
      return p.type === "function_call_output"
        ? answer(p.call_id, false, () => JSON.parse(p.output as string))
        : [];
    }
    const m = rec(e.message);
    if (m.role === "toolResult") {
      const known = calls.get(m.toolCallId)?.tool === m.toolName;
      const failed = !known || m.isError !== false;
      return answer(m.toolCallId, failed, () => m.details);
    }
    if (!Array.isArray(m.content)) return [];
    const blocks = m.content.filter((b) => b && typeof b === "object") as Rec[];
    for (const b of blocks) {
      if (b.type === "tool_use") ask("claude", b.name, b.id, b.input);
      if (b.type === "toolCall") ask("pi", b.name, b.id, b.arguments);
    }
    // Claude Code keeps what the tool returned beside the message, so it has to be the only result.
    const [r, ...others] = blocks.filter((b) => b.type === "tool_result");
    if (!r || others.length) return [];
    return answer(r.tool_use_id, r.is_error, () => e.toolUseResult);
  };
  return (entry) => {
    try {
      return read(entry);
    } catch {
      // Forms are a bonus: one that can't be read must not cost the session.
      return [];
    }
  };
}
