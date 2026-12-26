import { spawn } from "node:child_process";
import { win32 } from "node:path";

const GITHUB = "github.com/";

/** The web dashboard's Memories tab for a project, matching the web app's own URLs. */
export function dashboardUrl(server: string, projectKey: string): string {
  const base = server.replace(/\/+$/, "");
  const repo = projectKey.startsWith(GITHUB)
    ? projectKey.slice(GITHUB.length)
    : "";
  return repo.split("/").length === 2
    ? `${base}/${repo}/memories`
    : `${base}/memories?project=${encodeURIComponent(projectKey)}`;
}

/** The command that opens a URL in the default browser on this platform. */
export function openCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): [string, string[]] {
  if (platform === "darwin") return ["open", [url]];
  // Not cmd's start, which runs whatever follows an & in the URL. The full path, as
  // Windows looks for a bare name in the working directory first.
  if (platform === "win32")
    return [
      win32.join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "rundll32.exe",
      ),
      ["url.dll,FileProtocolHandler", url],
    ];
  return ["xdg-open", [url]];
}

/** The URL as a browser may be given it, or null. An opener would run a file or program. */
export function webUrl(url: string): string | null {
  const u = URL.canParse(url) ? new URL(url) : null;
  return u && /^https?:$/.test(u.protocol) ? u.href : null;
}

/** Opens a web URL in the browser without waiting. Fails quietly: callers print the URL too. */
export function openUrl(url: string): void {
  const safe = webUrl(url);
  if (!safe) return;
  const [cmd, args] = openCommand(safe);
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    // No opener on this machine; the printed URL is enough.
  }
}
