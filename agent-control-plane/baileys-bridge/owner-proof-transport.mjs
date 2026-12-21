import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, request } from "node:https";
import { checkServerIdentity } from "node:tls";
import { ownerApprovalBytes } from "./signed-owner-approval.mjs";

const ROUTE = "/v1/owner-proof";
const MAX_REQUEST = 12_000, MAX_RESPONSE = 1024;
const fingerprint = cert => cert?.raw?.length ? createHash("sha256").update(cert.raw).digest() : null;
const pin = value => {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value)) throw new Error("Pinned TLS certificate required");
  return Buffer.from(value, "hex");
};
const matches = (cert, expected) => {
  const actual = fingerprint(cert);
  return actual !== null && timingSafeEqual(actual, expected);
};
function tlsOptions({ ca, cert, key } = {}) {
  if (!ca || !cert || !key) throw new Error("Mutual TLS credentials required");
  return { ca, cert, key, minVersion: "TLSv1.3", rejectUnauthorized: true };
}
function exactChallenge(input) {
  const challenge = Object.freeze({ version: input?.version, audience: input?.audience, nonce: input?.nonce,
    issuedAt: input?.issuedAt, expiresAt: input?.expiresAt, account: input?.account, jid: input?.jid,
    recipientName: input?.recipientName, text: input?.text });
  ownerApprovalBytes(challenge);
  return challenge;
}
function cleanProof(proof) {
  if (proof?.decision === "deny") return { decision: "deny" };
  if (proof?.decision !== "approve" || typeof proof.signature !== "string" ||
      !/^[A-Za-z0-9_-]{86}$/.test(proof.signature)) return null;
  const bytes = Buffer.from(proof.signature, "base64url");
  return bytes.length === 64 && bytes.toString("base64url") === proof.signature ?
    { decision: "approve", signature: proof.signature } : null;
}

// Owner-device side only. No listener until explicit loopback binding below.
// CA validation and enrolled leaf pin are BOTH required before signing prompts.
export function createOwnerProofServer({ tls, bridgeFingerprint, signer } = {}) {
  const expected = pin(bridgeFingerprint);
  if (typeof signer !== "function") throw new Error("Trusted owner signer required");
  let busy = false;
  const server = createServer({ ...tlsOptions(tls), requestCert: true, handshakeTimeout: 5000 }, async (req, res) => {
    const reply = (status, body) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", connection: "close" });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.socket.authorized !== true || req.socket.isSessionReused() ||
          !matches(req.socket.getPeerCertificate(), expected)) return reply(403, { error: "unauthorized_peer" });
      if (req.headers.origin) return reply(403, { error: "origin_not_allowed" });
      if (req.method !== "POST" || req.url !== ROUTE) return reply(404, { error: "not_found" });
      if (req.headers["content-type"] !== "application/json") return reply(415, { error: "json_required" });
      if (busy) return reply(429, { error: "proof_busy" });
      const chunks = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > MAX_REQUEST) return reply(413, { error: "payload_too_large" });
        chunks.push(chunk);
      }
      if (!req.complete || res.destroyed) return;
      let challenge;
      try { challenge = exactChallenge(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { return reply(400, { error: "invalid_challenge" }); }
      if (busy) return reply(429, { error: "proof_busy" });
      const remaining = challenge.expiresAt - Date.now();
      if (remaining <= 0 || remaining > 65_000) return reply(400, { error: "expired_challenge" });
      const controller = new AbortController();
      const abort = () => controller.abort();
      res.once("close", abort);
      let timer;
      busy = true;
      const pending = Promise.resolve().then(() => signer(challenge, { signal: controller.signal })).catch(() => null);
      const deadline = new Promise(resolve => {
        timer = setTimeout(() => { abort(); resolve(null); }, remaining);
      });
      try {
        const proof = cleanProof(await Promise.race([pending, deadline]));
        if (controller.signal.aborted || Date.now() >= challenge.expiresAt) return reply(408, { error: "approval_expired" });
        return reply(200, proof ?? { decision: "deny" });
      } finally {
        clearTimeout(timer);
        abort();
        // A signer ignoring cancellation cannot accumulate pending prompts.
        void pending.then(() => { busy = false; });
      }
    } catch { reply(400, { error: "proof_unavailable" }); }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 1000;
  server.maxConnections = 8;
  return server;
}

export function listenOwnerProofServer(server, port) {
  if (!Number.isInteger(port) || port < 0 || port > 65535 || (port > 0 && port < 1024)) throw new Error("Dedicated loopback proof port required");
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => { server.removeListener("error", reject); resolve(server); });
  });
}

// Bridge-side requestProof adapter. Only a fixed loopback HTTPS endpoint is
// permitted; an externally authorized private, end-to-end TLS tunnel can
// connect that endpoint to the owner device. No redirects, public fallback,
// automatic network discovery, credentials lookup, or transport logging.
export function createOwnerProofClient({ endpoint, tls, ownerFingerprint, timeoutMs = 45_000 } = {}) {
  const expected = pin(ownerFingerprint), options = tlsOptions(tls);
  if (typeof endpoint !== "string" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) throw new Error("Private proof endpoint required");
  const target = new URL(endpoint);
  if (target.protocol !== "https:" || target.hostname !== "127.0.0.1" || !target.port ||
      target.username || target.password || target.pathname !== ROUTE || target.search || target.hash) {
    throw new Error("Fixed loopback HTTPS proof endpoint required");
  }
  return async (input, { signal } = {}) => {
    try {
      if (signal?.aborted) return null;
      const challenge = exactChallenge(input);
      const remaining = challenge.expiresAt - Date.now();
      if (remaining <= 0) return null;
      const body = Buffer.from(JSON.stringify(challenge));
      if (body.length > MAX_REQUEST) return null;
      const timeout = AbortSignal.timeout(Math.min(timeoutMs, remaining));
      const abortSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      return await new Promise(resolve => {
        let done = false;
        const finish = proof => { if (!done) { done = true; resolve(proof); } };
        const req = request(target, { ...options, method: "POST", agent: false, signal: abortSignal,
          checkServerIdentity(host, cert) {
            return checkServerIdentity(host, cert) || (matches(cert, expected) ? undefined : new Error("TLS peer mismatch"));
          },
          headers: { "content-type": "application/json", "content-length": body.length, connection: "close" }
        }, res => {
          if (res.socket.authorized !== true || res.socket.isSessionReused() ||
              !matches(res.socket.getPeerCertificate(), expected) ||
              res.statusCode !== 200 || res.headers["content-type"] !== "application/json") {
            res.destroy(); finish(null); return;
          }
          const parts = [];
          let size = 0;
          res.on("data", part => {
            size += part.length;
            if (size > MAX_RESPONSE) { res.destroy(); finish(null); }
            else parts.push(part);
          });
          res.on("error", () => finish(null));
          res.on("aborted", () => finish(null));
          res.on("close", () => finish(null));
          res.on("end", () => {
            try { finish(abortSignal.aborted ? null : cleanProof(JSON.parse(Buffer.concat(parts).toString("utf8")))); }
            catch { finish(null); }
          });
        });
        req.on("error", () => finish(null));
        req.end(body);
      });
    } catch { return null; }
  };
}
