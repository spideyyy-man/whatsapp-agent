import importlib.util
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

spec = importlib.util.spec_from_file_location("package_preview", Path(__file__).with_name("package-preview.py"))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
REV = "1" * 40

class BuildPreviewTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name).resolve()
        self.source = self.base / "src"
        for name in mod.SOURCES.values():
            p = self.source / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text("synthetic fixture", encoding="utf8")
        manifest = {"name": "fixture", "version": "1.0.0", "dependencies": {"@whiskeysockets/baileys": "7.2.4"}, "scripts": {"start": "forbidden fixture"}}
        (self.source / "baileys-bridge/package.json").write_text(json.dumps(manifest))
        (self.source / "baileys-bridge/package-lock.json").write_text(json.dumps({"packages": {"": manifest}}))
        (self.source / "baileys-bridge/never-package-session.fixture").write_text("not real credentials")
        (self.source / "baileys-bridge/.env").write_text("synthetic excluded marker")
    def test_exact_allowlist_and_reproducible_archive(self):
        a, b = self.base / "a.zip", self.base / "b.zip"
        first, second = mod.build(self.source, a, REV), mod.build(self.source, b, REV)
        self.assertEqual(first["sha256"], second["sha256"])
        with zipfile.ZipFile(a) as z:
            self.assertEqual(set(z.namelist()), set(mod.SOURCES) | {mod.MANIFEST})
            self.assertEqual(set(json.loads(z.read("package.json"))["scripts"]), {"preflight"})
            self.assertNotIn("baileys-bridge/.env", z.namelist())
            self.assertNotIn("baileys-bridge/owner-device-service.mjs", z.namelist())
        with self.assertRaises(FileExistsError):
            mod.build(self.source, a, REV)
        self.assertEqual(mod.verify(a, REV), first)
    def test_unexpected_symlink_refused_before_output_creation(self):
        file = self.source / "baileys-bridge/startup.mjs"
        file.unlink()
        file.symlink_to(self.source / "baileys-bridge/.env")
        out = self.base / "fail.zip"
        with self.assertRaises(ValueError):
            mod.build(self.source, out, REV)
        self.assertFalse(out.exists())
    def test_manifest_revision_mismatch_and_added_file_refused(self):
        out = self.base / "test.zip"
        mod.build(self.source, out, REV)
        with self.assertRaises(ValueError):
            mod.verify(out, "2" * 40)
        with zipfile.ZipFile(out, "a") as z:
            z.writestr("unexpected.fixture", "synthetic")
        with self.assertRaises(ValueError):
            mod.verify(out, REV)

if __name__ == "__main__":
    unittest.main()
