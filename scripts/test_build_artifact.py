"""No release HTTP fallback, exact release-build provenance, verified ZIP members."""
import hashlib
import importlib.util
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("artifact", ROOT / "scripts/build-artifact.py")
artifact = importlib.util.module_from_spec(spec)
spec.loader.exec_module(artifact)


class BuildArtifactTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.target = Path(self.temp.name) / "installer.dmg"
        self.payload = b"signed installer"
        self.sha = hashlib.sha256(self.payload).hexdigest()
        self.commit = "a" * 40
        self.run = dict(id=10, head_sha=self.commit, conclusion="success", event="push",
                        path=".github/workflows/release.yml", head_branch="v1.2.3",
                        head_repository=dict(full_name="pwrdrvr/PwrSnap"))
        self.archive = dict(id=20, name="desktop-release-macos-artifacts", expired=False)
        self.url = "https://github.com/pwrdrvr/PwrSnap/releases/download/v1.2.3/PwrSnap-1.2.3-universal.dmg"
        self.calls = []

    def read(self, endpoint):
        self.calls.append(endpoint)
        self.assertNotIn("releases/download", endpoint)
        self.assertNotIn("releases/assets", endpoint)
        if "/git/ref/" in endpoint:
            return dict(object=dict(type="commit", sha=self.commit))
        if "/workflows/" in endpoint:
            return dict(workflow_runs=[self.run])
        return dict(artifacts=[self.archive])

    def download(self, repo, selected, target):
        self.assertEqual(selected["id"], 20)
        with zipfile.ZipFile(target, "w") as bundle:
            bundle.writestr("dist/PwrSnap-1.2.3-universal.dmg", self.payload)

    def acquire(self):
        return artifact.acquire(self.url, self.sha, len(self.payload), self.target, self.read, self.download)

    def test_cold_build_artifact_then_warm_cache_has_no_network(self):
        self.assertEqual(self.acquire(), "build-artifact")
        self.assertEqual(self.target.read_bytes(), self.payload)
        count = len(self.calls)
        self.assertEqual(self.acquire(), "restored")
        self.assertEqual(len(self.calls), count)

    def test_untrusted_failed_wrong_commit_workflow_or_branch_cannot_supply_bytes(self):
        for key, value in [("event", "pull_request"), ("conclusion", "failure"),
                           ("head_sha", "b" * 40), ("path", ".github/workflows/preview-build.yml"),
                           ("head_branch", "main"), ("head_repository", dict(full_name="attacker/fork"))]:
            with self.subTest(key=key):
                original = self.run[key]
                self.run[key] = value
                with self.assertRaisesRegex(ValueError, "fallback is prohibited"):
                    self.acquire()
                self.run[key] = original
        self.assertFalse(self.target.exists())

    def test_expired_missing_artifacts_and_corrupt_cache_fail_closed(self):
        self.archive["expired"] = True
        with self.assertRaisesRegex(ValueError, "fallback is prohibited"):
            self.acquire()
        self.target.write_bytes(b"bad")
        with self.assertRaisesRegex(ValueError, "digest/size mismatch"):
            self.acquire()

    def test_promotion_waits_for_one_successful_run_with_all_required_artifacts(self):
        self.run.update(head_repository=dict(full_name="pwrdrvr/PwrAgent"))
        release = dict(tag_name="v1.2.3", draft=False, prerelease=True)
        archives = [
            dict(id=index, name=name, expired=False)
            for index, name in enumerate(
                ["desktop-release-artifacts", "windows-installer", "outpost-release-receipt"]
            )
        ]

        def read(endpoint):
            if "/releases/tags/" in endpoint:
                return release
            if "/artifacts" in endpoint:
                self.calls.append(endpoint)
                return dict(artifacts=archives)
            return self.read(endpoint)

        # v1.6.3 had its installers attached while the shared workflow was still running.
        self.run["conclusion"] = None
        with self.assertRaisesRegex(ValueError, "completed successful release.yml run"):
            artifact.preflight_promotion("v1.2.3", read)
        self.assertFalse(any("/artifacts" in call for call in self.calls))
        self.run["conclusion"] = "success"
        for archive in archives:
            with self.subTest(expired=archive["name"]):
                archive["expired"] = True
                with self.assertRaisesRegex(ValueError, "restore its artifacts"):
                    artifact.preflight_promotion("v1.2.3", read)
                archive["expired"] = False
        self.assertEqual(artifact.preflight_promotion("v1.2.3", read), self.run["id"])
        with self.assertRaisesRegex(ValueError, "suffix-free"):
            artifact.preflight_promotion("v1.2.3-beta.1", read)

    def smoke_linux(self, name, arch, *, fallback=False):
        tag = "v1.2.3-beta.1"
        self.run.update(head_branch=tag, head_repository=dict(full_name="pwrdrvr/PwrAgent"))
        self.archive["name"] = f"linux-packages-{arch}"
        self.archive["expired"] = fallback
        assembled = dict(id=21, name="release-publish-artifacts", expired=False)
        macos = dict(id=22, name="desktop-release-artifacts", expired=False)
        asset = dict(name=name, state="uploaded", digest=f"sha256:{self.sha}",
                     size=len(self.payload),
                     browser_download_url=f"https://github.com/pwrdrvr/PwrAgent/releases/download/{tag}/{name}")

        def read(endpoint):
            if endpoint == f"repos/pwrdrvr/PwrAgent/releases/tags/{tag}":
                return dict(tag_name=tag, draft=False, assets=[asset])
            if "/artifacts" in endpoint:
                return dict(artifacts=[macos, self.archive, assembled])
            return self.read(endpoint)

        def download(repo, selected, target):
            self.assertEqual(repo, "pwrdrvr/PwrAgent")
            self.assertEqual(selected, assembled if fallback else self.archive)
            with zipfile.ZipFile(target, "w") as bundle:
                bundle.writestr(name, self.payload)

        return lambda: artifact.smoke_asset(tag, name, self.target, read, download), asset

    def test_operator_smoke_routes_published_linux_packages_and_aliases(self):
        versioned_arches = {
            "x64": {"deb": "amd64", "rpm": "x86_64", "pacman": "x64", "tar.gz": "x64"},
            "arm64": {"deb": "arm64", "rpm": "aarch64", "pacman": "aarch64", "tar.gz": "arm64"},
        }
        for arch, formats in versioned_arches.items():
            for extension, versioned_arch in formats.items():
                for name in (f"PwrAgent-1.2.3-beta.1-linux-{versioned_arch}.{extension}",
                             f"PwrAgent-linux-{arch}.{extension}"):
                    with self.subTest(name=name):
                        self.target.unlink(missing_ok=True)
                        smoke, _ = self.smoke_linux(name, arch)
                        self.assertEqual(smoke(), "build-artifact")
                        self.assertEqual(self.target.read_bytes(), self.payload)

    def test_operator_smoke_uses_assembled_archive_if_linux_platform_artifact_expired(self):
        smoke, _ = self.smoke_linux("PwrAgent-linux-x64.deb", "x64", fallback=True)
        self.assertEqual(smoke(), "build-artifact")

    def test_operator_smoke_requires_a_successful_build_even_with_matching_output(self):
        smoke, asset = self.smoke_linux("PwrAgent-1.2.3-beta.1-linux-arm64.deb", "arm64")
        self.target.write_bytes(self.payload)
        self.run["conclusion"] = None
        with self.assertRaisesRegex(ValueError, "No retained successful release build artifact"):
            smoke()
        self.run["conclusion"] = "success"
        self.assertEqual(smoke(), "build-artifact")
        self.assertEqual(self.target.read_bytes(), self.payload)
        asset["digest"] = f"sha256:{'0' * 64}"
        with self.assertRaisesRegex(ValueError, "digest/size mismatch"):
            smoke()

    def test_wrong_bytes_duplicate_and_traversal_members_never_promote(self):
        archive = self.target.with_suffix(".zip")
        name = "PwrSnap-1.2.3-universal.dmg"
        for members in [{name: b"wrong installer!"}, {name: self.payload, "dist/" + name: self.payload},
                        {"../" + name: self.payload}]:
            with self.subTest(members=list(members)):
                with zipfile.ZipFile(archive, "w") as bundle:
                    for path, content in members.items():
                        bundle.writestr(path, content)
                with self.assertRaises(ValueError):
                    artifact.extract(archive, name, self.target, self.sha, len(self.payload))

    def test_annotated_tag_and_moved_tag(self):
        def annotated(endpoint):
            if "/git/ref/" in endpoint:
                return dict(object=dict(type="tag", sha="b" * 40))
            return dict(object=dict(type="commit", sha=self.commit))
        self.assertEqual(artifact.tag_commit("pwrdrvr/PwrSnap", "v1.2.3", annotated), self.commit)
        def moved(repo, selected, target):
            self.download(repo, selected, target)
            self.commit = "c" * 40
        with self.assertRaisesRegex(ValueError, "tag changed"):
            artifact.acquire(self.url, self.sha, len(self.payload), self.target, self.read, moved)
        self.assertFalse(self.target.exists())

    def test_windows_checksum_rename_is_verified(self):
        archive = self.target.with_suffix(".zip")
        with zipfile.ZipFile(archive, "w") as bundle:
            bundle.writestr("SHA256SUMS", self.payload)
        artifact.extract(archive, "PwrAgent-windows-SHA256SUMS", self.target, self.sha, len(self.payload))
        self.assertEqual(self.target.read_bytes(), self.payload)

    def test_homebrew_curl_guard_blocks_release_and_release_asset_api(self):
        for url in [self.url, "https://api.github.com/repos/pwrdrvr/PwrSnap/releases/assets/123"]:
            result = subprocess.run([str(ROOT / "scripts/ci-curl.py"), "-L", url], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("blocked in CI", result.stderr)
