#!/usr/bin/env python3
"""Exercise the rejection paths of the temporary audit exception guard."""

import copy
import datetime
import importlib.util
import json
from pathlib import Path
import shutil
import tempfile
import tomllib
import unittest

SCRIPT = Path(__file__).with_name("check-cargo-audit-exceptions.py")
SPEC = importlib.util.spec_from_file_location("audit_guard", SCRIPT)
GUARD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(GUARD)
OSS = SCRIPT.parent.parent
REVIEW_DATE = datetime.date(2026, 11, 28)


class AuditExceptionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.workspace = Path(self.temp.name)
        self.policy = json.loads(GUARD.POLICY_PATH.read_text())
        paths = ["Cargo.toml", "Cargo.lock", ".cargo/audit.toml",
                 self.policy["docx_reader"]["path"]]
        for relative in paths:
            destination = self.workspace / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(OSS / relative, destination)
        self.packages = tomllib.loads((OSS / "Cargo.lock").read_text())["package"]
        self.version = tomllib.loads((OSS / "Cargo.toml").read_text())["workspace"]["package"]["version"]
        major, minor, _ = self.version.split(".", 2)
        self.next_version = f"{major}.{int(minor) + 1}.0"

    def reject_lock(self, packages, message):
        with self.assertRaisesRegex(ValueError, message):
            GUARD.check_lock(packages, "oss", self.policy, self.version)

    def test_reviewed_workspace_passes(self):
        GUARD.check(self.workspace, "oss", REVIEW_DATE)

    def test_release_version_bump_preserves_reviewed_dependency_path(self):
        runtime = next(p for p in self.packages if p["name"] == "sealtask-client-runtime")
        runtime["version"] = self.next_version
        GUARD.check_lock(self.packages, "oss", self.policy, self.next_version)

    def test_mismatched_runtime_version_fails(self):
        with self.assertRaisesRegex(ValueError, "must match the workspace version"):
            GUARD.check_lock(self.packages, "oss", self.policy, self.next_version)

    def test_registry_runtime_substitution_fails(self):
        runtime = next(p for p in self.packages if p["name"] == "sealtask-client-runtime")
        runtime["source"] = GUARD.REGISTRY
        self.reject_lock(self.packages, "must be the local runtime crate")

    def test_expiry_boundary(self):
        expiry = datetime.date.fromisoformat(self.policy["expires"])
        GUARD.check(self.workspace, "oss", expiry)
        with self.assertRaisesRegex(ValueError, "expired"):
            GUARD.check(self.workspace, "oss", expiry + datetime.timedelta(days=1))

    def add_version(self, name, version):
        # With two versions in the lock, Cargo qualifies references by version.
        current = next(p["version"] for p in self.packages if p["name"] == name)
        for package in self.packages:
            package["dependencies"] = [
                f"{name} {current}" if dependency == name else dependency
                for dependency in package.get("dependencies", [])
            ]
        self.packages.append({"name": name, "version": version})

    def test_reintroduced_bigint_advisory_version_fails(self):
        # RUSTSEC-2026-0387 has no exception any more.
        self.add_version("crypto-bigint", "0.5.5")
        self.reject_lock(self.packages, "unreviewed affected version: crypto-bigint 0.5.5")

    def test_reintroduced_dalek_advisory_version_fails(self):
        # RUSTSEC-2026-0620 has no exception any more.
        self.add_version("curve25519-dalek", "4.1.3")
        self.reject_lock(self.packages, "unreviewed affected version: curve25519-dalek 4.1.3")

    def test_fixed_dalek_version_passes(self):
        self.add_version("curve25519-dalek", "5.2.0")
        GUARD.check_lock(self.packages, "oss", self.policy, self.version)

    def test_new_zip_consumer_fails(self):
        self.packages.append({"name": "extractor", "version": "1.0.0",
                              "dependencies": ["zip 2.6.1"]})
        self.reject_lock(self.packages, "unreviewed dependency path")

    def test_substituted_registry_source_fails(self):
        packages = copy.deepcopy(self.packages)
        next(p for p in packages if p["name"] == "undocx")["checksum"] = "0" * 64
        self.reject_lock(packages, "reviewed registry source")

    def test_zip_before_streaming_fix_fails(self):
        self.packages.append({"name": "zip", "version": "9.0.4"})
        self.reject_lock(self.packages, "unreviewed affected version")

    def test_changed_docx_reader_fails(self):
        path = self.workspace / self.policy["docx_reader"]["path"]
        source = path.read_text()
        self.assertIn(".skip_images()", source)
        path.write_text(source.replace(".skip_images()", ""))
        with self.assertRaisesRegex(ValueError, "DOCX reader changed"):
            GUARD.check(self.workspace, "oss", REVIEW_DATE)

    def test_new_docx_call_site_fails(self):
        path = self.workspace / "crates/client-auth/src/unreviewed.rs"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("use undocx::DocxToMd;\n")
        with self.assertRaisesRegex(ValueError, "DOCX conversion call site"):
            GUARD.check(self.workspace, "oss", REVIEW_DATE)

    def test_retired_ignore_fails(self):
        path = self.workspace / ".cargo/audit.toml"
        path.write_text(path.read_text().replace("ignore = [", 'ignore = ["RUSTSEC-2026-0620",'))
        with self.assertRaisesRegex(ValueError, "unreviewed audit ignore list"):
            GUARD.check(self.workspace, "oss", REVIEW_DATE)

    def test_additional_ignore_fails(self):
        path = self.workspace / ".cargo/audit.toml"
        path.write_text(path.read_text().replace("ignore = [", 'ignore = ["RUSTSEC-2026-0000",'))
        with self.assertRaisesRegex(ValueError, "unreviewed audit ignore list"):
            GUARD.check(self.workspace, "oss", REVIEW_DATE)



if __name__ == "__main__":
    unittest.main()
