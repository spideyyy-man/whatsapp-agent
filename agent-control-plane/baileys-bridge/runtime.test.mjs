import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable, PassThrough } from "node:stream";
import { createReadModel } from "./read-model.mjs";
import { createConnection } from "./connection.mjs";
import { createBridgeRuntime } from "./runtime.mjs";
import { listenBridge } from "./http.mjs";

const account = "000001@c.us", other = "000002@c.us", key = "test-only-read-compat-key-000000000000";
const event = (id, remoteJid, message, fromMe = true) => ({ key: { id, remoteJid, fromMe }, message });
const self = "000001@s.whatsapp.net";
const audio = { audioMessage: { fileLength: 5, seconds: 2, mimetype: "audio/ogg; codecs=opus", ptt: true, mediaKey: "fixture-private" } };

async function setup(t, opts = {}) {
  const sends = [], downloads = [];
  const socket = { ev: new EventEmitter(), user: { id: "000001:1@s.whatsapp.net" }, end() {},
    sendMessage: (jid, body) => { sends.push({ jid, body }); return { key: { id: "fixture-message-id" } }; } };
  const engine = createConnection({ connect: async () => socket, saveCredentials: async () => {}, isLoggedOut: () => false,
    enableReadCompatibility: true, downloadMedia: raw => { downloads.push(raw.key.id); return Readable.from([opts.large ? Buffer.alloc(524289) : Buffer.from("audio")]); } });
  const runtime = createBridgeRuntime({ engine, apiKey: key, confirmOwner: () => true, audit: () => true, enableReadCompatibility: opts.disabled !== true });
  await engine.start();
  socket.ev.emit("connection.update", { connection: "open" });
  await listenBridge(runtime.server, 0);
  t.after(async () => { await engine.stop(); runtime.server.closeAllConnections(); await new Promise(r => runtime.server.close(r)); });
  const base = "http://127.0.0.1:" + runtime.server.address().port;
  const headers = { "x-api-key": key };
  const request = (path, options = {}) => fetch(base + path, { ...options, headers: { ...headers, ...options.headers } });
  const post = (path, input) => request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
  const emit = (messages, type = "notify") => socket.ev.emit("messages.upsert", { messages, type });
  const chats = rows => socket.ev.emit("chats.upsert", rows);
  return { engine, runtime, socket, request, post, emit, chats, sends, downloads };
}

test("chat metadata lists named existing individual chats only and is authenticated", async t => {
  const f = await setup(t);
  f.chats([
    { id: "000002@s.whatsapp.net", name: "Fixture", messages: [{ body: "private" }] },
    { id: self, name: "Owner" }, { id: "000005@g.us", name: "Group" },
    { id: "000004@s.whatsapp.net" }, { id: "000003@lid", name: "Unverified alias" }
  ]);
  assert.equal((await f.request("/api/chats/getAll", { headers: { "x-api-key": "wrong" } })).status, 401);
  assert.equal((await f.request("/api/chats/getAll", { headers: { origin: "https://example.invalid" } })).status, 403);
  assert.deepEqual(await (await f.request("/api/chats/getAll")).json(), { data: [{ id: other, name: "Fixture" }] });
  f.socket.ev.emit("chats.delete", ["000002@s.whatsapp.net"]);
  assert.deepEqual(await (await f.request("/api/chats/getAll")).json(), { data: [] });
});

