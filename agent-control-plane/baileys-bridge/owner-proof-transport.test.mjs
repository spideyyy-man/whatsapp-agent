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
import { startPrivateTransportDurableJarvisPreview } from "./startup.mjs";
import { provisionRateLedger } from "./rate-ledger.mjs";
import { listenBridge } from "./http.mjs";
import { verifyOwnerDeviceEnrollment, startOwnerDeviceApprovalPreview } from "./owner-device-service.mjs";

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

test("owner-device service requires explicit authorization before validating or listening", async () => {
  for (const config of [{}, { mode: "owner-device-preview", port: 0 },
    { mode: "owner-device-preview", allowListen: true, port: 80 }]) {
    await assert.rejects(startOwnerDeviceApprovalPreview(config), /authorization/);
  }
  assert.throws(() => verifyOwnerDeviceEnrollment({}), /validation failed/);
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

  await t.test("full private TLS composition denies unauthorized requests, cancels on HTTP disconnect and shutdown, preserves quotas", { timeout: 20_000 }, async sub => {
    // Everything below uses a stub engine and disposable credentials. The
    // actual engine constructor and transport are never called.
    let state = "close", sends = 0, prompts = 0, allow = false, promptStarted, promptAborted, signalSeen;
    let block = false;
    const confirmOwner = (actual, { signal }) => {
        prompts++;
        assert.deepEqual(actual, intent);
        if (!block) return allow;
        signalSeen = signal;
        return new Promise(resolve => {
          signal.addEventListener("abort", () => { promptAborted(); resolve(false); }, { once: true });
          promptStarted();
        });
      };
    const enrollment = { tls: ownerTls, bridgeCertificate: bridgeTls.cert, privateKey: keys.privateKey, confirmOwner,
      fingerprints: { ca: fingerprint(ca), ownerTls: fingerprint(ownerTls.cert), bridgeTls: fingerprint(bridgeTls.cert),
        ownerSigning: createHash("sha256").update(keys.publicKey.export({ format: "der", type: "spki" })).digest("hex") } };
    const verified = verifyOwnerDeviceEnrollment(enrollment);
    assert.deepEqual(verified, { caFingerprint: enrollment.fingerprints.ca,
      ownerTlsFingerprint: enrollment.fingerprints.ownerTls, bridgeTlsFingerprint: enrollment.fingerprints.bridgeTls,
      ownerSigningFingerprint: enrollment.fingerprints.ownerSigning });
    const deviceConfig = { mode: "owner-device-preview", allowListen: true, port: 0, owner, audience };
    openssl("x509", "-req", "-in", "bridge.csr", "-CA", "ca.pem", "-CAkey", "ca.key",
      "-set_serial", "45", "-out", "expired.pem", "-days", "0", "-sha256", "-extfile", "bridge.ext");
    const expired = await fs.readFile(path.join(dir, "expired.pem"));
    for (const patch of [
      { fingerprints: { ...enrollment.fingerprints, ca: "a".repeat(64) } },
      { fingerprints: { ...enrollment.fingerprints, ownerSigning: "a".repeat(64) } },
      { tls: { ...ownerTls, key: bridgeTls.key } },
      { bridgeCertificate: otherTls.cert },
      { bridgeCertificate: expired, fingerprints: { ...enrollment.fingerprints, bridgeTls: fingerprint(expired) } },
      { tls: { ...ownerTls, ca: otherTls.cert }, fingerprints: { ...enrollment.fingerprints, ca: fingerprint(otherTls.cert) } },
      { bridgeCertificate: ownerTls.cert, fingerprints: { ...enrollment.fingerprints, bridgeTls: fingerprint(ownerTls.cert) } },
      { tls: { ...bridgeTls }, bridgeCertificate: ownerTls.cert, fingerprints: { ...enrollment.fingerprints, ownerTls: fingerprint(bridgeTls.cert), bridgeTls: fingerprint(ownerTls.cert) } },
      { privateKey: generateKeyPairSync("ed25519").privateKey }
    ]) await assert.rejects(startOwnerDeviceApprovalPreview(deviceConfig, { ...enrollment, ...patch }), /enrollment validation failed/);
    const proofService = await startOwnerDeviceApprovalPreview(deviceConfig, enrollment);
    assert.equal(proofService.address, "127.0.0.1");
    assert.deepEqual(proofService.enrollment, verified);
    sub.after(() => proofService.stop());
    const rates = path.join(dir, "synthetic-rate-dir"), session = path.join(dir, "unused-synthetic-session-dir");
    await fs.mkdir(rates, { mode: 0o700 });
    const rateKey = Buffer.alloc(32, 7), apiKey = "synthetic-bridge-api-key-000000000000", token = "synthetic-jarvis-token-000000000000";
    const verifyPrivateDirectory = async directory => [rates, session].includes(directory);
    await provisionRateLedger({ directory: rates, owner, key: rateKey, verifyPrivateDirectory, authorizeProvision: async () => true });
    const engine = { get state() { return state; }, get user() { return { id: owner }; },
      async start() { state = "open"; }, async stop() { state = "close"; },
      getChats: () => [{ id: "000002@c.us", name: "Fixture" }],
      async sendText(actual) {
        assert.deepEqual(actual, { account: owner, jid: intent.jid, text: intent.text });
        sends++; return { key: { id: "synthetic-only" } };
      },
      subscribeSelfEvents: () => () => {}, decryptSelfMedia: async () => null };
    const options = { rateStorage: { directory: rates, key: rateKey },
      sessionKey: Buffer.alloc(32, 3), verifyPrivateDirectory, logger: { child() {} }, audit: () => true,
      jarvisGatewayToken: token, createEngine: async () => engine, listen: server => listenBridge(server, 0),
      signedOwner: { audience, publicKey: keys.publicKey,
        requestProof: () => { throw new Error("Alternate proof callback must not be used"); } },
      ownerProofTransport: { ...cfg, endpoint: "https://127.0.0.1:" + proofService.port + "/v1/owner-proof" } };
    const config = { mode: "local-preview", allowLive: true, owner, apiKey, sessionDir: session };
    let preview = await startPrivateTransportDurableJarvisPreview(config, options);
    sub.after(() => preview.stop());
    const post = (route, headers, body, signal) => fetch("http://127.0.0.1:" + preview.server.address().port + route, {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body), signal
    });
    const body = { to: "000002@c.us", text: intent.text, source: "jarvis" };
    const gateway = (payload = body, signal, credential = token) => post("/api/gateway/whatsapp/send", { "x-gateway-token": credential }, payload, signal);
    const approve = () => preview.requestApproval({ to: body.to, content: body.text });
    const direct = approvalId => post("/api/messages/sendText", { "x-api-key": apiKey }, { to: body.to, content: body.text, approvalId });
    assert.equal((await gateway(body, undefined, "wrong")).status, 401);
    assert.equal((await gateway({ ...body, to: "000009@c.us" })).status, 403);
    assert.equal(prompts, 0);
    assert.equal((await gateway()).status, 403);
    assert.equal(sends, 0);
    assert.equal(prompts, 1);
    block = true;
    const started = new Promise(resolve => { promptStarted = resolve; });
    const cancelled = new Promise(resolve => { promptAborted = resolve; });
    const client = new AbortController();
    const response = gateway(body, client.signal);
    const abortedResponse = assert.rejects(response, { name: "AbortError" });
    await started;
    client.abort();
    await abortedResponse;
    await cancelled;
    assert.equal(signalSeen.aborted, true);
    assert.equal(sends, 0);
    // Wait for the signed callback to settle (the next test uses a new preview).
    block = false;
    await preview.stop();
    preview = await startPrivateTransportDurableJarvisPreview(config, options);
    allow = true;
    // Abort an owner prompt via the preview lifecycle; no late grant survives.
    block = true;
    const shutdownStarted = new Promise(resolve => { promptStarted = resolve; });
    const shutdownCancelled = new Promise(resolve => { promptAborted = resolve; });
    const pendingApproval = approve();
    await shutdownStarted;
    await preview.stop();
    assert.equal(await pendingApproval, null);
    await shutdownCancelled;
    assert.equal(sends, 0);
    block = false;
    preview = await startPrivateTransportDurableJarvisPreview(config, options);
    for (let i = 0; i < 9; i++) {
      const grant = await approve();
      assert.equal(typeof grant, "string");
      assert.equal((await direct(grant)).status, 200);
      if (i === 0) assert.equal((await direct(grant)).status, 403);
    }
    assert.equal((await gateway()).status, 200);
    assert.equal(sends, 10);
    await preview.stop();
    preview = await startPrivateTransportDurableJarvisPreview(config, options);
    const previousPrompts = prompts;
    assert.equal((await gateway()).status, 429);
    assert.equal(prompts, previousPrompts);
    assert.equal(sends, 10);
    // The injected fake engine never creates or reads a session directory.
    assert.equal(await fs.stat(session).then(() => true, () => false), false);
    // Owner-device service shutdown itself cancels a local prompt and closes
    // the transport. No approval may arrive after the service has stopped.
    block = true;
    const deviceStarted = new Promise(resolve => { promptStarted = resolve; });
    const deviceCancelled = new Promise(resolve => { promptAborted = resolve; });
    const finalApproval = approve();
    await deviceStarted;
    await Promise.all([proofService.stop(), proofService.stop()]);
    await deviceCancelled;
    assert.equal(await finalApproval, null);
    assert.equal(await approve(), null);
    assert.equal(sends, 10);
  });
});
