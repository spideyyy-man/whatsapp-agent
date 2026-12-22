import { createHash, createPrivateKey, createPublicKey, KeyObject, X509Certificate } from "node:crypto";
import { createSecureContext } from "node:tls";
import { createOwnerDeviceSigner } from "./owner-device-signer.mjs";
import { createOwnerProofServer, listenOwnerProofServer } from "./owner-proof-transport.mjs";

const fail = () => new Error("Owner-device enrollment validation failed");
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const spki = key => sha(key.export({ format: "der", type: "spki" }));
const SERVER = "1.3.6.1.5.5.7.3.1", CLIENT = "1.3.6.1.5.5.7.3.2";
const pinMatches = (pin, hash) => typeof pin === "string" && /^[0-9a-f]{64}$/.test(pin) && pin === hash;
function copyPem(value) {
  if (typeof value === "string" && value.length > 0 && value.length <= 65536) return value;
  if (Buffer.isBuffer(value) && value.length > 0 && value.length <= 65536) return Buffer.from(value);
  throw fail();
}
function certificate(value) {
  const pem = copyPem(value).toString().trim();
  if (!/^-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----$/.test(pem)) throw fail();
  return new X509Certificate(pem);
}
function validAt(cert, at) {
  return +cert.validFromDate <= at && at < +cert.validToDate;
}
function role(cert, expected, forbidden) {
  return !cert.ca && cert.keyUsage?.includes(expected) && !cert.keyUsage.includes(forbidden);
}

// Offline, no filesystem, environment, network, credential generation or
// identity enrollment. The fingerprints are public values already compared
// through a trusted independent operator-controlled enrollment channel.
// Deliberately accept one private, self-signed CA issuing two separate leaves.
function validate({ tls, bridgeCertificate, privateKey, fingerprints } = {}) {
  try {
    const ca = certificate(tls?.ca), ownerCert = certificate(tls?.cert), bridgeCert = certificate(bridgeCertificate);
    const caHash = sha(ca.raw), ownerHash = sha(ownerCert.raw), bridgeHash = sha(bridgeCert.raw);
    if (!pinMatches(fingerprints?.ca, caHash) || !pinMatches(fingerprints?.ownerTls, ownerHash) ||
        !pinMatches(fingerprints?.bridgeTls, bridgeHash) || new Set([caHash, ownerHash, bridgeHash]).size !== 3) throw fail();
    const now = Date.now();
    if (![ca, ownerCert, bridgeCert].every(cert => validAt(cert, now)) ||
        !ca.ca || !ca.checkIssued(ca) || !ca.verify(ca.publicKey) ||
        ![ownerCert, bridgeCert].every(cert => cert.checkIssued(ca) && cert.verify(ca.publicKey))) throw fail();
    if (!role(ownerCert, SERVER, CLIENT) || ownerCert.checkIP("127.0.0.1") !== "127.0.0.1" ||
        !role(bridgeCert, CLIENT, SERVER)) throw fail();
    const key = copyPem(tls?.key);
    if (!ownerCert.checkPrivateKey(createPrivateKey(key))) throw fail();
    if (!(privateKey instanceof KeyObject) || privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") throw fail();
    const signingHash = spki(createPublicKey(privateKey));
    if (!pinMatches(fingerprints?.ownerSigning, signingHash) ||
        new Set([spki(ca.publicKey), spki(ownerCert.publicKey), spki(bridgeCert.publicKey), signingHash]).size !== 4) throw fail();
    const material = { ca: ca.toString(), cert: ownerCert.toString(), key, minVersion: "TLSv1.3" };
    // Build a local secure context to catch unusable key/certificate material
    // before creating any listener. OpenSSL still checks both peers at runtime.
    createSecureContext(material);
    return { material, bridgeHash, report: Object.freeze({ caFingerprint: caHash, ownerTlsFingerprint: ownerHash,
      bridgeTlsFingerprint: bridgeHash, ownerSigningFingerprint: signingHash }) };
  } catch { throw fail(); }
}

// Expose only public digests for an operator review; never return secrets.
export function verifyOwnerDeviceEnrollment(providers) {
  return validate(providers).report;
}

// Explicit owner-device-only composition; no default entrypoint, public bind,
// auto pairing, automatic credential loading, tunnel, or live WhatsApp import.
export async function startOwnerDeviceApprovalPreview(config, providers = {}) {
  if (config?.mode !== "owner-device-preview" || config?.allowListen !== true ||
      !Number.isInteger(config.port) || (config.port !== 0 && config.port < 1024) || config.port > 65535) {
    throw new Error("Explicit owner-device preview authorization and dedicated port required");
  }
  const { material, bridgeHash, report } = validate(providers);
  const signer = createOwnerDeviceSigner({ owner: config.owner, audience: config.audience,
    privateKey: providers.privateKey, confirmOwner: providers.confirmOwner });
  const lifecycle = new AbortController();
  const sockets = new Set();
  const server = createOwnerProofServer({ tls: material, bridgeFingerprint: bridgeHash,
    signer: (input, { signal }) => signer(input, { signal: AbortSignal.any([signal, lifecycle.signal]) }) });
  server.on("connection", socket => {
    if (lifecycle.signal.aborted) { socket.destroy(); return; }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  let closing;
  const stop = () => closing ??= (async () => {
    lifecycle.abort();
    if (!server.listening) return;
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
      for (const socket of sockets) socket.destroy();
    });
  })();
  try {
    await listenOwnerProofServer(server, config.port);
    return Object.freeze({ address: "127.0.0.1", port: server.address().port, enrollment: report, stop });
  } catch {
    await stop().catch(() => {});
    throw new Error("Owner-device preview listener unavailable");
  }
}
