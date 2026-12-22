import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createConnection } from "./connection.mjs";
import { createLocalMessagePolicy } from "./local-message-policy.mjs";

const account = "000001@c.us", jid = "000002@s.whatsapp.net";
const body = { to: "000002@c.us", content: "fixture" };
function fixture(confirmOwner = () => true) {
  let time = 1000;
  const calls = [];
  const socket = { ev: new EventEmitter(), user: { id: "000001:1@s.whatsapp.net" }, end() {},
    sendMessage: (id, payload) => { calls.push({ id, payload }); return { key: { id: "fixture-confirmation" } }; } };
  const engine = createConnection({ connect: async () => socket, saveCredentials: async () => {}, isLoggedOut: () => false });
  const local = createLocalMessagePolicy({ engine, getChats: () => [{ id: body.to, name: "Fixture" }],
    confirmOwner, audit: () => true, now: () => time });
  return { engine, socket, local, calls, advance: n => { time += n; } };
}
async function open(f) { await f.engine.start(); f.socket.ev.emit("connection.update", { connection: "open" }); }
const intent = approvalId => ({ account, jid, text: body.content, approvalId });

test("local owner approval is explicit, bound to exact intent and single use", async () => {
  let shown;
  const f = fixture(arg => { shown = arg; return true; }); await open(f);
  const id = await f.local.requestApproval(body);
  assert.equal(typeof id, "string");
  assert.equal(shown.text, body.content);
  assert.equal(f.local.messagePolicy.consumeApproval({ ...intent(id), text: "different" }), false);
  assert.equal(f.local.messagePolicy.consumeApproval({ ...intent(id), account: "000003@c.us" }), false);
  assert.equal(f.local.messagePolicy.consumeApproval(intent(id)), true);
  assert.equal(f.local.messagePolicy.consumeApproval(intent(id)), false);
  await assert.rejects(f.local.messagePolicy.sendText(intent(id)));
  await f.local.messagePolicy.sendText(intent(id), id);
  await assert.rejects(f.local.messagePolicy.sendText(intent(id), id));
  assert.deepEqual(f.calls, [{ id: jid, payload: { text: "fixture" } }]);
  await f.engine.stop();
  await assert.rejects(f.engine.sendText(intent(id)));
});

test("denial, unknown recipient, expiry and revoke fail closed", async () => {
  const denied = fixture(() => false); await open(denied);
  assert.equal(await denied.local.requestApproval(body), null);
  await denied.engine.stop();
  const f = fixture(); await open(f);
  assert.equal(await f.local.requestApproval({ ...body, to: "000003@c.us" }), null);
  const id = await f.local.requestApproval(body);
  f.advance(60_000);
  assert.equal(f.local.messagePolicy.consumeApproval(intent(id)), false);
  const id2 = await f.local.requestApproval(body);
  f.local.revokeAll();
  assert.equal(f.local.messagePolicy.consumeApproval(intent(id2)), false);
  await f.engine.stop();
});

test("account change or revoke during owner prompt cannot issue grant", async () => {
  let resolve;
  const f = fixture(() => new Promise(r => { resolve = r; })); await open(f);
  const pending = f.local.requestApproval(body);
  await new Promise(r => setImmediate(r));
  f.local.revokeAll();
  resolve(true);
  assert.equal(await pending, null);
  await f.engine.stop();
});

test("revoke and requester disconnect propagate to the owner prompt; no cancelled grant is issued", async () => {
  let observed, finish, calls = 0;
  const f = fixture((_intent, { signal }) => {
    calls++; observed = signal;
    return new Promise(resolve => { finish = resolve; });
  });
  await open(f);
  try {
    assert.equal(await f.local.requestApproval(body, { signal: AbortSignal.abort() }), null);
    assert.equal(calls, 0);
    const pending = f.local.requestApproval(body);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(observed.aborted, false);
    f.local.revokeAll();
    assert.equal(observed.aborted, true);
    assert.equal(await f.local.requestApproval(body), null);
    finish(true);
    assert.equal(await pending, null);
    const client = new AbortController();
    const second = f.local.requestApproval(body, { signal: client.signal });
    await new Promise(resolve => setImmediate(resolve));
    client.abort();
    assert.equal(observed.aborted, true);
    finish(true);
    assert.equal(await second, null);
    assert.equal(calls, 2);
    assert.deepEqual(f.calls, []);
  } finally { await f.engine.stop(); }
});

test("connection loss revokes issued and reserved grants and aborts pending owner consent", async () => {
  let timer, finish, observed, defer = false;
  const sockets = [], calls = [];
  const engine = createConnection({
    connect: async () => {
      const s = { ev: new EventEmitter(), user: { id: "000001:1@s.whatsapp.net" }, end() {},
        sendMessage: (...args) => { calls.push(args); return { key: { id: "fixture-confirmation" } }; } };
      sockets.push(s); return s;
    },
    saveCredentials: async () => {}, isLoggedOut: () => false,
    schedule: fn => { timer = fn; return 1; }, cancel: () => { timer = undefined; }
  });
  const local = createLocalMessagePolicy({ engine, getChats: () => [{ id: body.to, name: "Fixture" }],
    confirmOwner: (_intent, { signal }) => {
      if (!defer) return true;
      observed = signal;
      return new Promise(resolve => { finish = resolve; });
    }, audit: () => true });
  await engine.start();
  sockets[0].ev.emit("connection.update", { connection: "open" });
  try {
    const issued = await local.requestApproval(body);
    const reserved = await local.requestApproval(body);
    assert.equal(local.messagePolicy.consumeApproval(intent(reserved)), true);
    defer = true;
    const pending = local.requestApproval(body);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(observed.aborted, false);
    sockets[0].ev.emit("connection.update", { connection: "close" });
    assert.equal(observed.aborted, true);
    timer();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(sockets.length, 2);
    sockets[1].ev.emit("connection.update", { connection: "open" });
    // A late positive response from the previous connection cannot issue a grant.
    finish(true);
    assert.equal(await pending, null);
    assert.equal(local.messagePolicy.consumeApproval(intent(issued)), false);
    await assert.rejects(local.messagePolicy.sendText(intent(reserved), reserved));
    assert.deepEqual(calls, []);
    // A fresh approval in the new connection still works with the fake socket.
    defer = false;
    const fresh = await local.requestApproval(body);
    assert.equal(typeof fresh, "string");
    assert.equal(local.messagePolicy.consumeApproval(intent(fresh)), true);
    await local.messagePolicy.sendText(intent(fresh), fresh);
    assert.equal(calls.length, 1);
  } finally { await engine.stop(); }
});
