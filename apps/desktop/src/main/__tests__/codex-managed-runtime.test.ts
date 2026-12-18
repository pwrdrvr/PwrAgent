import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ensureManagedCodexRuntime,
  readManagedCodexTrackTags,
  retainManagedCodexCommand,
  isManagedCodexTagEligible,
  managedCodexAssetPlatform,
  MANAGED_CODEX_CHECK_TTL_MS,
  MANAGED_CODEX_MINIMUM_SIGNED_TAG,
  MANAGED_CODEX_PUBLICATION_MARKER_NAME,
  MANAGED_CODEX_RELEASES_FEED_URL,
  MANAGED_CODEX_RELEASES_URL,
  MANAGED_CODEX_UPDATE_MANIFEST_NAME,
  MANAGED_CODEX_UPDATE_SIGNATURE_NAME,
  selectManagedCodexRelease,
  selectManagedCodexReleaseFromFeed,
  selectManagedCodexReleaseSlots,
} from "../codex-managed-runtime";
import {
  readManagedRuntimeProgress,
  subscribeManagedRuntimeProgress,
} from "../managed-runtime-progress";
import { fetchGitHubReleaseMetadata } from "../github-release-cache";
import type { ManagedRuntimeProgress } from "../../shared/managed-runtime-progress";

const verifySigstoreMock = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("sigstore", () => ({ verify: verifySigstoreMock }));

const cleanupPaths: string[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  verifySigstoreMock.mockClear();
  await Promise.all(
    cleanupPaths.splice(0).map(async (entry) =>
      await rm(entry, { force: true, recursive: true }),
    ),
  );
});

describe("managed Codex release selection", () => {
  it("refreshes the advertised tracks through the shared metadata cache without downloading", async () => {
    const rootDir = await temporaryRoot();
    vi.stubEnv("PWRAGENT_HOME", rootDir);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-30T12:00:00Z"));
    const published = (version: string, prerelease = false) => release(
      `pwragent-v${version}`,
      [
        asset("SHA256SUMS"),
        asset(`pwragent-codex-${version}-linux-x86_64.tar.gz`),
        ...publicationAssets(),
      ],
      { prerelease },
    );
    const network = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json([published("0.160.0-pwragent.1")]))
      .mockResolvedValueOnce(Response.json([
        published("0.171.0-pwragent.2", true),
        published("0.171.0-pwragent.1"),
        release("pwragent-v0.172.0-pwragent.1", [], { prerelease: true }),
      ]));
    vi.stubGlobal("fetch", network);
    await fetchGitHubReleaseMetadata(MANAGED_CODEX_RELEASES_URL, {}, { manual: true });
    vi.setSystemTime(new Date("2026-10-21T12:00:00Z"));

    const platform = { platform: "linux", arch: "x64" } as const;
    const tags = await readManagedCodexTrackTags(platform);
    expect(tags).toEqual({
      observedAt: Date.now(),
      latestTag: "pwragent-v0.171.0-pwragent.1",
      prereleaseTag: "pwragent-v0.171.0-pwragent.2",
    });
    vi.setSystemTime(Date.now() + 60_000);
    await expect(readManagedCodexTrackTags(platform)).resolves.toEqual(tags);
    network.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await fetchGitHubReleaseMetadata(MANAGED_CODEX_RELEASES_URL, {}, { manual: true })).status)
      .toBe(429);
    // A rate-limited lookup retains the success time of the cached list.
    await expect(readManagedCodexTrackTags(platform)).resolves.toEqual(tags);
    // All requests go to the release list, even when REST is rate-limited.
    expect(network.mock.calls.map(([url]) => url)).toEqual([
      MANAGED_CODEX_RELEASES_URL,
      MANAGED_CODEX_RELEASES_URL,
      MANAGED_CODEX_RELEASES_URL,
    ]);
    expect(verifySigstoreMock).not.toHaveBeenCalled();
  });

  it("lets a manual runtime check revalidate during a Settings metadata lookup", async () => {
    const rootDir = await temporaryRoot();
    vi.stubEnv("PWRAGENT_HOME", rootDir);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-30T12:00:00Z"));
    const pendingMetadata = Promise.withResolvers<Response>();
    const network = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json([]))
      .mockReturnValueOnce(pendingMetadata.promise)
      .mockResolvedValueOnce(Response.json([]));
    vi.stubGlobal("fetch", network);
    await fetchGitHubReleaseMetadata(MANAGED_CODEX_RELEASES_URL, {}, { manual: true });
    vi.setSystemTime(new Date("2026-10-21T12:00:00Z"));

    const platform = { platform: "linux", arch: "x64" } as const;
    const checking = Promise.withResolvers<void>();
    const stop = subscribeManagedRuntimeProgress((progress) => {
      if (progress.runtime === "codex" && progress.phase === "checking") checking.resolve();
    });
    try {
      const lookup = readManagedCodexTrackTags(platform);
      const check = ensureManagedCodexRuntime({ ...platform, rootDir, checkMode: "force" });
      const checkedReleaseList = expect(check).rejects.toThrow(
        "No compatible complete PwrAgent Codex release",
      );
      // The manual check must start while the automatic lookup still holds
      // the cache reservation, and reach the release list after it clears.
      await checking.promise;
      expect(network).toHaveBeenCalledTimes(2);
      pendingMetadata.resolve(Response.json([]));
      await Promise.all([lookup, checkedReleaseList]);
      expect(network).toHaveBeenCalledTimes(3);
    } finally {
      pendingMetadata.resolve(Response.json([]));
      stop();
    }
  });

  it("selects the newest complete eligible release for the platform", () => {
    const selected = selectManagedCodexRelease([
      release("pwragent-v0.200.0-pwragent.2", []),
      release("pwragent-v0.200.0-pwragent.1", [
        asset("SHA256SUMS"),
        asset("pwragent-codex-0.200.0-pwragent.1-macos-aarch64.tar.gz"),
        ...publicationAssets(),
      ]),
    ], "macos-aarch64", "latest");

    expect(selected).toMatchObject({
      tag: "pwragent-v0.200.0-pwragent.1",
      archive: {
        name: "pwragent-codex-0.200.0-pwragent.1-macos-aarch64.tar.gz",
      },
    });
  });

  it("maps every published downstream Codex target", () => {
    expect(managedCodexAssetPlatform("darwin", "arm64")).toBe(
      "macos-aarch64",
    );
    expect(managedCodexAssetPlatform("darwin", "x64")).toBe(
      "macos-x86_64",
    );
    expect(managedCodexAssetPlatform("linux", "arm64")).toBe(
      "linux-aarch64",
    );
    expect(managedCodexAssetPlatform("linux", "x64")).toBe(
      "linux-x86_64",
    );
    expect(managedCodexAssetPlatform("win32", "x64")).toBe(
      "windows-x86_64",
    );
    expect(managedCodexAssetPlatform("win32", "arm64")).toBeUndefined();
  });

  it("keeps a build published for testing off the Latest track", () => {
    const releases = [
      release("pwragent-v0.201.0-pwragent.1", [
        asset("SHA256SUMS"),
        asset("pwragent-codex-0.201.0-pwragent.1-linux-x86_64.tar.gz"),
        ...publicationAssets(),
      ], { prerelease: true }),
      release("pwragent-v0.200.0-pwragent.1", [
        asset("SHA256SUMS"),
        asset("pwragent-codex-0.200.0-pwragent.1-linux-x86_64.tar.gz"),
        ...publicationAssets(),
      ]),
    ];

    expect(selectManagedCodexReleaseSlots(releases, "linux-x86_64")).toMatchObject({
      latest: { tag: "pwragent-v0.200.0-pwragent.1" },
      prerelease: { tag: "pwragent-v0.201.0-pwragent.1" },
    });
  });

  it("gives both tracks the same build once the newest one is promoted", () => {
    // Nothing is under test right now, so the tracks agree — and Prerelease
    // has to stay selectable anyway, or an operator cannot be on it when the
    // next test build lands.
    const releases = [
      release("pwragent-v0.201.0-pwragent.2", [
        asset("SHA256SUMS"),
        asset("pwragent-codex-0.201.0-pwragent.2-linux-x86_64.tar.gz"),
        ...publicationAssets(),
      ]),
      release("pwragent-v0.201.0-pwragent.1", [
        asset("SHA256SUMS"),
        asset("pwragent-codex-0.201.0-pwragent.1-linux-x86_64.tar.gz"),
        ...publicationAssets(),
      ], { prerelease: true }),
    ];

    const slots = selectManagedCodexReleaseSlots(releases, "linux-x86_64");
    expect(slots.latest?.tag).toBe("pwragent-v0.201.0-pwragent.2");
    expect(slots.prerelease?.tag).toBe("pwragent-v0.201.0-pwragent.2");
  });

  it("orders by precedence, not by the order GitHub returned", () => {
    // A promotion is published against a release that already existed, so the
    // newest entry in the response is not the newest build.
    const releases = [
      release("pwragent-v0.200.0-pwragent.1", [
        asset("SHA256SUMS"),
        asset("pwragent-codex-0.200.0-pwragent.1-linux-x86_64.tar.gz"),
        ...publicationAssets(),
      ]),
      release("pwragent-v0.210.0-pwragent.1", [
        asset("SHA256SUMS"),
        asset("pwragent-codex-0.210.0-pwragent.1-linux-x86_64.tar.gz"),
        ...publicationAssets(),
      ]),
    ];

    expect(
      selectManagedCodexRelease(releases, "linux-x86_64", "latest")?.tag,
    ).toBe("pwragent-v0.210.0-pwragent.1");
  });

  it("refuses to serve the Latest track from the unlabeled Atom feed", () => {
    // The feed carries tags, not release records, so it cannot tell a promoted
    // build from one published for testing. Answering the Latest track from it
    // would hand over exactly the build the operator opted out of.
    const feed =
      '<link href="https://github.com/pwrdrvr/codex/releases/tag/pwragent-v0.200.0-pwragent.1"/>'
      + '<link href="https://github.com/pwrdrvr/codex/releases/tag/pwragent-v0.210.0-pwragent.1"/>';
    expect(
      selectManagedCodexReleaseFromFeed(feed, "linux-x86_64", "latest"),
    ).toBeUndefined();
    expect(
      selectManagedCodexReleaseFromFeed(feed, "linux-x86_64", "prerelease"),
    ).toMatchObject({ tag: "pwragent-v0.210.0-pwragent.1" });
  });

  it("derives immutable asset URLs from the public Atom feed", () => {
    const selected = selectManagedCodexReleaseFromFeed(
      '<link href="https://github.com/pwrdrvr/codex/releases/tag/pwragent-v0.200.0-pwragent.1"/>',
      "windows-x86_64",
      "prerelease",
    );

    expect(selected).toMatchObject({
      tag: "pwragent-v0.200.0-pwragent.1",
      archive: {
        name: "pwragent-codex-0.200.0-pwragent.1-windows-x86_64.zip",
        url: expect.stringContaining(
          "/pwragent-v0.200.0-pwragent.1/pwragent-codex-0.200.0-pwragent.1-windows-x86_64.zip",
        ),
      },
    });
  });

  it("rejects downstream tags before the managed-runtime floor", () => {
    expect(MANAGED_CODEX_MINIMUM_SIGNED_TAG).toBe(
      "pwragent-v0.149.0-pwragent.2",
    );
    expect(isManagedCodexTagEligible("pwragent-v0.149.0-pwragent.1")).toBe(
      false,
    );
    expect(isManagedCodexTagEligible("pwragent-v0.149.0-pwragent.2")).toBe(
      true,
    );
    expect(isManagedCodexTagEligible("pwragent-v0.200.0-pwragent.1")).toBe(
      true,
    );
    expect(isManagedCodexTagEligible("pwragent-v0.200.0")).toBe(false);
  });
});

