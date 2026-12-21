import { checkInstalledBaileys, EXPECTED_BAILEYS } from "./dependency.mjs";
import { openEncryptedSnapshot } from "./encrypted-session.mjs";
import { openBaileysAuthState } from "./encrypted-auth.mjs";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";

let directory, snapshot, auth;
try {
  const { BufferJSON, proto } = await checkInstalledBaileys();
  directory = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "baileys-codec-fixture-")));
  if (process.platform !== "win32") await fs.chmod(directory, 0o700);
  // Fake identifiers and bytes, no valid authentication record, no socket.
  const config = { directory, owner: "000001@c.us", key: Buffer.alloc(32, 4), BufferJSON, proto };
  const initial = Buffer.from(JSON.stringify({ version: 1, creds: { registered: true, me: { id: config.owner } }, keys: [] }, BufferJSON.replacer));
  snapshot = await openEncryptedSnapshot({ ...config, initial });
  await snapshot.close();
  snapshot = undefined;
  auth = await openBaileysAuthState(config);
  await auth.state.keys.set({ session: { "fixture": Buffer.from([1, 2, 3]) }, "app-state-sync-key": { "fixture": { keyData: Buffer.from([4, 5]) } } });
  await auth.close();
  auth = await openBaileysAuthState(config);
  assert.deepEqual(Buffer.from((await auth.state.keys.get("session", ["fixture"])).fixture), Buffer.from([1,2,3]));
  assert.deepEqual(Buffer.from((await auth.state.keys.get("app-state-sync-key", ["fixture"])).fixture.keyData), Buffer.from([4,5]));
  console.log("Pinned Baileys " + EXPECTED_BAILEYS + " import and synthetic encrypted auth codec verified; no socket created.");
} catch {
  console.error("Pinned Baileys dependency or synthetic auth codec check failed; live preview remains disabled.");
  process.exitCode = 1;
} finally {
  await auth?.close().catch(() => {});
  await snapshot?.close().catch(() => {});
  if (directory) await fs.rm(directory, { recursive: true, force: true });
}
