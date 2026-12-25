/** Ids and commits the tests share. */
export const LOOP = 7001;
export const HEAD = "a".repeat(40);
export const MAIN = "b".repeat(40);
export const REPO = "tom/app";

export const DESCRIPTION = `## Acceptance criteria

- AC1: The page shows the total.
- AC2: It loads in one request.

## Claim

p95 of GET /api/usage falls from 90 ms to 40 ms. Read it with the latency query by 1 March.
`;

/** A PR the loop's account opened from its fork. */
export function loopPr(changes = {}) {
  return {
    number: 12,
    state: "open",
    title: "Show the total",
    body: DESCRIPTION,
    user: { id: LOOP },
    base: { ref: "main" },
    head: {
      sha: HEAD,
      repo: { id: 900, full_name: "loop/app", owner: { id: LOOP } },
    },
    ...changes,
  };
}

/** The run of ci.yml for `loopPr()`. */
export const ciRun = (changes = {}) => ({
  workflow_id: 1,
  event: "pull_request",
  conclusion: "success",
  display_title: "PR #12 into main: Show the total",
  head_sha: HEAD,
  head_repository: { id: 900 },
  ...changes,
});

/**
 * A stand-in for the client in github.mjs, answering from `state`, which a test changes to act
 * out what happens on GitHub. `state.onCall` sees each request before it is answered. Writes are
 * recorded in `state.writes`.
 */
export function fakeGithub(changes = {}) {
  const state = {
    run: ciRun(),
    open: [loopPr()],
    main: MAIN,
    mergeBase: undefined,
    files: [{ filename: "packages/web/src/time.ts", status: "modified" }],
    changedFiles: undefined,
    onCall: () => {},
    issues: { "loop:pause": [], "loop:rollback": [] },
    closes: [],
    refuses: () => false,
    writes: [],
    ...changes,
  };
  const paged = (items, url) => {
    const page = Number(url.searchParams.get("page"));
    return items.slice((page - 1) * 100, page * 100);
  };
  const gh = async (method, path, { body, accept } = {}) => {
    const url = new URL(path, "https://github.test");
    const route = url.pathname.replace(`/repos/${REPO}`, "");
    state.onCall(route);
    if (route === "/graphql")
      return {
        data: {
          repository: {
            pullRequest: { closingIssuesReferences: { nodes: state.closes } },
          },
        },
      };
    if (method !== "GET") {
      if (state.refuses(route)) throw new Error(`GitHub refused ${route}`);
      state.writes.push({ call: `${method} ${route}`, body });
      return "";
    }
    if (route.startsWith("/actions/runs/")) return state.run;
    if (route === "/actions/workflows/ci.yml") return { id: 1 };
    if (route === "/pulls") return paged(state.open, url);
    if (route.startsWith("/pulls/"))
      return {
        ...state.open.find((pr) => route === `/pulls/${pr.number}`),
        changed_files: state.changedFiles ?? state.files.length,
      };
    if (route === "/git/ref/heads/main") return { object: { sha: state.main } };
    if (route.startsWith("/compare/"))
      return accept
        ? "diff --git a/time.ts b/time.ts"
        : {
            merge_base_commit: { sha: state.mergeBase ?? state.main },
            files: state.files,
          };
    if (route === "/issues")
      return paged(state.issues[url.searchParams.get("labels")], url);
    throw new Error(`Unexpected call: ${method} ${path}`);
  };
  return { gh, state };
}
