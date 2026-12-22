# Protected Baileys deployment review (not a launcher)

Status: synthetic preview only. This document does not authorize deployment,
pairing, provisioning, paid resources, opening ports or sending messages.

## Required hosting evidence

- A specifically authorized host and workspace whose plan allows a continuous
  process and long-lived outbound WebSocket, within the owner's cost limit.
  A free plan's idle suspension or forced runtime cutoff is incompatible with
  guaranteed 24/7 connectivity; do not use artificial keepalives or repeated
  starts to evade provider limits. Verify current provider terms and plan.
- Persistent, private, single-writer filesystem verified on that host (not only
  a CI runner). Run a separate synthetic volume probe; review durability,
  backup/restore and service UID/ACLs. No real session inspection during tests.
- Non-root service account, dedicated session location, separate 32-byte
  session encryption key, gateway token and API key. Secret injection must use
  the host's protected secret store; none belongs in Git or deployment logs.
- Bind the preview to loopback as implemented. No public access to the bridge,
  raw chats, media, events, health, approval grants or session provisioning.
  Any private authenticated proxy/tunnel must be separately reviewed; do not
  simply expose the loopback port to the Internet.
- Enroll the owner-device public signing key and unique audience through a
  trusted channel. Keep the private key on the owner device. The private transport implementation uses TLS 1.3, mutual certificate
  validation, exact enrolled certificate pins, and cancellation; the actual
  certificates, private end-to-end tunnel and device enrollment must still be
  authorized and verified. The JARVIS gateway token never authorizes a signature.
- Production rate quotas must survive process restart. Use the explicit durable JARVIS preview and independently encrypted quota
  ledger; legacy preview compositions remain in-memory only. Verify that the
  actual volume cannot silently restore stale or lost quota state.
- Actual operator-authenticated enrollment and pairing remain manual,
  separately authorized operations. No production launcher/automatic QR
  scanning, automatic session import, automatic send retry or unapproved
  deployment is provided by this branch.

## Before any live testing

Record the reviewed branch SHA, successful CI results, chosen host plan and
volume evidence, protected ingress and signer enrollment review, backup/restore
procedure and explicit owner authorization for the specific live test. Until
then, use synthetic tests only and leave OpenWA and main unchanged.

## Synthetic host-volume acceptance probe

Use the reviewed branch on a specifically authorized non-root Linux host.
Choose an existing dedicated mode-0700 scratch parent on the intended volume,
not a real session or quota directory. From the bridge source directory run:

```
node volume-probe.mjs begin /absolute/private/synthetic-scratch
```

Retain the returned receipt independently of the tested volume. The probe
creates a fresh random fixture directory and writes a quota snapshot with a
publicly derived fixture-only key; there are no real credentials, messages or
network connections. After an independently authorized normal host restart
or volume reattachment, run in a fresh process:

```
node volume-probe.mjs verify /absolute/private/synthetic-scratch RECEIPT
```

Success verifies the saved ciphertext digest, both exhausted quotas, and
exclusive writer lock. Failure does not reset or overwrite state. Preserve
failed fixtures for review; clean up only the specific verified synthetic
directory after inspection. CI exercises separate processes, not a host reboot
or storage-provider failure. This probe cannot prove backup/restore rollback
resistance, power-loss guarantees, ACL behavior beyond the Linux checks, or
plan eligibility. Record actual host evidence before enabling a real session.

The cancellation and signed-consent path is regression-tested through real
loopback mutual TLS and an injected synthetic engine, including disconnected
HTTP callers and preview shutdown. This does not enroll an actual owner
or authorize pairing, and the private cross-device path remains unverified.

Before opening the owner-device listener, use the explicit owner-device
preview composition and independently authenticated CA, owner TLS leaf,
bridge TLS leaf and owner signing SPKI SHA-256 pins. Only the owner device
receives the owner TLS and signing private keys. The offline enrollment check
validates those materials but is not itself an identity enrollment or proof
of the human's identity. Use a trusted local console or reviewed local UI;
no remote console approval, automatic certificate issuance or renewal is
installed. Actual enrollment and the private tunnel remain separate steps.

## Small-container deployment package (offline readiness only)

The `package-preview.py` builder creates a deterministic source-only ZIP from
an explicit allowlist, with source SHA-256 manifest, locked Baileys dependency,
synthetic profile and no live startup command. CI verifies the exact archive
contents and installs dependencies and cache inside the published reference
256 MB RAM / quarter-CPU constraints, checking the 400 MB conservative storage
budget. The archive's preflight runs in a read-only, network-disabled container.
The GitHub repository is public; the artifact must contain only reviewed public
source and synthetic values. Never publish real sessions/keys or owner-device
signing material in artifacts. No provider-specific account or deployment
configuration is activated, and the public port must remain unused. Actual
provider account eligibility, terms, cost, private ingress/egress, volume and
resource evidence remain separate prerequisites. No live session launcher,
public domain, tunnel or automatic renewal is authorized by this package.
