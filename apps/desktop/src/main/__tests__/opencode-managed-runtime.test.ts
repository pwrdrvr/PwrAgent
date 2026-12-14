import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { create as createTar } from "tar";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compareOpenCodeVersions } from "../../shared/opencode-setup";
import {
  checkLatestOpenCodeRelease,
  installManagedOpenCodeRuntime,
  isManagedOpenCodeCommand,
  isOpenCodeVersion,
  MANAGED_OPENCODE_ENV,
  OPENCODE_NPM_PACKAGE,
  OPENCODE_NPM_REGISTRY,
  opencodePlatformPackage,
  parseOpenCodeVersionOutput,
  readManagedOpenCodeStatus,
  resetOpenCodeReleaseChecks,
  resolveActiveManagedOpenCodeCommand,
} from "../acp/opencode-managed-runtime";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "pwragent-opencode-test-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function buildFakeNpmTarball(options: {
  binaryName?: string;
  binaryContent?: string;
  extraFiles?: Record<string, string>;
}): Promise<{ bytes: Buffer; integrity: string; sha512: string }> {
  const workDir = await makeTempDir("pwragent-opencode-tar-");
  const pkgRoot = path.join(workDir, "package");
  const binDir = path.join(pkgRoot, "bin");
  await mkdir(binDir, { recursive: true });
  const binaryName = options.binaryName ?? "opencode";
  await writeFile(path.join(binDir, binaryName), options.binaryContent ?? "#!/bin/sh\necho opencode\n", {
    mode: 0o755,
  });
  for (const [relPath, content] of Object.entries(options.extraFiles ?? {})) {
    const full = path.join(pkgRoot, relPath);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  const archivePath = path.join(workDir, "package.tgz");
  await createTar({ gzip: true, cwd: workDir, file: archivePath }, ["package"]);
  const bytes = await readFile(archivePath);
  const sha512 = createHash("sha512").update(bytes).digest("hex");
  const integrity = `sha512-${Buffer.from(sha512, "hex").toString("base64")}`;
  return { bytes, integrity, sha512 };
}

function createNpmMockFetch(options: {
  version: string;
  platformPackage: string;
  tarballBytes: Buffer;
  integrity: string;
  tarballUrl?: string;
}): ReturnType<typeof vi.fn<typeof globalThis.fetch>> {
  const tarballUrl = options.tarballUrl
    ?? `${OPENCODE_NPM_REGISTRY}/${options.platformPackage}/-/${options.platformPackage}-${options.version}.tgz`;
  return vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url === `${OPENCODE_NPM_REGISTRY}/${OPENCODE_NPM_PACKAGE}/latest`) {
      return new Response(JSON.stringify({ version: options.version }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === `${OPENCODE_NPM_REGISTRY}/${options.platformPackage}/${options.version}`) {
      return new Response(
        JSON.stringify({
          name: options.platformPackage,
          version: options.version,
          dist: { tarball: tarballUrl, integrity: options.integrity },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
    if (url === tarballUrl) {
      return new Response(new Uint8Array(options.tarballBytes), {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(options.tarballBytes.length),
        },
      });
    }
    return new Response("not found", { status: 404 });
  });
}

afterEach(async () => {
  resetOpenCodeReleaseChecks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe("opencode-managed-runtime", () => {
  it("maps supported platforms to official OpenCode npm platform packages", () => {
    expect(opencodePlatformPackage("darwin", "arm64")).toBe("opencode-darwin-arm64");
    expect(opencodePlatformPackage("darwin", "x64")).toBe("opencode-darwin-x64");
    expect(opencodePlatformPackage("linux", "arm64")).toBe("opencode-linux-arm64");
    expect(opencodePlatformPackage("linux", "x64")).toBe("opencode-linux-x64");
    expect(opencodePlatformPackage("win32", "x64")).toBe("opencode-windows-x64");
    expect(opencodePlatformPackage("win32", "arm64")).toBeUndefined();
    expect(opencodePlatformPackage("freebsd", "x64")).toBeUndefined();
  });

  it("validates, parses, and compares OpenCode versions", () => {
    expect(isOpenCodeVersion("1.4.2")).toBe(true);
    expect(isOpenCodeVersion("0.0.1")).toBe(true);
    expect(isOpenCodeVersion("01.4.2")).toBe(false);
    expect(isOpenCodeVersion("1.4.2-beta.1")).toBe(false);
    expect(isOpenCodeVersion(" 1.4.2")).toBe(false);

    expect(parseOpenCodeVersionOutput("opencode 1.4.2\n")).toBe("1.4.2");
    expect(parseOpenCodeVersionOutput("1.4.12")).toBe("1.4.12");
    expect(parseOpenCodeVersionOutput("invalid")).toBeUndefined();

    expect(compareOpenCodeVersions("1.4.10", "1.4.2")).toBeGreaterThan(0);
    expect(compareOpenCodeVersions("1.4.2", "1.4.2")).toBe(0);
    expect(compareOpenCodeVersions("1.4.2", "2.0.0")).toBeLessThan(0);
  });

  it("disables OpenCode auto-update for managed runtimes", () => {
    expect(MANAGED_OPENCODE_ENV).toEqual({ OPENCODE_DISABLE_AUTOUPDATE: "true" });
  });

  it("installs, verifies SHA-512, probes version, activates, and reports managed status", async () => {
    const rootDir = await makeTempDir();
    const tarball = await buildFakeNpmTarball({
      binaryName: "opencode",
      binaryContent: "#!/bin/sh\necho '1.4.2'\n",
      extraFiles: { "README.md": "should not be extracted" },
    });
    const fetchMock = createNpmMockFetch({
      version: "1.4.2",
      platformPackage: "opencode-darwin-arm64",
      tarballBytes: tarball.bytes,
      integrity: tarball.integrity,
    });
    const phases: string[] = [];
    const progress = {
      checking: () => phases.push("checking"),
      downloading: () => {
        phases.push("downloading");
        return () => undefined;
      },
      verifying: () => phases.push("verifying"),
      unpacking: () => phases.push("unpacking"),
      activating: () => phases.push("activating"),
      ready: () => phases.push("ready"),
      failed: () => phases.push("failed"),
      idle: () => phases.push("idle"),
    };

    expect(await readManagedOpenCodeStatus({ rootDir, platform: "darwin", arch: "arm64" })).toEqual({
      status: "not-installed",
    });

    const installed = await installManagedOpenCodeRuntime({
      rootDir,
      platform: "darwin",
      arch: "arm64",
      fetch: fetchMock,
      probeVersion: async () => "1.4.2\n",
      progress,
      now: () => 1_700_000_000_000,
    });

    expect(installed.version).toBe("1.4.2");
    expect(isManagedOpenCodeCommand(installed.command, { rootDir })).toBe(true);
    expect(isManagedOpenCodeCommand("/usr/local/bin/opencode", { rootDir })).toBe(false);
    expect(resolveActiveManagedOpenCodeCommand(rootDir)).toBe(installed.command);
    expect(phases).toEqual(["checking", "downloading", "verifying", "unpacking", "activating"]);

    // Only the binary was extracted, not extra tarball files.
    const releaseDir = path.dirname(path.dirname(installed.command));
    expect(await readdir(releaseDir)).not.toContain("README.md");

    const status = await readManagedOpenCodeStatus({ rootDir, platform: "darwin", arch: "arm64" });
    expect(status).toEqual({ status: "installed", runtime: installed });
  });

  it("rejects checksum mismatches, bad version probes, and missing archive binaries without activating", async () => {
    const rootDir = await makeTempDir();
    const tarball = await buildFakeNpmTarball({ binaryContent: "fake-bin" });
    const wrongIntegrity = `sha512-${Buffer.alloc(64, 0xaa).toString("base64")}`;

    await expect(
      installManagedOpenCodeRuntime({
        rootDir,
        platform: "darwin",
        arch: "arm64",
        fetch: createNpmMockFetch({
          version: "1.4.2",
          platformPackage: "opencode-darwin-arm64",
          tarballBytes: tarball.bytes,
          integrity: wrongIntegrity,
        }),
        probeVersion: async () => "1.4.2",
      }),
    ).rejects.toThrow("checksum verification failed");

    await expect(
      installManagedOpenCodeRuntime({
        rootDir,
        platform: "darwin",
        arch: "arm64",
        fetch: createNpmMockFetch({
          version: "1.4.2",
          platformPackage: "opencode-darwin-arm64",
          tarballBytes: tarball.bytes,
          integrity: tarball.integrity,
        }),
        probeVersion: async () => "1.4.1",
      }),
    ).rejects.toThrow("version verification failed");

    // Tarball without package/bin/opencode
    const wrongBinaryTarball = await buildFakeNpmTarball({ binaryName: "other-bin" });
    await expect(
      installManagedOpenCodeRuntime({
        rootDir,
        platform: "darwin",
        arch: "arm64",
        fetch: createNpmMockFetch({
          version: "1.4.2",
          platformPackage: "opencode-darwin-arm64",
          tarballBytes: wrongBinaryTarball.bytes,
          integrity: wrongBinaryTarball.integrity,
        }),
        probeVersion: async () => "1.4.2",
      }),
    ).rejects.toThrow("did not contain package/bin/opencode");

    expect(await readManagedOpenCodeStatus({ rootDir, platform: "darwin", arch: "arm64" })).toEqual({
      status: "not-installed",
    });
  });

  it("caches and coalesces release checks and refreshes when forced or expired", async () => {
    const rootDir = await makeTempDir();
    const tarball = await buildFakeNpmTarball({});
    let version = "1.4.2";
    let calls = 0;
    const fetchMock = vi.fn<typeof globalThis.fetch>(async (input) => {
      calls += 1;
      const inner = createNpmMockFetch({
        version,
        platformPackage: "opencode-darwin-arm64",
        tarballBytes: tarball.bytes,
        integrity: tarball.integrity,
      });
      return await inner(input);
    });
    let currentTime = 10_000;

    // Concurrent callers coalesce to a single metadata pair.
    const [a, b] = await Promise.all([
      checkLatestOpenCodeRelease({
        rootDir,
        platform: "darwin",
        arch: "arm64",
        maxAgeMs: 60_000,
        now: () => currentTime,
        fetch: fetchMock,
      }),
      checkLatestOpenCodeRelease({
        rootDir,
        platform: "darwin",
        arch: "arm64",
        maxAgeMs: 60_000,
        now: () => currentTime,
        fetch: fetchMock,
      }),
    ]);
    expect(a).toEqual({ latestVersion: "1.4.2", checkedAt: 10_000 });
    expect(b).toEqual(a);
    expect(calls).toBe(2); // latest + platformPackage

    // Cached within maxAgeMs.
    version = "1.4.3";
    currentTime = 20_000;
    const cached = await checkLatestOpenCodeRelease({
      rootDir,
      platform: "darwin",
      arch: "arm64",
      maxAgeMs: 60_000,
      now: () => currentTime,
      fetch: fetchMock,
    });
    expect(cached.latestVersion).toBe("1.4.2");
    expect(calls).toBe(2);

    // Forced check (maxAgeMs: 0) fetches new version.
    const fresh = await checkLatestOpenCodeRelease({
      rootDir,
      platform: "darwin",
      arch: "arm64",
      maxAgeMs: 0,
      now: () => currentTime,
      fetch: fetchMock,
    });
    expect(fresh).toEqual({ latestVersion: "1.4.3", checkedAt: 20_000 });
    expect(calls).toBe(4);
  });

  it("upgrades cleanly, prevents silent downgrades, recovers stale locks, and prunes dead old versions", async () => {
    const rootDir = await makeTempDir();
    const v1 = await buildFakeNpmTarball({ binaryContent: "#!/bin/sh\necho 1.0.0\n" });
    const v2 = await buildFakeNpmTarball({ binaryContent: "#!/bin/sh\necho 1.1.0\n" });
    const v3 = await buildFakeNpmTarball({ binaryContent: "#!/bin/sh\necho 1.2.0\n" });

    const install = async (
      version: string,
      tarball: Awaited<ReturnType<typeof buildFakeNpmTarball>>,
      isProcessAlive: (pid: number) => boolean = () => false,
    ) =>
      await installManagedOpenCodeRuntime({
        rootDir,
        platform: "darwin",
        arch: "arm64",
        fetch: createNpmMockFetch({
          version,
          platformPackage: "opencode-darwin-arm64",
          tarballBytes: tarball.bytes,
          integrity: tarball.integrity,
        }),
        probeVersion: async () => version,
        isProcessAlive,
      });

    // Simulate a stale activation lock left behind by a crashed PID.
    const lockDir = path.join(rootDir, ".activate.lock");
    await mkdir(lockDir, { recursive: true });
    await writeFile(path.join(lockDir, "owner.json"), JSON.stringify({ pid: 999_999, createdAt: 1 }));

    const r1 = await install("1.0.0", v1, () => false);
    const r2 = await install("1.1.0", v2, () => false);

    // Mark v1 as held by a dead PID and also create an older v0.9.0 held by a live PID.
    const liveOldDir = path.join(rootDir, "versions", "0.9.0-1111111111111111");
    await mkdir(path.join(liveOldDir, "bin"), { recursive: true });
    await writeFile(path.join(liveOldDir, ".pwragent-use-4242"), "4242\n");

    const deadOldDir = path.join(rootDir, "versions", "0.8.0-2222222222222222");
    await mkdir(path.join(deadOldDir, "bin"), { recursive: true });
    await writeFile(path.join(deadOldDir, ".pwragent-use-5151"), "5151\n");

    // Installing v3 retains active (v3), previous (v2), and live-PID-marked (0.9.0),
    // while pruning unreferenced v1 (if process.pid isn't live in mock) and 0.8.0.
    const r3 = await install("1.2.0", v3, (pid) => pid === 4242);
    expect(r3.version).toBe("1.2.0");

    const remaining = await readdir(path.join(rootDir, "versions"));
    expect(remaining).toContain(path.basename(path.dirname(path.dirname(r3.command))));
    expect(remaining).toContain(path.basename(path.dirname(path.dirname(r2.command))));
    expect(remaining).toContain("0.9.0-1111111111111111");
    expect(remaining).not.toContain("0.8.0-2222222222222222");
    expect(remaining).not.toContain(path.basename(path.dirname(path.dirname(r1.command))));

    // Trying to install an older version (1.1.0) never downgrades active 1.2.0.
    const noDowngrade = await install("1.1.0", v2, (pid) => pid === 4242);
    expect(noDowngrade).toEqual(r3);
    const activeBinaryStat = await stat(r3.command);
    expect(activeBinaryStat.isFile()).toBe(true);
  });

  it("bounds retained versions to active + previous across repeated upgrades in one live process", async () => {
    const rootDir = await makeTempDir();
    const versions = ["1.0.0", "1.1.0", "1.2.0", "1.3.0", "1.4.0"];
    for (const version of versions) {
      const tarball = await buildFakeNpmTarball({ binaryContent: `#!/bin/sh\necho ${version}\n` });
      await installManagedOpenCodeRuntime({
        rootDir,
        platform: "darwin",
        arch: "arm64",
        fetch: createNpmMockFetch({
          version,
          platformPackage: "opencode-darwin-arm64",
          tarballBytes: tarball.bytes,
          integrity: tarball.integrity,
        }),
        probeVersion: async () => version,
        // Current process is alive (realistic single-process Electron upgrade loop).
        isProcessAlive: (pid) => pid === process.pid,
      });
    }

    const remaining = await readdir(path.join(rootDir, "versions"));
    expect(remaining).toHaveLength(2);
    expect(remaining.some((name) => name.startsWith("1.4.0-"))).toBe(true);
    expect(remaining.some((name) => name.startsWith("1.3.0-"))).toBe(true);
  });

  it("rejects an active runtime whose bin/ directory was replaced with a symlink outside versions", async () => {
    if (process.platform === "win32") return;
    const rootDir = await makeTempDir();
    const outsideDir = await makeTempDir();
    const tarball = await buildFakeNpmTarball({ binaryContent: "#!/bin/sh\necho 1.0.0\n" });

    const runtime = await installManagedOpenCodeRuntime({
      rootDir,
      platform: "darwin",
      arch: "arm64",
      fetch: createNpmMockFetch({
        version: "1.0.0",
        platformPackage: "opencode-darwin-arm64",
        tarballBytes: tarball.bytes,
        integrity: tarball.integrity,
      }),
      probeVersion: async () => "1.0.0",
    });

    await writeFile(path.join(outsideDir, "opencode"), "#!/bin/sh\necho 1.0.0\n", { mode: 0o755 });
    const binDir = path.dirname(runtime.command);
    await rm(binDir, { recursive: true, force: true });
    await symlink(outsideDir, binDir);

    expect(await readManagedOpenCodeStatus({ rootDir, platform: "darwin", arch: "arm64" })).toEqual({
      status: "not-installed",
    });
  });
});
