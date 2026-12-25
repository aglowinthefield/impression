import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "../api";

interface Answer<T> {
  path: string;
  /** Null when the server refused, so nothing it once allowed stays on the page. */
  value: T | null;
  at: number;
  error: Error | null;
  again: unknown;
}

/** Not signed in, not allowed, or not there for you. */
export const refused = (e: unknown) =>
  e instanceof ApiError && [401, 403, 404].includes(e.status);

/**
 * The last good answer from `path`, read again when `again` changes. Everything the
 * Village shows about memories comes from here: a refusal drops the answer, any other
 * failure keeps it beside its `error`, and an answer that arrives late is ignored.
 * App mounts the page anew for each token, so no answer outlives the token it came with.
 */
export function useAnswer<T>(path: string | null, again?: unknown) {
  const [last, setLast] = useState<Answer<T> | null>(null);
  const [reads, setReads] = useState(0);
  const turn = useRef(0);
  const read = useCallback(async () => {
    const mine = ++turn.current;
    if (path === null) return;
    const settle = (next: (was: Answer<T> | null) => Answer<T>) => {
      if (mine !== turn.current) return;
      setLast(next);
      setReads((n) => n + 1);
    };
    try {
      const value = await api<T>(path);
      settle(() => ({ path, value, at: Date.now(), error: null, again }));
    } catch (e) {
      settle((was) => ({
        path,
        value: was?.path === path && !refused(e) ? was.value : null,
        at: was?.at ?? 0,
        error: e as Error,
        again,
      }));
    }
  }, [path, again]);
  useEffect(() => {
    void read();
    return () => {
      turn.current++;
    };
  }, [read]);
  const got = last?.path === path ? last : null;
  return {
    value: got?.value ?? null,
    at: got?.at ?? 0,
    error: got?.error ?? null,
    /** Whether `value` is what the server says now, not what it said before `again` changed. */
    sure: got !== null && got.error === null && got.again === again,
    /** How many reads have finished, well or badly. */
    reads,
    read,
  };
}
