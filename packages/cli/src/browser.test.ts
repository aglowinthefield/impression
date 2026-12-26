import { describe, expect, test } from "vitest";
import { dashboardUrl, openCommand, webUrl } from "./browser.js";

describe("dashboardUrl", () => {
  test("puts GitHub projects in the path", () => {
    expect(dashboardUrl("https://impression.quest/", "github.com/a/b")).toBe(
      "https://impression.quest/a/b/memories",
    );
  });

  test("keeps other projects in the query", () => {
    expect(dashboardUrl("http://h", "path:/tmp/x y")).toBe(
      "http://h/memories?project=path%3A%2Ftmp%2Fx%20y",
    );
    expect(dashboardUrl("http://h", "gitlab.com/a/b")).toBe(
      "http://h/memories?project=gitlab.com%2Fa%2Fb",
    );
  });
});

test("openCommand picks the platform's opener", () => {
  expect(openCommand("u", "darwin")).toEqual(["open", ["u"]]);
  expect(openCommand("u", "linux")).toEqual(["xdg-open", ["u"]]);
  // Never cmd.exe: it would run what follows an & in the URL.
  const [file, args] = openCommand("https://h/?a=1&calc.exe", "win32");
  expect(file).toMatch(/^[A-Z]:\\.*\\System32\\rundll32\.exe$/i);
  expect(args).toEqual([
    "url.dll,FileProtocolHandler",
    "https://h/?a=1&calc.exe",
  ]);
});

test("only web addresses are opened", () => {
  expect(webUrl("https://h/a b")).toBe("https://h/a%20b");
  expect(webUrl("http://localhost:3000/")).toBe("http://localhost:3000/");
  for (const url of [
    "C:\\Windows\\System32\\calc.exe",
    "calc.exe",
    "\\\\host\\share\\x.exe",
    "file:///C:/x.exe",
    "ms-settings:",
    "--help",
  ])
    expect(webUrl(url)).toBeNull();
});
