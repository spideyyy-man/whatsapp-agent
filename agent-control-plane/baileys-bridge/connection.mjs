import { normalizeAccountId } from "./compat.mjs";
import { MAX_TEXT, validateText } from "../whatsapp-gateway.mjs";

// Dependency injection keeps lifecycle tests independent of WhatsApp and disk.
export function createConnection({ connect, saveCredentials, isLoggedOut,
  onError = () => {}, schedule = setTimeout, cancel = clearTimeout }) {
  let socket, timer, pending, generation = 0, attempts = 0;
  let state = "close", stopped = true;
  let writes = Promise.resolve();
  const report = () => { try { onError(new Error("Bridge operation failed")); } catch {} };
  function retry() {
    if (stopped || timer != null) return;
    const delay = Math.min(60000, 1000 * 2 ** Math.min(attempts++, 6));
    timer = schedule(() => { timer = undefined; void open(); }, delay);
  }
  function dispose(s) {
    try { s?.end?.(undefined); } catch { report(); }
  }
  async function open() {
    if (stopped || pending || socket) return;
    const token = ++generation;
    state = "connecting";
    pending = (async () => {
      try {
        await writes;
        if (stopped || token !== generation) return;
        const s = await connect();
        if (stopped || token !== generation) { dispose(s); return; }
        socket = s;
        s.ev.on("creds.update", () => {
          if (socket !== s || stopped) return;
          writes = writes.then(() => saveCredentials()).catch(report);
        });
        s.ev.on("connection.update", update => {
          if (socket !== s || stopped) return;
          if (update.connection === "open") { state = "open"; attempts = 0; }
          if (update.connection === "close") {
            socket = undefined;
            state = "close";
            if (isLoggedOut(update.lastDisconnect?.error)) {
              stopped = true;
              state = "logged_out";
            } else retry();
            dispose(s);
          }
        });
      } catch {
        state = "close";
        report();
        retry();
      }
    })();
    try { await pending; } finally { pending = undefined; }
  }
  return {
    get state() { return state; },
    get user() { return state === "open" ? socket?.user : undefined; },
    // Internal transport only: HTTP callers cannot access this engine directly.
    // The policy layer must consume the owner's approval before calling it.
    async sendText({ account, jid, text }) {
      const active = socket;
      if (stopped || state !== "open" || !active || typeof active.sendMessage !== "function" ||
          !account || normalizeAccountId(active.user?.id) !== account ||
          !/^\d{5,20}@(s\.whatsapp\.net|lid)$/.test(jid) ||
          normalizeAccountId(jid) === account || typeof text !== "string" ||
          text.length > MAX_TEXT || validateText(text).text !== text) {
        throw new Error("Message transport unavailable or invalid");
      }
      const result = await active.sendMessage(jid, { text });
      if (socket !== active || stopped || state !== "open") throw new Error("Message outcome uncertain");
      return result;
    },
    async start() {
      if (!stopped) return;
      stopped = false;
      attempts = 0;
      await open();
    },
    async stop() {
      stopped = true;
      ++generation;
      if (timer != null) cancel(timer);
      timer = undefined;
      const s = socket;
      socket = undefined;
      state = "close";
      dispose(s);
      await pending;
      await writes;
    }
  };
}
