import { isAbsolute, relative, resolve, sep } from "node:path";
import { openRateLedger } from "./rate-ledger.mjs";
import { createOwnerProofClient } from "./owner-proof-transport.mjs";
import { normalizeAccountId } from "./compat.mjs";
import { createBridgeRuntime } from "./runtime.mjs";
import { listenBridge } from "./http.mjs";
import { createBaileysEngine } from "./socket.mjs";
import { createTerminalOwnerConfirmation } from "./terminal-approval.mjs";
import { createSignedOwnerConfirmation } from "./signed-owner-approval.mjs";

// Deliberately no automatic main entry point, pairing or environment lookup.
// The local owner must provide these values and explicitly opt in to a preview.
export function validatePreviewConfig(config) {
  if (config?.mode !== "local-preview" || config?.allowLive !== true) throw new Error("Explicit preview authorization required");
  const owner = normalizeAccountId(config.owner);
  if (!/^\d{5,20}@(c\.us|lid)$/.test(owner) || owner !== config.owner) throw new Error("Exact owner account required");
  if (typeof config.apiKey !== "string" || config.apiKey.length < 32) throw new Error("Strong independent API key required");
  if (typeof config.sessionDir !== "string" || !isAbsolute(config.sessionDir)) throw new Error("Absolute dedicated session path required");
  const port = config.port ?? 8081;
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 8080) throw new Error("Dedicated preview port required");
  return Object.freeze({ owner, apiKey: config.apiKey, sessionDir: config.sessionDir, port });
}

// verifyPrivateDirectory must be supplied by trusted local code and validate
// the dedicated volume's ownership/ACLs. No API key or session contents logged.
async function startPreview(config, {
  verifyPrivateDirectory, sessionKey, logger, audit, confirmOwner = createTerminalOwnerConfirmation(),
  createEngine = createBaileysEngine, listen = listenBridge, jarvisGatewayToken, rateLedger, ownRateLedger = false
} = {}) {
  const safe = validatePreviewConfig(config);
  if (typeof verifyPrivateDirectory !== "function" || typeof audit !== "function" ||
      typeof confirmOwner !== "function" || !Buffer.isBuffer(sessionKey) || sessionKey.length !== 32 || !logger || typeof logger.child !== "function") throw new Error("Local safety providers required");
  if (await verifyPrivateDirectory(safe.sessionDir) !== true) throw new Error("Private session storage unverified");
  let engine, runtime, server;
  let stopping = false;
  // Never use a differently linked account or accept an unverified alias.
  const allowed = () => !stopping && engine?.state === "open" && normalizeAccountId(engine.user?.id) === safe.owner;
  let closePromise;
  const stop = () => closePromise ??= (async () => {
    stopping = true;
    runtime?.revokeAll();
    try { await engine?.stop(); }
    finally {
      try {
        if (server?.listening) {
          await new Promise((resolve, reject) => {
            server.close(err => err ? reject(err) : resolve());
            server.closeAllConnections();
          });
        }
      } finally { if (ownRateLedger) await rateLedger.close(); }
    }
  })();
  try {
    engine = await createEngine({ sessionDir: safe.sessionDir, owner: safe.owner, sessionKey, logger, enableReadCompatibility: true,
      // Pairing is intentionally not part of preview startup: no QR output.
      onQr: () => { void stop().catch(() => {}); } });
    const guarded = {
      get state() { return allowed() ? "open" : "close"; },
      get user() { return allowed() ? engine.user : undefined; },
      subscribeSessionInvalidation(callback) { return engine.subscribeSessionInvalidation?.(callback); },
      getChats(account) { if (!allowed() || account !== safe.owner) throw new Error("Owner account unavailable"); return engine.getChats(account); },
      subscribeSelfEvents(account, fn) { if (!allowed() || account !== safe.owner) throw new Error("Owner account unavailable"); return engine.subscribeSelfEvents(account, fn); },
      decryptSelfMedia(account, id) { return allowed() && account === safe.owner ? engine.decryptSelfMedia(account, id) : null; },
      sendText(intent) { if (!allowed() || intent.account !== safe.owner) throw new Error("Owner account unavailable"); return engine.sendText(intent); }
    };
    runtime = createBridgeRuntime({ engine: guarded, apiKey: safe.apiKey, confirmOwner, audit, enableReadCompatibility: true, jarvisGatewayToken, rateLedger });
    server = runtime.server;
    // Bind loopback before starting connection so port conflicts cannot start sessions.
    await listen(server, safe.port);
    if (stopping) throw new Error("Preview stopped");
    await engine.start();
    if (stopping) throw new Error("Preview stopped");
    return Object.freeze({ server, stop, requestApproval: (body, options) => allowed() ? runtime.requestApproval(body, options) : Promise.resolve(null) });
  } catch {
    await stop().catch(() => {});
    throw new Error("Baileys preview startup failed");
  }
}

