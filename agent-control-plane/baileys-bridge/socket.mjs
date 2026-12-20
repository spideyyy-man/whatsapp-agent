import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { createConnection } from "./connection.mjs";

// Explicit startup only. Caller must provide a private persistent volume.
export async function createBaileysEngine({ sessionDir, logger, onError, onQr, enableReadCompatibility = false }) {
  if (!sessionDir || !path.isAbsolute(sessionDir)) throw new Error("Absolute private session directory required");
  if (!logger || typeof logger.child !== "function") throw new Error("Compatible redacting logger required");
  await mkdir(sessionDir, { recursive: true, mode: 0o700 });
  const directory = await realpath(sessionDir);
  const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, downloadMediaMessage } = await import("@whiskeysockets/baileys");
  const { state, saveCreds } = await useMultiFileAuthState(directory);
  return createConnection({
    connect: async () => {
      const socket = makeWASocket({ auth: state, logger, markOnlineOnConnect: false, syncFullHistory: false });
      socket.ev.on("connection.update", update => {
        if (update.qr && onQr) onQr(update.qr);
      });
      return socket;
    },
    saveCredentials: saveCreds,
    isLoggedOut: error => error?.output?.statusCode === DisconnectReason.loggedOut,
    onError,
    enableReadCompatibility,
    downloadMedia: raw => downloadMediaMessage(raw, "stream", {})
  });
}
