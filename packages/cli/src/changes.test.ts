import {
  existsSync,
  mkdtempSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { describe, expect, test } from "vitest";
import {
  acceptChanges,
  changeLines,
  clearChanges,
  cursorPath,
  cut,
  moveCursor,
  openChanges,
} from "./changes.js";

const env = () => ({ XDG_CONFIG_HOME: mkdtempSync(`${tmpdir()}/imp-chg-`) });
const C1 = "2026-01-01T00:00:00.000001Z|00000000-0000-0000-0000-000000000001";
const C2 = "2026-01-01T00:00:00.000002Z|00000000-0000-0000-0000-000000000002";

describe("changeLines", () => {
  test("a line for each kind", () => {
    expect(
      changeLines({
        items: [
          { kind: "saved", content: "Use pnpm" },
          {
            kind: "updated",
            content: "Run vitest in watch mode",
            previous: "Run vitest",
          },
          {
            kind: "updated",
            content: "The API reads PORT, default 8080",
            previous: "The API reads PORT",
            file: "src/index.ts",
            files: 3,
            commit: "abcdef1234567",
          },
        ],
        more: 0,
        cursor: C1,
      }),
    ).toEqual([
      "Impression saved: Use pnpm",
      "Impression updated: Run vitest in watch mode (was: Run vitest)",
      "Impression updated: The API reads PORT, default 8080 (was: The API reads PORT; src/index.ts and 2 more changed in abcdef1)",
    ]);
    expect(
      changeLines({
        items: [
          {
            kind: "retired",
            content: "Auth lives in auth.js",
            file: "src/auth.js",
            files: 1,
            commit: "0123456789",
          },
          { kind: "updated", content: "Replaced text was hidden" },
        ],
        more: 0,
        cursor: C1,
      }),
    ).toEqual([
      "Impression retired: Auth lives in auth.js (src/auth.js changed in 0123456)",
      "Impression updated: Replaced text was hidden",
    ]);
  });

  test("at most 3 lines, then a count; text cut to 100 characters", () => {
    const long = "x".repeat(150);
    const lines = changeLines({
      items: [
        { kind: "saved", content: long },
        { kind: "saved", content: "b" },
        { kind: "saved", content: "c" },
      ],
      more: 4,
      cursor: C1,
    });
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe(`Impression saved: ${"x".repeat(99)}…`);
    expect(cut(long)).toHaveLength(100);
    expect(cut("two\nlines")).toBe("two lines");
    expect(lines[3]).toBe("…and 4 more: impression dashboard");
  });

  test("text with newlines stays on one line: memory, previous text and file name", () => {
    const lines = changeLines({
      items: [
        {
          kind: "updated",
          content: "Deploy\n\nfrom CI",
          previous: "Deploy\r\n  by hand",
          file: "src/odd\nname.ts",
          files: 1,
          commit: "abcdef1234567",
        },
        {
          kind: "retired",
          content: "Old\tway",
          file: `${"d/".repeat(60)}\nx.ts`,
        },
      ],
      more: 0,
      cursor: C1,
    });
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(l).not.toMatch(/[\n\r\t]/);
    expect(lines[0]).toBe(
      "Impression updated: Deploy from CI (was: Deploy by hand; src/odd name.ts changed in abcdef1)",
    );
    expect(lines[1]).toBe(
      `Impression retired: Old way (${"d/".repeat(49)}d… changed)`,
    );
  });

  test("past the server's count cap the line says 99+", () => {
    const items = [
      { kind: "saved" as const, content: "a" },
      { kind: "saved" as const, content: "b" },
      { kind: "saved" as const, content: "c" },
    ];
    expect(changeLines({ items, more: 99, cursor: C1 })[3]).toBe(
      "…and 99 more: impression dashboard",
    );
    expect(changeLines({ items, more: 100, cursor: C1 })[3]).toBe(
      "…and 99+ more: impression dashboard",
    );
  });
});

describe("the cursor file", () => {
  test('starts from "now", and turning the notices off deletes it', () => {
    const e = env();
    const first = openChanges("github.com/a/b", true, e);
    expect(first?.since).toBe("now");
    expect(moveCursor("github.com/a/b", null, C1, e)).toBe(true);
    expect(openChanges("github.com/a/b", true, e)?.since).toBe(C1);
    // An agent that can't show the lines leaves it alone.
    expect(openChanges("github.com/a/b", undefined, e)).toBeUndefined();
    expect(existsSync(cursorPath("github.com/a/b", e))).toBe(true);
    expect(openChanges("github.com/a/b", false, e)).toBeUndefined();
    expect(existsSync(cursorPath("github.com/a/b", e))).toBe(false);
  });

  test("turning the notices off deletes every repo's cursor, not only this one's", () => {
    const e = env();
    moveCursor("github.com/a/here", null, C1, e);
    moveCursor("github.com/a/elsewhere", null, C1, e);
    expect(openChanges("github.com/a/here", false, e)).toBeUndefined();
    expect(existsSync(cursorPath("github.com/a/here", e))).toBe(false);
    expect(existsSync(cursorPath("github.com/a/elsewhere", e))).toBe(false);
    // Back on, the other repo starts from now too.
    expect(openChanges("github.com/a/elsewhere", true, e)?.since).toBe("now");
  });

  test("a garbled file starts over from now", () => {
    const e = env();
    moveCursor("k", null, C1, e);
    writeFileSync(cursorPath("k", e), "garbage");
    const o = openChanges("k", true, e);
    expect(o?.since).toBe("now");
    expect(moveCursor("k", o?.pending.read ?? null, C2, e)).toBe(true);
  });

  test("moves only from the cursor it read", () => {
    const e = env();
    expect(moveCursor("k", null, C1, e)).toBe(true);
    // A second hook that read no cursor, or an old one, loses.
    expect(moveCursor("k", null, C2, e)).toBe(false);
    expect(moveCursor("k", C2, C1, e)).toBe(false);
    expect(moveCursor("k", C1, C2, e)).toBe(true);
    expect(readFileSync(cursorPath("k", e), "utf8")).toBe(C2);
  });

  test("a held lock loses, and a stale one is cleared for the next try", () => {
    const e = env();
    moveCursor("k", null, C1, e);
    const lock = `${cursorPath("k", e)}.lock`;
    writeFileSync(lock, "");
    expect(moveCursor("k", C1, C2, e)).toBe(false);
    expect(existsSync(lock)).toBe(true);
    // Left by a hook that died a minute ago.
    const old = new Date(Date.now() - 60_000);
    utimesSync(lock, old, old);
    expect(moveCursor("k", C1, C2, e)).toBe(false);
    expect(existsSync(lock)).toBe(false);
    expect(moveCursor("k", C1, C2, e)).toBe(true);
  });

  test("acceptChanges moves the cursor, then gives the lines once", () => {
    const e = env();
    const o = openChanges("k", true, e);
    const value = {
      items: [{ kind: "saved", content: "Use pnpm" }],
      more: 0,
      cursor: C1,
    };
    const pending = { ...(o?.pending ?? { key: "k", read: null }), value };
    expect(acceptChanges(pending, e)).toEqual(["Impression saved: Use pnpm"]);
    expect(acceptChanges(pending, e)).toEqual([]);
  });

  test("a request that started before the notices were turned off writes no cursor", () => {
    const e = env();
    // The first prompt asks from "now"; the notices are turned off while it waits.
    const o = openChanges("k", true, e);
    expect(o?.since).toBe("now");
    clearChanges(e);
    const value = {
      items: [{ kind: "saved", content: "Use pnpm" }],
      more: 0,
      cursor: C2,
    };
    expect(
      acceptChanges({ ...(o?.pending ?? { key: "k", read: null }), value }, e),
    ).toEqual([]);
    expect(existsSync(cursorPath("k", e))).toBe(false);
    // Back on, it starts from now, and a request made then moves the cursor.
    const back = openChanges("k", true, e);
    expect(back?.since).toBe("now");
    expect(
      acceptChanges(
        { ...(back?.pending ?? { key: "k", read: null }), value },
        e,
      ),
    ).toEqual(["Impression saved: Use pnpm"]);
  });

  test("a malformed answer shows nothing and leaves the cursor", () => {
    const e = env();
    for (const value of [
      undefined,
      null,
      "nope",
      { items: "x", more: 0, cursor: C1 },
      { items: [], more: 0, cursor: "bad" },
      { items: [{ kind: "deleted", content: "x" }], more: 0, cursor: C1 },
      { items: [{ kind: "saved" }], more: 0, cursor: C1 },
      // A missing or mistyped `items`, `more` or `cursor`.
      { more: 0, cursor: C1 },
      { items: [], cursor: C1 },
      { items: [], more: "2", cursor: C1 },
      { items: [], more: -1, cursor: C1 },
      { items: [], more: 1.5, cursor: C1 },
      { items: [], more: 0 },
      { items: [], more: 0, cursor: 7 },
      // An item field present with the wrong type.
      { items: [null], more: 0, cursor: C1 },
      { items: [{ kind: "saved", content: 3 }], more: 0, cursor: C1 },
      {
        items: [{ kind: "updated", content: "x", previous: 1 }],
        more: 0,
        cursor: C1,
      },
      {
        items: [{ kind: "retired", content: "x", file: "a", files: "2" }],
        more: 0,
        cursor: C1,
      },
      {
        items: [{ kind: "retired", content: "x", commit: null }],
        more: 0,
        cursor: C1,
      },
    ])
      expect(acceptChanges({ key: "k", read: null, value }, e)).toEqual([]);
    expect(existsSync(cursorPath("k", e))).toBe(false);
  });
});
