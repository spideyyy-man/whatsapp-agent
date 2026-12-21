import { promises as fs } from "node:fs";
import path from "node:path";

// Preliminary Linux filesystem check, not a hosting/mount durability claim.
// The host must additionally verify the actual persistent volume, ACL semantics
// and exclusive service ownership. No session files are opened by this check.
export async function verifyLinuxPrivateDirectory(directory) {
  if (process.platform !== "linux" || typeof directory !== "string" || !path.isAbsolute(directory) ||
      path.resolve(directory) !== directory || typeof process.getuid !== "function" ||
      typeof process.geteuid !== "function") return false;
  const uid = process.geteuid();
  if (!uid || uid !== process.getuid()) return false;
  try {
    if (await fs.realpath(directory) !== directory) return false;
    let current = directory;
    let leaf = true;
    for (;;) {
      const info = await fs.lstat(current);
      if (!info.isDirectory() || info.isSymbolicLink()) return false;
      const mode = info.mode & 0o7777;
      if (leaf) {
        if (info.uid !== uid || mode !== 0o700) return false;
      } else {
        // An untrusted ancestor owner can rename the directory. A root-owned
        // sticky directory like /tmp is the only writable-ancestor exception.
        if (info.uid !== 0 && info.uid !== uid) return false;
        if ((mode & 0o022) && !(info.uid === 0 && (mode & 0o1000))) return false;
      }
      const parent = path.dirname(current);
      if (parent === current) return true;
      current = parent;
      leaf = false;
    }
  } catch { return false; }
}