describe("retaining a managed startup selection", () => {
  it.each(["valid", "obsolete", "platform", "missing companion", "marker"])(
    "validates the cached bundle before retaining it: %s", async (scenario) => {
      const rootDir = await temporaryRoot();
      const tag = "pwragent-v0.200.0-pwragent.1";
      const version = "0.200.0-pwragent.1";
      const directory = path.join(rootDir, "versions", tag);
      await writeFakeBundle(directory, "darwin");
      const command = path.join(directory, "codex");
      const metadata = { asset: `pwragent-codex-${version}-macos-aarch64.tar.gz`,
        checkedAt: 1, installedAt: 1, repository: "pwrdrvr/codex", schemaVersion: 1,
        sha256: "a".repeat(64), tag, version };
      if (scenario === "obsolete") {
        metadata.tag = "pwragent-v0.100.0-pwragent.1";
        metadata.version = "0.100.0-pwragent.1";
      }
      if (scenario === "platform") metadata.asset = `pwragent-codex-${version}-linux-x86_64.tar.gz`;
      await writeFile(path.join(rootDir, "managed-release.json"), JSON.stringify(metadata));
      if (scenario === "missing companion") await rm(path.join(directory, "codex-app-server"));
      const marker = path.join(directory, `.pwragent-use-${process.pid}`);
      if (scenario === "marker") await mkdir(marker);
      const verifyPlatformSignature = vi.fn(async () => {
        throw new Error("Installed runtimes must not repeat signature checks");
      });
      const verifyMacosCodeModeHostEntitlements = vi.fn(async () => {
        throw new Error("Installed runtimes must not repeat entitlement checks");
      });
      const options = { rootDir, platform: "darwin" as const, arch: "arm64" as const,
        requirePlatformSignature: true, verifyPlatformSignature, verifyMacosCodeModeHostEntitlements,
        probeVersion: vi.fn(versionProbe(version)) };
      if (scenario === "valid") {
        // A POSIX host repairs execute bits. A Windows host validating this
        // macOS fixture must leave the file's read-only attribute alone.
        await chmod(command, 0o444);
        await retainManagedCodexCommand(command, options);
        expect((await stat(command)).mode & 0o777).toBe(process.platform === "win32" ? 0o444 : 0o755);
        expect(options.probeVersion).toHaveBeenCalledTimes(3);
        await retainManagedCodexCommand(command, options);
        expect(options.probeVersion).toHaveBeenCalledTimes(3);
      } else {
        await expect(retainManagedCodexCommand(command, options)).rejects.toThrow();
        if (scenario === "marker") {
          await rm(marker, { recursive: true });
          await expect(retainManagedCodexCommand(command, options)).resolves.toBeUndefined();
        } else {
          expect(existsSync(marker)).toBe(false);
        }
      }
      expect(verifyPlatformSignature).not.toHaveBeenCalled();
      expect(verifyMacosCodeModeHostEntitlements).not.toHaveBeenCalled();
    },
  );
});