// Local preview never exposes the JARVIS compatibility surface.
export function startLocalPreview(config, { jarvisGatewayToken: _unused, ...providers } = {}) {
  return startPreview(config, providers);
}

// Explicit headless-compatible composition. The owner device's proof callback
// must be wired by trusted host code; the bridge still binds to loopback.
// Never downgrade to terminal approval or a supplied boolean callback here.
function signedPreview(config, { signedOwner, ...providers } = {}) {
  const safe = validatePreviewConfig(config);
  const confirmOwner = createSignedOwnerConfirmation({
    owner: safe.owner,
    audience: signedOwner?.audience,
    publicKey: signedOwner?.publicKey,
    requestProof: signedOwner?.requestProof,
    timeoutMs: signedOwner?.timeoutMs
  });
  return startPreview(config, { ...providers, confirmOwner });
}

export function startSignedOwnerPreview(config, { jarvisGatewayToken: _unused, ...providers } = {}) {
  return signedPreview(config, providers);
}

// The gateway token can only search named existing individuals and request a
// single send with fresh signed consent. Never enable the old OpenWA port.
export function startJarvisSignedOwnerPreview(config, { jarvisGatewayToken, ...providers } = {}) {
  const safe = validatePreviewConfig(config);
  if (typeof jarvisGatewayToken !== "string" || jarvisGatewayToken.length < 32 || jarvisGatewayToken === safe.apiKey) {
    throw new Error("Independent JARVIS gateway token required");
  }
  return signedPreview(config, { ...providers, jarvisGatewayToken });
}

function separateDirectories(a, b) {
  const outside = (parent, child) => {
    const rel = relative(resolve(parent), resolve(child));
    return isAbsolute(rel) || rel === ".." || rel.startsWith(".." + sep);
  };
  return outside(a, b) && outside(b, a);
}

// Explicit durable mode. The rate snapshot must already be initialized by
// trusted operator code; absence/corruption/clock rollback blocks startup.
// No automatic deployment or session provisioning.
export async function startDurableJarvisSignedOwnerPreview(config, { rateStorage, ...providers } = {}) {
  const safe = validatePreviewConfig(config);
  if (typeof rateStorage?.directory !== "string" || !isAbsolute(rateStorage.directory) ||
      !separateDirectories(safe.sessionDir, rateStorage.directory) ||
      !Buffer.isBuffer(rateStorage.key) || rateStorage.key.length !== 32 ||
      !Buffer.isBuffer(providers.sessionKey) || providers.sessionKey.length !== 32 ||
      rateStorage.key.equals(providers.sessionKey) || typeof providers.verifyPrivateDirectory !== "function" ||
      await providers.verifyPrivateDirectory(rateStorage.directory) !== true) throw new Error("Independent private rate storage required");
  const rateLedger = await openRateLedger({ directory: rateStorage.directory, owner: safe.owner, key: rateStorage.key });
  try {
    return await startJarvisSignedOwnerPreview(config, { ...providers, rateLedger, ownRateLedger: true });
  } catch (error) {
    await rateLedger.close().catch(() => {});
    throw error;
  }
}

// The most restrictive preview composition: durable quotas plus fixed private
// mutual TLS proof transport. Never accept a caller's alternate proof callback.
export function startPrivateTransportDurableJarvisPreview(config, { ownerProofTransport, signedOwner, ...providers } = {}) {
  const requestProof = createOwnerProofClient(ownerProofTransport);
  return startDurableJarvisSignedOwnerPreview(config, { ...providers,
    signedOwner: { audience: signedOwner?.audience, publicKey: signedOwner?.publicKey, timeoutMs: signedOwner?.timeoutMs, requestProof } });
}
