import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openEncryptedSnapshot } from "./encrypted-session.mjs";

async function fixture(t) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "bridge-synthetic-")));
  if (process.platform !== "win32") await fs.chmod(directory, 0o700);
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return { directory, owner: "000001@c.us", key: Buffer.alloc(32, 7) };
}
const initial = Buffer.from("synthetic snapshot only; no auth material");

test("encrypted session snapshot is durable, opaque and serializes replacements", async t => {
  const cfg = await fixture(t);
  const store = await openEncryptedSnapshot({ ...cfg, initial });
  try {
    assert.deepEqual(await store.read(), initial);
    const raw = await fs.readFile(path.join(cfg.directory, "bridge-session.enc"));
    assert.equal(raw.includes(initial), false);
    const mutable = Buffer.from("mutable fixture");
    const first = store.replace(mutable);
    mutable.fill(0);
    const second = store.replace(Buffer.from("last fixture"));
    await Promise.all([first, second]);
    assert.equal((await store.read()).toString(), "last fixture");
  } finally { await store.close(); }
  const reopened = await openEncryptedSnapshot(cfg);
  try { assert.equal((await reopened.read()).toString(), "last fixture"); }
  finally { await reopened.close(); }
});

test("exclusive lease prevents a second writer; no automatic initialization or overwrite", async t => {
  const cfg = await fixture(t);
  await assert.rejects(openEncryptedSnapshot(cfg), /storage unavailable/);
  const store = await openEncryptedSnapshot({ ...cfg, initial });
  try {
    await assert.rejects(openEncryptedSnapshot(cfg), /storage unavailable/);
    await assert.rejects(openEncryptedSnapshot({ ...cfg, initial }), /storage unavailable/);
  } finally { await store.close(); }
  await assert.rejects(openEncryptedSnapshot({ ...cfg, initial }), /storage unavailable/);
  const reopened = await openEncryptedSnapshot(cfg);
  try { assert.deepEqual(await reopened.read(), initial); }
  finally { await reopened.close(); }
});

test("wrong key, wrong owner, tampering and oversized payloads fail closed", async t => {
  const cfg = await fixture(t);
  const store = await openEncryptedSnapshot({ ...cfg, initial });
  try { await assert.rejects(store.replace(Buffer.alloc(8 * 1024 * 1024 + 1)), /storage unavailable/); }
  finally { await store.close(); }
  await assert.rejects(openEncryptedSnapshot({ ...cfg, key: Buffer.alloc(32, 8) }), /storage unavailable/);
  await assert.rejects(openEncryptedSnapshot({ ...cfg, owner: "000002@c.us" }), /storage unavailable/);
  const file = path.join(cfg.directory, "bridge-session.enc");
  const bytes = await fs.readFile(file);
  bytes[20] ^= 1;
  await fs.writeFile(file, bytes);
  await assert.rejects(openEncryptedSnapshot(cfg), /storage unavailable/);
  assert.deepEqual(await fs.readFile(file), bytes);
});

test("write failure poisons the store and rejects subsequent reads and writes", async t => {
  const cfg = await fixture(t);
  const store = await openEncryptedSnapshot({ ...cfg, initial });
  const target = path.join(cfg.directory, "bridge-session.enc");
  try {
    // Synthetic obstruction forces rename failure after the temporary write.
    await fs.rename(target, target + ".fixture");
    await fs.mkdir(target);
    await assert.rejects(store.replace(Buffer.from("new fixture")), /storage unavailable/);
    assert.equal(store.healthy, false);
    await assert.rejects(store.read(), /storage unavailable/);
    await assert.rejects(store.replace(initial), /storage unavailable/);
    assert.ok(!(await fs.readdir(cfg.directory)).some(name => name.endsWith(".tmp")));
  } finally { await store.close(); }
});

test("closing drains already accepted writes and rejects new writes", async t => {
  const cfg = await fixture(t);
  const store = await openEncryptedSnapshot({ ...cfg, initial });
  const write = store.replace(Buffer.from("queued fixture"));
  const close = store.close();
  assert.equal(store.healthy, false);
  await assert.rejects(store.replace(initial), /storage unavailable/);
  await Promise.all([write, close, store.close()]);
  const reopened = await openEncryptedSnapshot(cfg);
  try { assert.equal((await reopened.read()).toString(), "queued fixture"); }
  finally { await reopened.close(); }
});
