import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";

const MAGIC = Buffer.from("WAB1");
const MAX_BYTES = 8 * 1024 * 1024;
const overhead = MAGIC.length + 12 + 16;
const stateName = "bridge-session.enc";
const lockName = "bridge-session.lock";
const fail = () => new Error("Encrypted session storage unavailable");

function seal(key, aad, bytes) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  return Buffer.concat([MAGIC, iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}
function unseal(key, aad, bytes) {
  if (bytes.length <= overhead || bytes.length > MAX_BYTES + overhead || !bytes.subarray(0, 4).equals(MAGIC)) throw fail();
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(4, 16));
  decipher.setAAD(aad);
  decipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([decipher.update(bytes.subarray(16, -16)), decipher.final()]);
}
function checkedBytes(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_BYTES) throw fail();
  return Buffer.from(bytes);
}
async function syncDirectory(directory) {
  // Windows cannot open a directory for fsync. Deployment durability is
  // conditional on the actual volume; never claim power-loss safety there.
  if (process.platform === "win32") return;
  const handle = await fs.open(directory, constants.O_RDONLY);
  try { await handle.sync(); } finally { await handle.close(); }
}
async function readBounded(file) {
  const info = await fs.lstat(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > MAX_BYTES + overhead ||
      (process.platform !== "win32" && (info.mode & 0o077))) throw fail();
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await handle.stat();
    if (!actual.isFile() || actual.nlink !== 1 || actual.size !== info.size) throw fail();
    const bytes = Buffer.alloc(actual.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw fail();
      offset += bytesRead;
    }
    if ((await handle.stat()).size !== bytes.length) throw fail();
    return bytes;
  } finally { await handle.close(); }
}

// The caller must first verify exclusive ownership/ACLs and private persistent
// storage. No automatic pairing, migration, stale-lock removal, or key lookup.
// "initial" is explicit provisioning, never used by the live bridge opener.
export async function openEncryptedSnapshot({ directory, owner, key, initial }) {
  if (typeof directory !== "string" || !path.isAbsolute(directory) ||
      typeof owner !== "string" || !/^\d{5,20}@(c\.us|lid)$/.test(owner) ||
      !Buffer.isBuffer(key) || key.length !== 32) throw fail();
  const secret = Buffer.from(key);
  const aad = Buffer.from("whatsapp-agent/session/v1:" + owner);
  const file = path.join(directory, stateName), lockFile = path.join(directory, lockName);
  let lock, current, poisoned = false, closing = false, closePromise;
  let queue = Promise.resolve();
  async function commit(bytes) {
    const temp = path.join(directory, ".bridge-session-" + randomBytes(16).toString("hex") + ".tmp");
    let handle, created = false;
    try {
      handle = await fs.open(temp, "wx", 0o600);
      created = true;
      await handle.writeFile(seal(secret, aad, bytes));
      await handle.sync();
      await handle.close();
      handle = undefined;
      await fs.rename(temp, file);
      await syncDirectory(directory);
    } finally {
      await handle?.close().catch(() => {});
      if (created) await fs.unlink(temp).catch(() => {});
    }
  }
  async function release() {
    secret.fill(0);
    current?.fill(0);
    if (lock) {
      try { await lock.close(); } finally { await fs.unlink(lockFile); }
    }
  }
  try {
    const dir = await fs.lstat(directory);
    if (!dir.isDirectory() || path.resolve(await fs.realpath(directory)) !== path.resolve(directory) ||
        (process.platform !== "win32" && ((dir.mode & 0o077) || dir.uid !== process.getuid()))) throw fail();
    lock = await fs.open(lockFile, "wx", 0o600);
    if (initial !== undefined) {
      // Never replace a prior snapshot, including damaged or symlinked files.
      const exists = await fs.lstat(file).then(() => true, error => {
        if (error.code === "ENOENT") return false;
        throw error;
      });
      if (exists) throw fail();
      current = checkedBytes(initial);
      await commit(current);
    } else {
      current = unseal(secret, aad, await readBounded(file));
    }
  } catch {
    await release().catch(() => {});
    throw fail();
  }
  return Object.freeze({
    get healthy() { return !poisoned && !closing; },
    async read() {
      if (closing || poisoned) throw fail();
      await queue;
      if (poisoned) throw fail();
      return Buffer.from(current);
    },
    replace(bytes) {
      if (closing || poisoned) return Promise.reject(fail());
      let next;
      try { next = checkedBytes(bytes); } catch { return Promise.reject(fail()); }
      const result = queue.then(async () => {
        try {
          if (poisoned) throw fail();
          await commit(next);
          current.fill(0);
          current = next;
        } catch {
          next.fill(0);
          poisoned = true;
          throw fail();
        }
      });
      queue = result.catch(() => {});
      return result;
    },
    close() {
      if (!closePromise) {
        closing = true;
        closePromise = queue.then(release);
      }
      return closePromise;
    }
  });
}
