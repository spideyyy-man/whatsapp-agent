# Local Baileys preview (not a production deployment)

This branch keeps OpenWA and the existing control-plane server unchanged.
The bridge uses a dedicated loopback port (8081 by default), distinct API key,
exact expected owner account, trusted private directory verification and
owner confirmation. `startLocalPreview` is an explicit composition function,
not an automatic launcher. No pairing, network connection or credentials are
used by the synthetic tests. Keep any session files and audit data out of Git.

The transport package is pinned to Baileys 7.2.4 with a CI-generated
package-lock.json. CI uses npm ci with install scripts disabled and exercises
the imported API and actual binary codec with temporary synthetic fixtures.
No socket is created. Production-grade credential persistence still needs review.

The encrypted snapshot primitive provides owner-bound AES-256-GCM storage,
a single-writer lease, bounded data, atomic file replacement and a fail-closed
write queue. It is wired into an encrypted Baileys auth adapter that restores
only an existing, registered snapshot bound to the expected owner; no plaintext
multi-file fallback or automatic pairing. CI tests only synthetic data. The caller
must verify directory ACLs and supply an external 32-byte session key, distinct
from the API key; offline provisioning accepts only an explicitly supplied registered state object, and key management remains external. Stale locks require operator review;
no automatic lock deletion or migration of existing credentials. Filesystem
power-loss behavior (especially Windows/network volumes) and backup/restore
must be validated before production. Credential-save failures now stop the
engine rather than reconnecting with uncertain state.

The terminal confirmation callback uses the logged-in local OS user's
interactive console, displays the exact account, recipient and escaped
normalized text, and requires a fresh challenge. Non-interactive prompts
deny approval. Do not expose the local approval issuer over HTTP or a tunnel.
The caller must supply a real ACL/ownership verification function, a separately managed session key and a
metadata-only audit sink. API-key possession alone is never owner approval.

This is not a drop-in replacement for existing Buddy automation: the old
OpenWA caller does not supply individual approval IDs, its self-message and
delete routes are not supported by this preview, and the existing JARVIS
approval UI remains external. Read compatibility remains owner self-chat
only, with bounded Ogg audio. A deployment requires a separate go/no-go review
of the actual session store, dependency lock, account identity and operator
approval path; do not deploy or pair using this branch during CI.

## Headless approval boundary (experimental)

A trusted host can explicitly compose startSignedOwnerPreview with a pinned
Ed25519 owner public key, unique deployment audience and a requestProof callback.
The verifier sends a fresh, expiring challenge bound to the exact account,
recipient JID, displayed name and normalized text. The external owner device
must authenticate the owner, safely display all fields and explicitly approve
before signing ownerApprovalBytes(challenge). It must return only the decision
and canonical base64url signature. A denial, missing/incorrect key, modified
intent, replay, timeout or broker failure denies approval. No terminal or
boolean fallback is used by this composition. Existing single-use grants,
recipient restrictions and send quotas remain in place.

This verifier does not itself enroll an owner or provide a public approval HTTP
endpoint. A separate owner-device signer and loopback mutual-TLS proof transport
are described below. Keep challenge contents confidential; do not log them.
The bridge continues to bind to loopback, and the existing JARVIS UI is not wired here.
A real operator-side signing application, transport/key enrollment and review
are prerequisites to a cloud deployment.

## Offline provisioning and volume preflight

provisionBaileysAuthState is a separate, explicit operator-only function.
It accepts an already registered owner-bound state object, validates the exact
serialized snapshot using the same parser as recovery, and requires both a
trusted private-directory verifier and an explicit affirmative operator
authorization callback. It never obtains credentials, pairs a device, reads
a source file, logs secrets, opens a socket or overwrites an existing snapshot.
Failures must be reviewed instead of automatically retried. Do not invoke it
from the HTTP bridge, and do not use real session state in CI.

verifyLinuxPrivateDirectory checks a canonical non-root-owned 0700 directory,
ancestor ownership and write permissions, and symlink rejection using Linux
filesystem metadata. The actual service volume's persistence, ACL behavior,
single-writer guarantee and backup/restore still require host verification.
The branch's Linux CI checks only temporary synthetic fixtures; it does not
certify any external hosting volume. Windows still requires an independent
ACL verifier. Neither helper installs a launcher or provisions hosting.

## JARVIS gateway compatibility (signed preview only)

The existing JARVIS client (backend/jarvis/tools/whatsapp.py) speaks
GET /api/gateway/whatsapp/contacts?q=... and POST /api/gateway/whatsapp/send
with X-Gateway-Token and {to,text,source:"jarvis"}. The optional
startJarvisSignedOwnerPreview composition implements only those two routes;
it requires a separate gateway token, pinned owner public key and trusted
signed proof provider. It listens on the existing dedicated loopback preview
port, not the OpenWA/control-plane ports. The gateway token cannot access
the API-key routes or obtain approval IDs.

