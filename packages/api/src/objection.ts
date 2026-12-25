/**
 * A memory's text as an agent reads it. An objection is part of the text, so an
 * agent on an older client hears it too. A flagged memory leaves it out: its
 * warning already says not to rely on it.
 */
export const spoken = (m: {
  content: string;
  status: string;
  objection: string | null;
}) =>
  m.objection && m.status === "active"
    ? `${m.content} (The code no longer follows this, and the code may be what is wrong. ${m.objection} Ask the person which is right, and flag this memory only if they say the change was meant.)`
    : m.content;
