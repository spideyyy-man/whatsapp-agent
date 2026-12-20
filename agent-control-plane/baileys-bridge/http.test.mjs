import test from "node:test";
import assert from "node:assert/strict";
import { createBridgeServer, listenBridge } from "./http.mjs";

const apiKey = "synthetic-only-key-0000000000000000";
const account = "000001@c.us";
const recipient = "000002@c.us";
const jid = "000002@s.whatsapp.net";
const approvalId = i => "fixture-approval-" + i;
const body = (i = 0, changes = {}) => ({ to: recipient, content: "Synthetic text", approvalId: approvalId(i), ...changes });

async function fixture(t, options = {}) {
  const engine = { state: "open", user: { id: "000001:3@s.whatsapp.net" } };
  const calls = [], audits = [], grants = new Map();
  const policy = {
    getChats: () => [
      { id: recipient, name: "Synthetic Contact" },
      { id: account, name: "Owner", contact: { isMe: true } },
      { id: "000003@g.us", name: "Synthetic Group", isGroup: true }
    ],
    consumeApproval(intent) {
      const grant = grants.get(intent.approvalId);
      if (!grant || grant.account !== intent.account || grant.jid !== intent.jid || grant.text !== intent.text) return false;
      grants.delete(intent.approvalId);
      return true;
    },
    sendText(intent) {
      calls.push(intent);
      return { key: { id: "synthetic-message-id" } };
    },
    audit(entry) { audits.push(entry); return true; },
    ...options.policy
  };
  const server = await listenBridge(createBridgeServer({ engine, apiKey, messagePolicy: options.disabled ? undefined : policy }), 0);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const post = async (input, headers = {}, raw = false) => {
    const res = await fetch(base + "/api/messages/sendText", {
      method: "POST", headers: { "x-api-key": apiKey, "content-type": "application/json", ...headers },
      body: raw ? input : JSON.stringify(input)
    });
    return { status: res.status, body: await res.json() };
  };
  const grant = (i, changes = {}) => grants.set(approvalId(i), { account, jid, text: "Synthetic text", ...changes });
  return { post, base, grant, engine, calls, audits };
}

test("message endpoint is disabled when trusted policy is absent; health still works", async t => {
  const f = await fixture(t, { disabled: true });
  assert.equal((await f.post(body())).status, 503);
  assert.equal((await fetch(f.base + "/health")).status, 200);
  assert.deepEqual(f.calls, []);
});

test("authentication, origin, size, malformed JSON, and approval checks precede dispatch", async t => {
  const f = await fixture(t);
  assert.equal((await f.post(body(), { "x-api-key": "bad" })).status, 401);
  assert.equal((await f.post(body(), { origin: "https://example.invalid" })).status, 403);
  assert.equal((await f.post(body(), { "content-type": "text/plain" })).status, 415);
  assert.equal((await f.post("{", {}, true)).status, 400);
  assert.equal((await f.post(body(1, { content: "x".repeat(13000) }))).status, 413);
  assert.equal((await f.post(body(1, { content: "x".repeat(2001) }))).status, 400);
  assert.equal((await f.post(body(1, { approvalId: undefined, approved: true }))).status, 403);
  assert.equal((await f.post(body(1, { approved: true }))).status, 403);
  assert.deepEqual(f.calls, []);
});

test("rejects unknown, group, self, cross-account, and modified intents", async t => {
  const f = await fixture(t);
  f.grant(1);
  assert.equal((await f.post(body(1, { to: "000003@g.us" }))).status, 400);
  assert.equal((await f.post(body(1, { to: "000004@c.us" }))).status, 403);
  assert.equal((await f.post(body(1, { to: account }))).status, 403);
  assert.equal((await f.post(body(1, { content: "changed" }))).status, 403);
  f.grant(2, { account: "999999@c.us" });
  assert.equal((await f.post(body(2))).status, 403);
  assert.deepEqual(f.calls, []);
});

test("approved normalized recipient dispatches once and returns compatibility result", async t => {
  const f = await fixture(t);
  f.grant(1);
  const result = await f.post(body(1, { to: jid }));
  assert.deepEqual(result, { status: 200, body: { success: true, data: "synthetic-message-id" } });
  assert.equal((await f.post(body(1))).status, 403);
  assert.deepEqual(f.calls, [{ account, jid, text: "Synthetic text" }]);
  assert.deepEqual(f.audits, [{ event: "send_attempt", chars: 14 }]);
});

test("disconnected, non-confirmed, and missing audit cases do not report success", async t => {
  const f = await fixture(t, { policy: { sendText: () => ({}) } });
  f.grant(1);
  f.engine.state = "close";
  assert.equal((await f.post(body(1))).status, 503);
  f.engine.state = "open";
  assert.equal((await f.post(body(1))).status, 502);
  assert.equal((await f.post(body(1))).status, 403);
  const g = await fixture(t, { policy: { audit: () => false } });
  g.grant(2);
  assert.equal((await g.post(body(2))).status, 503);
  assert.deepEqual(g.calls, []);
});

test("concurrent requests cannot exceed the existing ten-attempt window", async t => {
  const f = await fixture(t);
  for (let i = 0; i < 12; i++) f.grant(i);
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => f.post(body(i))));
  assert.equal(results.filter(r => r.status === 200).length, 10);
  assert.equal(results.filter(r => r.status === 429).length, 2);
  assert.equal(f.calls.length, 10);
});
