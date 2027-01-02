import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { brotliCompressSync } from "node:zlib";
import { create as createTar } from "tar";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compareGrokVersions } from "../../shared/grok-setup";
import {
  checkLatestGrokRelease,
  grokPlatformPackage,
  installManagedGrokRuntime,
  isGrokVersion,
  isManagedGrokCommand,
  parseGrokVersionOutput,
  readManagedGrokStatus,
  resetGrokReleaseChecks,
  resolveActiveManagedGrokCommand,
} from "../acp/grok-managed-runtime";

const tempDirs: string[] = [];

afterEach(async () => {
  resetGrokReleaseChecks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pwragent-grok-managed-test-"));
  tempDirs.push(dir);
  return dir;
}

async function buildNpmGrokTarball(params: {
  binaryContent: string;
  binaryName?: string;
}): Promise<{ tarball: Buffer; integrity: string; sha512Hex: string }> {
  const workDir = await makeTempDir();
  const packageBinDir = path.join(workDir, "package", "bin");
  await mkdir(packageBinDir, { recursive: true });
  const brName = `${params.binaryName ?? "grok"}.br`;
  const compressed = brotliCompressSync(Buffer.from(params.binaryContent, "utf8"));
  await writeFile(path.join(packageBinDir, brName), compressed);
  const tgzPath = path.join(workDir, "grok-pkg.tgz");
  await createTar({ gzip: true, cwd: workDir, file: tgzPath }, ["package"]);
  const tarball = await readFile(tgzPath);
  const hash = createHash("sha512").update(tarball);
  const sha512Hex = hash.digest("hex");
  const integrity = `sha512-${Buffer.from(sha512Hex, "hex").toString("base64")}`;
  return { tarball, integrity, sha512Hex };
}

function makeNpmFetch(params: {
  version: string;
  platformPackage: string;
  tarballUrl?: string;
  integrity: string;
  tarball: Buffer;
}) {
  const tarballUrl = params.tarballUrl ?? `https://registry.npmjs.org/${params.platformPackage}/-/${params.platformPackage.split("/")[1]}-${params.version}.tgz`;
  return vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/@xai-official/grok/latest")) {
      return new Response(JSON.stringify({ version: params.version }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.endsWith(`/${params.platformPackage}/${params.version}`)) {
      return new Response(JSON.stringify({
        version: params.version,
        dist: {
          tarball: tarballUrl,
          integrity: params.integrity,
        },
      }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === tarballUrl) {
      return new Response(new Uint8Array(params.tarball), {
        status: 200,
        headers: { "content-length": String(params.tarball.byteLength) },
      });
    }
    return new Response("Not found", { status: 404 });
  });
}

describe("grok-managed-runtime", () => {
  it("maps supported platforms and architectures to SpaceXAI npm packages", () => {
    expect(grokPlatformPackage("darwin", "arm64")).toBe("@xai-official/grok-darwin-arm64");
    expect(grokPlatformPackage("darwin", "x64")).toBe("@xai-official/grok-darwin-x64");
    expect(grokPlatformPackage("linux", "x64")).toBe("@xai-official/grok-linux-x64");
    expect(grokPlatformPackage("linux", "arm64")).toBe("@xai-official/grok-linux-arm64");
    expect(grokPlatformPackage("win32", "x64")).toBe("@xai-official/grok-win32-x64");
    expect(grokPlatformPackage("win32", "arm64")).toBe("@xai-official/grok-win32-arm64");
    expect(grokPlatformPackage("freebsd", "x64")).toBeUndefined();
    expect(grokPlatformPackage("linux", "s390x")).toBeUndefined();
  });

  it("parses official Grok version strings and enforces strict semver ordering", () => {
    expect(parseGrokVersionOutput("grok 1.0.92 (b06756fd6256)\n")).toBe("1.0.92");
    expect(parseGrokVersionOutput("1.2.3")).toBe("1.2.3");
    expect(parseGrokVersionOutput("grok 1.0.4-pwragent.2")).toBe("1.0.4");
    expect(isGrokVersion("1.0.92")).toBe(true);
    expect(isGrokVersion("1.0.92-alpha.1")).toBe(false);
    expect(compareGrokVersions("1.0.92", "1.0.91")).toBeGreaterThan(0);
    expect(compareGrokVersions("1.0.9", "1.0.10")).toBeLessThan(0);
    expect(compareGrokVersions("2.0.0", "1.99.99")).toBeGreaterThan(0);
    expect(compareGrokVersions("1.0.92", "1.0.92")).toBe(0);
  });

  it("identifies only executables inside the managed versions directory", () => {
    const rootDir = path.join(os.tmpdir(), "grok-root-check");
    expect(isManagedGrokCommand(path.join(rootDir, "versions", "1.0.92-0123456789abcdef", "grok"), { rootDir })).toBe(true);
    expect(isManagedGrokCommand(path.join(rootDir, "versions", "..", "grok"), { rootDir })).toBe(false);
    expect(isManagedGrokCommand("/usr/local/bin/grok", { rootDir })).toBe(false);
    expect(isManagedGrokCommand(undefined, { rootDir })).toBe(false);
  });

  it("downloads, SHA-512 verifies, brotli-decompresses, probes, and activates an official Grok release", async () => {
    const rootDir = await makeTempDir();
    const pkg = await buildNpmGrokTarball({ binaryContent: "#!/bin/sh\necho 'grok 1.0.92'\n" });
    const mockFetch = makeNpmFetch({
      version: "1.0.92",
      platformPackage: "@xai-official/grok-darwin-arm64",
      integrity: pkg.integrity,
      tarball: pkg.tarball,
    });

    const installed = await installManagedGrokRuntime({
      rootDir,
      platform: "darwin",
      arch: "arm64",
      fetch: mockFetch,
      probeVersion: async (command) => {
        const content = await readFile(command, "utf8");
        expect(content).toContain("grok 1.0.92");
        return "grok 1.0.92 (b06756fd6256)";
      },
      now: () => 10_000,
    });

    expect(installed.version).toBe("1.0.92");
    expect(isManagedGrokCommand(installed.command, { rootDir })).toBe(true);
    expect(resolveActiveManagedGrokCommand(rootDir)).toBe(installed.command);

    const status = await readManagedGrokStatus({ rootDir, platform: "darwin", arch: "arm64" });
    expect(status).toEqual({ status: "installed", runtime: installed });
  });

  it("rejects a tarball whose SHA-512 does not match npm dist.integrity", async () => {
    const rootDir = await makeTempDir();
    const pkg = await buildNpmGrokTarball({ binaryContent: "real-binary" });
    const tampered = Buffer.concat([pkg.tarball, Buffer.from("tampered")]);
    const mockFetch = makeNpmFetch({
      version: "1.0.92",
      platformPackage: "@xai-official/grok-darwin-arm64",
      integrity: pkg.integrity,
      tarball: tampered,
    });

    await expect(installManagedGrokRuntime({
      rootDir,
      platform: "darwin",
      arch: "arm64",
      fetch: mockFetch,
      probeVersion: async () => "grok 1.0.92",
    })).rejects.toThrow("checksum verification failed");

    const status = await readManagedGrokStatus({ rootDir, platform: "darwin", arch: "arm64" });
    expect(status).toEqual({ status: "not-installed" });
  });

  it("rejects a binary whose --version output does not match the npm release version", async () => {
    const rootDir = await makeTempDir();
    const pkg = await buildNpmGrokTarball({ binaryContent: "wrong-version" });
    const mockFetch = makeNpmFetch({
      version: "1.0.92",
      platformPackage: "@xai-official/grok-darwin-arm64",
      integrity: pkg.integrity,
      tarball: pkg.tarball,
    });

    await expect(installManagedGrokRuntime({
      rootDir,
      platform: "darwin",
      arch: "arm64",
      fetch: mockFetch,
      probeVersion: async () => "grok 1.0.91 (mismatch)",
    })).rejects.toThrow("Grok Build version verification failed");
  });

  it("caches and coalesces npm release checks within maxAgeMs and refreshes when forced", async () => {
    const rootDir = await makeTempDir();
    const pkg = await buildNpmGrokTarball({ binaryContent: "v1" });
    const mockFetch = makeNpmFetch({
      version: "1.0.92",
      platformPackage: "@xai-official/grok-darwin-arm64",
      integrity: pkg.integrity,
      tarball: pkg.tarball,
    });
    let clock = 1_000;

    const [first, second] = await Promise.all([
      checkLatestGrokRelease({ rootDir, platform: "darwin", arch: "arm64", maxAgeMs: 60_000, now: () => clock, fetch: mockFetch }),
      checkLatestGrokRelease({ rootDir, platform: "darwin", arch: "arm64", maxAgeMs: 60_000, now: () => clock, fetch: mockFetch }),
    ]);
    expect(first).toEqual({ latestVersion: "1.0.92", checkedAt: 1_000 });
    expect(second).toEqual(first);
    expect(mockFetch).toHaveBeenCalledTimes(2); // root latest + platform package metadata

    clock = 30_000;
    const cached = await checkLatestGrokRelease({ rootDir, platform: "darwin", arch: "arm64", maxAgeMs: 60_000, now: () => clock, fetch: mockFetch });
    expect(cached).toEqual(first);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const forced = await checkLatestGrokRelease({ rootDir, platform: "darwin", arch: "arm64", maxAgeMs: 0, now: () => clock, fetch: mockFetch });
    expect(forced).toEqual({ latestVersion: "1.0.92", checkedAt: 30_000 });
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it("retains older versions marked by live PIDs while pruning dead unused versions", async () => {
    const rootDir = await makeTempDir();
    const versionsDir = path.join(rootDir, "versions");
    const liveDir = path.join(versionsDir, "1.0.90-aaaaaaaaaaaaaaaa");
    const deadDir = path.join(versionsDir, "1.0.89-bbbbbbbbbbbbbbbb");
    await mkdir(liveDir, { recursive: true });
    await mkdir(deadDir, { recursive: true });
    await writeFile(path.join(liveDir, ".pwragent-use-4242"), "1");
    await writeFile(path.join(deadDir, ".pwragent-use-9999"), "1");

    const pkg = await buildNpmGrokTarball({ binaryContent: "v1.0.92" });
    const mockFetch = makeNpmFetch({
      version: "1.0.92",
      platformPackage: "@xai-official/grok-darwin-arm64",
      integrity: pkg.integrity,
      tarball: pkg.tarball,
    });

    await installManagedGrokRuntime({
      rootDir,
      platform: "darwin",
      arch: "arm64",
      fetch: mockFetch,
      probeVersion: async () => "grok 1.0.92",
      isProcessAlive: (pid) => pid === 4242 || pid === process.pid,
    });

    const entries = await readdir(versionsDir);
    expect(entries).toContain("1.0.90-aaaaaaaaaaaaaaaa");
    expect(entries).not.toContain("1.0.89-bbbbbbbbbbbbbbbb");
    expect(entries.some((name) => name.startsWith("1.0.92-"))).toBe(true);
  });

  it("treats a below-floor managed Grok install as not-installed and refuses to activate a release below 1.0.70", async () => {
    const rootDir = await makeTempDir();
    const releaseDir = "1.0.69-0123456789abcdef";
    const binDir = path.join(rootDir, "versions", releaseDir, "bin");
    await mkdir(binDir, { recursive: true });
    const binPath = path.join(binDir, "grok");
    await writeFile(binPath, "#!/bin/sh\necho grok 1.0.69\n", { mode: 0o755 });
    await writeFile(
      path.join(rootDir, "active.json"),
      JSON.stringify({
        schemaVersion: 1,
        version: "1.0.69",
        releaseDir,
        sha512: "a".repeat(128),
        installedAt: 1_000,
      }),
    );

    await expect(
      readManagedGrokStatus({ rootDir, platform: "darwin", arch: "arm64" }),
    ).resolves.toEqual({ status: "not-installed" });

    const pkg = await buildNpmGrokTarball({ binaryContent: "v1.0.69" });
    const mockFetch = makeNpmFetch({
      version: "1.0.69",
      platformPackage: "@xai-official/grok-darwin-arm64",
      integrity: pkg.integrity,
      tarball: pkg.tarball,
    });
    await expect(
      installManagedGrokRuntime({
        rootDir,
        platform: "darwin",
        arch: "arm64",
        fetch: mockFetch,
        probeVersion: async () => "grok 1.0.69",
      }),
    ).rejects.toThrow("1.0.70");
  });
});