test("SSE forwards only fresh owner self-chat events, no history, duplicates or third-party content", async t => {
  const f = await setup(t);
  assert.equal((await f.request("/api/events?topics=all", { headers: { accept: "text/event-stream" } })).status, 400);
  const response = await f.request("/api/events?topics=message.any", { headers: { accept: "text/event-stream" }, signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const reader = response.body.getReader(), decoder = new TextDecoder();
  assert.match(decoder.decode((await reader.read()).value), /connected/);
  f.emit([event("history", self, { conversation: "history" })], "append");
  f.emit([event("third-party", "000002@s.whatsapp.net", { conversation: "private" }),
    event("incoming", self, { conversation: "private" }, false),
    event("self-message", self, { conversation: "fixture" })]);
  const chunk = decoder.decode((await reader.read()).value);
  const parsed = JSON.parse(chunk.split("\n").find(line => line.startsWith("data: ")).slice(6));
  assert.equal(parsed.payload.message.id, "self-message");
  assert.equal(parsed.payload.message.body, "fixture");
  f.emit([event("self-message", self, { conversation: "duplicate" })]);
  await f.engine.stop();
  assert.equal((await reader.read()).done, true);
});

test("media endpoint accepts only one fresh cached self-audio ID and never caller URLs", async t => {
  const f = await setup(t);
  f.emit([event("outside", "000002@s.whatsapp.net", audio), event("own-audio", self, audio)]);
  assert.equal((await f.post("/api/media/decrypt", { message: { id: "outside" } })).status, 404);
  const result = await f.post("/api/media/decrypt", { message: { id: "own-audio", url: "https://example.invalid" } });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { data: "data:audio/ogg;base64,YXVkaW8=" });
  assert.equal((await f.post("/api/media/decrypt", { message: { id: "own-audio" } })).status, 404);
  assert.deepEqual(f.downloads, ["own-audio"]);
});

test("media rejects over-limit streams and view-once messages; read routes opt-in only", async t => {
  const f = await setup(t, { large: true });
  f.emit([event("too-large", self, audio), event("view-once", self, { audioMessage: { ...audio.audioMessage, viewOnce: true } })]);
  assert.equal((await f.post("/api/media/decrypt", { message: { id: "too-large" } })).status, 404);
  assert.equal((await f.post("/api/media/decrypt", { message: { id: "view-once" } })).status, 404);
  const disabled = await setup(t, { disabled: true });
  assert.equal((await disabled.request("/api/chats/getAll")).status, 503);
  assert.deepEqual(f.downloads, ["too-large"]);
});

test("composed runtime routes owner-approved text through fake socket only once", async t => {
  const f = await setup(t);
  f.chats([{ id: "000002@s.whatsapp.net", name: "Fixture" }]);
  const body = { to: other, content: "fixture" };
  const approvalId = await f.runtime.requestApproval(body);
  assert.equal(typeof approvalId, "string");
  assert.equal((await f.post("/api/messages/sendText", body)).status, 403);
  assert.equal((await f.post("/api/messages/sendText", { ...body, approvalId })).status, 200);
  assert.equal((await f.post("/api/messages/sendText", { ...body, approvalId })).status, 403);
  assert.deepEqual(f.sends, [{ jid: "000002@s.whatsapp.net", body: { text: "fixture" } }]);
});

test("media setup deadline returns promptly and rejects overlap until the late provider settles", async () => {
  const model = createReadModel({ mediaDeadlineMs: 25 });
  model.reset(account);
  model.ingest(account, { type: "notify", messages: [event("pending", self, audio), event("next", self, audio)] });
  let release, invoked = 0;
  const waiting = model.decrypt(account, "pending", () => new Promise(resolve => { release = resolve; }));
  assert.equal(await waiting, null);
  const fresh = () => { invoked++; return Readable.from([Buffer.from("audio")]); };
  assert.equal(await model.decrypt(account, "next", fresh), null);
  assert.equal(invoked, 0);
  const late = new PassThrough();
  release(late);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(late.destroyed, true);
  assert.equal(await model.decrypt(account, "pending", fresh), null);
  assert.equal(await model.decrypt(account, "next", fresh), "data:audio/ogg;base64,YXVkaW8=");
  assert.equal(invoked, 1);
});

test("media stream deadline and session reset cancel active reads without leaking late content", async () => {
  const model = createReadModel({ mediaDeadlineMs: 50 });
  model.reset(account);
  model.ingest(account, { type: "notify", messages: [event("stall-stream", self, audio)] });
  const stalled = new PassThrough();
  assert.equal(await model.decrypt(account, "stall-stream", () => stalled), null);
  assert.equal(stalled.destroyed, true);
  await new Promise(resolve => setImmediate(resolve));
  model.ingest(account, { type: "notify", messages: [event("reset-stream", self, audio)] });
  const stream = new PassThrough();
  const active = model.decrypt(account, "reset-stream", () => stream);
  await new Promise(resolve => setImmediate(resolve));
  model.reset(account);
  assert.equal(await active, null);
  assert.equal(stream.destroyed, true);
  await new Promise(resolve => setImmediate(resolve));
  model.ingest(account, { type: "notify", messages: [event("after-reset", self, audio)] });
  assert.equal(await model.decrypt(account, "after-reset", () => Readable.from([Buffer.from("audio")])), "data:audio/ogg;base64,YXVkaW8=");
});
