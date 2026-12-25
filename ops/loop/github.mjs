import { appendFileSync } from "node:fs";

/**
 * Calls GitHub's API with the job's token. Returns parsed JSON, or text when `accept` asks for
 * something else, and throws on any answer that isn't a success.
 */
export function githubClient(token) {
  return async (method, path, { body, accept } = {}) => {
    const res = await fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: accept ?? "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok)
      throw new Error(`GitHub ${method} ${path}: ${res.status} ${text}`);
    return accept || !text ? text : JSON.parse(text);
  };
}

/** Every item of a paged GitHub list. `path` already has a query string. */
export async function allPages(gh, path) {
  const items = [];
  for (let page = 1; ; page++) {
    const batch = await gh("GET", `${path}&per_page=100&page=${page}`);
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

/** Sets an output of the current step. JSON keeps the value on one line. */
export function setOutput(name, value) {
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `${name}=${typeof value === "string" ? value : JSON.stringify(value)}\n`,
  );
}
