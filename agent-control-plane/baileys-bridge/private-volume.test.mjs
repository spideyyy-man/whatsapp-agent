import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { verifyLinuxPrivateDirectory } from "./private-volume.mjs";

test("Linux directory guard refuses relative and missing paths and does not approve Windows/root", async () => {
  assert.equal(await verifyLinuxPrivateDirectory("relative"), false);
  const missing = path.join(tmpdir(), "wa-volume-fixture-missing-" + process.pid);
  assert.equal(await verifyLinuxPrivateDirectory(missing), false);
  if (process.platform !== "linux" || process.geteuid() === 0) assert.equal(await verifyLinuxPrivateDirectory(tmpdir()), false);
});
test("Linux directory guard checks actual ownership, mode, ancestors and symlinks", {
  skip: process.platform !== "linux" || process.geteuid?.() === 0
}, async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "wa-volume-synthetic-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "private");
  await fs.chmod(root, 0o700);
  await fs.mkdir(directory, { mode: 0o700 });
  await fs.chmod(directory, 0o700);
  assert.equal(await verifyLinuxPrivateDirectory(directory), true);
  await fs.chmod(directory, 0o750);
  assert.equal(await verifyLinuxPrivateDirectory(directory), false);
  await fs.chmod(directory, 0o700);
  await fs.chmod(root, 0o770);
  assert.equal(await verifyLinuxPrivateDirectory(directory), false);
  await fs.chmod(root, 0o700);
  const alias = path.join(root, "alias");
  await fs.symlink(directory, alias, "dir");
  assert.equal(await verifyLinuxPrivateDirectory(alias), false);
  assert.equal(await verifyLinuxPrivateDirectory(directory), true);
  assert.deepEqual(await fs.readdir(directory), []);
});
