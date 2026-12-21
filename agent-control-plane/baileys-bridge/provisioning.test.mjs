import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { openBaileysAuthState, provisionBaileysAuthState } from "./encrypted-auth.mjs";

const BufferJSON = {
  replacer: (_key, value) => value,
  reviver: (_key, value) => value?.type === "Buffer" && Array.isArray(value.data) ? Buffer.from(value.data) : value
};
const proto = { Message: { AppStateSyncKeyData: { fromObject: value => value } } };
async function fixture(t) {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "provision-synthetic-")));
  if (process.platform !== "win32") await fs.chmod(directory, 0o700);
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const owner = "000001@c.us";
  return { directory, owner, key: Buffer.alloc(32, 6), BufferJSON, proto,
    state: { version: 1, creds: { registered: true, me: { id: owner }, label: "synthetic-only" }, keys: [["session", "fixture", Buffer.from([3, 4, 5])]] },
    authorizeProvision: async () => true, verifyPrivateDirectory: async () => true };
}
test("offline provisioning explicitly authorizes owner and destination, then restores binary synthetic state", async t => {
  const cfg = await fixture(t);
  await assert.rejects(openBaileysAuthState(cfg), /storage unavailable/);
  let checked = 0;
  assert.equal(await provisionBaileysAuthState({ ...cfg,
    verifyPrivateDirectory: async directory => { assert.equal(directory, cfg.directory); checked++; return true; },
    authorizeProvision: async request => {
      assert.deepEqual(request, { operation: "initialize_encrypted_session", owner: cfg.owner, directory: cfg.directory });
      // Serialized state must not change after the authorization prompt starts.
      cfg.state.creds.label = "mutated";
      cfg.state.keys[0][2].fill(0);
      return true;
    }
  }), true);
  assert.equal(checked, 2);
  const auth = await openBaileysAuthState(cfg);
  try {
    assert.equal(auth.state.creds.label, "synthetic-only");
    assert.deepEqual((await auth.state.keys.get("session", ["fixture"])).fixture, Buffer.from([3,4,5]));
  } finally { await auth.close(); }
  const files = await fs.readdir(cfg.directory);
  assert.deepEqual(files, ["bridge-session.enc"]);
  const encrypted = await fs.readFile(path.join(cfg.directory, files[0]));
  assert.equal(encrypted.includes("synthetic-only"), false);
});
test("denied, unverified or malformed provisioning writes nothing", async t => {
  const cfg = await fixture(t);
  let called = 0;
  for (const patch of [
    { authorizeProvision: async () => false },
    { authorizeProvision: async () => ({ approved: true }) },
    { verifyPrivateDirectory: async () => ++called === 1 },
    { state: { ...cfg.state, creds: { registered: false, me: { id: cfg.owner } } } },
    { state: { ...cfg.state, creds: { registered: true, me: { id: "000009@c.us" } } } },
    { state: { ...cfg.state, keys: [...cfg.state.keys, ...cfg.state.keys] } }
  ]) {
    await assert.rejects(provisionBaileysAuthState({ ...cfg, ...patch }), /state unavailable/);
    assert.deepEqual(await fs.readdir(cfg.directory), []);
  }
});
test("provisioning never overwrites an existing encrypted or corrupt session", async t => {
  const cfg = await fixture(t);
  await provisionBaileysAuthState(cfg);
  const file = path.join(cfg.directory, "bridge-session.enc");
  const original = await fs.readFile(file);
  await assert.rejects(provisionBaileysAuthState(cfg), /state unavailable/);
  assert.deepEqual(await fs.readFile(file), original);
  const corrupt = Buffer.from("synthetic corrupt snapshot");
  await fs.writeFile(file, corrupt);
  await assert.rejects(provisionBaileysAuthState(cfg), /state unavailable/);
  assert.deepEqual(await fs.readFile(file), corrupt);
});
test("concurrent provisioning never replaces the first committed snapshot", async t => {
  const cfg = await fixture(t);
  const results = await Promise.allSettled([provisionBaileysAuthState(cfg), provisionBaileysAuthState(cfg)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.filter(result => result.status === "rejected").length, 1);
  const auth = await openBaileysAuthState(cfg);
  await auth.close();
});
