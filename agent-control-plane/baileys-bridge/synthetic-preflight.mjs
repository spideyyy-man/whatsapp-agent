import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { tmpdir } from "node:os";
import { beginVolumeProbe, verifyVolumeProbe } from "./baileys-bridge/volume-probe.mjs";

// This program has no server or production start mode, reads no environment
// secrets and accepts no session paths. Refuse attempts to override the mode.
async function main() {
  if (process.argv.length !== 2) throw new Error("Unexpected arguments");
  if (process.platform !== "linux" || process.geteuid?.() === 0) throw new Error("Non-root Linux required");
  const major = Number(process.versions.node.split(".")[0]);
  if (major !== 24) throw new Error("Node 24 compatibility profile required");
  const root = fileURLToPath(new URL(".", import.meta.url));
  const profile = JSON.parse(await fs.readFile(path.join(root, "hosting-preview-profile.json"), "utf8"));
  if (profile.format !== 1 || profile.mode !== "synthetic-preflight" || profile.preflightOnly !== true ||
      ["allowLive", "allowPairing", "allowPublicIngress", "autoStart", "autoRestart", "ownerDeviceKeysOnHost", "realCredentials"].some(k => profile[k] !== false)) throw new Error("Unsafe profile");
  const manifest = JSON.parse(await fs.readFile(path.join(root, "preview-manifest.json"), "utf8"));
  if (manifest.version !== 1 || manifest.mode !== "synthetic-preflight" ||
      !/^[a-f0-9]{40}$/.test(manifest.sourceCommit) || !manifest.files || typeof manifest.files !== "object" ||
      Object.keys(manifest.files).length < 20 || Object.keys(manifest.files).length > 50) throw new Error("Missing manifest");
  for (const [name, hash] of Object.entries(manifest.files)) {
    // Only package source names can be read, never session or arbitrary paths.
    if (!/^(?:baileys-bridge\/[a-z-]+\.mjs|whatsapp-gateway\.mjs|package(?:-lock)?\.json|hosting-preview-profile\.json|synthetic-preflight\.mjs|README\.md)$/.test(name) ||
        !/^[a-f0-9]{64}$/.test(hash)) throw new Error("Unexpected manifest entry");
    const file = path.join(root, name);
    const info = await fs.lstat(file);
    if (!info.isFile() || info.size > 1024 * 1024 || await fs.realpath(file) !== path.resolve(file)) throw Error("Unexpected source");
    if (createHash("sha256").update(await fs.readFile(file)).digest("hex") !== hash) throw new Error("Manifest mismatch");
  }
  // Check the packaged runtime's import graph without starting or invoking
  // any live transport. Only dependency-check performs a synthetic codec test.
  const startup = await import("./baileys-bridge/startup.mjs");
  try {
    startup.validatePreviewConfig({ mode: profile.mode, allowLive: profile.allowLive });
    throw new Error("Unsafe startup configuration");
  } catch (error) {
    if (error.message !== "Explicit preview authorization required") throw error;
  }
  await import("./baileys-bridge/dependency-check.mjs");
  if (process.exitCode) throw new Error("Dependency preflight failed");
  const scratch = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "wa-package-synthetic-")));
  try {
    await fs.chmod(scratch, 0o700);
    const fixture = await beginVolumeProbe(scratch);
    const checked = await verifyVolumeProbe(scratch, fixture.receipt);
    if (!checked.quotaPreserved || !checked.singleWriter || !checked.ciphertextMatchesReceipt) throw Error("Fixture verification failed");
  } finally { await fs.rm(scratch, { recursive: true, force: true }); }
  console.log(JSON.stringify({ result: "SYNTHETIC_PACKAGE_PREFLIGHT_PASSED", sourceCommit: manifest.sourceCommit,
    runtime: process.versions.node, live: false, publicIngress: false,
    syntheticStorage: true, rssBytes: process.memoryUsage().rss }));
}
try { await main(); }
catch {
  console.error("Synthetic package preflight failed; live startup remains disabled.");
  process.exitCode = 1;
}