describe("managed Codex progress", () => {
  it("reports each install phase in order and ends on ready", async () => {
    const rootDir = await temporaryRoot();
    const tag = "pwragent-v0.200.0-pwragent.1";
    const version = "0.200.0-pwragent.1";
    const archiveName = `pwragent-codex-${version}-linux-x86_64.tar.gz`;
    const archive = Buffer.from("verified codex archive bytes");
    const digest = createHash("sha256").update(archive).digest("hex");
    const events: ManagedRuntimeProgress[] = [];
    const unsubscribe = subscribeManagedRuntimeProgress((event) => {
      if (event.runtime === "codex") events.push(event);
    });

    try {
      await ensureManagedCodexRuntime({
        arch: "x64",
        checkMode: "force",
        extractArchive: async (_archivePath, targetDir) => {
          await writeFakeBundle(targetDir, "linux");
        },
        fetch: releaseFetch({ archive, archiveName, digest, tag }) as typeof globalThis.fetch,
        now: () => 1_000,
        platform: "linux",
        probeVersion: versionProbe(version),
        rootDir,
      });
    } finally {
      unsubscribe();
    }

    const phases = events.map((event) => event.phase);
    // The download reports at least its opening 0-byte state; further byte
    // updates are throttled, so collapse repeats before comparing the order.
    expect(phases.filter((phase, index) => phase !== phases[index - 1])).toEqual([
      "checking",
      "downloading",
      "verifying",
      "unpacking",
      "activating",
      "ready",
    ]);
    expect(events.find((event) => event.phase === "downloading")).toMatchObject({
      tag,
      receivedBytes: 0,
    });
    expect(events.at(-1)).toMatchObject({ phase: "ready", tag });
    expect(readManagedRuntimeProgress().find((entry) => entry.runtime === "codex"))
      .toMatchObject({ phase: "ready", tag });
  });

  it("names the step a failed first install stopped in", async () => {
    const rootDir = await temporaryRoot();
    const tag = "pwragent-v0.200.0-pwragent.1";
    const version = "0.200.0-pwragent.1";
    const archiveName = `pwragent-codex-${version}-linux-x86_64.tar.gz`;
    const archive = Buffer.from("verified codex archive bytes");
    const events: ManagedRuntimeProgress[] = [];
    const unsubscribe = subscribeManagedRuntimeProgress((event) => {
      if (event.runtime === "codex") events.push(event);
    });

    try {
      await expect(ensureManagedCodexRuntime({
        arch: "x64",
        checkMode: "force",
        // A digest that is not the archive's fails the checksum step.
        fetch: releaseFetch({
          archive,
          archiveName,
          digest: "0".repeat(64),
          tag,
        }) as typeof globalThis.fetch,
        platform: "linux",
        rootDir,
      })).rejects.toThrow();
    } finally {
      unsubscribe();
    }

    expect(events.at(-1)).toMatchObject({
      phase: "failed",
      failedPhase: "verifying",
    });
    expect(events.at(-1)?.error).toBeTruthy();
    // No fallback build was installed, so the failure is not the quiet kind.
    expect(events.at(-1)?.fallbackTag).toBeUndefined();
  });

  it("ends a check quietly when the installed build is already the newest", async () => {
    const rootDir = await temporaryRoot();
    const tag = "pwragent-v0.200.0-pwragent.1";
    const version = "0.200.0-pwragent.1";
    const archiveName = `pwragent-codex-${version}-linux-x86_64.tar.gz`;
    const archive = Buffer.from("verified codex archive bytes");
    const digest = createHash("sha256").update(archive).digest("hex");
    const options = {
      arch: "x64" as const,
      checkMode: "force" as const,
      extractArchive: async (_archivePath: string, targetDir: string) => {
        await writeFakeBundle(targetDir, "linux");
      },
      fetch: releaseFetch({ archive, archiveName, digest, tag }) as typeof globalThis.fetch,
      now: () => 1_000,
      platform: "linux" as const,
      probeVersion: versionProbe(version),
      rootDir,
    };
    await ensureManagedCodexRuntime(options);

    const events: ManagedRuntimeProgress[] = [];
    const unsubscribe = subscribeManagedRuntimeProgress((event) => {
      if (event.runtime === "codex") events.push(event);
    });
    try {
      await ensureManagedCodexRuntime({ ...options, now: () => 2_000 });
    } finally {
      unsubscribe();
    }

    expect(events.map((event) => event.phase)).toEqual(["checking", "idle"]);
    expect(
      readManagedRuntimeProgress().find((entry) => entry.runtime === "codex"),
    ).toBeUndefined();
  });
});