The JARVIS app continues its own per-message approval. Its current name lookup
can re-resolve before execution; the separate signed bridge prompt always
shows the exact recipient JID and entire normalized message, and will not send
without a valid signature. The bridge checks named existing individual chats
again immediately before dispatch, shares the original send quota across both
API surfaces, and bounds the number of approval prompts as well. No request
body can provide a grant or indicate that a JARVIS approval is sufficient.
The legacy response is only {ok:true,to:name}. There is no automatic retry.

No JARVIS main-branch edits are needed to use its existing configurable
gateway URL/token file later, but do not switch its configuration during CI.
The current JARVIS approval UI has not been upgraded to become the external signer;
the separate trusted proof provider and transport still require enrollment and
operator review. Synthetic tests exercise the exact client's HTTP contract.

## Separate owner-device signer (no network listener)

createOwnerDeviceSigner is the counterpart to createSignedOwnerConfirmation.
It requires a separately enrolled private Ed25519 KeyObject and pins the owner
and deployment audience. It validates each challenge, copies the exact intent
before displaying it, refuses expired/foreign/replayed challenges, signs only
after explicit affirmative owner confirmation, and refuses late/cancelled or
concurrent requests. The default uses the existing trusted local terminal UI.
Do not install the private key on the bridge or expose this callback as a model
tool or unauthenticated endpoint. Neither key enrollment, authenticating a
remote operator device nor the private transport is implemented in this module.
CI uses generated disposable fixture key pairs and never stores real keys.

## Restart-safe quota preview

startDurableJarvisSignedOwnerPreview requires a separately provisioned,
private quota directory (not the session directory or its ancestor/child)
and independent 32-byte key. provisionRateLedger is explicit and requires
operator authorization plus private-directory verification; it never replaces
existing state. Missing, tampered, locked, malformed or unreadable quota state
blocks startup, while write failures or backward clock movement fail closed.
Both send endpoints share the same atomic send reservations and the JARVIS
gateway has a separate prompt quota. Reservations count before dispatch even
when delivery is ambiguous. No message text, recipient or approval ID is stored.
The old local-preview compositions remain in-memory synthetic/local previews
only. The durable variant is not production authorization: the real volume
must prevent rollback or loss of quota records and be separately reviewed.

## Authenticated private owner-proof transport

createOwnerProofServer explicitly binds the owner-device signer to loopback
only when listenOwnerProofServer is called. createOwnerProofClient accepts a
fixed loopback HTTPS endpoint; both TLS peers require enrolled certificates,
trusted CA validation and exact leaf certificate pins. The client also keeps
normal TLS hostname verification, disallows redirects, limits response size
and observes challenge cancellation. The owner service rejects unauthorized
peers before displaying prompts, bounds input size and concurrent work, and
never sends its private signing key. Use startPrivateTransportDurableJarvisPreview
to combine this transport with durable quotas and the signed per-message gate.
No automatic tunnel, certificate enrollment, key loading, service installer,
public bind, pairing or real connection is included. Linux CI generates
disposable certificates in a temporary directory and tests loopback mutual
TLS—these are not enrolled credentials or an external hosting test.

Approval cancellation now flows from a disconnected JARVIS HTTP caller or
preview revocation through the local policy, signed verifier, mutual TLS
client and owner-device terminal prompt. A cancelled or late response cannot
mint a grant; a provider that ignores cancellation cannot accumulate new
prompts. The Linux CI suite exercises this chain with a disposable local CA,
a fake engine, independent synthetic quotas and the real loopback HTTPS
transport. No actual WhatsApp connection or device enrollment is needed.

## Explicit owner-device preview composition

`verifyOwnerDeviceEnrollment` performs an offline check of public pins, the
private CA, distinct server/client certificates, certificate validity and
roles, loopback SAN, TLS key match and the independent Ed25519 signing key.
It returns only public digests. `startOwnerDeviceApprovalPreview` requires
explicit preview authorization and a dedicated loopback port (0 requests an
OS-selected test port). It composes the existing signer and proof server,
propagates stop to any in-flight prompt and closes its own sockets. It does
not generate or enroll credentials, read secret files, discover devices,
provision tunnels or start a WhatsApp session. Enrollment fingerprints must
be authenticated independently, not simply accepted from a peer. The current
preview supports one self-signed private CA and directly issued distinct leaf
certificates; certificate renewal and the real owner-device secret store and
local human authentication still need operator review.

## Connection and media cancellation

Connection invalidation (transient disconnect, logout, storage failure or stop)
revokes outstanding and reserved grants and aborts in-flight approval prompts.
A return to the same account requires new owner consent. Media has a single
deadline covering both download setup and stream consumption. A reset cancels
the response and destroys any available stream; an uncooperative provider
retains the single-flight slot until it settles rather than accumulating work.
The synthetic tests use only fake sockets and in-memory streams. These checks
do not establish real network responsiveness or live service readiness.
