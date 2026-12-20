import { createBridgeServer } from "./http.mjs";
import { createLocalMessagePolicy } from "./local-message-policy.mjs";

// Explicit composition only. Host must authenticate the owner locally, provide
// an actual confirmation UI and audit sink, and opt in to read compatibility
// on both the engine and this factory. This does not start/listen/pair anything.
export function createBridgeRuntime({ engine, apiKey, confirmOwner, audit, enableReadCompatibility = false }) {
  const getChats = account => engine.getChats(account);
  const local = createLocalMessagePolicy({ engine, getChats, confirmOwner, audit });
  const readPolicy = enableReadCompatibility ? {
    getChats,
    subscribeSelfEvents: (account, fn) => engine.subscribeSelfEvents(account, fn),
    decryptSelfMedia: (account, id) => engine.decryptSelfMedia(account, id)
  } : undefined;
  const server = createBridgeServer({ engine, apiKey, messagePolicy: local.messagePolicy, readPolicy });
  return Object.freeze({ server, requestApproval: local.requestApproval, revokeAll: local.revokeAll });
}
