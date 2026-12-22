import { normalizeAccountId } from "./compat.mjs";
import { chatRows } from "../whatsapp-gateway.mjs";

const MAX_CHATS = 1000, MAX_MEDIA = 16, MAX_BYTES = 512 * 1024;
const validId = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);
const individual = id => /^\d{5,20}@(c\.us|lid)$/.test(id);
const audioType = type => typeof type === "string" && /^audio\/ogg(?:;\s*codecs=opus)?$/i.test(type);

export function createReadModel({ now = Date.now, mediaDeadlineMs = 15_000 } = {}) {
  if (!Number.isInteger(mediaDeadlineMs) || mediaDeadlineMs < 1 || mediaDeadlineMs > 15_000) throw new Error("Invalid media deadline");
  let account = "", generation = 0, busy = false, cancelMedia;
  const chats = new Map(), media = new Map(), seen = new Set(), listeners = new Set();
  function reset(next = "") {
    account = next; generation++;
    cancelMedia?.();
    chats.clear(); media.clear(); seen.clear();
    for (const listener of listeners) { try { listener(null); } catch {} }
    listeners.clear();
  }
  function prune() {
    for (const [id, entry] of media) if (entry.until <= now()) media.delete(id);
  }
  return {
    reset,
    getChats(owner) {
      if (!account || owner !== account) throw new Error("Chat directory unavailable");
      return [...chats.values()].map(row => ({ ...row }));
    },
    updateChats(owner, input) {
      if (!account || owner !== account || !Array.isArray(input)) return;
      for (const raw of input) {
        const id = normalizeAccountId(raw?.id);
        if (!individual(id) || id.split("@")[1] !== account.split("@")[1] || id === account || raw?.isGroup || raw?.isMe || raw?.contact?.isMe) continue;
        const name = typeof raw.name === "string" ? raw.name : chats.get(id)?.name;
        const row = chatRows([{ id, name }])[0];
        if (!row) continue;
        chats.set(id, row);
        if (chats.size > MAX_CHATS) chats.delete(chats.keys().next().value);
      }
    },
    deleteChats(owner, input) {
      if (owner !== account || !Array.isArray(input)) return;
      for (const id of input) chats.delete(normalizeAccountId(id));
    },
    subscribe(owner, callback) {
      if (!account || owner !== account || typeof callback !== "function") throw new Error("Event stream unavailable");
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    ingest(owner, batch) {
      // No history/replay, incoming third-party chats, groups or ambiguous LID aliases.
      if (!account || owner !== account || batch?.type !== "notify" || !Array.isArray(batch.messages)) return;
      prune();
      for (const raw of batch.messages) {
        const key = raw?.key, id = key?.id;
        if (key?.fromMe !== true || normalizeAccountId(key.remoteJid) !== account || !validId(id) || seen.has(id)) continue;
        const content = raw.message;
        if (!content || content.viewOnceMessage || content.viewOnceMessageV2 || content.ephemeralMessage) continue;
        let body = content.conversation ?? content.extendedTextMessage?.text;
        let type = "chat", seconds;
        const audio = content.audioMessage;
        if (audio) {
          const bytes = Number(audio.fileLength), duration = Number(audio.seconds);
          if (audio.viewOnce || !audioType(audio.mimetype) || !Number.isSafeInteger(bytes) || bytes < 1 ||
              bytes > MAX_BYTES || !Number.isFinite(duration) || duration < 0 || duration > 60) continue;
          type = audio.ptt ? "ptt" : "audio"; body = ""; seconds = duration;
          media.set(id, { raw, until: now() + 120_000 });
          if (media.size > MAX_MEDIA) media.delete(media.keys().next().value);
        }
        if (typeof body !== "string" || body.length > 3500 || (type === "chat" && !body.trim())) continue;
        seen.add(id);
        if (seen.size > 500) seen.delete(seen.values().next().value);
        const message = { id, fromMe: true, isGroupMsg: false, from: account, to: account, chatId: account, body, type };
        if (seconds !== undefined) message.duration = seconds;
        const frame = JSON.stringify({ event: "message.any", payload: { message } });
        for (const listener of listeners) { try { listener(frame); } catch {} }
      }
    },
    async decrypt(owner, id, download) {
      prune();
      if (!account || owner !== account || !validId(id) || typeof download !== "function" || busy) return null;
      const entry = media.get(id);
      if (!entry) return null;
      media.delete(id); // one use, never accepts client-supplied URLs/keys
      const token = generation;
      busy = true;
      let stream, cancelled = false, resolveCancellation;
      const cancellation = new Promise(resolve => { resolveCancellation = resolve; });
      const destroy = () => { try { stream?.destroy?.(); } catch {} };
      const cancel = () => {
        cancelled = true;
        resolveCancellation(null);
        destroy();
      };
      cancelMedia = cancel;
      // Cover provider setup as well as streaming. If the provider ignores
      // cancellation, return promptly but retain the single-flight slot until
      // it settles; a late stream is discarded and no new work accumulates.
      const timer = setTimeout(cancel, mediaDeadlineMs);
      const pending = (async () => {
        try {
          stream = await download(entry.raw);
          if (cancelled || generation !== token || account !== owner ||
              !stream || typeof stream.destroy !== "function" || typeof stream[Symbol.asyncIterator] !== "function") return null;
          const chunks = [];
          let size = 0;
          for await (const chunk of stream) {
            if (cancelled || generation !== token || account !== owner ||
                (!Buffer.isBuffer(chunk) && !(chunk instanceof Uint8Array))) return null;
            size += chunk.byteLength;
            if (size > MAX_BYTES) return null;
            chunks.push(Buffer.from(chunk));
          }
          if (!size || cancelled || token !== generation || account !== owner) return null;
          return "data:audio/ogg;base64," + Buffer.concat(chunks).toString("base64");
        } catch { return null; }
        finally { destroy(); busy = false; cancelMedia = undefined; }
      })();
      try { return await Promise.race([pending, cancellation]); }
      finally { clearTimeout(timer); }
    }
  };
}
