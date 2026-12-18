import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { brotliCompressSync } from "node:zlib";
import { create as createTar } from "tar";
import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkLatestGrokRelease,
  GROK_NPM_PACKAGE,
  GROK_NPM_REGISTRY,
  grokPlatformPackage,
  installManagedGrokRuntime,
  readManagedGrokStatus,
  resetGrokReleaseChecks,
} from "../acp/grok-managed-runtime";

const tempDirs: string[] = [];

afterEach(() => {
  resetGrokReleaseChecks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function buildNpmTarball(
  dir: string,
  version: string,
  options?: { compressed?: boolean; corruptBrotli?: boolean; emptyArchive?: boolean },
): Promise<{ tgz: Buffer; sha512: string }> {
  const srcDir = path.join(dir, `src-${version}-${Math.random().toString(16).slice(2)}`);
  const binDir = path.join(srcDir, "package", "bin");
  await mkdir(binDir, { recursive: true });
  if (options?.emptyArchive) {
    await writeFile(path.join(srcDir, "package", "README.md"), "empty");
  } else {
    const payload = Buffer.from(`#!/bin/sh\necho "grok ${version}"\n`, "utf8");
    if (options?.compressed === false) {
      await writeFile(path.join(binDir, "grok"), payload);
    } else {
      const compressed = options?.corruptBrotli
        ? Buffer.from("not-valid-brotli-data", "utf8")
        : brotliCompressSync(payload);
      await writeFile(path.join(binDir, "grok.br"), compressed);
    }
  }
  const tgzPath = path.join(dir, `pkg-${version}-${Math.random().toString(16).slice(2)}.tgz`);
  await createTar({ gzip: true, file: tgzPath, cwd: srcDir }, ["package"]);
  const { readFile } = await import("node:fs/promises");
  const tgz = await readFile(tgzPath);
  const sha512 = createHash("sha512").update(tgz).digest("base64");
  return { tgz, sha512 };
}

function mockNpmFetch(params: {
  platformPackage: string;
  version: string;
  tgz: Buffer;
  integrity: string;
  failStatus?: number;
}): typeof globalThis.fetch {
  const tarballUrl = `${GROK_NPM_REGISTRY}/${params.platformPackage}/-/grok-${params.version}.tgz`;
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (params.failStatus) {
      return new Response("upstream failure", { status: params.failStatus });
    }
    if (url === `${GROK_NPM_REGISTRY}/${GROK_NPM_PACKAGE}/latest`) {
      return new Response(JSON.stringify({ version: params.version }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === `${GROK_NPM_REGISTRY}/${params.platformPackage}/${params.version}`) {
      return new Response(
        JSON.stringify({
          version: params.version,
          dist: { tarball: tarballUrl, integrity: params.integrity },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === tarballUrl) {
      return new Response(new Uint8Array(params.tgz), {
        status: 200,
        headers: { "content-length": String(params.tgz.length) },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof globalThis.fetch;
}

describe("Managed Grok runtime lifecycle invariants", () => {
  it("keeps a live process's discovered managed runtime on disk across subsequent upgrades", async () => {
    // Promise: if Process A starts up and discovers an already-installed managed
    // runtime via readManagedGrokStatus, Process B upgrading twice must NOT prune
    // Process A's binary while Process A is still alive.
    const root = mkdtempSync(path.join(os.tmpdir(), "grok-mbt-"));
    tempDirs.push(root);
    const work = mkdtempSync(path.join(os.tmpdir(), "grok-mbt-work-"));
    tempDirs.push(work);
    const platform = "darwin" as const;
    const arch = "arm64";
    const platformPackage = grokPlatformPackage(platform, arch)!;

    const livePids = new Set<number>([process.pid]);
    const isProcessAlive = (pid: number) => livePids.has(pid);

    const v1 = await buildNpmTarball(work, "1.0.90");
    const r1 = await installManagedGrokRuntime({
      rootDir: root,
      platform,
      arch,
      fetch: mockNpmFetch({ platformPackage, version: "1.0.90", tgz: v1.tgz, integrity: `sha512-${v1.sha512}` }),
      probeVersion: async () => "grok 1.0.90",
      isProcessAlive,
    });
    // Simulate Process A exiting and a fresh Process B starting up and
    // discovering 1.0.90 via readManagedGrokStatus.
    const v1Dir = path.dirname(path.dirname(r1.command));
    for (const file of await readdir(v1Dir)) {
      if (file.startsWith(".pwragent-use-")) {
        rmSync(path.join(v1Dir, file), { force: true });
      }
    }
    resetGrokReleaseChecks();
    const read = await readManagedGrokStatus({ rootDir: root, platform, arch });
    expect(read).toEqual({ status: "installed", runtime: r1 });

    // Now upgrade twice: 1.0.90 -> 1.0.91 -> 1.0.92.
    // 1.0.90 is no longer `previous`, so ONLY its live use marker protects it!
    const v2 = await buildNpmTarball(work, "1.0.91");
    await installManagedGrokRuntime({
      rootDir: root,
      platform,
      arch,
      fetch: mockNpmFetch({ platformPackage, version: "1.0.91", tgz: v2.tgz, integrity: `sha512-${v2.sha512}` }),
      probeVersion: async () => "grok 1.0.91",
      isProcessAlive,
    });
    const v3 = await buildNpmTarball(work, "1.0.92");
    await installManagedGrokRuntime({
      rootDir: root,
      platform,
      arch,
      fetch: mockNpmFetch({ platformPackage, version: "1.0.92", tgz: v3.tgz, integrity: `sha512-${v3.sha512}` }),
      probeVersion: async () => "grok 1.0.92",
      isProcessAlive,
    });

    expect(existsSync(r1.command)).toBe(true);
  });

  it("preserves sibling use markers and keeps an intact same-digest directory in place on reinstall", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "grok-mbt-reinstall-"));
    tempDirs.push(root);
    const work = mkdtempSync(path.join(os.tmpdir(), "grok-mbt-reinstall-work-"));
    tempDirs.push(work);
    const platform = "darwin" as const;
    const arch = "arm64";
    const platformPackage = grokPlatformPackage(platform, arch)!;

    const v1 = await buildNpmTarball(work, "1.0.92");
    const livePids = new Set<number>([process.pid, 999_991]);
    const isProcessAlive = (pid: number) => livePids.has(pid);

    const first = await installManagedGrokRuntime({
      rootDir: root,
      platform,
      arch,
      fetch: mockNpmFetch({ platformPackage, version: "1.0.92", tgz: v1.tgz, integrity: `sha512-${v1.sha512}` }),
      probeVersion: async () => "grok 1.0.92",
      isProcessAlive,
    });
    const releaseDir = path.dirname(path.dirname(first.command));
    const siblingMarker = path.join(releaseDir, ".pwragent-use-999991");
    await writeFile(siblingMarker, "999991\n", "utf8");
    const { statSync } = await import("node:fs");
    const dirInodeBefore = statSync(releaseDir).ino;

    const reinstalled = await installManagedGrokRuntime({
      rootDir: root,
      platform,
      arch,
      fetch: mockNpmFetch({ platformPackage, version: "1.0.92", tgz: v1.tgz, integrity: `sha512-${v1.sha512}` }),
      probeVersion: async () => "grok 1.0.92",
      isProcessAlive,
    });
    expect(reinstalled).toEqual(first);
    expect(statSync(releaseDir).ino).toBe(dirInodeBefore);
    expect(existsSync(siblingMarker)).toBe(true);
  });

  it("keeps a newer version published concurrently by another process instead of downgrading active.json", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "grok-mbt-race-"));
    tempDirs.push(root);
    const work = mkdtempSync(path.join(os.tmpdir(), "grok-mbt-race-work-"));
    tempDirs.push(work);
    const platform = "darwin" as const;
    const arch = "arm64";
    const platformPackage = grokPlatformPackage(platform, arch)!;

    const v91 = await buildNpmTarball(work, "1.0.91");
    const v92 = await buildNpmTarball(work, "1.0.92");

    // Process A starts installing 1.0.91. Before it reaches activation, Process B
    // finishes activating 1.0.92 in the same root directory.
    const resultA = await installManagedGrokRuntime({
      rootDir: root,
      platform,
      arch,
      fetch: mockNpmFetch({ platformPackage, version: "1.0.91", tgz: v91.tgz, integrity: `sha512-${v91.sha512}` }),
      probeVersion: async () => {
        // Simulate Process B activating 1.0.92 while Process A is still probing 1.0.91.
        const versionDir = path.join(root, "versions", `1.0.92-${Buffer.from(v92.sha512, "base64").toString("hex").slice(0, 16)}`);
        const binDir = path.join(versionDir, "bin");
        await mkdir(binDir, { recursive: true });
        await writeFile(path.join(binDir, "grok"), "#!/bin/sh\necho grok 1.0.92\n", { mode: 0o755 });
        await writeFile(
          path.join(root, "active.json"),
          JSON.stringify({
            schemaVersion: 1,
            version: "1.0.92",
            releaseDir: path.basename(versionDir),
            sha512: Buffer.from(v92.sha512, "base64").toString("hex"),
            installedAt: Date.now(),
          }),
          "utf8",
        );
        return "grok 1.0.91";
      },
    });

    expect(resultA.version).toBe("1.0.92");
    const status = await readManagedGrokStatus({ rootDir: root, platform, arch });
    expect(status).toMatchObject({ status: "installed", runtime: { version: "1.0.92" } });
  });

  it("extracts uncompressed fallback binaries if SpaceXAI omits .br", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "grok-mbt-plain-"));
    tempDirs.push(root);
    const work = mkdtempSync(path.join(os.tmpdir(), "grok-mbt-plain-work-"));
    tempDirs.push(work);
    const platform = "darwin" as const;
    const arch = "arm64";
    const platformPackage = grokPlatformPackage(platform, arch)!;

    const plain = await buildNpmTarball(work, "1.0.95", { compressed: false });
    const runtime = await installManagedGrokRuntime({
      rootDir: root,
      platform,
      arch,
      fetch: mockNpmFetch({ platformPackage, version: "1.0.95", tgz: plain.tgz, integrity: `sha512-${plain.sha512}` }),
      probeVersion: async () => "grok 1.0.95",
    });
    expect(runtime.version).toBe("1.0.95");
    expect(existsSync(runtime.command)).toBe(true);
  });

  it("never corrupts or downgrades the active version across arbitrary install/failure sequences", async () => {
    type Step =
      | { kind: "install"; patch: number }
      | { kind: "fail"; patch: number; mode: "http" | "checksum" | "brotli" | "version" | "missing" }
      | { kind: "check"; patch: number; advanceMs: number };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({ kind: fc.constant("install" as const), patch: fc.integer({ min: 90, max: 96 }) }),
      fc.record({
        kind: fc.constant("fail" as const),
        patch: fc.integer({ min: 90, max: 96 }),
        mode: fc.constantFrom("http" as const, "checksum" as const, "brotli" as const, "version" as const, "missing" as const),
      }),
      fc.record({
        kind: fc.constant("check" as const),
        patch: fc.integer({ min: 90, max: 96 }),
        advanceMs: fc.constantFrom(0, 1_000, 60_000),
      }),
    );

    const work = mkdtempSync(path.join(os.tmpdir(), "grok-mbt-cache-"));
    tempDirs.push(work);
    const tarballs = new Map<string, { tgz: Buffer; sha512: string }>();
    for (let patch = 90; patch <= 96; patch++) {
      tarballs.set(`1.0.${patch}`, await buildNpmTarball(work, `1.0.${patch}`));
    }
    const corruptBrotliTar = await buildNpmTarball(work, "1.0.99", { corruptBrotli: true });
    const emptyTar = await buildNpmTarball(work, "1.0.99", { emptyArchive: true });

    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 1, maxLength: 8, size: "max" }),
        async (steps) => {
          resetGrokReleaseChecks();
          const root = mkdtempSync(path.join(os.tmpdir(), "grok-mbt-seq-"));
          tempDirs.push(root);
          const platform = "darwin" as const;
          const arch = "arm64";
          const platformPackage = grokPlatformPackage(platform, arch)!;
          let expectedPatch: number | undefined;
          let clock = 1_000_000;

          for (const step of steps) {
            const version = `1.0.${step.patch}`;
            if (step.kind === "install") {
              const bundle = tarballs.get(version)!;
              const result = await installManagedGrokRuntime({
                rootDir: root,
                platform,
                arch,
                now: () => clock,
                fetch: mockNpmFetch({ platformPackage, version, tgz: bundle.tgz, integrity: `sha512-${bundle.sha512}` }),
                probeVersion: async () => `grok ${version}`,
                isProcessAlive: () => false,
              });
              expectedPatch = expectedPatch === undefined ? step.patch : Math.max(expectedPatch, step.patch);
              expect(result.version).toBe(`1.0.${expectedPatch}`);
            } else if (step.kind === "fail") {
              const bundle = step.mode === "brotli"
                ? corruptBrotliTar
                : step.mode === "missing"
                  ? emptyTar
                  : tarballs.get(version)!;
              const integrity = step.mode === "checksum"
                ? `sha512-${Buffer.alloc(64, 0xaa).toString("base64")}`
                : `sha512-${bundle.sha512}`;
              const probeVersion = step.mode === "version"
                ? async () => "grok 9.9.9"
                : async () => `grok ${version}`;
              const resultPromise = installManagedGrokRuntime({
                rootDir: root,
                platform,
                arch,
                now: () => clock,
                fetch: mockNpmFetch({
                  platformPackage,
                  version,
                  tgz: bundle.tgz,
                  integrity,
                  ...(step.mode === "http" ? { failStatus: 503 } : {}),
                }),
                probeVersion,
                isProcessAlive: () => false,
              });
              // When the requested version is strictly older than active, downgrade guard
              // returns active immediately after reading latest metadata (unless HTTP fails).
              if (step.mode !== "http" && expectedPatch !== undefined && step.patch < expectedPatch) {
                const kept = await resultPromise;
                expect(kept.version).toBe(`1.0.${expectedPatch}`);
              } else {
                await expect(resultPromise).rejects.toThrow();
              }
            } else {
              clock += step.advanceMs;
              const bundle = tarballs.get(version)!;
              const checked = await checkLatestGrokRelease({
                rootDir: root,
                platform,
                arch,
                maxAgeMs: 10_000,
                now: () => clock,
                fetch: mockNpmFetch({ platformPackage, version, tgz: bundle.tgz, integrity: `sha512-${bundle.sha512}` }),
              });
              expect(checked.latestVersion).toMatch(/^1\.0\.9[0-6]$/);
            }

            const status = await readManagedGrokStatus({ rootDir: root, platform, arch });
            if (expectedPatch === undefined) {
              expect(status).toEqual({ status: "not-installed" });
            } else {
              expect(status.status).toBe("installed");
              if (status.status === "installed") {
                expect(status.runtime.version).toBe(`1.0.${expectedPatch}`);
                expect(existsSync(status.runtime.command)).toBe(true);
              }
            }
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 5) },
    );
  }, 30_000);
});
