import { createReadModel } from "./read-model.mjs";
import { normalizeAccountId } from "./compat.mjs";
import { MAX_TEXT, validateText } from "../whatsapp-gateway.mjs";

// Dependency injection keeps lifecycle tests independent of WhatsApp and disk.
export function createConnection({ connect, saveCredentials, isLoggedOut,
  onError = () => {}, schedule = setTimeout, cancel = clearTimeout, enableReadCompatibility = false, downloadMedia }) {
  let socket, timer, pending, generation = 0, attempts = 0;
  let state = "close", stopped = true, storageFailed = false;
  let writes = Promise.resolve();
  const invalidationListeners = new Set();
  function invalidateSession() {
    for (const callback of invalidationListeners) { try { callback(); } catch { report(); } }
    readModel?.reset();
  }
  const readModel = enableReadCompatibility ? createReadModel() : null;
  const currentAccount = () => state === "open" ? normalizeAccountId(socket?.user?.id) : "";
  const report = () => { try { onError(new Error("Bridge operation failed")); } catch {} };
  function retry() {
    if (stopped || storageFailed || timer != null) return;
    const delay = Math.min(60000, 1000 * 2 ** Math.min(attempts++, 6));
    timer = schedule(() => { timer = undefined; void open(); }, delay);
  }
  function dispose(s) {
    try { s?.end?.(undefined); } catch { report(); }
  }
  // Credential persistence failure is terminal for this engine instance.
  // Never reconnect or continue serving an account with uncertain key state.
  function failStorage() {
    if (storageFailed) return;
    storageFailed = true;
    stopped = true;
    ++generation;
    if (timer != null) cancel(timer);
    timer = undefined;
    const active = socket;
    socket = undefined;
    state = "storage_error";
    invalidateSession();
    dispose(active);
    report();
  }
  async function open() {
    if (stopped || storageFailed || pending || socket) return;
    const token = ++generation;
    state = "connecting";
    pending = (async () => {
      try {
        await writes;
        if (stopped || token !== generation) return;
        const s = await connect();
        if (stopped || token !== generation) { dispose(s); return; }
        socket = s;
        if (readModel) {
          const active = fn => payload => {
            if (socket === s && token === generation && !stopped && state === "open") {
              try { fn(currentAccount(), payload); } catch { report(); }
            }
          };
          s.ev.on("chats.upsert", active(readModel.updateChats));
          s.ev.on("chats.update", active(readModel.updateChats));
          s.ev.on("chats.delete", active(readModel.deleteChats));
          s.ev.on("messages.upsert", active(readModel.ingest));
        }
        s.ev.on("creds.update", () => {
          if (socket !== s || token !== generation || stopped) return;
          writes = writes.then(() => storageFailed ? undefined : saveCredentials()).catch(failStorage);
        });
        s.ev.on("connection.update", update => {
          if (socket !== s || token !== generation || stopped) return;
          if (update.connection === "open") {
            if (state !== "open") { state = "open"; readModel?.reset(currentAccount()); }
            attempts = 0;
          }
          if (update.connection === "close") {
            socket = undefined;
            state = "close";
            invalidateSession();
            if (isLoggedOut(update.lastDisconnect?.error)) {
              stopped = true;
              state = "logged_out";
            } else retry();
            dispose(s);
          }
        });
      } catch {
        if (stopped || token !== generation || storageFailed) return;
        state = "close";
        report();
        retry();
      }
    })();
    try { await pending; } finally { pending = undefined; }
  }
  return {
    get state() { return state; },
    failStorage,
    subscribeSessionInvalidation(callback) {
      if (typeof callback !== "function") throw new Error("Invalid session listener");
      invalidationListeners.add(callback);
      return () => invalidationListeners.delete(callback);
    },
    get user() { return state === "open" ? socket?.user : undefined; },
    getChats(account) {
      if (!readModel || account !== currentAccount()) throw new Error("Chat directory unavailable");
      return readModel.getChats(account);
    },
    subscribeSelfEvents(account, callback) {
      if (!readModel || account !== currentAccount()) throw new Error("Event stream unavailable");
      return readModel.subscribe(account, callback);
    },
    async decryptSelfMedia(account, id) {
      if (!readModel || account !== currentAccount() || typeof downloadMedia !== "function") return null;
      const active = socket;
      return readModel.decrypt(account, id, raw => {
        if (active !== socket || account !== currentAccount()) throw new Error("Media unavailable");
        return downloadMedia(raw);
      });
    },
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
      if (!stopped || storageFailed) return;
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
      state = storageFailed ? "storage_error" : "close";
      invalidateSession();
      dispose(s);
      await pending;
      await writes;
    }
  };
}
