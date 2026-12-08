#!/usr/bin/env python3
"""Acquire published bytes from their release build, never a release download URL.

This standard-library helper is mirrored in the three product repositories.
The published SHA-256 and size bind an artifact member to the release bytes.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path
from urllib.parse import urlencode

REPOSITORIES = {
    "pwrdrvr/PwrGit": "desktop-release-macos-artifacts",
    "pwrdrvr/PwrSnap": "desktop-release-macos-artifacts",
    "pwrdrvr/PwrAgent": "desktop-release-artifacts",
}
PWRAGENT_REPO = "pwrdrvr/PwrAgent"
STABLE_TAG = r"v\d+\.\d+\.\d+"
PWRAGENT_TAG = STABLE_TAG + r"(?:-(?:alpha|beta|prerelease|rc)\.\d+)?"
ASSET_NAME = r"[A-Za-z0-9._-]+"
LINUX_BUILD_ARCH = {
    "x64": "x64",
    "amd64": "x64",
    "x86_64": "x64",
    "arm64": "arm64",
    "aarch64": "arm64",
}


def api(endpoint):
    return json.loads(subprocess.check_output(["gh", "api", endpoint], text=True))


def pages(endpoint, field, read=api):
    result = []
    separator = "&" if "?" in endpoint else "?"
    for page in range(1, 101):
        rows = read(f"{endpoint}{separator}per_page=100&page={page}")[field]
        result.extend(rows)
        if len(rows) < 100:
            return result
    raise ValueError("Artifact discovery exceeds 100 pages; refusing incomplete results")


def tag_commit(repo, tag, read=api):
    obj = read(f"repos/{repo}/git/ref/tags/{tag}")["object"]
    for _ in range(10):
        if obj["type"] == "commit" and re.fullmatch(r"[a-f0-9]{40}", obj["sha"]):
            return obj["sha"]
        if obj["type"] != "tag":
            break
        obj = read(f"repos/{repo}/git/tags/{obj['sha']}")["object"]
    raise ValueError("Release tag does not resolve to a commit")


def release_builds(repo, tag, sha, read):
    query = urlencode({"head_sha": sha, "status": "success"})
    runs = pages(f"repos/{repo}/actions/workflows/release.yml/runs?{query}", "workflow_runs", read)
    for run in runs:
        if (run.get("head_sha") == sha and run.get("conclusion") == "success"
                and run.get("event") in {"push", "workflow_dispatch"}
                and run.get("head_repository", {}).get("full_name") == repo
                and run.get("path") == ".github/workflows/release.yml"
                and run.get("head_branch") == tag):
            yield run["id"], pages(f"repos/{repo}/actions/runs/{run['id']}/artifacts", "artifacts", read)


def retained_artifact(artifacts, name):
    candidates = [item for item in artifacts if item["name"] == name and not item["expired"]]
    if len(candidates) > 1:
        raise ValueError(f"Ambiguous release build artifact: {name}")
    return candidates[0] if candidates else None


def select_artifact(repo, tag, name, read=api):
    tag_pattern = PWRAGENT_TAG if repo == PWRAGENT_REPO else STABLE_TAG
    if repo not in REPOSITORIES or not re.fullmatch(tag_pattern, tag):
        raise ValueError("Expected a supported PwrDrvr release tag")
    sha = tag_commit(repo, tag, read)
    windows = name.endswith(".exe") or "windows-SHA256SUMS" in name
    names = ["windows-installer"] if windows else [REPOSITORIES[repo]]
    # Older PwrAgent Windows artifacts had seven-day retention; its assembled
    # publication artifact also contains the exact signed installers/checksums.
    if repo == PWRAGENT_REPO:
        linux = re.fullmatch(
            rf"PwrAgent(?:-{re.escape(tag[1:])})?-linux-({'|'.join(LINUX_BUILD_ARCH)})"
            r"\.(?:deb|rpm|pacman|tar\.gz)",
            name,
        )
        if linux:
            names = [f"linux-packages-{LINUX_BUILD_ARCH[linux[1]]}"]
        names.append("release-publish-artifacts")
    for run_id, artifacts in release_builds(repo, tag, sha, read):
        for artifact_name in names:
            selected = retained_artifact(artifacts, artifact_name)
            if selected:
                return {"repository": repo, "run": run_id, "head_sha": sha, "artifact": selected}
    raise ValueError(f"No retained successful release build artifact for {repo} {tag}. "
                     "Restore the original build artifact; release-download fallback is prohibited.")


def preflight_promotion(tag, read=api):
    if not re.fullmatch(STABLE_TAG, tag):
        raise ValueError("Promotion requires a suffix-free PwrAgent tag")
    repo = PWRAGENT_REPO
    sha = tag_commit(repo, tag, read)
    release = read(f"repos/{repo}/releases/tags/{tag}")
    if release["tag_name"] != tag or release["draft"] or not release["prerelease"]:
        raise ValueError(f"Expected a published GitHub prerelease for {tag}")
    required = (REPOSITORIES[repo], "windows-installer", "outpost-release-receipt")
    for run_id, artifacts in release_builds(repo, tag, sha, read):
        if all(retained_artifact(artifacts, name) for name in required):
            if tag_commit(repo, tag, read) != sha:
                raise ValueError("Release tag changed during promotion preflight")
            return run_id
    raise ValueError(f"{tag} requires a completed successful release.yml run retaining "
                     f"{', '.join(required)}. Wait for the original run or restore its artifacts.")


def verify(path, sha256, size):
    digest = hashlib.sha256()
    total = 0
    with Path(path).open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
            total += len(chunk)
    if digest.hexdigest() != sha256 or total != size:
        raise ValueError(f"Build artifact digest/size mismatch: {Path(path).name}")


def extract(archive, name, target, sha256, size):
    # Renaming SHA256SUMS during publication changes its name, not its bytes.
    with zipfile.ZipFile(archive) as bundle:
        matches = [info for info in bundle.infolist() if Path(info.filename).name == name and not info.is_dir()]
        if not matches and "windows-SHA256SUMS" in name:
            matches = [info for info in bundle.infolist() if Path(info.filename).name == "SHA256SUMS" and not info.is_dir()]
        if len(matches) != 1 or matches[0].file_size != size:
            raise ValueError(f"Missing/ambiguous/wrong-size artifact member: {name}")
        info = matches[0]
        if Path(info.filename).is_absolute() or ".." in Path(info.filename).parts or (info.external_attr >> 16) & 0o170000 == 0o120000:
            raise ValueError("Unsafe artifact member")
        with bundle.open(info) as source, Path(target).open("wb") as destination:
            shutil.copyfileobj(source, destination)
    verify(target, sha256, size)


def download_archive(repo, artifact, target):
    # gh handles API authentication/redirects. No release URL is accepted here.
    cache = Path(os.environ.get("BUILD_ARTIFACT_CACHE", ".local/build-artifacts"))
    cache.mkdir(parents=True, exist_ok=True)
    archive = cache / f"{repo.replace('/', '-')}-{artifact['id']}.zip"
    if not archive.exists():
        temporary = archive.with_suffix(".partial")
        try:
            with temporary.open("wb") as destination:
                subprocess.run(["gh", "api", f"repos/{repo}/actions/artifacts/{artifact['id']}/zip"],
                               stdout=destination, check=True)
            temporary.replace(archive)
        finally:
            temporary.unlink(missing_ok=True)
    digest = artifact.get("digest")
    if digest:
        if not re.fullmatch(r"sha256:[a-f0-9]{64}", digest):
            raise ValueError("Invalid Actions artifact archive digest")
        verify(archive, digest[7:], archive.stat().st_size)
    shutil.copyfile(archive, target)


def acquire(url, sha256, size, target, read=api, download=download_archive, *, reuse_output=True):
    match = re.fullmatch(r"https://github.com/(pwrdrvr/(?:PwrGit|PwrSnap|PwrAgent))/releases/download/"
                         rf"({PWRAGENT_TAG})/({ASSET_NAME})", url)
    if not match or not re.fullmatch(r"[a-f0-9]{64}", sha256) or size <= 0:
        raise ValueError("Expected immutable release metadata with SHA-256 and size")
    repo, tag, name = match.groups()
    if repo != PWRAGENT_REPO and not re.fullmatch(STABLE_TAG, tag):
        raise ValueError("Expected a stable release tag")
    target = Path(target)
    if reuse_output and target.exists():
        verify(target, sha256, size)
        return "restored"
    selected = select_artifact(repo, tag, name, read)
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as directory:
        archive = Path(directory) / "artifact.zip"
        temporary = Path(directory) / name
        download(repo, selected["artifact"], archive)
        extract(archive, name, temporary, sha256, size)
        # Detect a moved/deleted tag while acquiring bytes.
        if tag_commit(repo, tag, read) != selected["head_sha"]:
            raise ValueError("Release tag changed during artifact acquisition")
        temporary.replace(target)
    print(f"Verified build artifact: {repo} {tag}; run={selected['run']}; artifact={selected['artifact']['id']}; member={name}")
    return "build-artifact"


def smoke_asset(tag, name, output, read=api, download=download_archive):
    if not re.fullmatch(PWRAGENT_TAG, tag) or not re.fullmatch(ASSET_NAME, name):
        raise ValueError("Expected a PwrAgent release tag and asset name")
    repo = PWRAGENT_REPO
    release = read(f"repos/{repo}/releases/tags/{tag}")
    if release["tag_name"] != tag or release["draft"]:
        raise ValueError(f"Expected a published GitHub release for {tag}")
    matches = [asset for asset in release["assets"] if asset["name"] == name and asset["state"] == "uploaded"]
    if len(matches) != 1:
        raise ValueError(f"Expected one uploaded release asset named {name}")
    asset = matches[0]
    expected_url = f"https://github.com/{repo}/releases/download/{tag}/{name}"
    digest = asset.get("digest") or ""
    if asset["browser_download_url"] != expected_url or not digest.startswith("sha256:"):
        raise ValueError(f"Missing expected release URL or SHA-256 digest for {name}")
    return acquire(expected_url, digest[7:], asset["size"], output, read, download, reuse_output=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--url")
    mode.add_argument("--smoke-asset", nargs=2, metavar=("TAG", "ASSET"))
    mode.add_argument("--preflight-promotion", metavar="TAG")
    parser.add_argument("--sha256")
    parser.add_argument("--size", type=int)
    parser.add_argument("--output")
    args = parser.parse_args()
    try:
        if args.preflight_promotion:
            if any(value is not None for value in (args.sha256, args.size, args.output)):
                parser.error("--preflight-promotion accepts only a tag")
            run_id = preflight_promotion(args.preflight_promotion)
            print(f"Promotion artifacts available: https://github.com/{PWRAGENT_REPO}/actions/runs/{run_id}")
        elif args.smoke_asset:
            if not args.output or args.sha256 is not None or args.size is not None:
                parser.error("--smoke-asset requires --output and obtains SHA-256 and size from release metadata")
            print(smoke_asset(*args.smoke_asset, args.output))
        else:
            if args.sha256 is None or args.size is None or not args.output:
                parser.error("--url requires --sha256, --size and --output")
            print(acquire(args.url, args.sha256, args.size, args.output))
    except (ValueError, subprocess.CalledProcessError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
