import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Hit {
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
  json: any;
}

export interface Answer {
  status: number;
  delayMs?: number;
  headers?: Record<string, string>;
}

/**
 * A local HTTPS receiver for webhook tests, with a throwaway self-signed
 * certificate for localhost. Pass `ca` to the sender so it trusts it.
 */
export async function startReceiver() {
  const dir = mkdtempSync(join(tmpdir(), "impression-receiver-"));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      join(dir, "key.pem"),
      "-out",
      join(dir, "cert.pem"),
      "-days",
      "2",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,DNS:hook.example.test,IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  const key = readFileSync(join(dir, "key.pem"));
  const ca = readFileSync(join(dir, "cert.pem"));
  rmSync(dir, { recursive: true, force: true });

  const hits: Hit[] = [];
  /** An answer may be a promise, to hold the request until a test releases it. */
  let answer: (hit: Hit) => Answer | Promise<Answer> = () => ({ status: 200 });
  const server = createServer({ key, cert: ca }, (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      let json: unknown = null;
      try {
        json = JSON.parse(body);
      } catch {}
      const hit = { path: req.url ?? "", headers: req.headers, body, json };
      hits.push(hit);
      void Promise.resolve(answer(hit)).then((a) =>
        setTimeout(() => {
          if (res.destroyed) return;
          res.writeHead(a.status, a.headers);
          res.end();
        }, a.delayMs ?? 0),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    ca,
    /** The certificate's key, for tests that run a raw TLS server beside it. */
    key,
    port,
    hits,
    url: (path = "/hook", host = "localhost") =>
      `https://${host}:${port}${path}`,
    answer(fn: (hit: Hit) => Answer | Promise<Answer>) {
      answer = fn;
    },
    reset() {
      hits.length = 0;
      answer = () => ({ status: 200 });
    },
    close() {
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

export type Receiver = Awaited<ReturnType<typeof startReceiver>>;
