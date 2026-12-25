import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { MemoriesPage } from "./Concepts";
import { NextSession } from "./NextSession";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const project = "github.com/harbour/night";
const preview = (content: string) =>
  Response.json({
    reachable: true,
    budget: 800,
    tokens: 28,
    items: [
      { id: "m1", content, tags: [], editable: true, scope: "project" },
      {
        id: "m2",
        content: "Ask before a night watch.",
        tags: ["practice"],
        editable: true,
        scope: "user",
      },
    ],
  });

test("selecting Next session previews the selected repo, with practices first, then refreshes the ranking after an edit", async () => {
  let content = "Two short pulses.";
  const fetch = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
    async (url, init) => {
      if (url === "/api/memories/m1") {
        content = JSON.parse(String(init.body)).content;
        return Response.json({});
      }
      if (url.startsWith("/api/core?")) return preview(content);
      return Response.json({ items: [] });
    },
  );
  vi.stubGlobal("fetch", fetch);
  render(<MemoriesPage project={project} />);
  fireEvent.click(screen.getByRole("button", { name: "Next session" }));
  await screen.findByText(content);
  expect(fetch).toHaveBeenCalledWith(
    "/api/core?project=github.com%2Fharbour%2Fnight&source=web",
    expect.objectContaining({ method: "GET" }),
  );
  expect(
    screen.getAllByRole("listitem").filter((n) => n.closest("ol"))[0]
      ?.textContent,
  ).toContain("Ask before a night watch.");
  fireEvent.click(screen.getByRole("button", { name: "Edit memory 2" }));
  const field = screen.getByRole("textbox", { name: "Edit memory" });
  fireEvent.change(field, { target: { value: "One long pulse." } });
  fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
  await screen.findByText("One long pulse.", { selector: "p" });
  expect(fetch).toHaveBeenCalledWith(
    "/api/memories/m1",
    expect.objectContaining({
      method: "PATCH",
      body: JSON.stringify({
        content: "One long pulse.",
        expectedContent: "Two short pulses.",
      }),
    }),
  );
  await waitFor(() =>
    expect(document.activeElement).toBe(
      screen.getByRole("button", { name: "Edit memory 2" }),
    ),
  );
  expect(
    fetch.mock.calls.filter(([url]) => url.startsWith("/api/core?")),
  ).toHaveLength(2);
});

test("a refused correction leaves the draft in place", async () => {
  vi.stubGlobal(
    "fetch",
    vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(preview("Trip light."))
      .mockResolvedValueOnce(
        Response.json({ error: "Only the author can edit." }, { status: 403 }),
      ),
  );
  render(<NextSession project={project} />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit memory 2" }));
  const field = screen.getByRole("textbox");
  fireEvent.change(field, { target: { value: "Deck light." } });
  fireEvent.click(screen.getByRole("button", { name: "Save memory" }));
  await screen.findByRole("alert");
  expect(screen.getByDisplayValue("Deck light.")).toBeTruthy();
  fireEvent.keyDown(field, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
});

test("without a repo it does not preview across projects", () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  render(<NextSession project="" />);
  expect(fetch).not.toHaveBeenCalled();
});
