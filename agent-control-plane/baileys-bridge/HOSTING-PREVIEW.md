# Small container synthetic readiness package

This archive is built from a reviewed Git commit. It is not a runnable live
WhatsApp deployment. There is no automatic production start command. It does
not contain real sessions, credentials, node_modules, an owner-device signer,
or any account-specific configuration. Its only npm script is a one-shot
synthetic preflight and it opens no listening ports or WhatsApp connections.

## Compatibility reference

The published Bot-Hosting.net free tier specifies 256 MB RAM, 25% CPU, 512 MB
storage, a primary public port, and four-day manual renewal. Its account and
local age eligibility, terms, free tier and payment steps remain for the
eligible operator to review; no account creation/login/terms action, upload,
new service, renewal or payment is authorized by this package. The archive
is generic source-only and specifies a small Node 24 container profile with
a 128 MiB V8 old-space cap; that is not a guarantee of total memory usage.
CI tests the pinned dependency installation and synthetic preflight under a
256,000,000-byte memory limit and 0.25 CPU. A conservative installed source
and dependency budget of 400,000,000 bytes leaves 112 MB for additional
runtime/cache/state overhead; actual disk accounting and live memory are
not certified. The public primary port must remain unused; no public domain,
listener on 0.0.0.0, or reverse-proxy configuration is included.

The manifest records SHA-256 digests and the source commit. It detects
accidental changes, not a hostile actor replacing the archive and manifest.
Verify the reviewed commit and trusted CI run independently. The preflight
runs the locked Baileys import and synthetic auth codec, imports the bridge
without enabling it, and checks the encrypted quota fixture in a temporary
private directory. Keep owner signing and TLS private keys on the owner
device; the cloud package contains neither. Real-volume persistence across
a host restart, backup rollback resistance, non-root directory ownership,
private owner-device and JARVIS connectivity, actual resource usage and
individual owner enrollment remain blocking prerequisites. No real session
may be started while any prerequisite is unknown.
