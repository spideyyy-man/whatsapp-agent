import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createConnection } from "./connection.mjs";
import { generateKeyPairSync, sign } from "node:crypto";
import { createTerminalOwnerConfirmation } from "./terminal-approval.mjs";
import { validatePreviewConfig, startLocalPreview, startSignedOwnerPreview } from "./startup.mjs";
import { verifyBaileysExports } from "./dependency.mjs";
import { listenBridge } from "./http.mjs";
import { ownerApprovalBytes } from "./signed-owner-approval.mjs";

const cfg = { mode: "local-preview", allowLive: true, owner: "000001@c.us", apiKey: "fixture-only-key-000000000000000000", sessionDir: path.resolve("synthetic-not-a-session") };
const intent = { account: cfg.owner, jid: "000002@s.whatsapp.net", recipientName: "Fixture\u001b[2J", text: "Test\n\u202e" };

test("dependency contract requires the pinned API shape without importing a live socket", () => {
  const fixture = { default() {}, downloadMediaMessage() {}, BufferJSON: { replacer() {}, reviver() {} }, proto: { Message: { AppStateSyncKeyData: { fromObject() {} } } }, DisconnectReason: { loggedOut: 401 } };
  assert.doesNotThrow(() => verifyBaileysExports(fixture));
  assert.throws(() => verifyBaileysExports({ ...fixture, downloadMediaMessage: undefined }), /API mismatch/);
});

test("owner confirmation denies noninteractive consoles, exact challenge only, escapes untrusted content", async () => {
  let writes = "", closed = 0, answer = "APPROVE 1234abcd", opened = 0;
  const output = { isTTY: true, write: s => { writes += s; } };
  const openInterface = () => { opened++; return { question: async () => answer, close: () => { closed++; } }; };
  const unavailable = createTerminalOwnerConfirmation({ input: { isTTY: false }, output, openInterface });
  assert.equal(await unavailable(intent), false);
  assert.equal(opened, 0);
  const confirm = createTerminalOwnerConfirmation({ input: { isTTY: true }, output, openInterface, challenge: () => "1234abcd" });
  assert.equal(await confirm(intent), true);
  assert.ok(writes.includes("\\u001b"));
  assert.ok(writes.includes("\\u202e"));
  assert.ok(!writes.includes("\u001b"));
  answer = "yes";
  assert.equal(await confirm(intent), false);
  assert.equal(closed, 2);
});

test("preview requires explicit opt-in, dedicated port, API key, and canonical owner", () => {
  assert.equal(validatePreviewConfig(cfg).port, 8081);
  for (const patch of [{ allowLive: false }, { mode: "production" }, { port: 8080 }, { owner: "unknown" }, { apiKey: "weak" }, { sessionDir: "relative" }]) {
    assert.throws(() => validatePreviewConfig({ ...cfg, ...patch }));
  }
});

function fakeEngine(account = cfg.owner) {
  let state = "close", starts = 0, stops = 0;
  return { get state() { return state; }, get user() { return { id: account }; }, get starts() { return starts; }, get stops() { return stops; },
    async start() { starts++; state = "open"; }, async stop() { stops++; state = "close"; },
    getChats: () => [{ id: "000002@c.us", name: "Fixture" }], sendText: async () => ({ key: { id: "test-message-id" } }),
    subscribeSelfEvents: () => () => {}, decryptSelfMedia: async () => null };
}
const options = engine => ({ verifyPrivateDirectory: async () => true, sessionKey: Buffer.alloc(32, 3), logger: { child() {} }, audit: () => true, confirmOwner: () => true, createEngine: async () => engine, listen: server => listenBridge(server, 0) });

test("startup validates storage and listener before fake connection opens", async () => {
  const engine = fakeEngine();
  await assert.rejects(startLocalPreview(cfg, { ...options(engine), sessionKey: undefined }), /safety providers/);
  await assert.rejects(startLocalPreview(cfg, { ...options(engine), verifyPrivateDirectory: async () => false }), /storage/);
  assert.equal(engine.starts, 0);
  await assert.rejects(startLocalPreview(cfg, { ...options(engine), listen: async () => { throw new Error("port conflict"); } }), /startup failed/);
  assert.equal(engine.starts, 0);
  assert.equal(engine.stops, 1);
});

test("preview runtime is loopback, approval-gated, owner-bound and shuts down idempotently", async t => {
  const engine = fakeEngine();
  const preview = await startLocalPreview(cfg, options(engine));
  t.after(() => preview.stop());
  const address = preview.server.address();
  assert.equal(address.address, "127.0.0.1");
  assert.equal(typeof await preview.requestApproval({ to: "000002@c.us", content: "fixture" }), "string");
  await Promise.all([preview.stop(), preview.stop()]);
  assert.equal(engine.stops, 1);
  assert.equal(await preview.requestApproval({ to: "000002@c.us", content: "fixture" }), null);
});

