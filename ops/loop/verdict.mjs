/** The id under which the reviewer says whether the change removes something a person uses. */
export const NOTHING_REMOVED = "nothing-removed";

const MAX_CRITERIA = 50;
const MAX_EVIDENCE = 300;

/** The text under `## <heading>`, up to the next `##`. */
function section(markdown, heading) {
  const parts = markdown.replace(/\r\n?/g, "\n").split(/^## +/m);
  const found = parts
    .slice(1)
    .filter((p) => p.split("\n", 1)[0].trim().toLowerCase() === heading);
  if (found.length !== 1) return "";
  return found[0].slice(found[0].split("\n", 1)[0].length).trim();
}

/**
 * Reads a PR's description, which must hold a `## Claim` and a `## Acceptance criteria` with one
 * line per criterion, `- AC1: <text>`, and nothing else, so none can be there and go unjudged.
 * Returns the criteria's ids, or `refusal` with what is missing.
 */
export function readDescription(body) {
  const text = body ?? "";
  // What it hides doesn't show on GitHub, so nobody reading the PR would see it.
  if (text.includes("<!--"))
    return { refusal: "The description has an HTML comment." };
  const claim = section(text, "claim");
  if (!claim) return { refusal: "The PR states no claim." };
  const items = section(text, "acceptance criteria")
    .split("\n")
    .filter((line) => line.trim());
  if (!items.length)
    return { refusal: "The PR states no acceptance criteria." };
  if (items.length > MAX_CRITERIA)
    return { refusal: `The PR has more than ${MAX_CRITERIA} criteria.` };
  const criteria = items.map(
    (line) => line.match(/^[-*+]\s+\**(AC\d+)\**:\**\s*\S/)?.[1],
  );
  if (criteria.includes(undefined))
    return {
      refusal: "Under Acceptance criteria, a line isn't `- AC1: <text>`.",
    };
  if (new Set(criteria).size !== criteria.length)
    return { refusal: "Two criteria have the same id." };
  return { criteria };
}

/** The ids of a Persona's invariants, such as `memories/I1`. */
export function invariantIds(domain, persona) {
  const ids = [
    ...section(persona, "invariants").matchAll(/^\| *(I\d+) *\|/gm),
  ].map((m) => `${domain}/${m[1]}`);
  if (!ids.length) throw new Error(`No invariants found in ${domain}.md`);
  return ids;
}

/** Checks the reviewer's reply against the ids it was asked to judge. Only `yes` to all approves. */
export function readReply(text, asked) {
  const refuse = (why) => ({ approved: false, why, verdicts: [] });
  const json = text.trim().replace(/^```(?:json)?\n([\s\S]*)\n```$/, "$1");
  let reply;
  try {
    reply = JSON.parse(json);
  } catch {
    return refuse("The reviewer's reply isn't valid JSON.");
  }
  const verdicts = reply?.verdicts;
  if (
    !Array.isArray(verdicts) ||
    !verdicts.every(
      (v) =>
        typeof v?.id === "string" &&
        ["yes", "no", "can't tell"].includes(v.verdict) &&
        typeof v.evidence === "string" &&
        v.evidence.trim(),
    )
  )
    return refuse("The reviewer's reply doesn't have the expected shape.");
  // JSON.parse keeps the last of two equal keys, which would hide a "no" before a "yes".
  const keys = [...json.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)].filter(
    (m) => m[1],
  );
  if (keys.length !== 1 + 3 * verdicts.length)
    return refuse("The reviewer's reply has a key too many.");
  const ids = verdicts.map((v) => v.id);
  const missing = asked.filter((id) => !ids.includes(id));
  if (missing.length)
    return refuse(`The reviewer gave no verdict for ${missing.join(", ")}.`);
  if (ids.length !== asked.length)
    return refuse(
      "The reviewer judged something it wasn't asked to, or twice.",
    );
  const approved = verdicts.every((v) => v.verdict === "yes");
  return {
    approved,
    why: approved ? "" : "Not every answer is yes.",
    verdicts: verdicts.map(({ id, verdict, evidence }) => ({
      id,
      verdict,
      evidence: evidence.slice(0, MAX_EVIDENCE),
    })),
  };
}

/** Reads the output of `pi --mode json`: the verdict in the last message, and what the run cost. */
export function readRun({ exitCode, stdout }, asked) {
  const messages = stdout.split("\n").flatMap((line) => {
    try {
      const event = JSON.parse(line);
      return event.type === "message_end" && event.message.role === "assistant"
        ? [event.message]
        : [];
    } catch {
      return [];
    }
  });
  const costUsd = messages.reduce((n, m) => n + (m.usage?.cost?.total ?? 0), 0);
  const refuse = (why) => ({ approved: false, why, verdicts: [], costUsd });
  // 124 is how `timeout` in the reviewer's container says it stopped the run.
  if (exitCode === 124) return refuse("The review ran out of time.");
  const last = messages.at(-1);
  if (exitCode !== 0 || last?.stopReason !== "stop")
    return refuse("The review stopped before it finished.");
  const text = last.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("");
  return { ...readReply(text, asked), costUsd };
}
