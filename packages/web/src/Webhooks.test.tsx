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

/** Fake webhook ids are UUIDs, as the API requires. */
const W1 = "0b6f7c1e-5a2d-4c8e-9f10-1a2b3c4d5e61";
const W2 = "0b6f7c1e-5a2d-4c8e-9f10-1a2b3c4d5e62";
const W3 = "0b6f7c1e-5a2d-4c8e-9f10-1a2b3c4d5e63";
const W4 = "0b6f7c1e-5a2d-4c8e-9f10-1a2b3c4d5e64";
const NEW = "0b6f7c1e-5a2d-4c8e-9f10-1a2b3c4d5e65";
const hoursAgo = (h: number) =>
  new Date(Date.now() - h * 3_600_000).toISOString();
const hook = (o = {}) => ({
  id: W1,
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
let answer: (
  url: string,
  method: string,
) => Response | Promise<Response | null> | null = () => null;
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
      const canned = await answer(url, method);
      if (canned) return canned;
      const id = url.split("/")[4];
      const w = items.find((x) => x.id === id);
      if (url === "/api/settings/webhooks" && method === "GET")
        return json({ items });
      if (url === "/api/settings/webhooks" && method === "POST") {
        const host = new URL(body.url).host;
        const made = hook({
          id: NEW,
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
      id: W2,
      host: "chat.example.org",
      events: ["retired"],
      enabled: false,
      disabledReason: "failing",
      lastStatus: 500,
      lastError: "receiver answered 500",
    }),
    hook({
      id: W3,
      host: "a.example.net",
      enabled: false,
      disabledReason: "by_you",
    }),
    hook({
      id: W4,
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
  expect(sent("POST", `/api/settings/webhooks/${W1}/test`)).toBeTruthy();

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
  expect(sent("PATCH", `/api/settings/webhooks/${W1}`)?.body).toEqual({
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
  expect(sent("DELETE", `/api/settings/webhooks/${W1}`)).toBeUndefined();
  confirmed = true;
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  await waitFor(() =>
    expect(screen.queryByText("hooks.example.com")).toBeNull(),
  );
  expect(sent("DELETE", `/api/settings/webhooks/${W1}`)).toBeTruthy();
});

test("asks before rotating, and does nothing when told no", async () => {
  items = [hook()];
  confirmed = false;
  render(<Webhooks projects={projects} />);
  fireEvent.click(await screen.findByRole("button", { name: "Rotate secret" }));
  expect(sent("POST", `/api/settings/webhooks/${W1}/rotate`)).toBeUndefined();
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

test("keeps a rotated secret shown when another webhook is deleted", async () => {
  items = [hook(), hook({ id: W2, host: "chat.example.org" })];
  render(<Webhooks projects={projects} />);
  const [rotate] = await screen.findAllByRole("button", {
    name: "Rotate secret",
  });
  fireEvent.click(rotate as HTMLElement);
  expect(await screen.findByText("whsec_new")).toBeTruthy();
  fireEvent.click(screen.getAllByRole("button", { name: "Delete" })[1]!);
  await waitFor(() =>
    expect(screen.queryByText("chat.example.org")).toBeNull(),
  );
  expect(screen.getByText("whsec_new")).toBeTruthy();
});

test("clears a shown secret when a reload no longer lists its webhook", async () => {
  items = [hook()];
  render(<Webhooks projects={projects} />);
  await screen.findByText("hooks.example.com");
  fireEvent.change(screen.getByPlaceholderText("https://"), {
    target: { value: "https://new.example.com/in" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  expect(await screen.findByText("whsec_first")).toBeTruthy();

  // Deleted from another tab; the next reload no longer lists it.
  items = items.filter((x) => x.id !== NEW);
  fireEvent.click(screen.getAllByRole("button", { name: "Disable" })[0]!);
  await waitFor(() => expect(screen.queryByText("new.example.com")).toBeNull());
  expect(screen.queryByText(/Signing secret/)).toBeNull();

  // Rotated, then deleted elsewhere before the reload: its secret is dropped.
  answer = (url) => {
    if (!url.endsWith("/rotate")) return null;
    items = [];
    return json({ ...hook(), secret: "whsec_new" });
  };
  fireEvent.click(screen.getByRole("button", { name: "Rotate secret" }));
  await waitFor(() =>
    expect(screen.queryByText("hooks.example.com")).toBeNull(),
  );
  expect(sent("POST", `/api/settings/webhooks/${W1}/rotate`)).toBeTruthy();
  expect(screen.queryByText("whsec_new")).toBeNull();
});

test("runs one request at a time across the section", async () => {
  items = [hook()];
  let release = () => {};
  answer = (url, method) =>
    url === "/api/settings/webhooks" && method === "POST"
      ? new Promise<null>((resolve) => {
          release = () => resolve(null);
        })
      : null;
  render(<Webhooks projects={projects} />);
  await screen.findByText("hooks.example.com");
  fireEvent.change(screen.getByPlaceholderText("https://"), {
    target: { value: "https://new.example.com/in" },
  });
  const add = screen.getByRole("button", { name: "Add" });
  // A second submit and a row action in the same tick send nothing.
  act(() => {
    fireEvent.click(add);
    fireEvent.submit(add.closest("form")!);
    fireEvent.click(screen.getByRole("button", { name: "Disable" }));
  });
  for (const name of ["Add", "Send test", "Disable", "Rotate secret", "Delete"])
    expect(screen.getByRole("button", { name })).toHaveProperty(
      "disabled",
      true,
    );
  await act(async () => release());
  expect(await screen.findByText("whsec_first")).toBeTruthy();
  await waitFor(() =>
    expect(screen.getAllByRole("button", { name: "Delete" })[0]).toHaveProperty(
      "disabled",
      false,
    ),
  );
  expect(calls.filter((c) => c.method !== "GET")).toEqual([
    expect.objectContaining({ method: "POST", url: "/api/settings/webhooks" }),
  ]);
});

test("applies each answer even when the reload fails, and shows why", async () => {
  items = [hook({ lastStatus: 500 })];
  let changed = false;
  answer = (url, method) => {
    if (method !== "GET") changed = true;
    if (url.endsWith("/rotate"))
      return json({ ...hook({ lastStatus: 204 }), secret: "whsec_new" });
    return changed && method === "GET"
      ? json({ error: "database unavailable" }, 500)
      : null;
  };
  render(<Webhooks projects={projects} />);
  fireEvent.click(await screen.findByRole("button", { name: "Disable" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "database unavailable",
  );
  expect(screen.getByText("Off: you turned it off")).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: "Rotate secret" }));
  expect(await screen.findByText("whsec_new")).toBeTruthy();
  expect(screen.getByText("204")).toBeTruthy();
  expect(screen.getByRole("alert").textContent).toBe("database unavailable");

  // Deleting it drops its row and its secret.
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  await waitFor(() =>
    expect(screen.queryByText("hooks.example.com")).toBeNull(),
  );
  expect(sent("DELETE", `/api/settings/webhooks/${W1}`)).toBeTruthy();
  expect(screen.queryByText(/Signing secret/)).toBeNull();
  expect(screen.getByRole("alert").textContent).toBe("database unavailable");
});

test("shows a test's answer as the row's last response, even when the reload fails", async () => {
  items = [hook({ lastStatus: 200 })];
  let tested = false;
  answer = (url, method) => {
    if (url.endsWith("/test")) {
      tested = true;
      return json({ status: 503, error: "receiver answered 503" });
    }
    return tested && method === "GET"
      ? json({ error: "database unavailable" }, 500)
      : null;
  };
  render(<Webhooks projects={projects} />);
  fireEvent.click(await screen.findByRole("button", { name: "Send test" }));
  expect((await screen.findByRole("alert")).textContent).toBe(
    "database unavailable",
  );
  expect(screen.getByText("503")).toBeTruthy();
  expect(
    screen.getByText(/receiver answered 503/, { selector: "span" }),
  ).toBeTruthy();
  expect(screen.queryByText("200")).toBeNull();
});

test("drops a row deleted elsewhere when an action on it gets 404, and still reloads", async () => {
  items = [hook(), hook({ id: W2, host: "chat.example.org" })];
  render(<Webhooks projects={projects} />);
  await screen.findByText("hooks.example.com");
  // Deleted in another tab, and the other webhook changed meanwhile.
  items = [hook({ id: W2, host: "chat.example.org", lastStatus: 204 })];
  fireEvent.click(screen.getAllByRole("button", { name: "Disable" })[0]!);
  expect((await screen.findByRole("alert")).textContent).toBe(
    "The webhook to hooks.example.com was already deleted.",
  );
  expect(screen.queryByText("hooks.example.com")).toBeNull();
  expect(await screen.findByText("204")).toBeTruthy();
  expect(calls.filter((c) => c.method === "GET")).toHaveLength(2);

  // A test on a deleted webhook goes the same way, with no secret or result left.
  items = [];
  fireEvent.click(screen.getByRole("button", { name: "Send test" }));
  await waitFor(() =>
    expect(screen.queryByText("chat.example.org")).toBeNull(),
  );
  expect(screen.getByRole("alert").textContent).toBe(
    "The webhook to chat.example.org was already deleted.",
  );
  expect(screen.queryByRole("status")).toBeNull();
  await waitFor(() =>
    expect(calls.filter((c) => c.method === "GET")).toHaveLength(3),
  );
});

test("keeps a URL typed while Add was waiting", async () => {
  let release = () => {};
  answer = (url, method) =>
    url === "/api/settings/webhooks" && method === "POST"
      ? new Promise<null>((resolve) => {
          release = () => resolve(null);
        })
      : null;
  render(<Webhooks projects={projects} />);
  await screen.findByText("Webhooks");
  const input = screen.getByPlaceholderText("https://");
  fireEvent.change(input, { target: { value: "https://new.example.com/in" } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  fireEvent.change(input, { target: { value: "https://next.example.com/in" } });
  await act(async () => release());
  expect(await screen.findByText("whsec_first")).toBeTruthy();
  expect(input).toHaveProperty("value", "https://next.example.com/in");
});
