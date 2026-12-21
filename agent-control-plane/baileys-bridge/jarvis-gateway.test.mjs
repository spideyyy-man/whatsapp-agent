import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { generateKeyPairSync, sign } from "node:crypto";
import { startJarvisSignedOwnerPreview, startSignedOwnerPreview } from "./startup.mjs";
import { ownerApprovalBytes } from "./signed-owner-approval.mjs";
import { listenBridge } from "./http.mjs";

const config = { mode: "local-preview", allowLive: true, owner: "000001@c.us",
  apiKey: "synthetic-bridge-key-000000000000000000", sessionDir: path.resolve("synthetic-not-a-session") };
const token = "synthetic-jarvis-token-000000000000000000";
const body = { to: "000002@c.us", text: "Synthetic message", source: "jarvis" };
const keys = generateKeyPairSync("ed25519");
const signProof = challenge => ({ decision: "approve",
  signature: sign(null, ownerApprovalBytes(challenge), keys.privateKey).toString("base64url") });

async function fixture(t, { approve = () => true, audit = () => true, start = startJarvisSignedOwnerPreview } = {}) {
  const sends = [], challenges = [];
  let state = "close", rows = [{ id: "000002@c.us", name: "Fixture Alex" },
    { id: "000001@c.us", name: "Fixture Alex self" }, { id: "000003@g.us", name: "Fixture Alex group" },
    { id: "000004@c.us", name: "000004" }];
  const engine = {
    get state() { return state; }, get user() { return { id: config.owner }; },
    async start() { state = "open"; }, async stop() { state = "close"; },
    getChats: () => rows, async sendText(intent) { sends.push(intent); return { key: { id: "synthetic-message-id" } }; },
    subscribeSelfEvents: () => () => {}, decryptSelfMedia: async () => null
  };
  const preview = await start(config, { jarvisGatewayToken: token, sessionKey: Buffer.alloc(32, 5),
    verifyPrivateDirectory: async () => true, logger: { child() {} }, audit,
    createEngine: async () => engine, listen: server => listenBridge(server, 0),
    signedOwner: { audience: "synthetic-jarvis-fixture", publicKey: keys.publicKey,
      requestProof: async challenge => { challenges.push(challenge); return await approve(challenge) ? signProof(challenge) : null; }
    } });
  t.after(() => preview.stop());
  const base = "http://127.0.0.1:" + preview.server.address().port;
  const req = (route, { payload, headers = { "x-gateway-token": token } } = {}) =>
    fetch(base + route, { method: payload === undefined ? "GET" : "POST",
      headers: { ...headers, "Content-Type": "application/json" }, body: payload === undefined ? undefined : JSON.stringify(payload) });
  return { sends, challenges, preview, req, setRows: value => { rows = value; } };
}
const route = "/api/gateway/whatsapp/send";
const contacts = "/api/gateway/whatsapp/contacts?q=Alex";
test("JARVIS compatibility is opt-in, isolated from the API key and read surfaces", async t => {
  const off = await fixture(t, { start: startSignedOwnerPreview });
  assert.equal((await off.req(contacts)).status, 404);
  assert.throws(() => startJarvisSignedOwnerPreview(config, { jarvisGatewayToken: config.apiKey }), /Independent/);
  const f = await fixture(t);
  assert.equal((await f.req(contacts, { headers: { "x-api-key": config.apiKey } })).status, 401);
  assert.equal((await f.req(contacts, { headers: { "x-gateway-token": token, origin: "https://example.invalid" } })).status, 403);
  assert.equal((await f.req("/api/chats/getAll")).status, 401);
  assert.equal((await f.req("/api/events?topics=message.any")).status, 401);
  assert.equal((await f.req("/api/gateway/whatsapp/approval")).status, 404);
  assert.deepEqual(await (await f.req(contacts)).json(), { matches: [{ id: body.to, name: "Fixture Alex" }] });
  assert.equal(f.challenges.length, 0);
});
test("legacy JARVIS payload requires signed consent; no approval grant or private data in response", async t => {
  let allow = false, attempts = 0;
  const f = await fixture(t, { approve: () => allow, audit: entry => { attempts++; assert.deepEqual(entry, { event: "send_attempt", chars: body.text.length }); return true; } });
  for (const patch of [{ to: "000001@c.us" }, { to: "000009@c.us" }, { to: "000003@g.us" }, { to: "000004@c.us" }, { text: "x".repeat(2001) }, { approvalId: "f".repeat(48) }, { source: "other" }]) {
    assert.ok((await f.req(route, { payload: { ...body, ...patch } })).status >= 400);
  }
  assert.equal(f.challenges.length, 0);
  assert.equal((await f.req(route, { payload: body })).status, 403);
  assert.equal(f.sends.length, 0);
  allow = true;
  const res = await f.req(route, { payload: body });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, to: "Fixture Alex" });
  assert.equal(f.challenges[1].text, body.text);
  assert.equal(f.challenges[1].jid, "000002@s.whatsapp.net");
  assert.equal(f.sends.length, 1);
  assert.equal(attempts, 1);
});
test("recipient is checked again after owner approval; audit failure cannot send", async t => {
  let f;
  f = await fixture(t, { approve: () => { f.setRows([]); return true; } });
  assert.equal((await f.req(route, { payload: body })).status, 403);
  assert.equal(f.sends.length, 0);
  const blocked = await fixture(t, { audit: () => false });
  assert.equal((await blocked.req(route, { payload: body })).status, 503);
  assert.equal(blocked.sends.length, 0);
});
test("direct API and JARVIS gateway share the existing send reservation quota", async t => {
  const f = await fixture(t);
  const apiHeaders = { "x-api-key": config.apiKey };
  const direct = async () => {
    const intent = { to: body.to, content: body.text };
    const approvalId = await f.preview.requestApproval(intent);
    return f.req("/api/messages/sendText", { headers: apiHeaders, payload: { ...intent, approvalId } });
  };
  for (let i = 0; i < 9; i++) assert.equal((await direct()).status, 200);
  assert.equal((await f.req(route, { payload: body })).status, 200);
  assert.equal((await direct()).status, 429);
  assert.equal((await f.req(route, { payload: body })).status, 429);
  assert.equal(f.sends.length, 10);
});
