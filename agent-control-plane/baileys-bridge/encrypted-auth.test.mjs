import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { openEncryptedSnapshot } from "./encrypted-session.mjs";
import { openBaileysAuthState } from "./encrypted-auth.mjs";

const BufferJSON = {
  replacer: (_key, value) => value,
  reviver: (_key, value) => value?.type === "Buffer" && Array.isArray(value.data) ? Buffer.from(value.data) : value
};
const proto = { Message: { AppStateSyncKeyData: { fromObject: value => ({ ...value, restored: true }) } } };
async function fixture(t, patch = {}) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "auth-synthetic-")));
  if (process.platform !== "win32") await fs.chmod(directory, 0o700);
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const cfg = { directory, owner: "000001@c.us", key: Buffer.alloc(32, 9), BufferJSON, proto };
  const initial = Buffer.from(JSON.stringify({ version: 1, creds: { registered: true, me: { id: cfg.owner }, counter: 0 }, keys: [], ...patch }));
  const snapshot = await openEncryptedSnapshot({ ...cfg, initial });
  await snapshot.close();
  return cfg;
}
test("auth adapter round-trips credentials, binary keys, deletions and app-state restoration", async t => {
  const cfg = await fixture(t);
  const a = await openBaileysAuthState(cfg);
  try {
    a.state.creds.counter++;
    await Promise.all([a.state.keys.set({ session: { a: Buffer.from([1,2,3]), b: Buffer.from([4]) } }),
      a.state.keys.set({ "app-state-sync-key": { c: { keyData: Buffer.from([5]) } } }), a.saveCreds()]);
    await a.state.keys.set({ session: { b: null } });
    const read = await a.state.keys.get("session", ["a", "b"]);
    assert.deepEqual(read.a, Buffer.from([1,2,3]));
    assert.equal(read.b, undefined);
    read.a.fill(0);
    assert.deepEqual((await a.state.keys.get("session", ["a"])).a, Buffer.from([1,2,3]));
  } finally { await a.close(); }
  const b = await openBaileysAuthState(cfg);
  try {
    assert.equal(b.state.creds.counter, 1);
    assert.deepEqual((await b.state.keys.get("session", ["a"])).a, Buffer.from([1,2,3]));
    const restored = (await b.state.keys.get("app-state-sync-key", ["c"])).c;
    assert.deepEqual(restored.keyData, Buffer.from([5]));
    assert.equal(restored.restored, true);
  } finally { await b.close(); }
});
test("unregistered or wrong-account pre-existing snapshots are refused", async t => {
  const wrong = await fixture(t, { creds: { registered: true, me: { id: "000002@c.us" } } });
  await assert.rejects(openBaileysAuthState(wrong), /state unavailable/);
  const unregistered = await fixture(t, { creds: { registered: false, me: { id: "000001@c.us" } } });
  await assert.rejects(openBaileysAuthState(unregistered), /state unavailable/);
});
test("owner change or invalid write poisons the adapter and notifies once", async t => {
  const cfg = await fixture(t);
  let fatal = 0;
  const a = await openBaileysAuthState({ ...cfg, onFatal: () => fatal++ });
  try {
    a.state.creds.me.id = "000002@c.us";
    await assert.rejects(a.saveCreds(), /state unavailable/);
    assert.equal(a.healthy, false);
    await assert.rejects(a.state.keys.get("session", ["a"]), /state unavailable/);
    await assert.rejects(a.saveCreds(), /state unavailable/);
    assert.equal(fatal, 1);
  } finally { await a.close(); }
  const b = await openBaileysAuthState(cfg);
  try { assert.equal(b.state.creds.me.id, cfg.owner); } finally { await b.close(); }
});
test("persistence write error poisons auth adapter and stops pending writes", async t => {
  const cfg = await fixture(t);
  let fatal = 0;
  const a = await openBaileysAuthState({ ...cfg, onFatal: () => fatal++ });
  try {
    const file = path.join(cfg.directory, "bridge-session.enc");
    await fs.rename(file, file + ".fixture");
    await fs.mkdir(file);
    await assert.rejects(a.state.keys.set({ session: { a: Buffer.from([1]) } }), /state unavailable/);
    assert.equal(a.healthy, false);
    assert.equal(fatal, 1);
    await assert.rejects(a.state.keys.set({ session: { b: Buffer.from([2]) } }), /state unavailable/);
  } finally { await a.close(); }
});
