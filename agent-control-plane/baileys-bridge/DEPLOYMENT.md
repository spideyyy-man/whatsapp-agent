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
