import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beginVolumeProbe, verifyVolumeProbe } from "./volume-probe.mjs";

const script = fileURLToPath(new URL("./volume-probe.mjs", import.meta.url));
const linux = process.platform === "linux" && process.geteuid?.() !== 0;
test("volume probe denies invalid paths and receipts before storage access", async () => {
  await assert.rejects(beginVolumeProbe("relative"), /probe failed/);
  await assert.rejects(verifyVolumeProbe("relative", "invalid"), /probe failed/);
});
test("synthetic volume receipt and quotas survive separate processes; tampered snapshot and locked fixture fail closed", {
  skip: !linux, timeout: 30_000
}, async t => {
  const parent = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "wa-volume-probe-test-")));
  await fs.chmod(parent, 0o700);
  t.after(() => fs.rm(parent, { recursive: true, force: true }));
  const run = (...args) => JSON.parse(execFileSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 8000 }));
  const init = run("begin", parent);
  assert.equal(init.result, "fixture_written");
  assert.match(init.directoryName, /^wa-synthetic-volume-[a-f0-9]{32}$/);
  assert.deepEqual(run("verify", parent, init.receipt), {
    result: "fixture_verified", directoryName: init.directoryName, quotaPreserved: true,
    singleWriter: true, ciphertextMatchesReceipt: true
  });
  await assert.rejects(verifyVolumeProbe(parent, init.receipt.slice(0, -1)), /probe failed/);
  const alias = path.join(parent, "alias");
  await fs.symlink(parent, alias, "dir");
  await assert.rejects(verifyVolumeProbe(alias, init.receipt), /probe failed/);
  const directory = path.join(parent, init.directoryName);
  const file = path.join(directory, "bridge-session.enc");
  const lock = path.join(directory, "bridge-session.lock");
  await fs.writeFile(lock, "", { mode: 0o600, flag: "wx" });
  const refused = spawnSync(process.execPath, [script, "verify", parent, init.receipt], { encoding: "utf8", timeout: 8000 });
  assert.equal(refused.status, 1);
  assert.equal((await fs.stat(lock)).size, 0);
  await fs.unlink(lock);
  assert.equal(run("verify", parent, init.receipt).result, "fixture_verified");
  const bytes = await fs.readFile(file);
  bytes[20] ^= 1;
  await fs.writeFile(file, bytes);
  await assert.rejects(verifyVolumeProbe(parent, init.receipt), /probe failed/);
  assert.deepEqual(await fs.readFile(file), bytes);
  assert.deepEqual(await fs.readdir(directory), ["bridge-session.enc"]);
  await fs.chmod(parent, 0o750);
  await assert.rejects(beginVolumeProbe(parent), /probe failed/);
  await fs.chmod(parent, 0o700);
});
