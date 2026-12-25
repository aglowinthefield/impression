/**
 * Answers people give in an agent's question form. Agents record them as a tool
 * result, which transcripts otherwise skip, though the choice is the person's.
 * Only a call and result in a shape listed here are read, and only what the
 * result says the person chose or typed. A form that is secret, ambiguous,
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
  id: unknown;
  question: string;
  options: string[];
  multi: boolean;
}

interface Answer {
  to: Question;
  /** Labels the person took. Each must be one of the question's options. */
  picked: unknown[];
  /** What the person typed. None of it may be an option. */
  own: unknown[];
}

type Rec = Record<string, unknown>;

interface Tool {
  /** The fields its questions always have, then those they may have, in the call or repeated in the result. */
  question: [needed: string, allowed: string];
  /** Every field its options have, when they aren't plain text. */
  option: string;
  /** Fields a call has beside `questions`. Without it, `questions` stands alone. */
  beside?: string;
  /** Whether a call can be one question, without `questions`. */
  single?: true;
  /** The answers in a result. `same` drops the form unless given the questions the call asked. */
  read: (
    result: unknown,
    asked: Question[],
    same: (questions: unknown) => void,
  ) => Answer[];
}

/** Drops the form being read: `formReader` catches this. */
function must(ok: boolean): asserts ok {
  if (!ok) throw new Error("not a form we know");
}
function rec(v: unknown): Rec {
  must(typeof v === "object" && v !== null && !Array.isArray(v));
  return v as Rec;
}
/** A record with every `needed` field and no field beyond those and `allowed`: one we don't know may change what the answer is, or mark it secret. */
function fields(v: unknown, needed: string, allowed = ""): Rec {
  const r = rec(v);
  const known = `${needed} ${allowed}`.split(" ");
  must(Object.keys(r).every((k) => known.includes(k)));
  must(needed.split(" ").every((k) => !k || r[k] !== undefined));
  return r;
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

function readQuestion(tool: Tool, raw: unknown): Question {
  const q = fields(raw, ...tool.question);
  must((q.isSecret ?? false) === false);
  const question = line(q.prompt ?? q.question, MAX_QUESTION_CHARS);
  const options = list(q.options ?? [], MAX_OPTIONS).map((o) => {
    if (typeof o === "string") return line(o, MAX_OPTION_CHARS);
    const { label, title } = fields(o, "", tool.option);
    return line(title ?? label, MAX_OPTION_CHARS);
  });
  must(question !== "" && !options.includes(""));
  must(new Set(options).size === options.length);
  const multi = q.multiSelect === true || q.allowMultiple === true;
  return { id: q.id, question, options, multi };
}

/** The questions in a call's input: a list under `questions`, or the input itself. */
function questionsIn(tool: Tool, input: unknown): Question[] {
  if (tool.single && rec(input).questions === undefined)
    return [readQuestion(tool, input)];
  const { questions } = fields(input, "questions", tool.beside);
  return list(questions, MAX_QUESTIONS).map((q) => readQuestion(tool, q));
}

/** The one question an answer names, by its id or its text. */
function named(asked: Question[], by: "id" | "question", v: unknown): Question {
  const key = line(v, MAX_QUESTION_CHARS);
  const [q, ...others] = asked.filter((x) => x[by] === key);
  must(key !== "" && q !== undefined && !others.length);
  return q;
}

/** An answer from a tool that says whether the person typed it. */
function flagged(to: Question, answer: unknown, wasCustom: unknown): Answer {
  must(typeof wasCustom === "boolean");
  return wasCustom
    ? { to, picked: [], own: [answer] }
    : { to, picked: [answer], own: [] };
}

function askUserResponse(to: Question, response: unknown): Answer {
  const { kind } = rec(response);
  if (kind === "freeform")
    return { to, picked: [], own: [fields(response, "kind text").text] };
  must(kind === "selection" || kind === "combined");
  const needed = kind === "combined" ? "selections text" : "selections";
  const r = fields(response, `kind ${needed}`, "comment");
  const picked = list(r.selections, MAX_OPTIONS);
  must(picked.length > 0);
  return { to, picked, own: [r.text, r.comment] };
}

/** How Claude Code begins a result the person submitted. After a timeout it says nobody responded. */
const CLAUDE_ANSWERED =
  /^(User has answered your questions|Your questions have been answered|The user answered)\b/;

/** Before what the person typed in a Codex form, beside an option or `CODEX_OTHER`, which every form offers. */
const CODEX_NOTE = "user_note: ";
const CODEX_OTHER = "None of the above";

/** The tools whose forms we read, by agent and name. */
const TOOLS: Record<string, Tool> = {
  "claude AskUserQuestion": {
    question: ["question options", "header multiSelect"],
    option: "label description preview",
    // The result doesn't mark typed answers. Its form offers only these options
    // and a text field, so once the person answered, another answer was typed.
    read: (result, asked, same) => {
      const r = fields(result, "questions answers", "annotations");
      same(r.questions);
      const answers = rec(r.answers);
      const about = rec(r.annotations ?? {});
      must(Object.keys(about).every((key) => key in answers));
      return Object.entries(answers).map(([key, v]) => {
        const to = named(asked, "question", key);
        const said = text(v, MAX_ANSWER_CHARS);
        const { notes, preview } = fields(
          about[key] ?? {},
          "",
          "notes preview",
        );
        const isOption = (s: string) => to.options.includes(oneLine(s));
        if (!to.multi) {
          const picked = isOption(said) ? [said] : [];
          must(preview === undefined || picked.length > 0);
          return { to, picked, own: picked.length ? [notes] : [said, notes] };
        }
        // Ticked labels and typed words are joined alike, so a mix can't be told apart.
        must(!to.options.some((o) => o.includes(", ")));
        const parts = said.split(", ");
        if (parts.every(isOption)) return { to, picked: parts, own: [notes] };
        must(!parts.some(isOption));
        return { to, picked: [], own: [said, notes] };
      });
    },
  },
  "codex request_user_input": {
    question: ["id question options", "header isOther isSecret"],
    option: "label description",
    read: (result, asked) =>
      Object.entries(rec(fields(result, "answers").answers)).map(([id, v]) => {
        const to = named(asked, "id", id);
        must(!to.options.some((o) => o.startsWith(CODEX_NOTE)));
        const said = list(fields(v, "answers").answers, MAX_OPTIONS).map((s) =>
          text(s, MAX_ANSWER_CHARS),
        );
        const typed = said.filter((s) => s.startsWith(CODEX_NOTE));
        return {
          to,
          picked: said.filter((s) => !typed.includes(s) && s !== CODEX_OTHER),
          own: typed.map((s) => s.slice(CODEX_NOTE.length)),
        };
      }),
  },
  // pi's example extensions
  "pi question": {
    question: ["question options", ""],
    option: "label description",
    single: true,
    read: (result, asked, same) => {
      // A dismissed form has no `wasCustom`.
      const r = fields(result, "question options answer wasCustom");
      same([{ question: r.question, options: r.options }]);
      return asked.map((q) => flagged(q, r.answer, r.wasCustom));
    },
  },
  "pi questionnaire": {
    question: ["id prompt options", "label allowOther"],
    option: "value label description",
    read: (result, asked, same) => {
      const r = fields(result, "questions answers cancelled");
      must(r.cancelled === false);
      same(r.questions);
      return list(r.answers, MAX_QUESTIONS).map((raw) => {
        const a = fields(raw, "id value label wasCustom", "index");
        const to = named(asked, "id", a.id);
        const label = line(a.label, MAX_ANSWER_CHARS);
        if (a.wasCustom === true) {
          must(a.index === undefined && a.value === a.label);
          // What the tool writes when the person submits an empty field.
          if (label === "(no response)") return { to, picked: [], own: [] };
        } else must(to.options.indexOf(label) + 1 === a.index);
        return flagged(to, a.label, a.wasCustom);
      });
    },
  },
  // @fitchmultz/pi-ask-question
  "pi ask_question": {
    question: ["question", "id options multiSelect"],
    option: "",
    single: true,
    read: (result, asked, same) => {
      const r = fields(result, "questions answers cancelled timedOut");
      must(r.cancelled === false && r.timedOut === false);
      same(r.questions);
      const ids = list(r.questions, MAX_QUESTIONS).map((q) => rec(q).id);
      return list(r.answers, MAX_QUESTIONS).map((raw) => {
        const base = "id question answer wasCustom";
        const to = named(asked, "question", rec(raw).question);
        const a = fields(raw, to.multi ? `${base} selectedOptions` : base);
        must(typeof a.id === "string" && a.id === ids[asked.indexOf(to)]);
        if (!to.multi) return flagged(to, a.answer, a.wasCustom);
        const said = list(a.selectedOptions, MAX_OPTIONS + 1).map((s) =>
          text(s, MAX_ANSWER_CHARS),
        );
        const own = said.filter((s) => !to.options.includes(oneLine(s)));
        must(a.answer === said.join(", ") && a.wasCustom === own.length > 0);
        return { to, picked: said.filter((s) => !own.includes(s)), own };
      });
    },
  },
  // @juicesharp/rpiv-ask-user-question
  "pi ask_user_question": {
    question: ["question options", "header multiSelect"],
    option: "label description preview",
    read: (result, asked) => {
      const r = fields(result, "answers cancelled", "globalNote unanswered");
      must(r.cancelled === false);
      return list(r.answers, MAX_QUESTIONS).map((raw) => {
        const base = "questionIndex question kind answer";
        const { kind } = rec(raw);
        must(kind === "option" || kind === "custom" || kind === "multi");
        const a =
          kind === "multi"
            ? fields(raw, `${base} selected`, "notes")
            : fields(raw, base, kind === "option" ? "notes preview" : "notes");
        const to = named(asked, "question", a.question);
        must(asked[a.questionIndex as number] === to);
        must(to.multi === (kind === "multi"));
        if (kind === "option")
          return { to, picked: [a.answer], own: [a.notes] };
        if (kind === "custom") must(text(a.answer, MAX_ANSWER_CHARS) !== "");
        const picked = kind === "multi" ? list(a.selected, MAX_OPTIONS) : [];
        return { to, picked, own: [a.answer, a.notes] };
      });
    },
  },
  // pi-ask-user
  "pi ask_user": {
    question: [
      "question",
      "context options allowMultiple allowFreeform allowComment",
    ],
    option: "title label description",
    beside: "question context allowComment",
    single: true,
    read: (result, asked, same) => {
      if (rec(result).kind === undefined) {
        const r = fields(
          result,
          "question options response cancelled",
          "context",
        );
        must(r.cancelled === false);
        same([{ question: r.question, options: r.options }]);
        return asked.map((q) => askUserResponse(q, r.response));
      }
      const r = fields(result, "kind questions answers cancelled", "heading");
      must(r.kind === "batch" && r.cancelled === false);
      same(r.questions);
      const answers = list(r.answers, MAX_QUESTIONS);
      must(answers.length === asked.length);
      return asked.flatMap((q, i) => {
        const { status } = rec(answers[i]);
        must(status === "answered" || status === "skipped");
        if (status === "answered")
          return [
            askUserResponse(q, fields(answers[i], "status response").response),
          ];
        fields(answers[i], "status");
        return [];
      });
    },
  },
};

const recommended = (label: string) => /\(recommended\)/i.test(label);

function howGiven(picked: string[], options: string[]): string {
  if (!picked.length) return "answered in their own words";
  if (picked.every(recommended)) return "accepted the agent's recommendation";
  return options.some(recommended) && !picked.some(recommended)
    ? "picked an option the agent did not recommend"
    : "picked from the options";
}

interface Call {
  name: unknown;
  tool: Tool;
  input: unknown;
}

function formTurns({ tool, input }: Call, result: unknown): FormTurn[] {
  // Codex writes a call's input as JSON text.
  const form = typeof input === "string" ? JSON.parse(input) : input;
  const asked = questionsIn(tool, form);
  const same = (questions: unknown) => {
    const again = list(questions, MAX_QUESTIONS).map((q) =>
      readQuestion(tool, q),
    );
    // pi-ask-user leaves `allowMultiple` out of its result.
    const multi = tool.question[1].includes("multiSelect");
    const matches = (a: Question, q: Question | undefined) =>
      a.question === q?.question &&
      JSON.stringify(a.options) === JSON.stringify(q.options) &&
      (q.id === undefined || a.id === q.id) &&
      (!multi || a.multi === q.multi);
    must(again.length === asked.length);
    must(again.every((a, n) => matches(a, asked[n])));
  };
  const answers = tool.read(result, asked, same);
  must(new Set(answers.map((a) => a.to)).size === answers.length);
  return answers.flatMap(({ to: q, ...a }) => {
    const picked = a.picked.map((p) => line(p, MAX_OPTION_CHARS));
    must(picked.every((p) => q.options.includes(p)));
    must(new Set(picked).size === picked.length);
    must(q.multi || picked.length <= 1);
    const typed = a.own.map((s) => text(s ?? "", MAX_ANSWER_CHARS));
    must(!typed.some((s) => q.options.includes(oneLine(s))));
    const own = typed.filter(Boolean).join("\n");
    if (!picked.length && !own) return [];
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
  /** Calls waiting for a result, by agent and id. Null once answered, or if two calls share the id. */
  const calls = new Map<string, Call | null>();
  const keyOf = (agent: string, id: unknown) =>
    typeof id === "string" && id.trim() ? `${agent} ${id}` : undefined;
  const ask = (agent: string, name: unknown, id: unknown, input: unknown) => {
    const key = keyOf(agent, id);
    if (key === undefined) return;
    const known = typeof name === "string" && !calls.has(key);
    const tool = known ? TOOLS[`${agent} ${name}`] : undefined;
    calls.set(key, tool ? { name, tool, input } : null);
  };
  const answer = (agent: string, id: unknown, result: (c: Call) => unknown) => {
    const key = keyOf(agent, id);
    const call = key === undefined ? undefined : calls.get(key);
    if (key === undefined || !call) return [];
    calls.set(key, null);
    return formTurns(call, result(call));
  };
  const read = (entry: unknown): FormTurn[] => {
    const e = rec(entry);
    // Codex writes a call's output as JSON text, and a failure as plain text.
    if (e.type === "response_item") {
      const p = rec(e.payload);
      if (p.type === "function_call")
        ask("codex", p.name, p.call_id, p.arguments);
      return p.type === "function_call_output"
        ? answer("codex", p.call_id, () => JSON.parse(p.output as string))
        : [];
    }
    const m = rec(e.message);
    if (m.role === "toolResult")
      return answer("pi", m.toolCallId, (call) => {
        must(m.toolName === call.name && m.isError === false);
        return m.details;
      });
    if (!Array.isArray(m.content)) return [];
    const blocks = m.content.filter((b) => b && typeof b === "object") as Rec[];
    for (const b of blocks) {
      if (b.type === "tool_use") ask("claude", b.name, b.id, b.input);
      if (b.type === "toolCall") ask("pi", b.name, b.id, b.arguments);
    }
    // Claude Code keeps what the tool returned beside the message, so it has to be the only result.
    const [r, ...others] = blocks.filter((b) => b.type === "tool_result");
    if (!r || others.length) return [];
    return answer("claude", r.tool_use_id, () => {
      must((r.is_error ?? false) === false);
      const [said] =
        typeof r.content === "string"
          ? [r.content]
          : list(r.content, 1).map((b) => rec(b).text);
      must(typeof said === "string" && CLAUDE_ANSWERED.test(said));
      return e.toolUseResult;
    });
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
