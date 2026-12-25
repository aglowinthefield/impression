const TOKEN_KEY = "impression.token";

export const getToken = () => localStorage.getItem(TOKEN_KEY);
export const setToken = (t: string | null) => {
  if (t) localStorage.setItem(TOKEN_KEY, t);
  else localStorage.removeItem(TOKEN_KEY);
  window.dispatchEvent(new Event(TOKEN_KEY));
};

/** Calls `on` when the token may have changed, here or in another tab. */
export function watchToken(on: () => void): () => void {
  const events = [TOKEN_KEY, "storage", "focus"];
  for (const e of events) window.addEventListener(e, on);
  return () => {
    for (const e of events) window.removeEventListener(e, on);
  };
}

/** Saves a token that the GitHub callback put in the URL fragment, then clears the fragment. */
export function takeTokenFromHash(): void {
  const m = location.hash.match(/^#token=([^&]+)/);
  if (!m) return;
  setToken(decodeURIComponent(m[1] as string));
  history.replaceState(null, "", location.pathname + location.search);
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Calls the API with the saved token. A 401 clears it, which sends the user back to login. */
export async function api<T>(
  path: string,
  init: { method?: string; body?: unknown; token?: string } = {},
): Promise<T> {
  const token = init.token ?? getToken();
  const res = await fetch(`/api${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: {
      "x-impression-client": "web",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init.body === undefined
        ? {}
        : { "content-type": "application/json" }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    // Not when somebody has signed in again since: that token is still good.
    if (res.status === 401 && init.token === undefined && token === getToken())
      setToken(null);
    throw new ApiError(res.status, json?.error ?? res.statusText);
  }
  return json as T;
}

export interface Project {
  key: string;
  name: string;
  lastActive?: string | null;
}
