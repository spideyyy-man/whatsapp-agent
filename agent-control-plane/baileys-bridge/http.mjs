import { createServer } from "node:http";
import { timingSafeEqual, createHash } from "node:crypto";
import { healthPayload, accountPayload } from "./compat.mjs";

const digest = value => createHash("sha256").update(value).digest();

export function createBridgeServer({ engine, apiKey }) {
  if (!engine || typeof apiKey !== "string" || apiKey.length < 32) {
    throw new Error("Engine and strong API key required");
  }
  const expected = digest(apiKey);
  return createServer((req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      const route = new URL(req.url, "http://localhost").pathname;
      if (req.method === "GET" && route === "/health") {
        return reply(200, healthPayload(engine.state));
      }
      const supplied = req.headers["x-api-key"];
      if (typeof supplied !== "string" || !timingSafeEqual(digest(supplied), expected)) {
        return reply(401, { error: "unauthorized" });
      }
      if (req.method === "GET" && ["/api/session/getHostNumber", "/api/session/getMe"].includes(route)) {
        const account = accountPayload(engine.user);
        return account ? reply(200, account) : reply(503, { error: "not_ready" });
      }
      return reply(404, { error: "not_implemented" });
    } catch {
      return reply(500, { error: "bridge_error" });
    }
  });
}

export function listenBridge(server, port = 8080) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve(server);
    });
  });
}
