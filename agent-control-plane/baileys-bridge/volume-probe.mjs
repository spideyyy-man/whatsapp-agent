import { createHash, randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { verifyLinuxPrivateDirectory } from "./private-volume.mjs";
import { openRateLedger, provisionRateLedger } from "./rate-ledger.mjs";

const PREFIX = "wa-synthetic-volume-";
const OWNER = "000001@c.us";
const STATE = "bridge-session.enc";
// Public fixture-only key. Never derive a real credential this way.
const fixtureKey = id => createHash("sha256").update("wa-synthetic-volume-v1:" + id).digest();
const fail = () => new Error("Synthetic volume probe failed");
const requireTrue = value => { if (value !== true) throw fail(); };
async function directoryFor(parent, id) {
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id) || !await verifyLinuxPrivateDirectory(parent)) throw fail();
  const directory = path.join(parent, PREFIX + id);
  if (path.dirname(directory) !== parent) throw fail();
  return directory;
}
function checkedSnapshot(info) {
  return info.isFile() && info.nlink === 1 && info.uid === process.geteuid() &&
    (info.mode & 0o7777) === 0o600 && info.size >= 32 && info.size <= 4096;
}
async function digest(directory) {
  if (!await verifyLinuxPrivateDirectory(directory)) throw fail();
  const file = path.join(directory, STATE);
  const before = await fs.lstat(file);
  if (!checkedSnapshot(before)) throw fail();
  const h = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await h.stat();
    if (!checkedSnapshot(info) || info.ino !== before.ino || info.dev !== before.dev || info.size !== before.size) throw fail();
    const bytes = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await h.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw fail();
      offset += bytesRead;
    }
    if ((await h.stat()).size !== bytes.length) throw fail();
    return createHash("sha256").update(bytes).digest("hex");
  } finally { await h.close(); }
}
function parseReceipt(receipt) {
  const match = typeof receipt === "string" && /^v1\.([a-f0-9]{32})\.([1-9][0-9]{0,15})\.([a-f0-9]{64})$/.exec(receipt);
  if (!match || !Number.isSafeInteger(Number(match[2]))) throw fail();
  return { id: match[1], clock: Number(match[2]), digest: match[3] };
}
async function assertExclusive(cfg) {
  let other;
  try { other = await openRateLedger(cfg); } catch { return; }
  await other.close();
  throw fail();
}

// Explicit invocation in an already private non-root Linux scratch parent.
// Never provisions in an existing directory or reads real session files.
export async function beginVolumeProbe(parent) {
  const id = randomBytes(16).toString("hex");
  const directory = await directoryFor(parent, id);
  await fs.mkdir(directory, { mode: 0o700 });
  if (!await verifyLinuxPrivateDirectory(directory)) throw fail();
  const h = await fs.open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await h.sync(); } finally { await h.close(); }
  const key = fixtureKey(id);
  try {
    const cfg = { owner: OWNER, directory, key };
    requireTrue(await provisionRateLedger({ ...cfg, verifyPrivateDirectory: verifyLinuxPrivateDirectory,
      authorizeProvision: async intent => intent.operation === "initialize_rate_ledger" && intent.directory === directory && intent.owner === OWNER }));
    const clock = Date.now();
    const fixed = { ...cfg, now: () => clock };
    const ledger = await openRateLedger(fixed);
    try {
      await assertExclusive(fixed);
      for (let i = 0; i < 10; i++) requireTrue(await ledger.reserve("send"));
      requireTrue(await ledger.check("send"));
      if (await ledger.reserve("send") !== false || await ledger.check("prompt") !== false) throw fail();
      for (let i = 0; i < 10; i++) requireTrue(await ledger.reserve("prompt"));
      requireTrue(await ledger.check("prompt"));
    } finally { await ledger.close(); }
    const hash = await digest(directory);
    return Object.freeze({ result: "fixture_written", directoryName: PREFIX + id, receipt: "v1." + id + "." + clock + "." + hash });
  } finally { key.fill(0); }
}

// Retain the receipt away from the tested volume. Invoke in a new process
// after an independently authorized restart/reattach for a real host check.
// Fixed synthetic time makes the proof independent of rolling quota expiry.
export async function verifyVolumeProbe(parent, receipt) {
  const expected = parseReceipt(receipt);
  const directory = await directoryFor(parent, expected.id);
  if (await digest(directory) !== expected.digest) throw fail();
  const key = fixtureKey(expected.id);
  try {
    const cfg = { owner: OWNER, directory, key, now: () => expected.clock };
    const ledger = await openRateLedger(cfg);
    try {
      await assertExclusive(cfg);
      for (const kind of ["send", "prompt"]) {
        requireTrue(await ledger.check(kind));
        if (await ledger.reserve(kind) !== false) throw fail();
      }
    } finally { await ledger.close(); }
    if (await digest(directory) !== expected.digest) throw fail();
    return Object.freeze({ result: "fixture_verified", directoryName: PREFIX + expected.id,
      quotaPreserved: true, singleWriter: true, ciphertextMatchesReceipt: true });
  } finally { key.fill(0); }
}

// No environment lookup, secrets, networking, or live bridge imports.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const [mode, parent, receipt, ...extra] = process.argv.slice(2);
    if (extra.length || (mode === "begin" && receipt !== undefined) || (mode === "verify" && !receipt)) throw fail();
    const result = mode === "begin" ? await beginVolumeProbe(parent) :
      mode === "verify" ? await verifyVolumeProbe(parent, receipt) : null;
    if (!result) throw fail();
    console.log(JSON.stringify(result));
  } catch {
    console.error("Synthetic volume probe failed; no automatic reset or cleanup.");
    process.exitCode = 1;
  }
}
