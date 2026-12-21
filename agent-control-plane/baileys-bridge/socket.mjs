import path from "node:path";
import { createConnection } from "./connection.mjs";
import { checkInstalledBaileys } from "./dependency.mjs";
import { openBaileysAuthState } from "./encrypted-auth.mjs";

// Explicit startup only; never create, discover, or migrate auth credentials.
// The caller must verify the private persistent volume and supply its key.
export async function createBaileysEngine({ sessionDir, owner, sessionKey, logger, onError, onQr, enableReadCompatibility = false }) {
  if (!sessionDir || !path.isAbsolute(sessionDir)) throw new Error("Absolute private session directory required");
  if (!logger || typeof logger.child !== "function") throw new Error("Compatible redacting logger required");
  if (!Buffer.isBuffer(sessionKey) || sessionKey.length !== 32 || typeof owner !== "string") throw new Error("Encrypted owner session required");
  const { default: makeWASocket, BufferJSON, proto, DisconnectReason, downloadMediaMessage } = await checkInstalledBaileys();
  let engine;
  const auth = await openBaileysAuthState({ directory: sessionDir, owner, key: sessionKey,
    BufferJSON, proto, onFatal: () => engine?.failStorage() });
  try {
    engine = createConnection({
      connect: async () => {
        if (!auth.healthy) { engine.failStorage(); throw new Error("Session storage unavailable"); }
        const socket = makeWASocket({ auth: auth.state, logger, markOnlineOnConnect: false, syncFullHistory: false });
        socket.ev.on("connection.update", update => {
          if (update.qr && onQr) onQr(update.qr);
        });
        return socket;
      },
      saveCredentials: auth.saveCreds,
      isLoggedOut: error => error?.output?.statusCode === DisconnectReason.loggedOut,
      onError,
      enableReadCompatibility,
      downloadMedia: raw => downloadMediaMessage(raw, "stream", {})
    });
    const stop = engine.stop, start = engine.start;
    let closePromise;
    engine.stop = () => closePromise ??= (async () => {
      try { await stop(); } finally { await auth.close(); }
    })();
    engine.start = () => {
      if (closePromise) throw new Error("Closed session engine");
      return start();
    };
    return engine;
  } catch {
    await auth.close().catch(() => {});
    throw new Error("Baileys engine unavailable");
  }
}
