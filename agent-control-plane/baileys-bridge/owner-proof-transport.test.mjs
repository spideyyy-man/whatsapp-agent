import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash, generateKeyPairSync, X509Certificate, randomBytes } from "node:crypto";
import { createOwnerProofClient, createOwnerProofServer, listenOwnerProofServer } from "./owner-proof-transport.mjs";
import { createSignedOwnerConfirmation } from "./signed-owner-approval.mjs";
import { createOwnerDeviceSigner } from "./owner-device-signer.mjs";

const owner = "000001@c.us", audience = "synthetic-mtls-install";
const intent = { account: owner, jid: "000002@s.whatsapp.net", recipientName: "Fixture", text: "Synthetic message" };
const challenge = () => {
  const issuedAt = Date.now();
  return { ...intent, version: 1, audience, nonce: randomBytes(32).toString("hex"), issuedAt, expiresAt: issuedAt + 30_000 };
};
const fingerprint = pem => createHash("sha256").update(new X509Certificate(pem).raw).digest("hex");
test("transport configuration denies remote/public endpoints, plaintext, missing pins and missing TLS material", () => {
  const cfg = { tls: { ca: "fixture", cert: "fixture", key: "fixture" }, ownerFingerprint: "a".repeat(64) };
  for (const endpoint of ["http://127.0.0.1:1234/v1/owner-proof", "https://example.invalid:1234/v1/owner-proof",
    "https://127.0.0.1:1234/other", "https://127.0.0.1:1234/v1/owner-proof?secret=fixture"]) {
    assert.throws(() => createOwnerProofClient({ ...cfg, endpoint }), /loopback HTTPS/);
  }
  assert.throws(() => createOwnerProofClient({ ...cfg, ownerFingerprint: "bad", endpoint: "https://127.0.0.1:1234/v1/owner-proof" }), /Pinned/);
  assert.throws(() => createOwnerProofClient({ ...cfg, tls: {}, endpoint: "https://127.0.0.1:1234/v1/owner-proof" }), /Mutual TLS/);
});

test("Linux real mutual TLS handshake with disposable synthetic certificates and signed owner approval", {
  skip: process.platform !== "linux", timeout: 30_000
}, async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), "wa-mtls-synthetic-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const openssl = (...args) => execFileSync("openssl", args, { cwd: dir, stdio: "ignore", timeout: 10_000 });
  // All keys are disposable fixtures generated inside the CI runner; no real
  // credential files, certificate services or external network are accessed.
  openssl("req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", "ca.key", "-out", "ca.pem", "-days", "1", "-subj", "/CN=synthetic-ca",
    "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign");
  for (const [name, serial, use] of [["owner", "10", "serverAuth"], ["bridge", "11", "clientAuth"], ["other", "12", "clientAuth"]]) {
    openssl("req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
      "-keyout", name + ".key", "-out", name + ".csr", "-subj", "/CN=synthetic-" + name);
    await fs.writeFile(path.join(dir, name + ".ext"), "basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=" + use +
      (use === "serverAuth" ? "\nsubjectAltName=IP:127.0.0.1" : "") + "\n");
    openssl("x509", "-req", "-in", name + ".csr", "-CA", "ca.pem", "-CAkey", "ca.key",
      "-set_serial", serial, "-out", name + ".pem", "-days", "1", "-sha256", "-extfile", name + ".ext");
  }
  const ca = await fs.readFile(path.join(dir, "ca.pem"));
  const material = async name => ({ ca, cert: await fs.readFile(path.join(dir, name + ".pem")), key: await fs.readFile(path.join(dir, name + ".key")) });
  const [ownerTls, bridgeTls, otherTls] = await Promise.all(["owner", "bridge", "other"].map(material));
  const keys = generateKeyPairSync("ed25519");
  let prompts = 0, allowed = true, blocked = false, resolvePrompt, onStarted, onAbort, onProof;
  const signer = createOwnerDeviceSigner({ owner, audience, privateKey: keys.privateKey,
    confirmOwner: (actual, { signal }) => {
      prompts++; assert.deepEqual(actual, intent);
      if (blocked) {
        signal.addEventListener("abort", onAbort, { once: true });
        onStarted();
        return new Promise(resolve => { resolvePrompt = resolve; });
      }
      return allowed;
    } });
    const server = createOwnerProofServer({ tls: ownerTls, bridgeFingerprint: fingerprint(bridgeTls.cert),
    signer: async (...args) => { const proof = await signer(...args); if (blocked) onProof(proof); return proof; } });
  await listenOwnerProofServer(server, 0);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  assert.equal(server.address().address, "127.0.0.1");
  const cfg = { endpoint: "https://127.0.0.1:" + server.address().port + "/v1/owner-proof",
    tls: bridgeTls, ownerFingerprint: fingerprint(ownerTls.cert), timeoutMs: 10_000 };
  const requestProof = createOwnerProofClient(cfg);
  const confirm = createSignedOwnerConfirmation({ owner, audience, publicKey: keys.publicKey, requestProof });
  assert.equal(await confirm(intent), true);
  assert.equal(prompts, 1);
  allowed = false;
  assert.equal(await confirm(intent), false);
  assert.equal(prompts, 2);
  for (const patch of [{ ownerFingerprint: "a".repeat(64) }, { tls: otherTls },
    { tls: { ...bridgeTls, ca: otherTls.cert } }]) {
    assert.equal(await createOwnerProofClient({ ...cfg, ...patch })(challenge()), null);
  }
  assert.equal(prompts, 2);
  const duplicate = challenge();
  allowed = true;
  assert.equal((await requestProof(duplicate)).decision, "approve");
  assert.equal((await requestProof(duplicate)).decision, "deny");
  assert.equal(prompts, 3);
  blocked = true;
  const started = new Promise(resolve => { onStarted = resolve; });
  const aborted = new Promise(resolve => { onAbort = resolve; });
  const signed = new Promise(resolve => { onProof = resolve; });
  const controller = new AbortController();
  const pending = requestProof(challenge(), { signal: controller.signal });
  await started;
  controller.abort();
  assert.equal(await pending, null);
  // Wait for the loopback disconnect to reach the signer before releasing
  // the synthetic user prompt; cancelled challenges must never be signed.
  await aborted;
  resolvePrompt(true);
  assert.deepEqual(await signed, { decision: "deny" });
});
