// Import-only check. Never create a socket, read sessions, or make an auth request.
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const EXPECTED_BAILEYS = "7.2.4";
export function verifyBaileysExports(mod) {
  for (const name of ["default", "downloadMediaMessage"]) {
    if (typeof mod?.[name] !== "function") throw new Error("Baileys API mismatch: " + name);
  }
  if (typeof mod?.BufferJSON?.replacer !== "function" || typeof mod?.BufferJSON?.reviver !== "function" ||
      typeof mod?.proto?.Message?.AppStateSyncKeyData?.fromObject !== "function") throw new Error("Baileys auth codec API mismatch");
  if (!Number.isFinite(mod?.DisconnectReason?.loggedOut)) throw new Error("Baileys disconnect API unavailable");
}
export async function checkInstalledBaileys() {
  let directory = dirname(fileURLToPath(import.meta.resolve("@whiskeysockets/baileys")));
  let version = null;
  for (let n = 0; n < 8; n++) {
    try {
      const pkg = JSON.parse(await readFile(join(directory, "package.json"), "utf8"));
      if (pkg.name === "@whiskeysockets/baileys" || pkg.name === "baileys") { version = pkg.version; break; }
    } catch { /* walk to containing package */ }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  if (version !== EXPECTED_BAILEYS) throw new Error("Pinned Baileys dependency unavailable or mismatched");
  const mod = await import("@whiskeysockets/baileys");
  verifyBaileysExports(mod);
  return mod;
}
