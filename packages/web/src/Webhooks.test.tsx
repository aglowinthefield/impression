// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { Webhooks } from "./Webhooks";

const hoursAgo = (h: number) =>
  new Date(Date.now() - h * 3_600_000).toISOString();
const hook = (o = {}) => ({
  id: "w1",
  host: "hooks.example.com",
  events: ["saved", "updated"],
  project: null,
  enabled: true,
  disabledReason: null,
  lastSuccessAt: null,
  lastFailureAt: null,
  lastStatus: null,
  lastError: null,
  createdAt: hoursAgo(10),
  ...o,
});
const projects = [{ key: "github:tom/notes", name: "tom/notes" }];

/** Answers like t1's /settings/webhooks routes, from `items`. */
let items: ReturnType<typeof hook>[] = [];
let calls: { url: string; method: string; body?: unknown }[] = [];
let answer: (url: string, method: string) => Response | null = () => null;
let confirmed = true;
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status });

beforeEach(() => {
  items = [];
  calls = [];
  answer = () => null;
  confirmed = true;
  localStorage.setItem("impression.token", "t");
  vi.stubGlobal("confirm", () => confirmed);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const method = init.method ?? "GET";
      const body = init.body ? JSON.parse(init.body as string) : undefined;
      calls.push({ url, method, body });
      const canned = answer(url, method);
      if (canned) return canned;
      const id = url.split("/")[4];
      const w = items.find((x) => x.id === id);
      if (url === "/api/settings/webhooks" && method === "GET")
        return json({ items });
      if (url === "/api/settings/webhooks" && method === "POST") {
        const host = new URL(body.url).host;
        const made = hook({
          id: "new",
          host,
          events: body.events,
          project: body.project ?? null,
        });
        items.push(made);
        return json({ ...made, secret: "whsec_first" }, 201);
      }
      if (!w) return json({ error: "not found" }, 404);
      if (url.endsWith("/rotate")) return json({ ...w, secret: "whsec_new" });
      if (url.endsWith("/test")) return json({ status: 200, error: null });
      if (method === "PATCH") {
        Object.assign(w, {
          enabled: body.enabled,
          disabledReason: body.enabled ? null : "by_you",
        });
        return json(w);
      }
      if (method === "DELETE") {
        items = items.filter((x) => x !== w);
        return new Response(null, { status: 204 });
      }
      return json({ error: "not found" }, 404);
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const sent = (method: string, url: string) =>
  calls.find((c) => c.method === method && c.url === url);

test("adds a webhook and shows its secret once, with the host only", async () => {
  render(<Webhooks projects={projects} />);
  await screen.findByText("Webhooks");
  const add = screen.getByRole("button", { name: "Add" });
  expect(add).toHaveProperty("disabled", true);
  fireEvent.change(screen.getByPlaceholderText("https://"), {
    target: { value: "https://hooks.example.com/in/s3cret-path?token=abc" },
  });
  fireEvent.click(screen.getByLabelText("deleted"));
  fireEvent.change(screen.getByLabelText("Project"), {
    target: { value: "github:tom/notes" },
  });
  fireEvent.click(add);

  expect(await screen.findByText("whsec_first")).toBeTruthy();
  expect(
    screen.getByText(
      "Signing secret for hooks.example.com. Copy it now; it won't be shown again.",
    ),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
  expect(sent("POST", "/api/settings/webhooks")?.body).toEqual({
    url: "https://hooks.example.com/in/s3cret-path?token=abc",
    events: ["saved", "updated", "retired", "superseded"],
    project: "github:tom/notes",
  });
  expect(
    await screen.findByText("saved, updated, retired, superseded · tom/notes"),
  ).toBeTruthy();
  // The form is cleared and the full URL is nowhere on the page.
  expect(screen.getByPlaceholderText("https://")).toHaveProperty("value", "");
  expect(document.body.innerHTML).not.toContain("s3cret-path");

  fireEvent.click(screen.getByRole("button", { name: "Done" }));
  expect(screen.queryByText("whsec_first")).toBeNull();
});

test("leaves the project out when adding for all memories, and shows a refusal", async () => {
  answer = (url, method) =>
    url === "/api/settings/webhooks" && method === "POST"
      ? json({ error: "the URL must use https" }, 400)
      : null;
  render(<Webhooks projects={projects} />);
  await screen.findByText("Webhooks");
  fireEvent.change(screen.getByPlaceholderText("https://"), {
    target: { value: "http://hooks.example.com/in" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "the URL must use https",
  );
  expect(sent("POST", "/api/settings/webhooks")?.body).toEqual({
    url: "http://hooks.example.com/in",
    events: ["saved", "updated", "retired", "superseded", "deleted"],
  });
  expect(screen.queryByText(/Signing secret/)).toBeNull();
});

test("lists each webhook's host, events, project, state and last response", async () => {
  items = [
    hook({
      project: "github:tom/notes",
      lastSuccessAt: hoursAgo(2),
      lastStatus: 200,
    }),
    hook({
      id: "w2",
      host: "chat.example.org",
      events: ["retired"],
      enabled: false,
      disabledReason: "failing",
      lastStatus: 500,
      lastError: "receiver answered 500",
    }),
    hook({
      id: "w3",
      host: "a.example.net",
      enabled: false,
      disabledReason: "by_you",
    }),
    hook({
      id: "w4",
      host: "b.example.net",
      enabled: false,
      disabledReason: "secret_unreadable",
    }),
  ];
  render(<Webhooks projects={projects} />);
  expect(await screen.findByText("hooks.example.com")).toBeTruthy();
  expect(screen.getByText("saved, updated · tom/notes")).toBeTruthy();
  expect(screen.getByText("retired · all your memories")).toBeTruthy();
  expect(screen.getByText("On")).toBeTruthy();
  expect(screen.getByText("2 hours ago")).toBeTruthy();
  expect(screen.getByText("200")).toBeTruthy();
  expect(screen.getByText("Off: deliveries kept failing")).toBeTruthy();
  expect(screen.getByText("500")).toBeTruthy();
  expect(screen.getByText("receiver answered 500")).toBeTruthy();
  expect(screen.getByText("Off: you turned it off")).toBeTruthy();
  expect(
    screen.getByText("Off: its secret can't be read, add it again"),
  ).toBeTruthy();
  expect(screen.getAllByText("never")).toHaveLength(3);
  expect(screen.getAllByRole("button", { name: "Disable" })).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: "Enable" })).toHaveLength(3);
});

test("sends a test and shows its result inline", async () => {
  items = [hook()];
  let reply: { status: number | null; error: string | null } = {
    status: 200,
    error: null,
  };
  answer = (url) => (url.endsWith("/test") ? json(reply) : null);
  render(<Webhooks projects={projects} />);
  fireEvent.click(await screen.findByRole("button", { name: "Send test" }));
  expect((await screen.findByRole("status")).textContent).toBe(
    "Test delivered: 200",
  );
  expect(sent("POST", "/api/settings/webhooks/w1/test")).toBeTruthy();

  reply = { status: null, error: "connect ECONNREFUSED 203.0.113.9:443" };
  fireEvent.click(screen.getByRole("button", { name: "Send test" }));
  await waitFor(() =>
    expect(screen.getByRole("status").textContent).toBe(
      "Test failed: connect ECONNREFUSED 203.0.113.9:443",
    ),
  );
});

test("disables, enables, rotates the secret and deletes", async () => {
  items = [hook()];
  render(<Webhooks projects={projects} />);
  fireEvent.click(await screen.findByRole("button", { name: "Disable" }));
  expect(await screen.findByText("Off: you turned it off")).toBeTruthy();
  expect(sent("PATCH", "/api/settings/webhooks/w1")?.body).toEqual({
    enabled: false,
  });
  fireEvent.click(screen.getByRole("button", { name: "Enable" }));
  expect(await screen.findByText("On")).toBeTruthy();
  expect(calls.filter((c) => c.method === "PATCH").at(-1)?.body).toEqual({
    enabled: true,
  });

  fireEvent.click(screen.getByRole("button", { name: "Rotate secret" }));
  expect(await screen.findByText("whsec_new")).toBeTruthy();
  expect(screen.getByText(/it won't be shown again/)).toBeTruthy();

  confirmed = false;
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  expect(sent("DELETE", "/api/settings/webhooks/w1")).toBeUndefined();
  confirmed = true;
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  await waitFor(() =>
    expect(screen.queryByText("hooks.example.com")).toBeNull(),
  );
  expect(sent("DELETE", "/api/settings/webhooks/w1")).toBeTruthy();
});

test("asks before rotating, and does nothing when told no", async () => {
  items = [hook()];
  confirmed = false;
  render(<Webhooks projects={projects} />);
  fireEvent.click(await screen.findByRole("button", { name: "Rotate secret" }));
  expect(sent("POST", "/api/settings/webhooks/w1/rotate")).toBeUndefined();
  expect(screen.queryByText(/Signing secret/)).toBeNull();
});

test("shows nothing when the server has no webhook routes", async () => {
  answer = () => new Response("404 Not Found", { status: 404 });
  const { container } = render(<Webhooks projects={projects} />);
  // Let the answer land, then the component settle on it.
  await act(async () => {
    await vi.mocked(fetch).mock.results[0]?.value;
  });
  expect(calls).toHaveLength(1);
  expect(container.innerHTML).toBe("");
});

test("shows the section with its error when the list fails otherwise", async () => {
  answer = () => json({ error: "database unavailable" }, 500);
  render(<Webhooks projects={projects} />);
  expect((await screen.findByRole("alert")).textContent).toBe(
    "database unavailable",
  );
  expect(screen.getByText("Webhooks")).toBeTruthy();
});
