import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, verify } from "node:crypto";
import { createOwnerDeviceSigner } from "./owner-device-signer.mjs";
import { createSignedOwnerConfirmation, ownerApprovalBytes } from "./signed-owner-approval.mjs";

const owner = "000001@c.us", audience = "synthetic-owner-device";
const keys = generateKeyPairSync("ed25519");
const intent = { account: owner, jid: "000002@s.whatsapp.net", recipientName: "Fixture", text: "Exact synthetic message" };
const challenge = patch => {
  const now = Date.now();
  return { ...intent, version: 1, audience, nonce: randomBytes(32).toString("hex"),
    issuedAt: now, expiresAt: now + 45_000, ...patch };
};
const signer = confirmOwner => createOwnerDeviceSigner({ owner, audience, privateKey: keys.privateKey, confirmOwner });
test("owner device signer and bridge verifier interoperate with exact synthetic intent", async () => {
  const observed = [];
  const requestProof = signer(async actual => { observed.push(actual); return true; });
  const bridge = createSignedOwnerConfirmation({ owner, audience, publicKey: keys.publicKey, requestProof });
  assert.equal(await bridge(intent), true);
  assert.deepEqual(observed, [intent]);
  assert.ok(Object.isFrozen(observed[0]));
  assert.throws(() => createOwnerDeviceSigner({ owner, audience, privateKey: keys.publicKey }), /configuration/);
});
test("wrong deployment, identity, stale/future challenge and revoked request cannot prompt or sign", async () => {
  let prompts = 0;
  const requestProof = signer(() => { prompts++; return true; });
  const now = Date.now();
  for (const patch of [{ account: "000009@c.us" }, { audience: "different-installation" },
    { issuedAt: now - 5000, expiresAt: now - 1 }, { issuedAt: now + 10_000, expiresAt: now + 20_000 },
    { jid: "000002@g.us" }, { text: "  ambiguous  " }]) {
    assert.deepEqual(await requestProof(challenge(patch)), { decision: "deny" });
  }
  assert.deepEqual(await requestProof(challenge(), { signal: AbortSignal.abort() }), { decision: "deny" });
  assert.equal(prompts, 0);
});
test("denied and approved challenges cannot be replayed; no truthy auto-approval", async () => {
  let decision = { approve: true }, prompts = 0;
  const requestProof = signer(() => { prompts++; return decision; });
  const denied = challenge();
  assert.deepEqual(await requestProof(denied), { decision: "deny" });
  decision = true;
  assert.deepEqual(await requestProof(denied), { decision: "deny" });
  const allowed = challenge();
  const proof = await requestProof(allowed);
  assert.equal(proof.decision, "approve");
  assert.equal(verify(null, ownerApprovalBytes(allowed), keys.publicKey, Buffer.from(proof.signature, "base64url")), true);
  assert.deepEqual(await requestProof(allowed), { decision: "deny" });
  assert.equal(prompts, 2);
});
test("signature uses exactly the reviewed snapshot and denies concurrent or cancelled prompts", async () => {
  let finish;
  const requestProof = signer(() => new Promise(resolve => { finish = resolve; }));
  const input = challenge(), original = { ...input };
  const pending = requestProof(input);
  input.text = "changed after prompt";
  assert.deepEqual(await requestProof(challenge()), { decision: "deny" });
  finish(true);
  const result = await pending;
  assert.equal(verify(null, ownerApprovalBytes(original), keys.publicKey, Buffer.from(result.signature, "base64url")), true);
  assert.equal(verify(null, ownerApprovalBytes(input), keys.publicKey, Buffer.from(result.signature, "base64url")), false);
  const cancel = new AbortController();
  const late = requestProof(challenge(), { signal: cancel.signal });
  cancel.abort();
  finish(true);
  assert.deepEqual(await late, { decision: "deny" });
});
