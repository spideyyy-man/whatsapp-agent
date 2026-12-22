import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { createSignedOwnerConfirmation, ownerApprovalBytes } from "./signed-owner-approval.mjs";

const owner = "000001@c.us", audience = "fixture-installation-0001";
const keys = generateKeyPairSync("ed25519"), wrong = generateKeyPairSync("ed25519");
const intent = Object.freeze({ account: owner, jid: "000002@s.whatsapp.net", recipientName: "Fixture", text: "A synthetic message" });
const proof = (challenge, privateKey = keys.privateKey) => ({
  decision: "approve", signature: sign(null, ownerApprovalBytes(challenge), privateKey).toString("base64url")
});
const make = (requestProof, patch = {}) => createSignedOwnerConfirmation({ owner, audience, publicKey: keys.publicKey, requestProof, ...patch });

test("signed owner challenge uses exact intent, unique nonce and pinned public key", async () => {
  const seen = [];
  const confirm = make(challenge => { seen.push(challenge); return proof(challenge); },
    { publicKey: keys.publicKey.export({ format: "pem", type: "spki" }) });
  assert.equal(await confirm(intent), true);
  assert.equal(await confirm(intent), true);
  assert.notEqual(seen[0].nonce, seen[1].nonce);
  for (const challenge of seen) {
    assert.equal(challenge.account, owner);
    assert.equal(challenge.jid, intent.jid);
    assert.equal(challenge.text, intent.text);
    assert.equal(challenge.recipientName, intent.recipientName);
    assert.equal(challenge.audience, audience);
    assert.ok(Object.isFrozen(challenge));
  }
});

test("wrong owner, groups, self, non-normalized text and invalid config never prompt", async () => {
  let calls = 0;
  const provider = challenge => { calls++; return proof(challenge); };
  const confirm = make(provider);
  for (const patch of [{ account: "000009@c.us" }, { jid: "000002@g.us" }, { jid: "000001@s.whatsapp.net" }, { text: "  trimmed  " }]) {
    assert.equal(await confirm({ ...intent, ...patch }), false);
  }
  assert.equal(calls, 0);
  assert.throws(() => make(provider, { publicKey: keys.privateKey }), /public key/);
  assert.throws(() => make(provider, { audience: "short" }), /configuration/);
  assert.throws(() => make(provider, { timeoutMs: 60_001 }), /configuration/);
});

test("wrong signer, modified recipient/text/name/audience and malformed or denied proof fail closed", async () => {
  const providers = [
    challenge => proof(challenge, wrong.privateKey),
    challenge => proof({ ...challenge, jid: "000003@s.whatsapp.net" }),
    challenge => proof({ ...challenge, text: "different" }),
    challenge => proof({ ...challenge, recipientName: "Other" }),
    challenge => proof({ ...challenge, audience: "fixture-installation-0002" }),
    challenge => ({ ...proof(challenge), decision: "deny" }),
    () => ({ decision: "approve", signature: "attacker" }),
    () => true,
    () => { throw new Error("broker offline"); }
  ];
  for (const provider of providers) assert.equal(await make(provider)(intent), false);
});

test("proof from earlier challenge cannot be replayed, even for identical message", async () => {
  let previous;
  const confirm = make(challenge => previous ??= proof(challenge));
  assert.equal(await confirm(intent), true);
  assert.equal(await confirm(intent), false);
});

test("timeout denies late proof and refuses overlapping or abandoned prompts", async () => {
  let resolve, signal, captured, calls = 0;
  const confirm = make((challenge, options) => {
    calls++; captured = challenge; signal = options.signal;
    return new Promise(done => { resolve = done; });
  }, { timeoutMs: 30 });
  const first = confirm(intent);
  await Promise.resolve();
  assert.equal(await confirm(intent), false);
  assert.equal(await first, false);
  assert.equal(signal.aborted, true);
  assert.equal(await confirm(intent), false);
  assert.equal(calls, 1);
  resolve(proof(captured));
  await new Promise(done => setImmediate(done));
  const next = confirm(intent);
  await Promise.resolve();
  resolve(proof(captured));
  assert.equal(await next, true);
});

test("external abort immediately denies a pending proof and prevents new prompts until the provider settles", async () => {
  let finish, observed, calls = 0;
  const confirm = make((challenge, { signal }) => {
    calls++; observed = signal;
    return new Promise(resolve => { finish = () => resolve(proof(challenge)); });
  });
  assert.equal(await confirm(intent, { signal: AbortSignal.abort() }), false);
  assert.equal(calls, 0);
  const cancel = new AbortController();
  const pending = confirm(intent, { signal: cancel.signal });
  await Promise.resolve();
  assert.equal(calls, 1);
  cancel.abort();
  assert.equal(observed.aborted, true);
  assert.equal(await pending, false);
  assert.equal(await confirm(intent), false);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  const next = confirm(intent);
  await Promise.resolve();
  finish();
  assert.equal(await next, true);
});