test("wrong linked identity is never exposed and cannot receive owner approvals", async t => {
  const engine = fakeEngine("000009@c.us");
  const preview = await startLocalPreview(cfg, options(engine));
  t.after(() => preview.stop());
  const address = preview.server.address();
  const res = await fetch("http://127.0.0.1:" + address.port + "/api/session/getMe", { headers: { "x-api-key": cfg.apiKey } });
  assert.equal(res.status, 503);
  assert.equal(await preview.requestApproval({ to: "000002@c.us", content: "fixture" }), null);
});

test("signed preview refuses fallback and keeps the HTTP endpoint approval-gated", async t => {
  const engine = fakeEngine();
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const body = { to: "000002@c.us", content: "Fixture exact message" };
  assert.throws(() => startSignedOwnerPreview(cfg, options(engine)), /configuration/);
  assert.equal(engine.starts, 0);
  let allow = false, attempts = 0;
  const preview = await startSignedOwnerPreview(cfg, { ...options(engine), confirmOwner: () => true,
    signedOwner: { audience: "synthetic-install-001", publicKey,
      requestProof: challenge => allow ? { decision: "approve",
        signature: sign(null, ownerApprovalBytes(challenge), privateKey).toString("base64url") } : null },
    audit: () => { attempts++; return true; }
  });
  t.after(() => preview.stop());
  const url = "http://127.0.0.1:" + preview.server.address().port;
  const send = data => fetch(url + "/api/messages/sendText", { method: "POST",
    headers: { "x-api-key": cfg.apiKey, "content-type": "application/json" }, body: JSON.stringify(data) });
  assert.equal(await preview.requestApproval(body), null);
  assert.equal((await send({ ...body, approvalId: "f".repeat(48) })).status, 403);
  assert.equal(attempts, 0);
  allow = true;
  const approvalId = await preview.requestApproval(body);
  assert.equal(typeof approvalId, "string");
  assert.equal((await send({ ...body, content: "Changed", approvalId })).status, 403);
  assert.equal((await send({ ...body, approvalId })).status, 200);
  assert.equal((await send({ ...body, approvalId })).status, 403);
  assert.equal(attempts, 1);
  assert.equal(await preview.requestApproval({ to: "000009@c.us", content: body.content }), null);
});

test("terminal owner prompt receives external cancellation, closes and denies late approval", async () => {
  let opened = 0, closed = 0, finish, passedSignal;
  const confirm = createTerminalOwnerConfirmation({
    input: { isTTY: true }, output: { isTTY: true, write() {} }, challenge: () => "1234abcd",
    openInterface: () => {
      opened++;
      return { question: (_prompt, { signal }) => { passedSignal = signal; return new Promise(resolve => { finish = resolve; }); },
        close: () => { closed++; } };
    }
  });
  assert.equal(await confirm(intent, { signal: AbortSignal.abort() }), false);
  assert.equal(opened, 0);
  const cancel = new AbortController();
  const pending = confirm(intent, { signal: cancel.signal });
  assert.equal(passedSignal.aborted, false);
  cancel.abort();
  assert.equal(passedSignal.aborted, true);
  finish("APPROVE 1234abcd");
  assert.equal(await pending, false);
  assert.equal(closed, 1);
});

test("guarded startup revokes approval after transient reconnect to the same owner", async t => {
  let timer;
  const sockets = [], attempts = [];
  const engine = createConnection({
    connect: async () => {
      const s = { ev: new EventEmitter(), user: { id: cfg.owner }, end() {},
        sendMessage: (...args) => { attempts.push(args); return { key: { id: "fixture-confirmation" } }; } };
      sockets.push(s); return s;
    },
    saveCredentials: async () => {}, isLoggedOut: () => false, enableReadCompatibility: true,
    schedule: fn => { timer = fn; return 1; }, cancel: () => { timer = undefined; }
  });
  const preview = await startLocalPreview(cfg, options(engine));
  t.after(() => preview.stop());
  const open = socket => {
    socket.ev.emit("connection.update", { connection: "open" });
    socket.ev.emit("chats.upsert", [{ id: "000002@s.whatsapp.net", name: "Fixture" }]);
  };
  open(sockets[0]);
  const body = { to: "000002@c.us", content: "fixture" };
  const approvalId = await preview.requestApproval(body);
  assert.equal(typeof approvalId, "string");
  sockets[0].ev.emit("connection.update", { connection: "close" });
  timer();
  await new Promise(resolve => setImmediate(resolve));
  open(sockets[1]);
  const response = await fetch("http://127.0.0.1:" + preview.server.address().port + "/api/messages/sendText", {
    method: "POST", headers: { "x-api-key": cfg.apiKey, "content-type": "application/json" },
    body: JSON.stringify({ ...body, approvalId })
  });
  assert.equal(response.status, 403);
  assert.deepEqual(attempts, []);
});
