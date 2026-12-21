import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { generateKeyPairSync, sign } from "node:crypto";
import { openRateLedger, provisionRateLedger } from "./rate-ledger.mjs";
import { openEncryptedSnapshot } from "./encrypted-session.mjs";
import { startDurableJarvisSignedOwnerPreview } from "./startup.mjs";
import { listenBridge } from "./http.mjs";
import { ownerApprovalBytes } from "./signed-owner-approval.mjs";

const owner = "000001@c.us";
async function fixture(t) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "quota-synthetic-")));
  if (process.platform !== "win32") await fs.chmod(directory, 0o700);
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return { directory, owner, key: Buffer.alloc(32, 8), verifyPrivateDirectory: async () => true, authorizeProvision: async () => true };
}

test("quota ledger refuses missing, unauthorized, overwritten and concurrently opened state", async t => {
  const cfg = await fixture(t);
  await assert.rejects(openRateLedger(cfg), /ledger unavailable/);
  await assert.rejects(provisionRateLedger({ ...cfg, authorizeProvision: async () => false }), /ledger unavailable/);
  assert.deepEqual(await fs.readdir(cfg.directory), []);
  await provisionRateLedger(cfg);
  await assert.rejects(provisionRateLedger(cfg), /ledger unavailable/);
  const ledger = await openRateLedger(cfg);
  try {
    await assert.rejects(openRateLedger(cfg), /ledger unavailable/);
    await assert.rejects(ledger.reserve("unknown"), /ledger unavailable/);
  } finally { await ledger.close(); }
});

test("concurrent reservations, restart recovery and rolling windows preserve both quotas", async t => {
  const cfg = await fixture(t);
  await provisionRateLedger(cfg);
  let now = Date.now() + 1000;
  const open = () => openRateLedger({ ...cfg, now: () => now });
  let ledger = await open();
  try {
    const results = await Promise.all(Array.from({ length: 12 }, () => ledger.reserve("send")));
    assert.equal(results.filter(Boolean).length, 10);
    assert.equal(await ledger.check("send"), true);
    assert.equal(await ledger.reserve("prompt"), true);
  } finally { await ledger.close(); }
  ledger = await open();
  try {
    assert.equal(await ledger.reserve("send"), false);
    assert.equal(await ledger.reserve("prompt"), true);
    for (let cycle = 0; cycle < 5; cycle++) {
      now += 10 * 60_000;
      for (let i = 0; i < 10; i++) assert.equal(await ledger.reserve("send"), true);
    }
    now += 10 * 60_000;
    assert.equal(await ledger.reserve("send"), false); // daily cap
  } finally { await ledger.close(); }
  ledger = await open();
  try {
    assert.equal(await ledger.reserve("send"), false);
    now += 24 * 3_600_000;
    assert.equal(await ledger.reserve("send"), true);
  } finally { await ledger.close(); }
});

test("wrong key, rollback clock, tamper and malformed ledger refuse recovery", async t => {
  const cfg = await fixture(t);
  await provisionRateLedger(cfg);
  await assert.rejects(openRateLedger({ ...cfg, key: Buffer.alloc(32, 9) }), /ledger unavailable/);
  await assert.rejects(openRateLedger({ ...cfg, now: () => 1 }), /ledger unavailable/);
  const file = path.join(cfg.directory, "bridge-session.enc");
  const data = await fs.readFile(file);
  data[20] ^= 1;
  await fs.writeFile(file, data);
  await assert.rejects(openRateLedger(cfg), /ledger unavailable/);
  const other = await fixture(t);
  const snapshot = await openEncryptedSnapshot({ ...other, initial: Buffer.from(JSON.stringify({ version: 1, lastClock: Date.now(), send: [1, 0], prompt: [] })) });
  await snapshot.close();
  await assert.rejects(openRateLedger(other), /ledger unavailable/);
});

test("write failures and backward clocks poison the live ledger without fallback", async t => {
  const cfg = await fixture(t);
  await provisionRateLedger(cfg);
  const l = await openRateLedger(cfg);
  try {
    const target = path.join(cfg.directory, "bridge-session.enc");
    await fs.rename(target, target + ".fixture");
    await fs.mkdir(target);
    await assert.rejects(l.reserve("send"), /ledger unavailable/);
    await assert.rejects(l.check("send"), /ledger unavailable/);
  } finally { await l.close(); }
  const other = await fixture(t);
  await provisionRateLedger(other);
  let now = Date.now() + 1000;
  const clock = await openRateLedger({ ...other, now: () => now });
  try {
    assert.equal(await clock.reserve("send"), true);
    now--;
    await assert.rejects(clock.reserve("send"), /ledger unavailable/);
    now += 1000;
    await assert.rejects(clock.reserve("send"), /ledger unavailable/);
  } finally { await clock.close(); }
});

test("durable JARVIS preview shares quotas with direct HTTP and preserves them after restart", async t => {
  const cfg = await fixture(t);
  const keys = generateKeyPairSync("ed25519");
  const apiKey = "synthetic-bridge-key-0000000000000000", token = "synthetic-jarvis-key-0000000000000000";
  const config = { mode: "local-preview", allowLive: true, owner, apiKey, sessionDir: path.resolve("synthetic-not-a-session") };
  let state = "close", starts = 0, sends = 0;
  const engine = { get state() { return state; }, get user() { return { id: owner }; },
    async start() { starts++; state = "open"; }, async stop() { state = "close"; },
    getChats: () => [{ id: "000002@c.us", name: "Fixture" }],
    async sendText() { sends++; return { key: { id: "synthetic-message-id" } }; },
    subscribeSelfEvents: () => () => {}, decryptSelfMedia: async () => null };
  const options = { rateStorage: { directory: cfg.directory, key: cfg.key }, sessionKey: Buffer.alloc(32, 5),
    verifyPrivateDirectory: async () => true, logger: { child() {} }, audit: () => true,
    jarvisGatewayToken: token, createEngine: async () => engine, listen: server => listenBridge(server, 0),
    signedOwner: { audience: "synthetic-install-quota", publicKey: keys.publicKey,
      requestProof: challenge => ({ decision: "approve", signature: sign(null, ownerApprovalBytes(challenge), keys.privateKey).toString("base64url") }) } };
  await assert.rejects(startDurableJarvisSignedOwnerPreview(config, options), /ledger unavailable/);
  assert.equal(starts, 0);
  await provisionRateLedger(cfg);
  await assert.rejects(startDurableJarvisSignedOwnerPreview(config, { ...options, rateStorage: { ...options.rateStorage, key: options.sessionKey } }), /Independent/);
  let preview = await startDurableJarvisSignedOwnerPreview(config, options);
  const intent = { to: "000002@c.us", content: "Synthetic message" };
  const post = (route, headers, payload) => fetch("http://127.0.0.1:" + preview.server.address().port + route,
    { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(payload) });
  const direct = async () => post("/api/messages/sendText", { "x-api-key": apiKey }, { ...intent, approvalId: await preview.requestApproval(intent) });
  const jarvis = () => post("/api/gateway/whatsapp/send", { "x-gateway-token": token }, { to: intent.to, text: intent.content, source: "jarvis" });
  try {
    for (let i = 0; i < 9; i++) assert.equal((await direct()).status, 200);
    assert.equal((await jarvis()).status, 200);
  } finally { await preview.stop(); }
  preview = await startDurableJarvisSignedOwnerPreview(config, options);
  try {
    assert.equal((await direct()).status, 429);
    assert.equal((await jarvis()).status, 429);
    assert.equal(sends, 10);
  } finally { await preview.stop(); }
});
