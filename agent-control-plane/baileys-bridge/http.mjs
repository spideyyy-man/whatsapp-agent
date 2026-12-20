import { createServer } from "node:http";
import { timingSafeEqual, createHash } from "node:crypto";
import { healthPayload, accountPayload, normalizeAccountId } from "./compat.mjs";
import { parseTextRequest, sendResult } from "./message-contract.mjs";
import { MAX_TEXT, validateText, chatRows, RateLimit } from "../whatsapp-gateway.mjs";

const digest = value => createHash("sha256").update(value).digest();

// The three callbacks and audit sink must be installed by trusted local code,
// never by an HTTP request. No production transport or approval issuer is
// installed here. consumeApproval must atomically consume a single-use owner
// approval bound to account, canonical JID and exact normalized text.
const MAX_BODY = 12000;

async function readMessageBody(req) {
  if (String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase() !== "application/json") {
    return { status: 415, error: "json_required" };
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > MAX_BODY) {
        req.resume();
        return { status: 413, error: "payload_too_large" };
      }
      chunks.push(chunk);
    }
    return { body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
  } catch {
    return { status: 400, error: "invalid_json" };
  }
}

export function createBridgeServer({ engine, apiKey, messagePolicy, readPolicy }) {
  if (!engine || typeof apiKey !== "string" || apiKey.length < 32) {
    throw new Error("Engine and strong API key required");
  }
  const expected = digest(apiKey);
  const limiter = new RateLimit();
  const enabled = ["getChats", "consumeApproval", "sendText", "audit"].every(
    key => typeof messagePolicy?.[key] === "function"
  );
  const streams = new Set();
  return createServer(async (req, res) => {
    const reply = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    try {
      const url = new URL(req.url, "http://localhost");
      const route = url.pathname;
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
      if (["/api/chats/getAll", "/api/events", "/api/media/decrypt"].includes(route)) {
        if (req.headers.origin) return reply(403, { error: "origin_not_allowed" });
        if (!readPolicy) return reply(503, { error: "read_policy_unavailable" });
        const owner = normalizeAccountId(engine.user?.id);
        const stillReady = () => Boolean(owner && engine.state === "open" && normalizeAccountId(engine.user?.id) === owner);
        if (!stillReady()) return reply(503, { error: "not_ready" });
        if (req.method === "GET" && route === "/api/chats/getAll") {
          const rows = chatRows(await readPolicy.getChats(owner)).filter(row => row.id !== owner);
          if (!stillReady()) return reply(503, { error: "not_ready" });
          return reply(200, { data: rows.slice(0, 1000) });
        }
        if (req.method === "GET" && route === "/api/events") {
          if (url.searchParams.get("topics") !== "message.any" ||
              !String(req.headers.accept || "").includes("text/event-stream")) {
            return reply(400, { error: "unsupported_event_topic" });
          }
          if (streams.size >= 4) return reply(429, { error: "stream_limit" });
          let unsubscribe, timer, closed = false;
          const cleanup = () => {
            if (closed) return;
            closed = true; clearInterval(timer); streams.delete(res);
            try { unsubscribe?.(); } catch {}
          };
          const send = data => {
            if (closed) return;
            if (data === null || !stillReady()) { cleanup(); res.end(); return; }
            if (!res.write(data)) { cleanup(); res.destroy(); }
          };
          unsubscribe = readPolicy.subscribeSelfEvents(owner, frame => {
            if (frame === null) return send(null);
            if (typeof frame === "string" && frame.length <= 24000 && !/[\r\n]/.test(frame)) {
              send("event: message.any\ndata: " + frame + "\n\n");
            }
          });
          if (!stillReady()) { cleanup(); return reply(503, { error: "not_ready" }); }
          streams.add(res);
          res.once("close", cleanup);
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
          res.flushHeaders();
          send(": connected\n\n");
          if (!closed) {
            timer = setInterval(() => send(": heartbeat\n\n"), 15000);
            timer.unref?.();
          }
          return;
        }
        if (req.method === "POST" && route === "/api/media/decrypt") {
          const payload = await readMessageBody(req);
          if (payload.error) return reply(payload.status, { error: payload.error });
          const id = payload.body?.message?.id;
          if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return reply(400, { error: "invalid_message_id" });
          if (!stillReady() || !req.complete || res.destroyed) return reply(503, { error: "not_ready" });
          const data = await readPolicy.decryptSelfMedia(owner, id);
          if (!stillReady()) return reply(503, { error: "not_ready" });
          if (typeof data !== "string" || !data.startsWith("data:audio/ogg;base64,") || data.length > 700000) {
            return reply(404, { error: "media_unavailable" });
          }
          return reply(200, { data });
        }
        return reply(405, { error: "method_not_allowed" });
      }
      if (req.method === "POST" && route === "/api/messages/sendText") {
        if (req.headers.origin) return reply(403, { error: "origin_not_allowed" });
        if (!enabled) return reply(503, { error: "message_policy_unavailable" });
        const payload = await readMessageBody(req);
        if (payload.error) return reply(payload.status, { error: payload.error });
        const parsed = parseTextRequest(payload.body);
        const checked = parsed && validateText(parsed.text);
        if (!parsed || checked.error || parsed.text.length > MAX_TEXT ||
            !/^\d{5,20}@(s\.whatsapp\.net|lid)$/.test(parsed.jid)) {
          return reply(400, { error: "invalid_message" });
        }
        const approvalId = payload.body?.approvalId;
        if (typeof approvalId !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(approvalId)) {
          return reply(403, { error: "approval_required" });
        }
        const account = normalizeAccountId(engine.user?.id);
        if (engine.state !== "open" || !account) return reply(503, { error: "not_ready" });
        const recipient = normalizeAccountId(parsed.jid);
        // getChats supplies the current account's trusted OpenWA-compatible
        // chat rows (including self/group metadata); never client-provided rows.
        const rows = await messagePolicy.getChats(account);
        if (recipient === account || !chatRows(rows).some(row => row.id === recipient)) {
          return reply(403, { error: "recipient_not_allowed" });
        }
        // A reconnect/account switch while fetching the allowlist invalidates it.
        if (engine.state !== "open" || normalizeAccountId(engine.user?.id) !== account) {
          return reply(503, { error: "not_ready" });
        }
        if (!req.complete || res.destroyed) return;
        if (limiter.check()) return reply(429, { error: "rate_limited" });
        const intent = Object.freeze({ account, jid: parsed.jid, text: checked.text, approvalId });
        // Synchronous atomic consume: a promise or truthy object is not approval.
        if (messagePolicy.consumeApproval(intent) !== true) {
          return reply(403, { error: "approval_required" });
        }
        // Reserve before dispatch, including ambiguous failures. No await between
        // checking and reserving the in-process rate limit.
        limiter.record();
        if (messagePolicy.audit({ event: "send_attempt", chars: checked.text.length }) !== true) {
          return reply(503, { error: "audit_unavailable" });
        }
        if (engine.state !== "open" || normalizeAccountId(engine.user?.id) !== account) {
          return reply(503, { error: "not_ready" });
        }
        const result = sendResult(await messagePolicy.sendText({ account, jid: intent.jid, text: intent.text }, approvalId));
        return reply(result.success ? 200 : 502, result);
      }
      return reply(404, { error: "not_implemented" });
    } catch {
      if (!res.headersSent && !res.destroyed) return reply(500, { error: "bridge_error" });
      res.end();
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
