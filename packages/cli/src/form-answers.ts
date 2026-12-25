/**
 * Answers people give in an agent's question form. Agents record them as a tool
 * result, which transcripts otherwise skip, though the choice is the person's.
 */

/** Tools that put a question to the person: Claude Code's, Codex's, and the usual names in pi and omp. */
const QUESTION_TOOL =
  /^(AskUserQuestion|request_user_input|ask|ask_user|ask_question|ask_user_question|question|questionnaire)$/;

/** An agent's question can carry a whole plan or a file preview; this much says what was asked. */
const MAX_QUESTION_CHARS = 1_000;
const MAX_OPTION_CHARS = 200;
const MAX_OPTIONS = 12;

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const oneLine = (v: unknown) => str(v).replace(/\s+/g, " ");
const cut = (s: string, max: number) =>
  s.length > max ? `${s.slice(0, max)}…` : s;

interface Question {
  id: string;
  question: string;
  options: string[];
  multi: boolean;
  secret: boolean;
}

/** What the person gave: options they took, and anything they wrote. */
interface Given {
  picked: string[];
  written: string;
  /** False when nothing recorded says whether `written` was one of the options. */
  sure: boolean;
}

/** The questions in a form's input or result: a list under `questions`, or the record itself. */
function questionsIn(v: unknown): Question[] {
  const r = rec(v);
  return (Array.isArray(r.questions) ? r.questions : [r]).map((raw) => {
    const q = rec(raw);
    return {
      id: str(q.id),
      question: oneLine(q.question) || oneLine(q.prompt),
      options: list(q.options).flatMap(
        (o) =>
          oneLine(o) || oneLine(rec(o).label) || oneLine(rec(o).title) || [],
      ),
      multi: [q.multiSelect, q.multi, q.allowMultiple].includes(true),
      secret: q.isSecret === true,
    };
  });
}

/** Takes an answer apart that may be one option, several joined by commas, or the person's words. */
function readText(text: string, q: Question): Given {
  const byLength = [...q.options].sort((a, b) => b.length - a.length);
  const picked: string[] = [];
  let rest = oneLine(text);
  while (rest) {
    const option = byLength.find(
      (o) => rest === o || rest.startsWith(`${o}, `),
    );
    if (!option) break;
    picked.push(option);
    rest = rest.slice(option.length).replace(/^, /, "");
  }
  if (!rest) return { picked, written: "", sure: true };
  // "Yes, but only on Fridays" is not a yes, unless the form let them tick several and add words.
  if (picked.length && q.multi) return { picked, written: rest, sure: true };
  return { picked: [], written: text, sure: q.options.length > 0 };
}

/** One answer in any agent's shape. */
function readAnswer(v: unknown, q: Question): Given {
  if (typeof v === "string") return readText(v.trim(), q);
  const a: Rec = Array.isArray(v) ? { answers: v } : rec(v);
  if (a.response) return readAnswer(a.response, q);
  // Codex lists the option taken, then anything written after `user_note: `.
  const items = [a.answers, a.selections, a.selected].flatMap(list).map(str);
  const notes = items.flatMap(
    (s) => /^user_note: ([\s\S]*)/.exec(s)?.[1] ?? [],
  );
  const picked = items
    .filter((s) => s && !s.startsWith("user_note: "))
    .map(oneLine);
  const extra = [...notes, str(a.text), str(a.comment), str(a.notes)];
  const main = str(a.label) || str(a.answer);
  // A form with several ticked options keeps words typed beside them in `answer`.
  if (a.kind === "multi" && picked.length) extra.push(main);
  const own = a.wasCustom === true || a.kind === "custom";
  const said: Given =
    !main || picked.length
      ? { picked, written: "", sure: true }
      : own
        ? { picked: [], written: main, sure: true }
        : readText(main, q);
  return {
    ...said,
    written: [said.written, ...extra].filter(Boolean).join("\n"),
  };
}

const RECOMMENDED = /\(recommended\)/i;

function howGiven(g: Given, q: Question): string {
  if (!g.picked.length)
    return g.sure ? "answered in their own words" : "answered";
  if (g.picked.every((o) => RECOMMENDED.test(o)))
    return "accepted the agent's recommendation";
  return q.options.some((o) => RECOMMENDED.test(o)) &&
    !g.picked.some((o) => RECOMMENDED.test(o))
    ? "picked an option the agent did not recommend"
    : "picked from the options";
}

type Turn = ["user" | "assistant", string];