describe("ensureManagedCodexRuntime", () => {
  it("downloads, verifies, installs, and reuses a fresh cached bundle", async () => {
    const rootDir = await temporaryRoot();
    const tag = "pwragent-v0.200.0-pwragent.1";
    const version = "0.200.0-pwragent.1";
    const archiveName = `pwragent-codex-${version}-linux-x86_64.tar.gz`;
    const archive = Buffer.from("verified codex archive bytes");
    const digest = createHash("sha256").update(archive).digest("hex");
    const fetchMock = releaseFetch({ archive, archiveName, digest, tag });
    const extractArchive = vi.fn(
      async (_archivePath: string, targetDir: string) => {
        await writeFakeBundle(targetDir, "linux");
      },
    );

    const installed = await ensureManagedCodexRuntime({
      arch: "x64",
      checkMode: "force",
      extractArchive,
      fetch: fetchMock as typeof globalThis.fetch,
      now: () => 1_000,
      platform: "linux",
      probeVersion: versionProbe(version),
      rootDir,
    });

    expect(installed).toMatchObject({
      command: path.join(rootDir, "versions", tag, "codex"),
      appServerCommand: path.join(
        rootDir,
        "versions",
        tag,
        "codex-app-server",
      ),
      codeModeHostCommand: path.join(
        rootDir,
        "versions",
        tag,
        "codex-code-mode-host",
      ),
      metadata: { checkedAt: 1_000, sha256: digest, tag, version },
    });
    expect(extractArchive).toHaveBeenCalledOnce();
    expect(verifySigstoreMock).toHaveBeenCalledWith(
      expect.objectContaining({
        mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
      }),
      expect.objectContaining({
        certificateIssuer: "https://token.actions.githubusercontent.com",
        certificateOIDs: expect.objectContaining({
          "1.3.6.1.4.1.57264.1.2": "push",
          "1.3.6.1.4.1.57264.1.3": "a".repeat(40),
          "1.3.6.1.4.1.57264.1.5": "pwrdrvr/codex",
          "1.3.6.1.4.1.57264.1.6": `refs/tags/${tag}`,
        }),
        ctLogThreshold: 1,
        tlogThreshold: 1,
        tufCachePath: path.join(rootDir, "tuf"),
      }),
    );
    expect(existsSync(path.join(rootDir, "tuf"))).toBe(true);
    const callsAfterInstall = fetchMock.mock.calls.length;

    const cachedProbe = vi.fn(versionProbe(version));
    const cachedOptions = {
      arch: "x64" as const,
      checkMode: "ttl" as const,
      fetch: fetchMock as typeof globalThis.fetch,
      now: () => 1_001,
      platform: "linux" as const,
      probeVersion: cachedProbe,
      rootDir,
    };
    const cached = await ensureManagedCodexRuntime(cachedOptions);
    expect(cachedProbe).not.toHaveBeenCalled();

    // A later process uses the same on-disk proof; no memory cache is needed.
    await ensureManagedCodexRuntime(cachedOptions);
    expect(cachedProbe).not.toHaveBeenCalled();
    await writeFile(installed.command, "replaced executable bytes");
    await ensureManagedCodexRuntime(cachedOptions);
    expect(cachedProbe).toHaveBeenCalledTimes(3);
    cachedProbe.mockClear();
    await ensureManagedCodexRuntime(cachedOptions);
    expect(cachedProbe).not.toHaveBeenCalled();
    await rm(path.join(path.dirname(installed.command), ".pwragent-version-validation.json"));
    await ensureManagedCodexRuntime(cachedOptions);
    expect(cachedProbe).toHaveBeenCalledTimes(3);

    const reused = await ensureManagedCodexRuntime({
      arch: "x64",
      checkMode: "ttl",
      fetch: fetchMock as typeof globalThis.fetch,
      now: () => 1_001,
      platform: "linux",
      probeVersion: versionProbe(version),
      rootDir,
    });

    expect(cached.command).toBe(installed.command);
    expect(reused.command).toBe(installed.command);
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterInstall);
    expect(JSON.parse(
      await readFile(path.join(rootDir, "managed-release.json"), "utf8"),
    )).toMatchObject({ sha256: digest, tag, version });
  });

  it("accepts a manifest with supported large sibling artifacts", async () => {
    const rootDir = await temporaryRoot();
    const tag = "pwragent-v0.200.0-pwragent.1";
    const version = "0.200.0-pwragent.1";
    const archiveName = `pwragent-codex-${version}-macos-aarch64.tar.gz`;
    const archive = Buffer.from("small selected archive");
    const digest = createHash("sha256").update(archive).digest("hex");

    const runtime = await ensureManagedCodexRuntime({
      arch: "arm64",
      checkMode: "force",
      extractArchive: async (_archivePath, targetDir) => {
        await writeFakeBundle(targetDir, "darwin");
      },
      fetch: releaseFetch({
        archive,
        archiveName,
        digest,
        tag,
        unselectedArtifactSize: 636_579_696,
      }) as typeof globalThis.fetch,
      platform: "darwin",
      probeVersion: versionProbe(version),
      rootDir,
      verifyMacosCodeModeHostEntitlements: vi.fn(async () => undefined),
    });

    expect(runtime.metadata.tag).toBe(tag);
  });

  it("uses the verified cache when a forced update check is offline", async () => {
    const rootDir = await temporaryRoot();
    const tag = "pwragent-v0.149.0-pwragent.2";
    const version = "0.149.0-pwragent.2";
    await writeManagedCache(rootDir, { tag, version });

    const runtime = await ensureManagedCodexRuntime({
      arch: "x64",
      checkMode: "force",
      fetch: vi.fn(async () => new Response("offline", { status: 503 })),
      platform: "linux",
      probeVersion: versionProbe(version),
      rootDir,
    });

    expect(runtime.command).toBe(path.join(rootDir, "versions", tag, "codex"));
    expect(runtime.metadata.tag).toBe(tag);
  });

  it("installs the Latest build and records what both tracks resolved to", async () => {
    const rootDir = await temporaryRoot();
    const tag = "pwragent-v0.200.0-pwragent.1";
    const version = "0.200.0-pwragent.1";
    const archiveName = `pwragent-codex-${version}-linux-x86_64.tar.gz`;
    const archive = Buffer.from("promoted codex archive");
    const digest = createHash("sha256").update(archive).digest("hex");
    const testBuild = "pwragent-v0.201.0-pwragent.1";

    const runtime = await ensureManagedCodexRuntime({
      arch: "x64",
      // No channel: Latest is the default, so nobody inherits a test build.
      checkMode: "force",
      extractArchive: async (_archivePath, targetDir) => {
        await writeFakeBundle(targetDir, "linux");
      },
      fetch: releaseFetch({
        archive,
        archiveName,
        digest,
        otherReleases: [release(testBuild, [
          asset("SHA256SUMS"),
          asset("pwragent-codex-0.201.0-pwragent.1-linux-x86_64.tar.gz"),
          ...publicationAssets(),
        ], { prerelease: true })],
        tag,
      }) as typeof globalThis.fetch,
      platform: "linux",
      probeVersion: versionProbe(version),
      rootDir,
    });

    expect(runtime.metadata).toMatchObject({
      channel: "latest",
      latestTag: tag,
      prereleaseTag: testBuild,
      tag,
    });
    // Both tracks are on disk, so the next launch's Settings can name them.
    expect(JSON.parse(
      await readFile(path.join(rootDir, "managed-release.json"), "utf8"),
    )).toMatchObject({
      channel: "latest",
      latestTag: tag,
      prereleaseTag: testBuild,
    });
  });

  it("re-checks when the fresh cache was installed for the other track", async () => {
    // The managed root is machine-wide. A profile on Prerelease rewrites the
    // record a profile on Latest reads next, and the fresh `checkedAt` alone
    // would hand Latest the build it exists to avoid.
    const rootDir = await temporaryRoot();
    const cachedTag = "pwragent-v0.201.0-pwragent.1";
    const cachedVersion = "0.201.0-pwragent.1";
    await writeManagedCache(rootDir, {
      channel: "prerelease",
      tag: cachedTag,
      version: cachedVersion,
    });
    const tag = "pwragent-v0.200.0-pwragent.1";
    const version = "0.200.0-pwragent.1";
    const archiveName = `pwragent-codex-${version}-linux-x86_64.tar.gz`;
    const archive = Buffer.from("promoted codex archive");
    const digest = createHash("sha256").update(archive).digest("hex");

    const runtime = await ensureManagedCodexRuntime({
      arch: "x64",
      channel: "latest",
      // A TTL check against a record written moments ago: the short-circuit
      // this test exists to defeat.
      checkMode: "ttl",
      extractArchive: async (_archivePath, targetDir) => {
        await writeFakeBundle(targetDir, "linux");
      },
      fetch: releaseFetch({
        archive,
        archiveName,
        digest,
        otherReleases: [release(cachedTag, [
          asset("SHA256SUMS"),
          asset(`pwragent-codex-${cachedVersion}-linux-x86_64.tar.gz`),
          ...publicationAssets(),
        ], { prerelease: true })],
        tag,
      }) as typeof globalThis.fetch,
      now: () => 200,
      platform: "linux",
      probeVersion: versionByTag({ [cachedTag]: cachedVersion }, version),
      rootDir,
      waitForUpdate: true,
    });

    expect(runtime.metadata).toMatchObject({
      channel: "latest",
      prereleaseTag: cachedTag,
      tag,
    });
  });

  it("reuses the verified Prerelease bundle after another profile installs Latest", async () => {
    const rootDir = await temporaryRoot();
    const prereleaseVersion = "0.171.0-pwragent.5";
    const prereleaseTag = `pwragent-v${prereleaseVersion}`;
    await writeManagedCache(rootDir, {
      channel: "prerelease", tag: prereleaseTag, version: prereleaseVersion,
    });
    const latestVersion = "0.163.0-pwragent.1";
    const latestTag = `pwragent-v${latestVersion}`;
    const archive = Buffer.from("promoted Codex archive");
    const latestFetch = releaseFetch({
      archive,
      archiveName: `pwragent-codex-${latestVersion}-linux-x86_64.tar.gz`,
      digest: createHash("sha256").update(archive).digest("hex"),
      tag: latestTag,
    });
    const common = {
      arch: "x64",
      extractArchive: async (_archivePath: string, targetDir: string) => {
        await writeFakeBundle(targetDir, "linux");
      },
      now: () => 101,
      platform: "linux",
      probeVersion: versionByTag({ [prereleaseTag]: prereleaseVersion }, latestVersion),
      rootDir,
    } as const;
    await expect(ensureManagedCodexRuntime({
      ...common, channel: "latest", checkMode: "force", fetch: latestFetch,
    })).resolves.toMatchObject({ metadata: { tag: latestTag } });

    const network = vi.fn(async () => new Response("offline", { status: 503 }));
    const controller = new AbortController();
    try {
      const latest = await ensureManagedCodexRuntime({
        ...common, channel: "latest", checkMode: "ttl", fetch: network,
      });
      const prerelease = await ensureManagedCodexRuntime({
        ...common, channel: "prerelease", checkMode: "ttl", fetch: network,
        signal: controller.signal,
      });
      expect(existsSync(path.join(rootDir, "versions", prereleaseTag, "codex"))).toBe(true);
      expect(latest.metadata.tag).toBe(latestTag);
      expect(prerelease.metadata.tag).toBe(prereleaseTag);
      expect(network).not.toHaveBeenCalled();
      // The default profile may still remember Latest from an earlier boot.
      // Its startup pin must give way if the saved track has a verified build.
      await expect(retainManagedCodexCommand(latest.command, {
        ...common, channel: "prerelease",
      })).rejects.toThrow("Cached managed Codex selection is no longer valid");
      await expect(retainManagedCodexCommand(prerelease.command, {
        ...common, channel: "prerelease",
      })).resolves.toBeUndefined();
    } finally {
      controller.abort();
    }
  });

  it.each([
    { sharedChannel: "latest", sharedCheckedAt: 200, valid: true, useShared: true },
    { sharedChannel: "latest", sharedCheckedAt: 50, valid: true, useShared: false },
    { sharedChannel: "latest", sharedCheckedAt: 200, valid: false, useShared: false },
    { sharedChannel: "prerelease", sharedCheckedAt: 200, valid: true, useShared: false },
  ] as const)(
    "reuses the newest valid Latest receipt with a $sharedChannel shared receipt checked at $sharedCheckedAt (valid=$valid)",
    async ({ sharedChannel, sharedCheckedAt, valid, useShared }) => {
      const rootDir = await temporaryRoot();
      const trackedVersion = "0.171.0-pwragent.5";
      const trackedTag = `pwragent-v${trackedVersion}`;
      const sharedVersion = "0.163.0-pwragent.1";
      const sharedTag = `pwragent-v${sharedVersion}`;
      await writeManagedCache(rootDir, { channel: "latest", tag: trackedTag, version: trackedVersion });
      await copyFile(
        path.join(rootDir, "managed-release.json"),
        path.join(rootDir, "managed-release.latest.json"),
      );
      // Older PwrAgent writes only the shared receipt. A later selection can
      // be a downgrade, so the oracle compares receipt times, not versions.
      await writeManagedCache(rootDir, {
        channel: sharedChannel, tag: sharedTag, version: sharedVersion, checkedAt: sharedCheckedAt,
      });
      if (!valid) await rm(path.join(rootDir, "versions", sharedTag, "codex"));

      const network = vi.fn(async () => new Response("offline", { status: 503 }));
      const options = {
        arch: "x64", channel: "latest", checkMode: "ttl", fetch: network, now: () => 201,
        platform: "linux", probeVersion: versionByTag({ [trackedTag]: trackedVersion }, sharedVersion),
        rootDir,
      } as const;
      const expectedTag = useShared ? sharedTag : trackedTag;
      await expect(ensureManagedCodexRuntime(options)).resolves.toMatchObject({ metadata: { tag: expectedTag } });
      await expect(retainManagedCodexCommand(
        path.join(rootDir, "versions", expectedTag, "codex"), options,
      )).resolves.toBeUndefined();
      expect(network).not.toHaveBeenCalled();
    },
  );

  it("checks the new track after an in-flight check for the other one", async () => {
    // A track switch can land while the old track's check is still running.
    // Joining that check would hand the switch the build the operator left.
    const rootDir = await temporaryRoot();
    const tag = "pwragent-v0.201.0-pwragent.1";
    const version = "0.201.0-pwragent.1";
    const archiveName = `pwragent-codex-${version}-linux-x86_64.tar.gz`;
    const archive = Buffer.from("prerelease codex archive");
    const digest = createHash("sha256").update(archive).digest("hex");
    const installable = releaseFetch({ archive, archiveName, digest, tag });
    let finishLatestCheck!: () => void;
    const latestCheckGate = new Promise<void>((resolve) => {
      finishLatestCheck = resolve;
    });
    let firstReleaseCheck = true;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input) === MANAGED_CODEX_RELEASES_URL && firstReleaseCheck) {
        firstReleaseCheck = false;
        await latestCheckGate;
        return new Response("offline", { status: 503 });
      }
      return await installable(input);
    });
    const common = {
      arch: "x64" as const,
      checkMode: "force" as const,
      extractArchive: async (_archivePath: string, targetDir: string) => {
        await writeFakeBundle(targetDir, "linux");
      },
      fetch: fetchMock as typeof globalThis.fetch,
      platform: "linux" as const,
      probeVersion: versionProbe(version),
      rootDir,
    };

    const latest = ensureManagedCodexRuntime({ ...common, channel: "latest" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const prerelease = ensureManagedCodexRuntime({
      ...common,
      channel: "prerelease",
    });
    finishLatestCheck();

    await expect(latest).rejects.toThrow("HTTP 503");
    await expect(prerelease).resolves.toMatchObject({
      metadata: { channel: "prerelease", tag },
    });
  });

  it("serves an other-track cache at startup while its re-check runs", async () => {
    // Startup never waits on a download, for a stale cache or a mistracked
    // one. The re-check starts now instead of when the TTL runs out.
    const rootDir = await temporaryRoot();
    const tag = "pwragent-v0.201.0-pwragent.1";
    const version = "0.201.0-pwragent.1";
    await writeManagedCache(rootDir, { channel: "prerelease", tag, version });
    const controller = new AbortController();
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(init.signal?.reason);
          }, { once: true });
        }),
    );

    try {
      const runtime = await ensureManagedCodexRuntime({
        arch: "x64",
        channel: "latest",
        checkMode: "ttl",
        fetch: fetchMock as typeof globalThis.fetch,
        now: () => 101,
        platform: "linux",
        probeVersion: versionProbe(version),
        rootDir,
        signal: controller.signal,
      });

      expect(runtime.metadata.tag).toBe(tag);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    } finally {
      controller.abort();
    }
  });

  it("keeps the cached build on Latest when only the feed answers", async () => {
    // The feed cannot say which builds are promoted, so the Latest track has
    // no usable answer this cycle. Installing the newest tag anyway would put
    // an untested build on the track that exists to avoid them.
    const rootDir = await temporaryRoot();
    const tag = "pwragent-v0.200.0-pwragent.1";
    const version = "0.200.0-pwragent.1";
    await writeManagedCache(rootDir, { tag, version });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === MANAGED_CODEX_RELEASES_URL) {
        return new Response("limited", { status: 403 });
      }
      if (url === MANAGED_CODEX_RELEASES_FEED_URL) {
        return new Response(
          '<link href="https://github.com/pwrdrvr/codex/releases/tag/pwragent-v0.201.0-pwragent.1"/>',
        );
      }
      return new Response("missing", { status: 404 });
    });

    const runtime = await ensureManagedCodexRuntime({
      arch: "x64",
      channel: "latest",
      checkMode: "force",
      fetch: fetchMock as typeof globalThis.fetch,
      platform: "linux",
      probeVersion: versionProbe(version),
      rootDir,
    });

    expect(runtime.metadata.tag).toBe(tag);
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining("pwragent-v0.201.0-pwragent.1"),
      expect.anything(),
    );
  });

  it("serves a stale verified cache while its update check runs", async () => {
    const rootDir = await temporaryRoot();
    const tag = "pwragent-v0.149.0-pwragent.2";
    const version = "0.149.0-pwragent.2";
    await writeManagedCache(rootDir, { tag, version });
    const controller = new AbortController();
    let fetchAborted = false;
    const fetchStarted = Promise.withResolvers<void>();
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) =>
        await new Promise<Response>((_resolve, reject) => {
          fetchStarted.resolve();
          init?.signal?.addEventListener("abort", () => {
            fetchAborted = true;
            reject(init.signal?.reason);
          }, { once: true });
        }),
    );
    const runtimePromise = ensureManagedCodexRuntime({
      arch: "x64",
      checkMode: "ttl",
      fetch: fetchMock as typeof globalThis.fetch,
      now: () => 100 + MANAGED_CODEX_CHECK_TTL_MS,
      platform: "linux",
      probeVersion: versionProbe(version),
      rootDir,
      signal: controller.signal,
    });

    try {
      await fetchStarted.promise;
      expect(fetchMock).toHaveBeenCalledOnce();
      await expect(runtimePromise).resolves.toMatchObject({
        command: path.join(rootDir, "versions", tag, "codex"),
        metadata: { tag },
      });
    } finally {
      controller.abort();
      expect(fetchAborted).toBe(true);
    }
  });

  it("reports a verified background install to the caller that received the cached build", async () => {
    const rootDir = await temporaryRoot();
    const cachedTag = "pwragent-v0.163.0-pwragent.1";
    const version = "0.171.0-pwragent.5";
    const tag = `pwragent-v${version}`;
    await writeManagedCache(rootDir, { channel: "latest", tag: cachedTag, version: "0.163.0-pwragent.1" });
    const archive = Buffer.from("verified Codex archive");
    const installable = releaseFetch({
      archive,
      archiveName: `pwragent-codex-${version}-linux-x86_64.tar.gz`,
      digest: createHash("sha256").update(archive).digest("hex"),
      tag,
    });
    const releaseLookup = Promise.withResolvers<void>();
    const onBackgroundUpdate = vi.fn(async () => undefined);
    const options = {
      arch: "x64",
      channel: "prerelease",
      checkMode: "ttl",
      extractArchive: async (_archivePath: string, targetDir: string) => {
        await writeFakeBundle(targetDir, "linux");
      },
      fetch: async (input: string | URL | Request) => {
        if (String(input) === MANAGED_CODEX_RELEASES_URL) await releaseLookup.promise;
        return await installable(input);
      },
      now: () => 101,
      onBackgroundUpdate,
      platform: "linux",
      probeVersion: versionByTag({ [cachedTag]: "0.163.0-pwragent.1" }, version),
      rootDir,
    } as const;

    try {
      await expect(ensureManagedCodexRuntime(options)).resolves.toMatchObject({ metadata: { tag: cachedTag } });
      expect(onBackgroundUpdate).not.toHaveBeenCalled();
    } finally {
      releaseLookup.resolve();
    }

    await vi.waitFor(() => expect(onBackgroundUpdate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      command: path.join(rootDir, "versions", tag, "codex"),
      metadata: expect.objectContaining({ channel: "prerelease", tag }),
    })));
  });

  it("does not publish a different fallback after a rate-limited Latest background check", async () => {
    const rootDir = await temporaryRoot();
    const promotedVersion = "0.163.0-pwragent.1";
    const promotedTag = `pwragent-v${promotedVersion}`;
    const unpromotedVersion = "0.171.0-pwragent.5";
    const unpromotedTag = `pwragent-v${unpromotedVersion}`;
    await writeManagedCache(rootDir, { channel: "prerelease", tag: promotedTag, version: promotedVersion });

    const lookupEntered = Promise.withResolvers<void>();
    const finishLookup = Promise.withResolvers<void>();
    const onBackgroundUpdate = vi.fn(async () => undefined);
    let sharedReceiptReplaced = false;
    const probe = versionByTag({ [promotedTag]: promotedVersion }, unpromotedVersion);
    const options = {
      arch: "x64",
      channel: "latest",
      checkMode: "ttl",
      fetch: async (input: string | URL | Request) => {
        if (String(input) === MANAGED_CODEX_RELEASES_URL) {
          lookupEntered.resolve();
          await finishLookup.promise;
          return new Response(null, { status: 429 });
        }
        return new Response(`<link href="https://github.com/pwrdrvr/codex/releases/tag/${unpromotedTag}"/>`);
      },
      now: () => 101,
      onBackgroundUpdate,
      platform: "linux",
      probeVersion: async (command: string) => {
        if (!sharedReceiptReplaced) {
          sharedReceiptReplaced = true;
          // The running profile already read the promoted receipt. Model a
          // legacy Prerelease profile publishing its new install before re-check.
          await writeManagedCache(rootDir, {
            channel: "prerelease", tag: unpromotedTag, version: unpromotedVersion,
          });
        }
        return await probe(command);
      },
      rootDir,
    } as const;

    try {
      await expect(ensureManagedCodexRuntime(options)).resolves.toMatchObject({
        metadata: { tag: promotedTag },
      });
      await lookupEntered.promise;
      const completedCheck = ensureManagedCodexRuntime({ ...options, waitForUpdate: true });
      finishLookup.resolve();
      await completedCheck;
      expect(onBackgroundUpdate).not.toHaveBeenCalled();
    } finally {
      finishLookup.resolve();
    }
  });

  it("preserves a runtime marked by the current process while pruning", async () => {
    const rootDir = await temporaryRoot();
    const activeTag = "pwragent-v0.200.0-pwragent.1";
    const compatibilityTag = "pwragent-v0.201.0-pwragent.1";
    const currentTag = "pwragent-v0.202.0-pwragent.1";
    const currentVersion = "0.202.0-pwragent.1";
    await writeManagedCache(rootDir, {
      tag: currentTag,
      version: currentVersion,
    });
    const activeRoot = path.join(rootDir, "versions", activeTag);
    await writeFakeBundle(activeRoot, "linux");
    await writeFile(
      path.join(activeRoot, `.pwragent-use-${process.pid}`),
      "active\n",
    );
    await writeFakeBundle(
      path.join(rootDir, "versions", compatibilityTag),
      "linux",
    );

    await ensureManagedCodexRuntime({
      arch: "x64",
      checkMode: "ttl",
      now: () => 101,
      platform: "linux",
      probeVersion: versionProbe(currentVersion),
      rootDir,
    });

    expect(existsSync(activeRoot)).toBe(true);
    expect(existsSync(
      path.join(activeRoot, `.pwragent-use-${process.pid}`),
    )).toBe(true);
  });

  it("fails a first install instead of falling back to an arbitrary Codex", async () => {
    const rootDir = await temporaryRoot();

    await expect(ensureManagedCodexRuntime({
      arch: "x64",
      checkMode: "force",
      fetch: vi.fn(async () => new Response("offline", { status: 503 })),
      platform: "linux",
      rootDir,
    })).rejects.toThrow("GitHub release check failed with HTTP 503");
  });

  it("rejects a completion marker with an expanded schema", async () => {
    const rootDir = await temporaryRoot();
    const tag = "pwragent-v0.200.0-pwragent.1";
    const version = "0.200.0-pwragent.1";
    const archiveName = `pwragent-codex-${version}-linux-x86_64.tar.gz`;
    const archive = Buffer.from("marker schema archive");
    const digest = createHash("sha256").update(archive).digest("hex");
    const validFetch = releaseFetch({ archive, archiveName, digest, tag });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith(`/${MANAGED_CODEX_PUBLICATION_MARKER_NAME}`)) {
        const publication = publicationFixture({
          archive,
          archiveName,
          digest,
          tag,
        });
        return Response.json({
          ...JSON.parse(publication.marker),
          unexpected: true,
        });
      }
      return await validFetch(input);
    });

    await expect(ensureManagedCodexRuntime({
      arch: "x64",
      checkMode: "force",
      extractArchive: vi.fn(),
      fetch: fetchMock as typeof globalThis.fetch,
      platform: "linux",
      rootDir,
    })).rejects.toThrow(
      "managed Codex publication marker has an unsupported schema",
    );
    expect(verifySigstoreMock).not.toHaveBeenCalled();
  });

  it("does not fall back to the feed during a fresh-root startup delay", async () => {
    const rootDir = await temporaryRoot();
    vi.stubEnv("PWRAGENT_HOME", rootDir);
    const network = vi.fn<typeof fetch>(async () => { throw new Error("Unexpected network request"); });
    vi.stubGlobal("fetch", network);
    const request = ensureManagedCodexRuntime({
      rootDir, platform: "linux", arch: "x64", checkMode: "ttl",
    });
    await expect(request).rejects.toMatchObject({ name: "ReleaseCheckDeferredError", reason: "cooldown" });
    expect(network).not.toHaveBeenCalled();
  });

  it.each(["live 403", "cached 403", "cached 429"])("installs from the release feed after %s", async (scenario) => {
    const rootDir = await temporaryRoot();
    const tag = "pwragent-v0.201.0-pwragent.1";
    const version = "0.201.0-pwragent.1";
    const archiveName = `pwragent-codex-${version}-linux-x86_64.tar.gz`;
    const archive = Buffer.from("feed codex archive");
    const digest = createHash("sha256").update(archive).digest("hex");
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      const publication = publicationFixture({
        archive,
        archiveName,
        digest,
        tag,
      });
      if (url === MANAGED_CODEX_RELEASES_URL) {
        return new Response("limited", { status: 403 });
      }
      if (url === MANAGED_CODEX_RELEASES_FEED_URL) {
        return new Response(
          `<link href="https://github.com/pwrdrvr/codex/releases/tag/${tag}"/>`,
        );
      }
      if (url.endsWith("/SHA256SUMS")) {
        return new Response(publication.checksum);
      }
      if (url.endsWith(`/${MANAGED_CODEX_UPDATE_MANIFEST_NAME}`)) {
        return new Response(publication.manifest);
      }
      if (url.endsWith(`/${MANAGED_CODEX_UPDATE_SIGNATURE_NAME}`)) {
        return new Response(publication.signature);
      }
      if (url.endsWith(`/${MANAGED_CODEX_PUBLICATION_MARKER_NAME}`)) {
        return new Response(publication.marker);
      }
      if (url.endsWith(`/${archiveName}`)) {
        return new Response(archive.toString("utf8"));
      }
      return new Response("missing", { status: 404 });
    });

    const cachedLimit = scenario.startsWith("cached");
    if (cachedLimit) {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-09-30T12:00:00Z"));
      vi.stubEnv("PWRAGENT_HOME", rootDir);
      vi.stubGlobal("fetch", fetchMock);
      // Another consumer persists the root-wide limit before this first install.
      fetchMock.mockResolvedValueOnce(new Response("limited", {
        status: scenario === "cached 403" ? 403 : 429,
        headers: { "retry-after": "3600" },
      }));
      await fetchGitHubReleaseMetadata(
        "https://api.github.com/repos/pwrdrvr/PwrAgent/releases?per_page=30",
        {}, { manual: true },
      );
      fetchMock.mockClear();
    }

    const runtime = await ensureManagedCodexRuntime({
      arch: "x64",
      // The feed serves the Prerelease track only; see the Latest case below.
      channel: "prerelease",
      checkMode: "force",
      extractArchive: async (_archivePath, targetDir) => {
        await writeFakeBundle(targetDir, "linux");
      },
      fetch: cachedLimit ? undefined : fetchMock as typeof globalThis.fetch,
      platform: "linux",
      probeVersion: versionProbe(version),
      rootDir,
    });

    expect(runtime.metadata.tag).toBe(tag);
    expect(runtime.metadata.channel).toBe("prerelease");
    if (cachedLimit) {
      expect(fetchMock.mock.calls.filter(([input]) => new URL(String(input)).hostname === "api.github.com"))
        .toHaveLength(0);
    }
    expect(fetchMock).toHaveBeenCalledWith(
      MANAGED_CODEX_RELEASES_FEED_URL,
      expect.any(Object),
    );
  });

  it.each(["valid", "signature", "entitlements", "development install"])("verifies installation before trusting the cached runtime: %s", async (scenario) => {
    const rootDir = await temporaryRoot();
    const tag = "pwragent-v0.200.0-pwragent.1";
    const version = "0.200.0-pwragent.1";
    const archiveName = `pwragent-codex-${version}-macos-aarch64.tar.gz`;
    const archive = Buffer.from("signed codex archive");
    const digest = createHash("sha256").update(archive).digest("hex");
    const verifyMacosCodeModeHostEntitlements = vi.fn(async () => {
      if (scenario === "entitlements") throw new Error("Missing entitlement");
    });
    const verifyPlatformSignature = vi.fn(async () => {
      if (scenario === "signature") throw new Error("Invalid signature");
    });
    const probeVersion = vi.fn(versionProbe(version));

    const options = {
      applicationCommand: "/Applications/PwrAgent.app/Contents/MacOS/PwrAgent",
      arch: "arm64" as const,
      checkMode: "force" as const,
      extractArchive: async (_archivePath: string, targetDir: string) => {
        await writeFakeBundle(targetDir, "darwin");
      },
      fetch: releaseFetch({
        archive,
        archiveName,
        digest,
        tag,
      }) as typeof globalThis.fetch,
      platform: "darwin" as const,
      probeVersion,
      requirePlatformSignature: scenario !== "development install",
      rootDir,
      verifyMacosCodeModeHostEntitlements,
      verifyPlatformSignature,
    };
    if (scenario === "signature" || scenario === "entitlements") {
      await expect(ensureManagedCodexRuntime(options)).rejects.toThrow(
        scenario === "signature" ? "Invalid signature" : "Missing entitlement",
      );
      expect(existsSync(path.join(rootDir, "managed-release.json"))).toBe(false);
      expect(existsSync(path.join(rootDir, "versions", tag))).toBe(false);
      expect(probeVersion).not.toHaveBeenCalled();
      return;
    }
    const installed = await ensureManagedCodexRuntime(options);

    // Development downloads authenticate our release provenance too, even
    // though unsigned Electron cannot supply a matching platform signer.
    expect(verifySigstoreMock).toHaveBeenCalledOnce();
    expect(verifyMacosCodeModeHostEntitlements).toHaveBeenCalledOnce();
    expect(verifyMacosCodeModeHostEntitlements).toHaveBeenCalledWith(
      expect.stringMatching(/codex-code-mode-host$/u),
    );
    if (scenario === "development install") {
      expect(verifyPlatformSignature).not.toHaveBeenCalled();
    } else {
      expect(verifyPlatformSignature).toHaveBeenCalledTimes(3);
      expect(verifyPlatformSignature).toHaveBeenCalledWith(
        expect.stringMatching(/codex-app-server$/u),
        "/Applications/PwrAgent.app/Contents/MacOS/PwrAgent",
        "darwin",
      );
      expect(verifyPlatformSignature).toHaveBeenCalledWith(
        expect.stringMatching(/codex-code-mode-host$/u),
        "/Applications/PwrAgent.app/Contents/MacOS/PwrAgent",
        "darwin",
      );
    }
    verifyPlatformSignature.mockClear();
    verifyMacosCodeModeHostEntitlements.mockClear();
    probeVersion.mockClear();
    // Packaged startup and Settings reuse the receipt-time verification even
    // when development installed the runtime in the shared managed directory.
    const packagedOptions = { ...options, requirePlatformSignature: true };
    await retainManagedCodexCommand(installed.command, packagedOptions);
    await ensureManagedCodexRuntime({ ...packagedOptions, checkMode: "ttl" });
    await retainManagedCodexCommand(installed.command, packagedOptions);
    expect(verifySigstoreMock).toHaveBeenCalledOnce();
    expect(verifyPlatformSignature).not.toHaveBeenCalled();
    expect(verifyMacosCodeModeHostEntitlements).not.toHaveBeenCalled();
    expect(probeVersion).not.toHaveBeenCalled();
  });
});

