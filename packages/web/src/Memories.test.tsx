// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Memories, usage } from "./Memories";

const mem = (o = {}) => ({
  id: "1",
  scope: "project",
  content: "Use pnpm",
  status: "active",
  staleReason: null,
  pathPrefix: null,
  supersededBy: null,
  createdAt: "",
  ...o,
});
let calls: { url: string; method: string; body?: string }[] = [];
const stub = (reply: (url: string, method: string) => unknown) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const method = init.method ?? "GET";
      calls.push({ url, method, body: init.body as string | undefined });
      return new Response(JSON.stringify(reply(url, method)), { status: 200 });
    }),
  );
beforeEach(() => {
  calls = [];
  localStorage.setItem("impression.token", "t");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test("lists memories for the project and shows stale reasons", async () => {
  stub(() => ({
    items: [
      mem(),
      mem({
        id: "2",
        content: "Fly",
        status: "possibly_stale",
        staleReason: "file gone",
      }),
    ],
  }));
  render(<Memories project="a/x" />);
  expect(await screen.findByText("Use pnpm")).toBeTruthy();
  expect(screen.getByText(/possibly stale \(file gone\)/)).toBeTruthy();
  expect(calls[0]?.url).toBe("/api/memories?project=a%2Fx");
});

test("typing searches instead of listing", async () => {
  stub((url) =>
    url === "/api/search"
      ? { results: [mem({ content: "Found it" })] }
      : { items: [] },
  );
  render(<Memories project="a/x" />);
  fireEvent.change(screen.getByLabelText("Search memories"), {
    target: { value: "deploy" },
  });
  expect(await screen.findByText("Found it")).toBeTruthy();
  const search = calls.find((c) => c.url === "/api/search");
  expect(JSON.parse(search?.body ?? "{}")).toEqual({
    query: "deploy",
    source: "web",
    project: "a/x",
  });
});

test("retire confirms first, and cards have no edit, pin or share", async () => {
  stub((_u, method) => (method === "GET" ? { items: [mem()] } : mem()));
  render(<Memories project="a/x" />);
  await screen.findByText("Use pnpm");
  for (const gone of ["Edit", "Pin to core", "Share with team"])
    expect(screen.queryByText(gone)).toBeNull();
  vi.spyOn(window, "confirm").mockReturnValueOnce(false);
  fireEvent.click(screen.getByText("Retire"));
  expect(calls.some((c) => c.method === "DELETE")).toBe(false);
  vi.spyOn(window, "confirm").mockReturnValueOnce(true);
  fireEvent.click(screen.getByText("Retire"));
  await waitFor(() =>
    expect(calls.some((c) => c.method === "DELETE")).toBe(true),
  );
});

test("history view has no actions", async () => {
  stub(() => ({ items: [mem({ status: "superseded" })] }));
  render(<Memories project="a/x" />);
  await screen.findByText("Use pnpm");
  expect(screen.queryByText("Retire")).toBeNull();
});

test("the tag filter lists with that tag, and tags seen are offered", async () => {
  stub(() => ({ items: [mem({ tags: ["practice", "design"] })] }));
  render(<Memories project="a/x" />);
  await screen.findByText("Use pnpm");
  fireEvent.change(screen.getByLabelText("Tag"), {
    target: { value: "design" },
  });
  await waitFor(() =>
    expect(calls.at(-1)?.url).toBe("/api/memories?project=a%2Fx&tag=design"),
  );
});

test("adds a tag with Enter and removes one with its ×", async () => {
  stub(() => ({ items: [mem({ tags: ["practice"] })] }));
  render(<Memories project="a/x" />);
  await screen.findByText("Use pnpm");
  fireEvent.change(screen.getByLabelText("Add tag"), {
    target: { value: "Design Pass" },
  });
  fireEvent.keyDown(screen.getByLabelText("Add tag"), { key: "Enter" });
  await waitFor(() =>
    expect(calls.find((c) => c.method === "PATCH")?.body).toBe(
      JSON.stringify({ tags: ["practice", "design-pass"] }),
    ),
  );
  calls = [];
  fireEvent.click(screen.getByLabelText("Remove tag practice"));
  await waitFor(() =>
    expect(calls.find((c) => c.method === "PATCH")?.body).toBe(
      JSON.stringify({ tags: [], project: { key: "a/x" } }),
    ),
  );
});

test("history rows can't be tagged", async () => {
  stub(() => ({ items: [mem({ status: "retired", tags: ["x"] })] }));
  render(<Memories project="a/x" />);
  await screen.findByText("Use pnpm");
  expect(screen.queryByLabelText("Add tag")).toBeNull();
  expect(screen.queryByLabelText("Remove tag x")).toBeNull();
});

test("tagging practice confirms, and un-tagging it sends the project back", async () => {
  stub(() => ({ items: [mem({ tags: ["practice"], scope: "user" })] }));
  render(<Memories project="a/x" />);
  await screen.findByText("Use pnpm");
  fireEvent.click(screen.getByLabelText("Remove tag practice"));
  await waitFor(() =>
    expect(calls.find((c) => c.method === "PATCH")?.body).toBe(
      JSON.stringify({ tags: [], project: { key: "a/x" } }),
    ),
  );
});

test("the tag box offers known tags and lets you create a new one", async () => {
  stub(() => ({
    items: [
      mem({ tags: ["design"] }),
      mem({ id: "2", content: "Other", tags: [] }),
    ],
  }));
  render(<Memories project="a/x" />);
  await screen.findByText("Other");
  const box = screen.getAllByLabelText("Add tag")[1] as HTMLInputElement;
  fireEvent.focus(box);
  // Known tags are listed; picking one adds it.
  fireEvent.mouseDown(
    within(await screen.findByLabelText("Tag suggestions")).getByText("design"),
  );
  await waitFor(() =>
    expect(calls.find((c) => c.method === "PATCH")?.body).toBe(
      JSON.stringify({ tags: ["design"] }),
    ),
  );
  calls = [];
  fireEvent.change(box, { target: { value: "Brand New" } });
  fireEvent.mouseDown(
    within(await screen.findByLabelText("Tag suggestions")).getByText(
      "Create “brand-new”",
    ),
  );
  await waitFor(() =>
    expect(calls.find((c) => c.method === "PATCH")?.body).toBe(
      JSON.stringify({ tags: ["brand-new"] }),
    ),
  );
});

test("the possibly stale filter lists flagged memories with the usual actions", async () => {
  stub((url) => ({
    items: url.includes("status=possibly_stale")
      ? [mem({ id: "3", content: "Flagged one", status: "possibly_stale" })]
      : [],
  }));
  render(<Memories project="a/x" />);
  fireEvent.change(await screen.findByLabelText("Status"), {
    target: { value: "possibly_stale" },
  });
  const row = (await screen.findByText("Flagged one")).closest(
    "li",
  ) as HTMLElement;
  expect(within(row).getByText("Retire")).toBeTruthy();
});

test("usage says how often a memory reached your agents", () => {
  const now = Date.now();
  expect(usage({})).toBeNull();
  expect(usage({ uses: 0, lastUsedAt: null })).toBe("Not used yet");
  expect(
    usage({ uses: 1, lastUsedAt: new Date(now - 3 * 3_600_000).toISOString() }),
  ).toBe("Used once, last 3 hours ago");
  expect(
    usage({
      uses: 12,
      lastUsedAt: new Date(now - 2 * 86_400_000).toISOString(),
    }),
  ).toBe("Used 12 times, last 2 days ago");
});

test("listing every project names each memory's project as the API does", async () => {
  stub(() => ({
    items: [
      mem({ project: "path:/" }),
      mem({ id: "2", content: "Fly", project: "github.com/acme/app" }),
    ],
  }));
  render(
    <Memories
      project=""
      projects={[
        { key: "path:/", name: "/" },
        { key: "github.com/acme/app", name: "app" },
      ]}
    />,
  );
  expect(await screen.findByText(/^\/ · project/)).toBeTruthy();
  expect(screen.getByText(/^app · project/)).toBeTruthy();
});

test.each([
  [
    "The memory is right",
    "PUT",
    "/api/memories/1/staleness",
    { stale: false, objection: "40 gets us banned." },
  ],
  ["The change was meant", "DELETE", "/api/memories/1", undefined],
] as const)(
  "AC10: an objection is shown and settled in one step: %s",
  async (button, method, url, body) => {
    let settled = false;
    stub((_url, m) => {
      if (m !== "GET") settled = true;
      return {
        items: [
          mem({ mine: true, objection: settled ? null : "40 gets us banned." }),
        ],
      };
    });
    render(<Memories project="a/x" />);
    expect((await screen.findByRole("note")).textContent).toContain(
      "40 gets us banned.",
    );
    fireEvent.click(screen.getByText(button));
    await waitFor(() => expect(screen.queryByRole("note")).toBeNull());
    const call = calls.find((c) => c.method !== "GET");
    expect(call).toMatchObject({ method, url });
    expect(call?.body && JSON.parse(call.body)).toEqual(body);
  },
);

test("AC10: an objection that changed meanwhile is shown, not settled", async () => {
  let objection = "40 gets us banned.";
  stub(() => ({ items: [mem({ mine: true, objection })] }));
  render(<Memories project="a/x" />);
  await screen.findByRole("note");
  const answer = vi.mocked(fetch).getMockImplementation() as typeof fetch;
  vi.mocked(fetch).mockImplementation(async (url, init) => {
    if (init?.method !== "PUT") return answer(url, init);
    objection = "60 gets us banned.";
    return Response.json({ error: "it changed" }, { status: 409 });
  });
  fireEvent.click(screen.getByText("The memory is right"));
  expect(await screen.findByText(/60 gets us banned/)).toBeTruthy();
});

test("AC10: a teammate reads the objection but gets no buttons", async () => {
  stub(() => ({ items: [mem({ mine: false, objection: "Banned." })] }));
  render(<Memories project="a/x" />);
  expect((await screen.findByRole("note")).textContent).toContain("Banned.");
  expect(screen.queryByText("The memory is right")).toBeNull();
  expect(screen.queryByText("The change was meant")).toBeNull();
});

test("AC10: an objection in history is not shown", async () => {
  stub(() => ({ items: [mem({ status: "retired", objection: "Banned." })] }));
  render(<Memories project="a/x" />);
  await screen.findByText("Use pnpm");
  expect(screen.queryByRole("note")).toBeNull();
});
