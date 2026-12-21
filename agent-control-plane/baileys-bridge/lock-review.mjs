// Temporary CI-only export of the generated public dependency manifest.
// Never print environment variables, npm configuration, or private registry URLs.
import { readFile } from "node:fs/promises";
try {
  const lock = JSON.parse(await readFile(new URL("./package-lock.json", import.meta.url), "utf8"));
  if (lock.lockfileVersion !== 3 || lock.packages?.[""]?.dependencies?.["@whiskeysockets/baileys"] !== "7.2.4") throw new Error();
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (!name) continue;
    const url = new URL(entry.resolved);
    if (url.origin !== "https://registry.npmjs.org" || url.username || url.password ||
        url.search || url.hash || !entry.integrity?.startsWith("sha512-") || entry.link) throw new Error();
  }
  console.log("LOCKFILE_REVIEW_START");
  console.log(JSON.stringify(lock, null, 2));
  console.log("LOCKFILE_REVIEW_END");
} catch {
  // A non-public/nonstandard resolution needs manual inspection; no data printed.
  console.error("Dependency lock export withheld; resolution requires review.");
  process.exitCode = 1;
}