function asset(name: string, digest?: string, size?: number) {
  return {
    browser_download_url:
      `https://github.com/pwrdrvr/codex/releases/download/test/${name}`,
    ...(digest ? { digest: `sha256:${digest}` } : {}),
    name,
    ...(size !== undefined ? { size } : {}),
  };
}

function publicationAssets() {
  return [
    asset(MANAGED_CODEX_UPDATE_MANIFEST_NAME),
    asset(MANAGED_CODEX_UPDATE_SIGNATURE_NAME),
    asset(MANAGED_CODEX_PUBLICATION_MARKER_NAME),
  ];
}

function release(
  tag: string,
  assets: ReturnType<typeof asset>[],
  options: { prerelease?: boolean } = {},
) {
  return {
    assets,
    draft: false,
    prerelease: options.prerelease === true,
    published_at: "2026-08-28",
    tag_name: tag,
  };
}

function releaseFetch(params: {
  archive: Buffer;
  archiveName: string;
  digest: string;
  /** Listed ahead of the installable release, as a newer build would be. */
  otherReleases?: ReturnType<typeof release>[];
  tag: string;
  unselectedArtifactSize?: number;
}) {
  const publication = publicationFixture(params);
  const payload = [...(params.otherReleases ?? []), release(params.tag, [
    asset("SHA256SUMS"),
    asset(params.archiveName, params.digest, params.archive.length),
    ...publicationAssets(),
  ])];
  return vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url === MANAGED_CODEX_RELEASES_URL) {
      return Response.json(payload);
    }
    if (url.endsWith("/SHA256SUMS")) {
      return new Response(publication.checksum);
    }
    if (url.endsWith(`/${MANAGED_CODEX_UPDATE_MANIFEST_NAME}`)) {
      return new Response(publication.manifest);
    }
    if (url.endsWith(`/${MANAGED_CODEX_UPDATE_SIGNATURE_NAME}`)) {
      return new Response(publication.signature);
    }
    if (url.endsWith(`/${MANAGED_CODEX_PUBLICATION_MARKER_NAME}`)) {
      return new Response(publication.marker);
    }
    if (url.endsWith(`/${params.archiveName}`)) {
      return new Response(params.archive.toString("utf8"));
    }
    return new Response("missing", { status: 404 });
  });
}

