import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * The reviewer's only way out of its container. Passes model requests on to OpenAI and adds the
 * key, so the container never holds it.
 */
export function modelProxy(key, upstream = "https://api.openai.com") {
  return createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/responses") {
      res.writeHead(404).end();
      return;
    }
    try {
      const answer = await fetch(`${upstream}/v1/responses`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
        },
        body: Readable.toWeb(req),
        duplex: "half",
      });
      res.writeHead(answer.status, {
        "content-type": answer.headers.get("content-type") ?? "text/plain",
      });
      await pipeline(Readable.fromWeb(answer.body), res);
    } catch (error) {
      console.error(`Model request failed: ${error.message}`);
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    }
  });
}
