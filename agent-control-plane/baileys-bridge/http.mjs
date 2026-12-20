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

export function createBridgeServer({ engine, apiKey, messagePolicy }) {
  if (!engine || typeof apiKey !== "string" || apiKey.length < 32) {
    throw new Error("Engine and strong API key required");
  }
  const expected = digest(apiKey);
  const limiter = new RateLimit();
  const enabled = ["getChats", "consumeApproval", "sendText", "audit"].every(
    key => typeof messagePolicy?.[key] === "function"
  );
  return createServer(async (req, res) => {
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
