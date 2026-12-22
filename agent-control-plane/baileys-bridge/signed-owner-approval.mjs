import { createPublicKey, KeyObject, randomBytes, verify } from "node:crypto";
import { performance } from "node:perf_hooks";
import { normalizeAccountId } from "./compat.mjs";
import { validateText } from "../whatsapp-gateway.mjs";

const OWNER = /^\d{5,20}@(c\.us|lid)$/;
const RECIPIENT = /^\d{5,20}@(s\.whatsapp\.net|lid)$/;
const AUDIENCE = /^[A-Za-z0-9_-]{16,128}$/;
const NONCE = /^[0-9a-f]{64}$/;

// A fixed, versioned tuple avoids object ordering or ambiguous concatenation.
// The trusted owner device must show the exact account, JID, name and text
// from this challenge, authenticate the human and sign only after approval.
export function ownerApprovalBytes(challenge) {
  if (!challenge || challenge.version !== 1 || typeof challenge.audience !== "string" || !AUDIENCE.test(challenge.audience) ||
      typeof challenge.nonce !== "string" || !NONCE.test(challenge.nonce) || !Number.isSafeInteger(challenge.issuedAt) ||
      !Number.isSafeInteger(challenge.expiresAt) || challenge.issuedAt < 0 ||
      challenge.expiresAt <= challenge.issuedAt || challenge.expiresAt - challenge.issuedAt > 60_000 ||
      !validIntent(challenge)) throw new Error("Invalid owner approval challenge");
  return Buffer.from(JSON.stringify(["wa-bridge-owner-proof-v1", challenge.audience,
    challenge.nonce, challenge.issuedAt, challenge.expiresAt, challenge.account,
    challenge.jid, challenge.recipientName, challenge.text, "approve"]), "utf8");
}
function validIntent(intent) {
  return !!intent && typeof intent.account === "string" && OWNER.test(intent.account) &&
    typeof intent.jid === "string" && RECIPIENT.test(intent.jid) &&
    normalizeAccountId(intent.jid) !== intent.account &&
    typeof intent.recipientName === "string" && intent.recipientName.length > 0 && intent.recipientName.length <= 80 &&
    typeof intent.text === "string" && validateText(intent.text).text === intent.text;
}

// This is a verifier, not an approval server or signer. requestProof is a
// trusted, separately authenticated integration supplied by the host; no
// private key, HTTP route, broker credentials, or auto-approval is installed.
export function createSignedOwnerConfirmation({ owner, audience, publicKey, requestProof, timeoutMs = 45_000 } = {}) {
  if (typeof owner !== "string" || !OWNER.test(owner) || typeof audience !== "string" || !AUDIENCE.test(audience) ||
      typeof requestProof !== "function" || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
    throw new Error("Signed owner approval configuration required");
  }
  let key;
  try {
    if (typeof publicKey === "string" && publicKey.startsWith("-----BEGIN PUBLIC KEY-----")) key = createPublicKey(publicKey);
    else if (publicKey instanceof KeyObject && publicKey.type === "public") key = publicKey;
    if (key?.type !== "public" || key.asymmetricKeyType !== "ed25519") throw new Error();
  } catch { throw new Error("Ed25519 owner public key required"); }
  let active = false;
  return async (intent, { signal } = {}) => {
    if (active || signal?.aborted || (signal !== undefined && !(signal instanceof AbortSignal)) ||
        !validIntent(intent) || intent.account !== owner) return false;
    active = true;
    let timer, pending;
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      if (signal?.aborted) return false;
      const issuedAt = Date.now(), started = performance.now();
      // Build from trusted policy intent; never echo a client-provided challenge.
      const challenge = Object.freeze({ version: 1, audience, nonce: randomBytes(32).toString("hex"),
        issuedAt, expiresAt: issuedAt + timeoutMs, account: intent.account, jid: intent.jid,
        recipientName: intent.recipientName, text: intent.text });
      const bytes = ownerApprovalBytes(challenge);
      const deadline = new Promise(resolve => {
        controller.signal.addEventListener("abort", () => resolve(null), { once: true });
        timer = setTimeout(abort, timeoutMs);
      });
      pending = Promise.resolve().then(() => controller.signal.aborted ? null : requestProof(challenge, { signal: controller.signal })).catch(() => null);
      const proof = await Promise.race([pending, deadline]);
      if (controller.signal.aborted || Date.now() < issuedAt || Date.now() >= challenge.expiresAt ||
          performance.now() - started >= timeoutMs || proof?.decision !== "approve" ||
          typeof proof.signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(proof.signature)) return false;
      const signature = Buffer.from(proof.signature, "base64url");
      return signature.length === 64 && signature.toString("base64url") === proof.signature &&
        verify(null, bytes, key, signature);
    } catch { return false; }
    finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      controller.abort();
      // A broker ignoring cancellation must not accumulate in-flight prompts.
      if (pending) void pending.then(() => { active = false; });
      else active = false;
    }
  };
}
