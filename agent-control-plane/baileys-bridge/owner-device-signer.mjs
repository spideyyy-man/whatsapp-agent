import { KeyObject, sign } from "node:crypto";
import { performance } from "node:perf_hooks";
import { ownerApprovalBytes } from "./signed-owner-approval.mjs";
import { createTerminalOwnerConfirmation } from "./terminal-approval.mjs";

const deny = () => Object.freeze({ decision: "deny" });

// Intended for the separately trusted owner's device, not the bridge host
// or a model tool. No key generation, loading, export, HTTP listener, logging,
// or network transport. Caller must enroll the key and authenticate the owner
// and bridge independently. With no interactive TTY the default denies.
export function createOwnerDeviceSigner({ owner, audience, privateKey,
  confirmOwner = createTerminalOwnerConfirmation() } = {}) {
  if (typeof owner !== "string" || !/^\d{5,20}@(c\.us|lid)$/.test(owner) ||
      typeof audience !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(audience) ||
      !(privateKey instanceof KeyObject) || privateKey.type !== "private" ||
      privateKey.asymmetricKeyType !== "ed25519" || typeof confirmOwner !== "function") {
    throw new Error("Trusted owner-device signing configuration required");
  }
  const seen = new Map();
  let active = false;
  return async (input, { signal } = {}) => {
    if (active || signal?.aborted) return deny();
    let challenge, bytes;
    try {
      // Copy primitive fields once before displaying, signing or awaiting.
      challenge = Object.freeze({ version: input?.version, audience: input?.audience, nonce: input?.nonce,
        issuedAt: input?.issuedAt, expiresAt: input?.expiresAt, account: input?.account, jid: input?.jid,
        recipientName: input?.recipientName, text: input?.text });
      if (challenge.account !== owner || challenge.audience !== audience) return deny();
      bytes = ownerApprovalBytes(challenge);
    } catch { return deny(); }
    const now = Date.now(), started = performance.now();
    if (challenge.issuedAt > now + 5_000 || challenge.expiresAt <= now) return deny();
    for (const [nonce, expires] of seen) if (expires <= now) seen.delete(nonce);
    // Even a denied prompt cannot be presented again with the same nonce.
    if (seen.has(challenge.nonce) || seen.size >= 128) return deny();
    seen.set(challenge.nonce, challenge.expiresAt);
    active = true;
    try {
      const intent = Object.freeze({ account: challenge.account, jid: challenge.jid,
        recipientName: challenge.recipientName, text: challenge.text });
      if (await confirmOwner(intent, { signal }) !== true) return deny();
      if (signal?.aborted || Date.now() < now || Date.now() >= challenge.expiresAt ||
          performance.now() - started >= challenge.expiresAt - now) return deny();
      return Object.freeze({ decision: "approve", signature: sign(null, bytes, privateKey).toString("base64url") });
    } catch { return deny(); }
    finally { active = false; }
  };
}
