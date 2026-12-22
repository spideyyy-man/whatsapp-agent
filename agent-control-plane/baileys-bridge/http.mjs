import { createServer } from "node:http";
import { timingSafeEqual, createHash } from "node:crypto";
import { healthPayload, accountPayload, normalizeAccountId } from "./compat.mjs";
import { parseTextRequest, sendResult } from "./message-contract.mjs";
import { MAX_TEXT, validateText, chatRows, findContacts } from "../whatsapp-gateway.mjs";

import { createMemoryRateLedger } from "./rate-ledger.mjs";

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

export function createBridgeServer({ engine, apiKey, messagePolicy, readPolicy, jarvis, rateLedger = createMemoryRateLedger() }) {
  if (!engine || typeof apiKey !== "string" || apiKey.length < 32) {
    throw new Error("Engine and strong API key required");
  }
  const expected = digest(apiKey);
  if (typeof rateLedger?.check !== "function" || typeof rateLedger?.reserve !== "function") throw new Error("Rate ledger required");
  const enabled = ["getChats", "consumeApproval", "sendText", "audit"].every(
    key => typeof messagePolicy?.[key] === "function"
  );
  if (jarvis !== undefined && (!enabled || typeof jarvis.token !== "string" || jarvis.token.length < 32 ||
      jarvis.token === apiKey || typeof jarvis.requestApproval !== "function")) throw new Error("Independent JARVIS gateway credentials and owner approval required");
  const gatewayExpected = jarvis && digest(jarvis.token);
  const streams = new Set();
  const currentAccount = () => engine.state === "open" ? normalizeAccountId(engine.user?.id) : "";
  const parse = body => {
    const parsed = parseTextRequest(body);
    const checked = parsed && validateText(parsed.text);
    return parsed && !checked.error && parsed.text.length <= MAX_TEXT &&
      /^\d{5,20}@(s\.whatsapp\.net|lid)$/.test(parsed.jid) ? { jid: parsed.jid, text: checked.text } : null;
  };
  const validApprovalId = value => typeof value === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(value);
  // Both public API and the optional JARVIS adapter use the SAME send quota and
  // approval-consumption function. No transport call is possible before this gate.
  async function dispatch(req, res, reply, parsed, approvalId, account, legacy = false) {
    if (!account || currentAccount() !== account) return reply(503, { error: "not_ready" });
    const recipient = normalizeAccountId(parsed.jid);
    const rows = chatRows(await messagePolicy.getChats(account));
    const contact = rows.find(row => row.id === recipient);
    if (recipient === account || !contact) return reply(403, { error: "recipient_not_allowed" });
    if (currentAccount() !== account) return reply(503, { error: "not_ready" });
    if (!req.complete || res.destroyed) return;
    try { if (await rateLedger.check("send") !== false) return reply(429, { error: "rate_limited" }); }
    catch { return reply(503, { error: "rate_storage_unavailable" }); }
    if (!req.complete || res.destroyed || currentAccount() !== account) return reply(503, { error: "not_ready" });
    const intent = Object.freeze({ account, jid: parsed.jid, text: parsed.text, approvalId });
    if (messagePolicy.consumeApproval(intent) !== true) return reply(403, { error: "approval_required" });
    // The reservation is atomic and (in durable preview mode) persisted before
    // dispatch, including ambiguous failures. Grants are never reused.
    try { if (await rateLedger.reserve("send") !== true) return reply(429, { error: "rate_limited" }); }
    catch { return reply(503, { error: "rate_storage_unavailable" }); }
    if (!req.complete || res.destroyed || currentAccount() !== account) return reply(503, { error: "not_ready" });
    // Storage I/O yields to other events: revalidate recipient after it.
    if (!chatRows(await messagePolicy.getChats(account)).some(row => row.id === recipient)) return reply(403, { error: "recipient_not_allowed" });
    if (!req.complete || res.destroyed || currentAccount() !== account) return reply(503, { error: "not_ready" });
    if (messagePolicy.audit({ event: "send_attempt", chars: parsed.text.length }) !== true) {
      return reply(503, { error: "audit_unavailable" });
    }
    if (currentAccount() !== account) return reply(503, { error: "not_ready" });
    const result = sendResult(await messagePolicy.sendText({ account, jid: intent.jid, text: intent.text }, approvalId));
    if (legacy) return result.success ? reply(200, { ok: true, to: contact.name }) : reply(502, { error: "message_not_confirmed" });
    return reply(result.success ? 200 : 502, result);
  }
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
      // Legacy JARVIS send-only compatibility: never expose an approval token,
      // private key, session, general chat listing, events or media to this token.
      if (route.startsWith("/api/gateway/")) {
        if (!jarvis || !gatewayExpected) return reply(404, { error: "not_implemented" });
        if (req.headers.origin) return reply(403, { error: "origin_not_allowed" });
        const token = req.headers["x-gateway-token"];
        if (typeof token !== "string" || !timingSafeEqual(digest(token), gatewayExpected)) return reply(401, { error: "unauthorized" });
        if (req.method === "GET" && route === "/api/gateway/whatsapp/contacts") {
          const q = url.searchParams.get("q") || "";
          if (!q.trim() || q.length > 80) return reply(400, { error: "invalid_query" });
          const account = currentAccount();
          if (!account) return reply(503, { error: "not_ready" });
          const rows = chatRows(await messagePolicy.getChats(account)).filter(row => row.id !== account);
          if (currentAccount() !== account) return reply(503, { error: "not_ready" });
          const matches = findContacts(rows, q).map(({ id, name }) => ({ id, name }));
          return reply(200, { matches });
        }
        if (req.method === "POST" && route === "/api/gateway/whatsapp/send") {
          const payload = await readMessageBody(req);
          if (payload.error) return reply(payload.status, { error: payload.error });
          const body = payload.body;
          if (!body || typeof body !== "object" || Array.isArray(body) ||
              Object.keys(body).some(k => !["to", "text", "source"].includes(k)) ||
              (body.source !== undefined && body.source !== "jarvis")) return reply(400, { error: "invalid_message" });
          const parsed = parse({ to: body.to, content: body.text });
          // Legacy client always submits canonical chat IDs from the lookup.
          if (!parsed || normalizeAccountId(parsed.jid) !== body.to) return reply(400, { error: "invalid_message" });
          const account = currentAccount();
          if (!account) return reply(503, { error: "not_ready" });
          const rows = chatRows(await messagePolicy.getChats(account));
          if (body.to === account || !rows.some(row => row.id === body.to)) return reply(403, { error: "recipient_not_allowed" });
          if (currentAccount() !== account) return reply(503, { error: "not_ready" });
          if (!req.complete || res.destroyed) return;
          try { if (await rateLedger.check("send") !== false || await rateLedger.reserve("prompt") !== true) return reply(429, { error: "rate_limited" }); }
          catch { return reply(503, { error: "rate_storage_unavailable" }); }
          if (!req.complete || res.destroyed || currentAccount() !== account) return reply(503, { error: "not_ready" });
          // Trusted runtime issues only after independent signed consent; the
          // JARVIS token and client arguments alone can never mint a grant.
          const controller = new AbortController();
          const abort = () => controller.abort();
          res.once("close", abort);
          try {
            if (res.destroyed) return;
            const approvalId = await jarvis.requestApproval({ to: body.to, content: parsed.text }, { signal: controller.signal });
            if (controller.signal.aborted || res.destroyed) return;
            if (!validApprovalId(approvalId)) return reply(403, { error: "approval_required" });
            return await dispatch(req, res, reply, parsed, approvalId, account, true);
          } finally { res.removeListener("close", abort); controller.abort(); }
        }
        return reply(404, { error: "not_implemented" });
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
        const parsed = parse(payload.body);
        if (!parsed) return reply(400, { error: "invalid_message" });
        const approvalId = payload.body?.approvalId;
        if (!validApprovalId(approvalId)) return reply(403, { error: "approval_required" });
        return await dispatch(req, res, reply, parsed, approvalId, currentAccount());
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