/** A question as the agent's turn and its answer as the person's, or nothing if it went unanswered. */
function turns(q: Question, g: Given): Turn[] {
  if (!q.question || q.secret || (!g.picked.length && !g.written)) return [];
  const options = q.options
    .slice(0, MAX_OPTIONS)
    .map((o) => cut(o, MAX_OPTION_CHARS));
  const answer = [
    g.picked.join("; "),
    g.picked.length && g.written
      ? `(added in their own words) ${g.written}`
      : g.written,
  ].filter(Boolean);
  return [
    [
      "assistant",
      [
        `(question form) ${cut(q.question, MAX_QUESTION_CHARS)}`,
        ...(options.length ? [`Options: ${options.join(" | ")}`] : []),
      ].join("\n"),
    ],
    ["user", `(${howGiven(g, q)}) ${answer.join("\n")}`],
  ];
}

/** The turns in a form's result. `input` is what the agent asked with, if known. */
function formTurns(result: unknown, input: unknown): Turn[] {
  const r = rec(result);
  // Dismissed, or sent by a timer with whatever the form held: not the person's choice.
  if (r.cancelled === true || r.timedOut === true) return [];
  const asked = questionsIn(input);
  const shown = questionsIn(r);
  // Some results repeat the question without its options, or name it only by id.
  const whole = (q: Question): Question => {
    const same = [...shown, ...asked].filter((x) =>
      q.id && x.id ? x.id === q.id : x.question === q.question,
    );
    const a = same.find((x) => x.options.length) ?? same[0];
    return {
      ...q,
      question: q.question || a?.question || "",
      options: q.options.length ? q.options : (a?.options ?? []),
      multi: q.multi || a?.multi === true,
      secret: q.secret || same.some((x) => x.secret),
    };
  };
  if (Array.isArray(r.answers))
    return r.answers.flatMap((raw, i) => {
      const a = rec(raw);
      const own = questionsIn({ questions: [a] });
      const q =
        [...shown, ...asked].find((x) => x.id && x.id === own[0]?.id) ??
        own.find((x) => x.question) ??
        shown[i];
      return q ? turns(whole(q), readAnswer(a, whole(q))) : [];
    });
  if (r.answers) {
    const answers = rec(r.answers);
    const notes = rec(r.annotations);
    // Claude Code keys answers by the question's exact text, Codex by its id.
    const raw = [...list(r.questions), ...list(rec(input).questions)].map(rec);
    const seen = new Set<string>();
    return raw.flatMap((q) => {
      const key = [q.question, q.id].find(
        (k): k is string => typeof k === "string" && k in answers,
      );
      if (key === undefined || seen.has(key)) return [];
      seen.add(key);
      const [parsed] = questionsIn({ questions: [q] });
      if (!parsed) return [];
      const g = readAnswer(answers[key], whole(parsed));
      const note = str(rec(notes[key]).notes);
      return turns(whole(parsed), {
        ...g,
        written: [g.written, note].filter(Boolean).join("\n"),
      });
    });
  }
  return shown.flatMap((q) => turns(whole(q), readAnswer(r, whole(q))));
}

/** Codex writes a call's input and output as JSON text. */
function json(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
}

/**
 * Reads question forms from transcript lines given in order, since a form's
 * question and its answer sit on different lines. The function returned gives a
 * line's form turns, and none for a line that isn't a form's answer.
 */
export function formReader(): (line: unknown) => Turn[] {
  const asked = new Map<string, unknown>();
  const ask = (name: unknown, id: unknown, input: unknown) => {
    if (typeof id === "string" && QUESTION_TOOL.test(str(name)))
      asked.set(id, input);
  };
  const read = (line: unknown): Turn[] => {
    const e = rec(line);
    const p = rec(e.payload);
    if (e.type === "response_item") {
      if (p.type === "function_call") ask(p.name, p.call_id, json(p.arguments));
      const id = str(p.call_id);
      return p.type === "function_call_output" && asked.has(id)
        ? formTurns(json(p.output), asked.get(id))
        : [];
    }
    const m = rec(e.message);
    // pi: `{role: "toolResult", toolName, toolCallId, details}`.
    if (m.role === "toolResult")
      return QUESTION_TOOL.test(str(m.toolName))
        ? formTurns(m.details, asked.get(str(m.toolCallId)))
        : [];
    for (const raw of list(m.content)) {
      const b = rec(raw);
      if (b.type === "tool_use") ask(b.name, b.id, b.input);
      if (b.type === "toolCall") ask(b.name, b.id, b.arguments);
      // Claude Code keeps what the tool returned beside the message.
      if (b.type === "tool_result" && asked.has(str(b.tool_use_id)))
        return formTurns(e.toolUseResult, asked.get(str(b.tool_use_id)));
    }
    return [];
  };
  return (line) => {
    try {
      return read(line);
    } catch {
      // Forms are a bonus: one that can't be read must not cost the session.
      return [];
    }
  };
}