function publicationFixture(params: {
  archive: Buffer;
  archiveName: string;
  digest: string;
  tag: string;
  unselectedArtifactSize?: number;
}) {
  const version = params.tag.slice("pwragent-v".length);
  const targets = [
    ["darwin", "arm64", "macos-aarch64", "aarch64-apple-darwin", "tar.gz"],
    ["darwin", "x64", "macos-x86_64", "x86_64-apple-darwin", "tar.gz"],
    ["linux", "arm64", "linux-aarch64", "aarch64-unknown-linux-gnu", "tar.gz"],
    ["linux", "x64", "linux-x86_64", "x86_64-unknown-linux-gnu", "tar.gz"],
    ["win32", "x64", "windows-x86_64", "x86_64-pc-windows-msvc", "zip"],
  ] as const;
  const artifacts = targets.map(
    ([os, arch, platform, target, archiveType]) => {
      const file = `pwragent-codex-${version}-${platform}.${archiveType}`;
      const selected = file === params.archiveName;
      return {
        arch,
        archiveType,
        file,
        os,
        platform,
        sha256: selected
          ? params.digest
          : createHash("sha256").update(file).digest("hex"),
        size: selected
          ? params.archive.length
          : params.unselectedArtifactSize ?? 1,
        target,
      };
    },
  );
  const sourceCommit = "a".repeat(40);
  const manifest = JSON.stringify({
    schemaVersion: 1,
    product: "pwragent-codex",
    version,
    releaseTag: params.tag,
    source: {
      repository: "pwrdrvr/codex",
      commit: sourceCommit,
    },
    capabilities: {
      codeModeOutputReducer: {
        protocolVersion: 1,
        intentContextVersion: 1,
      },
      pwrdrvrTokenMiser: {
        identity: "pwrdrvr.pwragent.token-miser",
        version: 1,
      },
    },
    artifacts,
  });
  const manifestDigest = createHash("sha256").update(manifest).digest("hex");
  const checksum = `${params.digest}  ${params.archiveName}\n`;
  const subjects = [
    ...artifacts.map((artifact) => ({
      name: artifact.file,
      digest: { sha256: artifact.sha256 },
    })),
    {
      name: "SHA256SUMS",
      digest: {
        sha256: createHash("sha256").update(checksum).digest("hex"),
      },
    },
    {
      name: MANAGED_CODEX_UPDATE_MANIFEST_NAME,
      digest: { sha256: manifestDigest },
    },
  ];
  return {
    checksum,
    manifest,
    marker: JSON.stringify({
      complete: true,
      manifest: {
        file: MANAGED_CODEX_UPDATE_MANIFEST_NAME,
        sha256: manifestDigest,
        signatureBundle: MANAGED_CODEX_UPDATE_SIGNATURE_NAME,
        signatureFormat: "sigstore-bundle-v0.3",
      },
      product: "pwragent-codex",
      releaseTag: params.tag,
      schemaVersion: 1,
      sourceCommit,
      version,
    }),
    signature: JSON.stringify({
      mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
      verificationMaterial: {},
      dsseEnvelope: {
        payload: Buffer.from(JSON.stringify({
          _type: "https://in-toto.io/Statement/v1",
          subject: subjects,
          predicateType: "https://slsa.dev/provenance/v1",
          predicate: {},
        })).toString("base64"),
        payloadType: "application/vnd.in-toto+json",
        signatures: [],
      },
    }),
  };
}

