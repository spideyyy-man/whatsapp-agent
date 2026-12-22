"""Build a source-only, synthetic readiness ZIP from an explicit allowlist.

No environment credentials, real session paths, third-party binaries, private
owner signer/service, .git, node_modules, or account-specific config are read.
The archive is not an authorized live deployment and has no start script.
"""
import argparse
import hashlib
import json
import re
import stat
import zipfile
from pathlib import Path

BRIDGE = (
    "compat.mjs", "connection.mjs", "dependency.mjs", "dependency-check.mjs",
    "encrypted-auth.mjs", "encrypted-session.mjs", "http.mjs",
    "local-message-policy.mjs", "message-contract.mjs", "owner-proof-transport.mjs",
    "private-volume.mjs", "rate-ledger.mjs", "read-model.mjs", "runtime.mjs",
    "signed-owner-approval.mjs", "socket.mjs", "startup.mjs",
    "terminal-approval.mjs", "volume-probe.mjs",
)
SOURCES = {
    **{"baileys-bridge/" + f: "baileys-bridge/" + f for f in BRIDGE},
    "whatsapp-gateway.mjs": "whatsapp-gateway.mjs",
    "package-lock.json": "baileys-bridge/package-lock.json",
    "package.json": "baileys-bridge/package.json",
    "hosting-preview-profile.json": "baileys-bridge/hosting-preview-profile.json",
    "synthetic-preflight.mjs": "baileys-bridge/synthetic-preflight.mjs",
    "README.md": "baileys-bridge/HOSTING-PREVIEW.md",
}
MANIFEST = "preview-manifest.json"

def regular(root, relative):
    p = root / relative
    info = p.lstat()
    if p.resolve() != p or not stat.S_ISREG(info.st_mode) or info.st_size > 1024 * 1024:
        raise ValueError("Non-regular or unexpected source file")
    return p.read_bytes()

def encode(value):
    return (json.dumps(value, sort_keys=True, indent=2) + "\n").encode()

def digest(data):
    return hashlib.sha256(data).hexdigest()

def build(source, output, revision):
    if not re.fullmatch(r"[0-9a-f]{40}", revision):
        raise ValueError("Expected reviewed source commit SHA")
    root = Path(source).resolve(strict=True)
    items = {dest: regular(root, src) for dest, src in SOURCES.items()}
    pkg = json.loads(items["package.json"])
    lock = json.loads(items["package-lock.json"])
    if pkg.get("dependencies") != {"@whiskeysockets/baileys": "7.2.4"} or lock["packages"][""].get("dependencies") != pkg["dependencies"]:
        raise ValueError("Unexpected dependency contract")
    # Never inherit an executable start/install script from a larger project.
    pkg["scripts"] = {"preflight": "node --max-old-space-size=128 synthetic-preflight.mjs"}
    if any(k in pkg for k in ("main", "bin", "exports")):
        raise ValueError("Unexpected package entrypoint")
    items["package.json"] = encode(pkg)
    items[MANIFEST] = encode({"version": 1, "mode": "synthetic-preflight", "sourceCommit": revision,
                             "files": {name: digest(data) for name, data in sorted(items.items())}})
    # Exclusive output creation: never overwrite a prior reviewed package.
    with Path(output).open("xb") as raw, zipfile.ZipFile(raw, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name, data in sorted(items.items()):
            entry = zipfile.ZipInfo(name, (2020, 1, 1, 0, 0, 0))
            entry.create_system = 3
            entry.external_attr = (stat.S_IFREG | 0o644) << 16
            entry.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(entry, data)
    return verify(output, revision)

def verify(output, revision):
    with zipfile.ZipFile(output) as archive:
        names = archive.namelist()
        if len(names) != len(set(names)) or set(names) != set(SOURCES) | {MANIFEST}:
            raise ValueError("Unexpected or duplicate archive file")
        record = json.loads(archive.read(MANIFEST))
        if record.get("mode") != "synthetic-preflight" or record.get("sourceCommit") != revision or record.get("version") != 1:
            raise ValueError("Unexpected archive provenance")
        expected = {name: digest(archive.read(name)) for name in SOURCES}
        if record.get("files") != expected:
            raise ValueError("Archive integrity mismatch")
        if archive.testzip() is not None:
            raise ValueError("Archive CRC failed")
    return {"files": len(names), "archiveBytes": Path(output).stat().st_size,
            "sha256": digest(Path(output).read_bytes()), "sourceCommit": revision}

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", required=True)
    parser.add_argument("--revision", required=True)
    args = parser.parse_args()
    print(json.dumps(build(Path(__file__).resolve().parent.parent, args.output, args.revision), sort_keys=True))
