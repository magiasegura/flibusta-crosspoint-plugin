"""Verify the ZIP the GitHub workflow publishes, independently of source file tests."""

import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts"))

from build_release import build
from crosspoint_contract import PUBLIC_FILES, VERSION_HEADER


class ReleaseTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.plugin = self.root / "flibusta"
        self.plugin.mkdir()
        for name in PUBLIC_FILES:
            shutil.copyfile(ROOT / "flibusta" / name, self.plugin / name)
        self.path = self.plugin / "manifest.json"
        self.manifest = json.loads(self.path.read_bytes())

    def save(self):
        self.path.write_text(json.dumps(self.manifest, ensure_ascii=False), encoding="utf-8")

    def test_only_manifest_version_changes(self):
        self.manifest["version"] = "9.0.12"
        self.save()
        for name in ("config.json", "token.json"):
            (self.plugin / name).write_text("private", encoding="utf-8")
        before = {name: (self.plugin / name).read_bytes() for name in PUBLIC_FILES}
        output = build(self.root)
        self.assertEqual(output.name, "flibusta-crosspoint-9.0.12.zip")
        with ZipFile(output) as archive:
            self.assertEqual(set(archive.namelist()), {"flibusta/" + name for name in PUBLIC_FILES})
            device = json.loads(archive.read("flibusta/device.json"))
            for action in (device["auth"]["request"], device["browse"], device["download"]):
                self.assertEqual(action["headers"][VERSION_HEADER], "9.0.12")
            self.assertEqual(archive.read("flibusta/README.md").splitlines()[0], b"Flibusta 9.0.12")
        self.assertEqual(before, {name: (self.plugin / name).read_bytes() for name in PUBLIC_FILES})

    def test_invalid_ui_never_produces_an_archive(self):
        for section, key, value in [
            ("home", "books", 17), ("home", "show_intro", "true"),
            ("hints", "login", ["Incomplete"]), ("errors", "page", None),
        ]:
            with self.subTest(key=key):
                obj = self.manifest["ui"][section]
                previous = obj.pop(key)
                if value is not None:
                    obj[key] = value
                self.save()
                with self.assertRaises((ValueError, KeyError)):
                    build(self.root)
                self.assertFalse((self.root / "dist").exists())
                obj[key] = previous
