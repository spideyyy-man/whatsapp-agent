import { isAbsolute } from "node:path";
import { normalizeAccountId } from "./compat.mjs";
import { openEncryptedSnapshot } from "./encrypted-session.mjs";

const unavailable = () => new Error("Baileys session state unavailable");
const validName = value => typeof value === "string" && value.length > 0 && value.length <= 512;
const validCreds = (creds, owner) => creds && creds.registered === true && normalizeAccountId(creds.me?.id) === owner;
const validCodec = BufferJSON => typeof BufferJSON?.replacer === "function" && typeof BufferJSON?.reviver === "function";

function validatedSnapshot(data, owner) {
  if (data?.version !== 1 || !validCreds(data.creds, owner) || !Array.isArray(data.keys)) throw unavailable();
  const records = new Map();
  for (const row of data.keys) {
    if (!Array.isArray(row) || row.length !== 3 || !validName(row[0]) || !validName(row[1]) || row[2] == null) throw unavailable();
    const slot = JSON.stringify(row.slice(0, 2));
    if (records.has(slot)) throw unavailable();
    records.set(slot, row);
  }
  return { creds: data.creds, records };
}

// No live socket, credential discovery, pairing, or plaintext import here.
// The snapshot must be explicitly provisioned outside this preview and already
// bound to the expected owner. BufferJSON is the library's own binary codec.
export async function openBaileysAuthState({ directory, owner, key, BufferJSON, proto, onFatal = () => {} }) {
  if (!validCodec(BufferJSON) ||
      typeof proto?.Message?.AppStateSyncKeyData?.fromObject !== "function") throw unavailable();
  const encode = value => Buffer.from(JSON.stringify(value, BufferJSON.replacer));
  const decode = bytes => JSON.parse(bytes.toString("utf8"), BufferJSON.reviver);
  const copy = value => decode(encode(value));
  const snapshot = await openEncryptedSnapshot({ directory, owner, key });
  let creds, records, closing = false, failed = false, pending = Promise.resolve(), closePromise;
  try {
    const raw = await snapshot.read();
    let data;
    try { data = decode(raw); } finally { raw.fill(0); }
    ({ creds, records } = validatedSnapshot(data, owner));
  } catch {
    await snapshot.close().catch(() => {});
    throw unavailable();
  }
  function fatal() {
    if (!failed) {
      failed = true;
      try { onFatal(); } catch {}
    }
    return unavailable();
  }
  const healthy = () => !failed && !closing && snapshot.healthy;
  function enqueue(changes) {
    if (!healthy()) return Promise.reject(unavailable());
    let credCopy;
    try {
      credCopy = copy(creds);
      if (!validCreds(credCopy, owner)) throw unavailable();
    } catch { return Promise.reject(fatal()); }
    const job = pending.then(async () => {
      if (failed) throw unavailable();
      const next = new Map(records);
      for (const row of changes) {
        const slot = JSON.stringify(row.slice(0, 2));
        if (row[2] == null) next.delete(slot);
        else next.set(slot, row);
      }
      let bytes;
      try {
        bytes = encode({ version: 1, creds: credCopy, keys: [...next.values()] });
        await snapshot.replace(bytes);
        records = next;
      } catch { throw fatal(); }
      finally { bytes?.fill(0); }
    });
    pending = job.catch(() => {});
    return job;
  }
  return Object.freeze({
    get healthy() { return healthy(); },
    state: {
      creds,
      keys: {
        async get(type, ids) {
          if (!healthy() || !validName(type) || !Array.isArray(ids) || ids.some(id => !validName(id))) throw unavailable();
          await pending;
          if (!healthy()) throw unavailable();
          const result = Object.create(null);
          try {
            for (const id of ids) {
              const row = records.get(JSON.stringify([type, id]));
              if (!row) continue;
              const value = copy(row[2]);
              result[id] = type === "app-state-sync-key" ? proto.Message.AppStateSyncKeyData.fromObject(value) : value;
            }
          } catch { throw fatal(); }
          return result;
        },
        async set(data) {
          if (!healthy()) throw unavailable();
          let changes;
          try {
            if (!data || typeof data !== "object" || Array.isArray(data)) throw unavailable();
            changes = [];
            for (const [type, values] of Object.entries(data)) {
              if (!validName(type) || !values || typeof values !== "object" || Array.isArray(values)) throw unavailable();
              for (const [id, value] of Object.entries(values)) {
                if (!validName(id)) throw unavailable();
                changes.push([type, id, value == null ? null : copy(value)]);
              }
            }
          } catch { throw fatal(); }
          return enqueue(changes);
        }
      }
    },
    saveCreds: () => enqueue([]),
    close() {
      if (!closePromise) {
        closing = true;
        closePromise = pending.then(() => snapshot.close());
      }
      return closePromise;
    }
  });
}

// Explicit offline provisioning boundary. Only trusted operator code may
// supply an independently obtained, already registered state object. No
// source paths, session search, pairing, network or plaintext disk export.
// The normal bridge opener never calls this function.
export async function provisionBaileysAuthState({
  directory, owner, key, BufferJSON, state, authorizeProvision, verifyPrivateDirectory
} = {}) {
  if (typeof directory !== "string" || !isAbsolute(directory) ||
      typeof owner !== "string" || !/^\d{5,20}@(c\.us|lid)$/.test(owner) ||
      !Buffer.isBuffer(key) || key.length !== 32 || !validCodec(BufferJSON) ||
      typeof authorizeProvision !== "function" || typeof verifyPrivateDirectory !== "function") throw unavailable();
  const secret = Buffer.from(key);
  let bytes;
  try {
    // Freeze the serialized input before awaiting operator approval; validate
    // the decoded representation the same way the runtime will validate it.
    bytes = Buffer.from(JSON.stringify(state, BufferJSON.replacer));
    if (!bytes.length || bytes.length > 8 * 1024 * 1024) throw unavailable();
    validatedSnapshot(JSON.parse(bytes.toString("utf8"), BufferJSON.reviver), owner);
    if (await verifyPrivateDirectory(directory) !== true) throw unavailable();
    if (await authorizeProvision(Object.freeze({ operation: "initialize_encrypted_session", owner, directory })) !== true) throw unavailable();
    if (await verifyPrivateDirectory(directory) !== true) throw unavailable();
    // Exclusive lease and existing-file check prevent overwriting any previous
    // session, even a corrupt one. A failed attempt is never auto-retried.
    const snapshot = await openEncryptedSnapshot({ directory, owner, key: secret, initial: bytes });
    await snapshot.close();
    return true;
  } catch { throw unavailable(); }
  finally { bytes?.fill(0); secret.fill(0); }
}
