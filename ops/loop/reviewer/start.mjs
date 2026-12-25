// Runs in the reviewer's container. pi can only call a model over TCP, so this listens on the
// container's own loopback and passes each connection to the model proxy's socket.
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { pipeline } from "node:stream";

const PORT = 8080;
createServer((client) => {
  const proxy = connect("/run/model/openai.sock");
  pipeline(client, proxy, client, () => {});
}).listen(PORT, "127.0.0.1");

const agentDir = "/tmp/pi";
mkdirSync(agentDir);
writeFileSync(
  `${agentDir}/models.json`,
  JSON.stringify({
    providers: {
      openai: {
        baseUrl: `http://127.0.0.1:${PORT}/v1`,
        apiKey: "added-by-the-model-proxy",
      },
    },
  }),
);
writeFileSync(
  `${agentDir}/settings.json`,
  JSON.stringify({ transport: "sse" }),
);

const pi = spawn(
  "pi",
  [
    ["--print", "--mode", "json", "--agent-dir", agentDir],
    ["--no-session", "--no-approve", "--offline"],
    ["--no-extensions", "--no-mcp", "--no-skills", "--no-prompt-templates"],
    ["--no-context-files", "--extension", "/reviewer/only-repo.mjs"],
    ["--tools", "read,grep,find,ls"],
    ["--provider", "openai", "--model", "gpt-6.3-astra", "--thinking", "high"],
    ["--system-prompt", "/reviewer/review-prompt.md"],
  ].flat(),
  { cwd: "/repo", stdio: "inherit" },
);
pi.on("exit", (code) => process.exit(code ?? 1));