function versionProbe(version: string) {
  return async (command: string): Promise<string> => {
    const name = path.basename(command).replace(/\.exe$/u, "");
    if (name === "codex") return `codex-cli ${version}`;
    return `${name} ${version}`;
  };
}

/** A probe for a root holding more than one version: keyed by the tag directory. */
function versionByTag(
  versions: Record<string, string>,
  fallback: string,
) {
  return async (command: string): Promise<string> => {
    const tag = Object.keys(versions).find((candidate) =>
      command.split(path.sep).includes(candidate)
    );
    return await versionProbe(tag ? versions[tag] : fallback)(command);
  };
}

async function temporaryRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "pwragent-managed-codex-"));
  cleanupPaths.push(root);
  return root;
}

async function writeFakeBundle(
  directory: string,
  platform: NodeJS.Platform,
): Promise<void> {
  await mkdir(directory, { recursive: true });
  const suffix = platform === "win32" ? ".exe" : "";
  const executables = [
    `codex${suffix}`,
    `codex-app-server${suffix}`,
    `codex-code-mode-host${suffix}`,
    ...(platform === "win32"
      ? ["codex-windows-sandbox-setup.exe", "codex-command-runner.exe"]
      : []),
  ];
  await Promise.all([
    ...executables.map(async (name) =>
      await writeFile(path.join(directory, name), name),
    ),
    writeFile(path.join(directory, "LICENSE"), "license"),
    writeFile(path.join(directory, "NOTICE"), "notice"),
    writeFile(path.join(directory, "PWRAGENT-BUILD.txt"), "signed=yes"),
  ]);
}

async function writeManagedCache(
  rootDir: string,
  params: { channel?: "latest" | "prerelease"; checkedAt?: number; tag: string; version: string },
): Promise<void> {
  const versionRoot = path.join(rootDir, "versions", params.tag);
  await writeFakeBundle(versionRoot, "linux");
  await writeFile(
    path.join(rootDir, "managed-release.json"),
    `${JSON.stringify({
      asset: `pwragent-codex-${params.version}-linux-x86_64.tar.gz`,
      ...(params.channel ? { channel: params.channel } : {}),
      checkedAt: params.checkedAt ?? 100,
      installedAt: 100,
      repository: "pwrdrvr/codex",
      schemaVersion: 1,
      sha256: "a".repeat(64),
      tag: params.tag,
      version: params.version,
    })}\n`,
  );
  expect(existsSync(versionRoot)).toBe(true);
}
