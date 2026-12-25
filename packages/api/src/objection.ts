/**
 * A memory's text as an agent reads it. That it objects is part of the text, so an
 * agent on an older client hears it too. The words are fixed: the stored objection
 * was written by a model that had read commits and files, so only a person sees it,
 * and the memory gives its own reason. A flagged memory leaves this out: its warning
 * already says not to rely on it.
 */
export const spoken = (m: {
  content: string;
  status: string;
  objection: string | null;
}) =>
  m.objection && m.status === "active"
    ? `${m.content} (The code no longer follows this, and the code may be what is wrong. Ask the person which is right, and flag this memory only if they say the change was meant.)`
    : m.content;
