import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { candidateKey, distributionNeeded, materializeRelease, auditChannels, checksumFor, compareVersions, ghJson, releaseAssets, renderPackages, stableVersion, verifyFile, previousRelease, publishedReleases, SOURCE_REPO, TAP_REPO, WINGET_REPO, WINGET_PATH } from "./package-manager-release.mjs";
import { submitChannel } from "./submit-package-manager-release.mjs";

const version = "1.1.4";
const names = [
  `PwrAgent-${version}-arm64.dmg`, `PwrAgent-${version}-universal.dmg`,
  `PwrAgent-${version}-windows-x64-setup.exe`, "PwrAgent-macos-SHA256SUMS", "PwrAgent-windows-SHA256SUMS",
];
const release = {
  tag_name: `v${version}`, draft: false, prerelease: false,
  html_url: `https://github.com/${SOURCE_REPO}/releases/tag/v${version}`,
  assets: names.map((name) => ({ name, size: 3, browser_download_url: `https://github.com/${SOURCE_REPO}/releases/download/v${version}/${name}` })),
};
const hashes = Object.fromEntries(names.slice(0, 3).map((name, index) => [name, String(index + 1).repeat(64)]));
const dirs = [];
afterEach(async () => { vi.unstubAllGlobals(); for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

describe("package manager release inputs", () => {
  it("keeps idle and pending cron audits metadata-only, but reconciles missing channels", () => {
    const audit = { stable: { version }, homebrew: { version, pending: [] }, winget: { version, pending: [] } };
    expect(distributionNeeded(audit, "schedule")).toBe(false);
    audit.winget = { version: null, pending: [{ url: "pending" }] };
    expect(distributionNeeded(audit, "schedule")).toBe(false);
    audit.winget.pending = [];
    expect(distributionNeeded(audit, "schedule")).toBe(true);
    expect(distributionNeeded(audit, "release", "v1.1.3")).toBe(false);
    expect(distributionNeeded(audit, "pull_request")).toBe(true);
  });

  it("reuses only identical digest-pinned candidates, including the upgrade baseline", () => {
    const pinned = { ...release, assets: release.assets.map((asset, id) => ({ ...asset, id, digest: `sha256:${"a".repeat(64)}` })) };
    const key = candidateKey([pinned, pinned]);
    expect(candidateKey([structuredClone(pinned), pinned])).toBe(key);
    for (const patch of [{ id: 99 }, { size: 4 }, { digest: `sha256:${"b".repeat(64)}` }]) {
      const changed = structuredClone(pinned);
      Object.assign(changed.assets[0], patch);
      expect(candidateKey([pinned, changed])).not.toBe(key);
    }
    expect(candidateKey([release])).toBeNull();
  });

  it("materializes repeated candidates without downloads and rejects corrupted cached checksums or installers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "package-release-"));
    dirs.push(dir);
    const sha = createHash("sha256").update("abc").digest("hex");
    const contents = new Map(names.slice(0, 3).map((name) => [name, "abc"]));
    contents.set(names[3], names.slice(0, 2).map((name) => `${sha}  ${name}`).join("\n"));
    contents.set(names[4], `${sha}  ${names[2]}\n`);
    const pinned = { ...release, assets: release.assets.map((asset, id) => ({
      ...asset, id, size: Buffer.byteLength(contents.get(asset.name)),
      digest: `sha256:${createHash("sha256").update(contents.get(asset.name)).digest("hex")}`,
    })) };
    const acquire = vi.fn(async (asset, file) => writeFile(file, contents.get(asset.name)));
    const cache = join(dir, "assets");
    await materializeRelease(pinned, join(dir, "first"), cache, acquire);
    await materializeRelease(pinned, join(dir, "second"), cache, acquire);
    expect(acquire).toHaveBeenCalledTimes(5);
    await writeFile(join(cache, names[3]), "corrupt");
    await expect(materializeRelease(pinned, join(dir, "bad"), cache, acquire)).rejects.toThrow(/mismatch/);
    await writeFile(join(cache, names[3]), contents.get(names[3]));
    await writeFile(join(cache, names[0]), "bad");
    await expect(materializeRelease(pinned, join(dir, "bad"), cache, acquire)).rejects.toThrow(/mismatch/);
    expect(acquire).toHaveBeenCalledTimes(5);
  });

  it("rejects drafts and every unpromoted or suffixed release", () => {
    for (const patch of [{ draft: true }, { prerelease: true }, { tag_name: "v1.1.4-beta.1" }, { tag_name: "1.1.4" }]) {
      expect(() => stableVersion({ ...release, ...patch })).toThrow(/promoted/);
    }
  });

  it("orders minor and patch versions numerically and rejects unknown ordering", () => {
    expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
    expect(compareVersions("1.1.3", "1.1.4")).toBe(-1);
    expect(compareVersions("1.1.4", "1.1.4")).toBe(0);
    expect(() => compareVersions("latest", "1.1.4")).toThrow();
  });

  it("requires all architecture artifacts and refuses aliases or changed sources", () => {
    expect(releaseAssets(release).map((asset) => asset.name)).toEqual(names);
    expect(() => releaseAssets({ ...release, assets: release.assets.slice(1) })).toThrow(/arm64/);
    expect(() => releaseAssets({ ...release, assets: [...release.assets, release.assets[0]] })).toThrow(/exactly one/);
    expect(() => releaseAssets({ ...release, assets: release.assets.map((a) => ({ ...a, browser_download_url: "https://example.com/file" })) })).toThrow(/URL/);
  });

  it("requires an exact unique checksum entry and verifies actual bytes, size and API digest", async () => {
    const sha = createHash("sha256").update("abc").digest("hex");
    expect(checksumFor(`${sha}  installer.exe\r\n`, "installer.exe")).toBe(sha);
    expect(() => checksumFor(`${sha}  installer.exe\n${sha}  installer.exe`, "installer.exe")).toThrow(/duplicate/);
    expect(() => checksumFor(`${sha}  other.exe`, "installer.exe")).toThrow();
    const dir = await mkdtemp(join(tmpdir(), "package-release-"));
    dirs.push(dir);
    const file = join(dir, "installer.exe");
    await writeFile(file, "abc");
    const asset = { name: "installer.exe", size: 3, digest: `sha256:${sha}` };
    expect(await verifyFile(file, asset, sha)).toBe(sha);
    await expect(verifyFile(file, { ...asset, size: 4 }, sha)).rejects.toThrow(/Size/);
    await expect(verifyFile(file, { ...asset, digest: `sha256:${"0".repeat(64)}` }, sha)).rejects.toThrow(/SHA-256/);
    await writeFile(file, "bad");
    await expect(verifyFile(file, asset, sha)).rejects.toThrow(/SHA-256/);
  });

  it("maps Apple Silicon to arm64 and Intel to universal and only advertises Windows x64", () => {
    const files = renderPackages(release, hashes);
    const cask = files["Casks/pwragent.rb"];
    expect(cask).toContain('arch arm: "arm64", intel: "universal"');
    expect(cask).toContain(`sha256 arm:   "${hashes[names[0]]}"`);
    expect(cask).toContain('depends_on macos: :monterey');
    expect(cask).not.toContain("zap trash");
    const installer = files[`${WINGET_PATH}/${version}/PwrDrvr.PwrAgent.installer.yaml`];
    expect(installer.match(/Architecture: x64/g)).toHaveLength(2);
    expect(installer).toContain("Custom: /currentuser");
    expect(installer).toContain("Custom: /allusers");
    expect(installer).not.toContain("Architecture: arm64");
    expect(installer).not.toContain("releases/latest/download");
    expect(() => renderPackages(release, {})).toThrow(/checksums/);
  });

  it("includes exactly one privacy policy URL in the WinGet default locale", () => {
    const files = renderPackages(release, hashes);
    const locale = files[`${WINGET_PATH}/${version}/PwrDrvr.PwrAgent.locale.en-US.yaml`];
    expect(locale.match(/^PrivacyUrl:.*$/gm)).toEqual(["PrivacyUrl: https://pwragent.ai/#privacy"]);
  });

  it("uses the versioned Intel DMG for native releases and retains the Universal upgrade baseline", () => {
    const intelName = `PwrAgent-${version}-x64.dmg`;
    const nativeRelease = {
      ...release,
      assets: release.assets.map((asset) => asset.name === names[1] ? {
        ...asset,
        name: intelName,
        browser_download_url: asset.browser_download_url.replace(names[1], intelName),
      } : asset),
    };
    expect(releaseAssets(nativeRelease)[1].name).toBe(intelName);
    const files = renderPackages(nativeRelease, { ...hashes, [intelName]: "f".repeat(64) });
    const cask = files["Casks/pwragent.rb"];
    expect(cask).toContain('arch arm: "arm64", intel: "x64"');
    expect(cask).toContain(`intel: "${"f".repeat(64)}"`);
    expect(cask).toContain('depends_on macos: :ventura');
    expect(releaseAssets(release)[1].name).toBe(names[1]);
  });

  it("reports authoritative versions and pending links, and propagates API failures", () => {
    const api = (endpoint) => {
      if (/^repos\/[^/]+\/[^/?]+$/.test(endpoint)) return { full_name: endpoint.slice(6), private: false, default_branch: "main" };
      if (endpoint.includes("/commits/")) return { sha: "a".repeat(40) };
      const sourceRelease = (target) => ({ ...release, tag_name: `v${target}`,
        assets: release.assets.map((asset) => ({ ...asset, name: asset.name.replace(version, target),
          browser_download_url: asset.browser_download_url.replaceAll(version, target), digest: `sha256:${hashes[asset.name] ?? "a".repeat(64)}` })),
      });
      const files = (target) => renderPackages(sourceRelease(target), Object.fromEntries(Object.entries(hashes).map(([name, hash]) => [name.replace(version, target), hash])));
      const encode = (content) => ({ encoding: "base64", content: Buffer.from(content).toString("base64") });
      if (endpoint.endsWith("releases/latest")) return release;
      if (endpoint.includes("releases/tags/")) return sourceRelease(endpoint.split("/tags/v")[1]);
      if (endpoint.includes(`${TAP_REPO}/contents`)) return encode(files("1.1.3")["Casks/pwragent.rb"]);
      if (endpoint.includes(`${WINGET_REPO}/contents`)) {
        if (endpoint.includes(".installer.yaml")) return encode(files("1.10.0")[`${WINGET_PATH}/1.10.0/PwrDrvr.PwrAgent.installer.yaml`]);
        return [{ type: "dir", name: "1.9.0" }, { type: "dir", name: "1.10.0" }];
      }
      if (endpoint.startsWith("search/issues")) return { incomplete_results: false, total_count: 1, items: [{ html_url: "https://github.com/example/pull/1", title: "PwrAgent" }] };
      return null;
    };
    const audit = auditChannels(api);
    expect(audit.homebrew.version).toBe("1.1.3");
    expect(audit.winget.version).toBe("1.10.0");
    expect(audit.winget.pending[0].url).toContain("/pull/1");
    expect(() => auditChannels(() => { throw new Error("HTTP 403"); })).toThrow("HTTP 403");
    expect(auditChannels((endpoint) => endpoint.includes("Homebrew/homebrew-cask/contents") ? {} : api(endpoint)).findings).toEqual(expect.arrayContaining([expect.objectContaining({ message: expect.stringMatching(/reconcile ownership/) })]));
    expect(() => auditChannels((endpoint) => endpoint.startsWith("search/")
      ? { incomplete_results: true, total_count: 0, items: [] } : api(endpoint))).toThrow(/Incomplete/);
  });
});

describe("public GitHub reads", () => {
  const response = (status, body, headers = "") => ({
    status: status === 200 ? 0 : 1,
    stdout: `HTTP/2.0 ${status}\r\n${headers}\r\n${JSON.stringify(body)}`,
    stderr: status === 200 ? "" : `gh: request failed (HTTP ${status})`,
  });
  const runtime = (responses) => {
    const calls = [];
    const waits = [];
    let time = 0;
    return {
      env: { GH_TOKEN: "test-write-credential", DISTRIBUTION_READ_TOKEN: "test-read-credential" },
      now: () => time,
      run: (...args) => { calls.push(args); return responses.shift(); },
      sleep: (delay) => { waits.push(delay); time += delay; },
      calls, waits,
    };
  };

  it("uses the separate read credential and falls back without replacing the caller's write token", () => {
    const io = runtime([response(200, { ok: true }), response(200, { ok: true })]);
    ghJson("repos/public/source", false, null, io);
    expect(io.calls[0][2].env.GH_TOKEN).toBe("test-read-credential");
    expect(io.env.GH_TOKEN).toBe("test-write-credential");
    delete io.env.DISTRIBUTION_READ_TOKEN;
    ghJson("repos/public/source", false, null, io);
    expect(io.calls[1][2].env.GH_TOKEN).toBe("test-write-credential");
  });

  it("honors rate-limit reset and Retry-After, and stops after a bounded retry budget", () => {
    const limited = response(429, {}, "Retry-After: 90\r\n");
    const io = runtime([limited, response(200, { ok: true })]);
    expect(ghJson("repos/public/source", false, null, io)).toEqual({ ok: true });
    expect(io.waits).toEqual([90_000]);
    const primary = runtime([response(403, {}, "X-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: 120\r\n"), response(200, {})]);
    ghJson("repos/public/source", false, null, primary);
    expect(primary.waits).toEqual([120_000]);
    const exhausted = runtime([response(429, {}), response(429, {}), response(429, {})]);
    expect(() => ghJson("repos/public/source", true, null, exhausted)).toThrow(/retry later.*absence/);
    expect(exhausted.calls).toHaveLength(3);
    expect(exhausted.waits).toEqual([60_000, 120_000]);
    const longReset = runtime([response(429, {}, "Retry-After: 300\r\n")]);
    expect(() => ghJson("repos/public/source", true, null, longReset)).toThrow(/bounded/);
    expect(longReset.waits).toEqual([]);
  });

  it("treats only an optional 404 as absence and rejects partial, truncated or malformed searches", () => {
    expect(ghJson("repos/public/source", true, null, runtime([response(404, {})]))).toBeNull();
    for (const status of [401, 403, 500]) {
      const io = runtime([response(status, {})]);
      expect(() => ghJson("repos/public/source", true, null, io)).toThrow(`HTTP ${status}`);
      expect(io.calls).toHaveLength(1);
    }
    for (const body of [
      { incomplete_results: true, total_count: 0, items: [] },
      { incomplete_results: false, total_count: 101, items: [] },
      { items: [] },
    ]) {
      expect(() => ghJson("search/code?q=PwrAgent", false, null, runtime([response(200, body)]))).toThrow(/Incomplete/);
    }
    expect(ghJson("search/code?q=PwrAgent", false, null, runtime([
      response(200, { incomplete_results: false, total_count: 0, items: [] }),
    ])).total_count).toBe(0);
  });

  it("paginates complete searches and refuses changing counts, duplicates, caps and missing pages", () => {
    const items = Array.from({ length: 100 }, (_, id) => ({ id }));
    const page = (total_count, items) => ({ incomplete_results: false, total_count, items });
    const io = runtime([response(200, page(101, items)), response(200, page(101, [{ id: 100 }]))]);
    expect(ghJson("search/issues?q=PwrAgent&page=9", false, null, io).items).toHaveLength(101);
    expect(io.calls[0][1].at(-1)).toContain("page=1");
    expect(io.calls[1][1].at(-1)).toContain("page=2");
    for (const pages of [
      [page(101, items), page(102, [{ id: 100 }])],
      [page(101, items), page(101, [{ id: 0 }])],
      [page(101, items), page(101, [])],
      [page(1001, items)],
    ]) {
      expect(() => ghJson("search/code?q=PwrAgent", false, null, runtime(pages.map((body) => response(200, body))))).toThrow(/Incomplete/);
    }
  });

  it("suppresses API debug and sanitizes bounded subprocess failures", () => {
    const io = runtime([{ status: 1, stdout: "", stderr: "private raw details", error: new Error("private raw details") }]);
    io.env.GH_DEBUG = "api";
    expect(() => ghJson("repos/public/source?private-query", false, null, io)).toThrow("gh subprocess failed");
    expect(io.calls[0][2]).toMatchObject({ timeout: 45_000, env: { GH_DEBUG: "" } });
    expect(() => ghJson("repos/public/source", false, null, runtime([{ status: 0, stdout: "HTTP/2.0 200\r\n\r\nnot-json" }]))).toThrow(/Malformed/);
  });

  it.each([
    ["ENOENT", "gh executable not found on PATH"],
    ["EACCES", "gh executable is not executable"],
    ["ETIMEDOUT", "gh command timed out"],
    ["ENOBUFS", "gh response exceeded the output buffer"],
    ["UNKNOWN", "gh subprocess failed"],
  ])("distinguishes %s from HTTP failures without exposing raw diagnostics or retrying", (code, reason) => {
    const io = runtime([{ status: null, stdout: "", stderr: "private raw details HTTP 404",
      error: Object.assign(new Error("private raw details"), { code }) }]);
    expect(() => ghJson("repos/public/source?private-query", true, null, io))
      .toThrow(`GitHub CLI at repos/public/source: ${reason}; read incomplete, do not infer absence`);
    expect(io.calls).toHaveLength(1);
    expect(io.waits).toEqual([]);
  });
});

describe("upgrade baseline release pagination", () => {
  const first = Array.from({ length: 100 }, (_, index) => ({ id: index + 1, tag_name: `v1.1.4-beta.${index}`, prerelease: true, draft: false }));
  const prior = { id: 101, tag_name: "v1.1.3", prerelease: false, draft: false };

  it("selects the previous stable from a later page without fetching release bytes", () => {
    const api = vi.fn((endpoint) => endpoint.includes("/tags/") ? prior : endpoint.endsWith("page=1") ? first : [prior]);
    expect(previousRelease(version, api)).toBe(prior);
    expect(api.mock.calls.filter(([endpoint]) => endpoint.endsWith("page=1"))).toHaveLength(2);
    expect(api.mock.calls.some(([endpoint]) => endpoint.includes("releases/download"))).toBe(false);
  });

  it("rejects duplicated or changed pages and a full bounded traversal", () => {
    expect(() => publishedReleases((endpoint) => endpoint.endsWith("page=1") ? first : [first[0]])).toThrow(/duplicate/);
    let reads = 0;
    expect(() => publishedReleases((endpoint) => {
      if (endpoint.endsWith("page=1")) return reads++ === 0 ? first : first.slice(1);
      return [prior];
    })).toThrow(/changed/);
    expect(() => publishedReleases((endpoint) => {
      const page = Number(endpoint.split("page=").at(-1));
      return first.map((item) => ({ ...item, id: item.id + page * 100 }));
    })).toThrow(/limit/);
  });
});

describe("channel submission", () => {
  const input = { target: TAP_REPO, fork: TAP_REPO, version, files: { "Casks/pwragent.rb": "test" } };
  const noApi = () => { throw new Error("Unexpected external call"); };

  it("reports publication or pending review without duplicate writes", async () => {
    expect((await submitChannel({ ...input, channel: { version, pending: [] } }, noApi, noApi)).state).toBe("published-in-repository");
    const pending = [{ url: "https://github.com/example/pull/1" }];
    expect((await submitChannel({ ...input, channel: { version: null, pending } }, noApi, noApi)).submissions).toEqual(pending);
    await expect(submitChannel({ ...input, channel: { version: "1.2.0", pending: [] } }, noApi, noApi)).rejects.toThrow(/downgrade/);
  });

  it("refuses wrong forks and changed reviewed branches", async () => {
    await expect(submitChannel({ ...input, fork: "example/fork", channel: { version: null, pending: [] } }, () => ({ parent: { full_name: "wrong/repo" } }), noApi)).rejects.toThrow(/must be a fork/);
    const api = (endpoint) => {
      if (endpoint.endsWith(TAP_REPO)) return { default_branch: "main" };
      if (endpoint.includes("git/ref")) return { object: { sha: "head" } };
      return { content: Buffer.from("different").toString("base64") };
    };
    await expect(submitChannel({ ...input, channel: { version: null, pending: [] } }, api, noApi)).rejects.toThrow(/review manually/);
  });
});
