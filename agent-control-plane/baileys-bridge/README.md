# Local Baileys preview (not a production deployment)

This branch keeps OpenWA and the existing control-plane server unchanged.
The bridge uses a dedicated loopback port (8081 by default), distinct API key,
exact expected owner account, trusted private directory verification and
owner confirmation. `startLocalPreview` is an explicit composition function,
not an automatic launcher. No pairing, network connection or credentials are
used by the synthetic tests. Keep any session files and audit data out of Git.

The transport package is pinned to Baileys 7.2.4. CI resolves dependencies
with install scripts disabled and checks the imported API without creating
a socket. A reproducible dependency lock and production-grade credential
persistence still need review.

The terminal confirmation callback uses the logged-in local OS user's
interactive console, displays the exact account, recipient and escaped
normalized text, and requires a fresh challenge. Non-interactive prompts
deny approval. Do not expose the local approval issuer over HTTP or a tunnel.
The caller must supply a real ACL/ownership verification function and a
metadata-only audit sink. API-key possession alone is never owner approval.

This is not a drop-in replacement for existing Buddy automation: the old
OpenWA caller does not supply individual approval IDs, its self-message and
delete routes are not supported by this preview, and the existing JARVIS
approval UI remains external. Read compatibility remains owner self-chat
only, with bounded Ogg audio. A deployment requires a separate go/no-go review
of the actual session store, dependency lock, account identity and operator
approval path; do not deploy or pair using this branch during CI.
