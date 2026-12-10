import { getOwnerHostServices } from "../owner-host";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import fc from "fast-check";
import { create } from "tar";
import { describe, expect, it, vi } from "vitest";
import type { ManagedRuntimeProgress } from "../../shared/managed-runtime-progress";
import { AcpStdioJsonRpcTransport } from "../acp/acp-stdio-transport";
import { discoverLocalAcpAgentRecords } from "../acp/acp-instance-discovery";
import {
  checkLatestAntigravityRelease,
  installManagedAntigravityRuntime,
  readManagedAntigravityStatus,
  resetAntigravityReleaseChecks,
  type ManagedAntigravityRuntime,
} from "../acp/antigravity-managed-runtime";
import { pruneAntigravityRuntime, withAntigravityRuntimeLock } from "../acp/antigravity-runtime-retention";
import {
  createManagedRuntimeProgressReporter,
  readManagedRuntimeProgress,
  subscribeManagedRuntimeProgress,
} from "../managed-runtime-progress";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";

const appleSilicon = { platform: "darwin", arch: "arm64" } as const;
const manifestUrl = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/darwin_arm64.json";
const archiveBase = "https://storage.googleapis.com/antigravity-public/antigravity-cli";
const fixtureBinary = "placeholder executable";

async function withRuntimeRoot(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "antigravity-runtime-test-"));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function makeArchive(
  directory: string,
  entries = ["antigravity"],
  contents = fixtureBinary,
): Promise<Buffer<ArrayBuffer>> {
  const archive = path.join(directory, "fixture.tar.gz");
  await writeFile(path.join(directory, "antigravity"), contents);
  await create({ cwd: directory, gzip: true, file: archive }, entries);
  return await readFile(archive);
}

function releaseFetch(
  archive: Buffer<ArrayBuffer>,
  version: string,
  fault?: "checksum" | "url" | "download",
) {
  const url = `${archiveBase}/${version}-42/darwin-arm/cli_mac_arm64.tar.gz`;
  const sha512 = createHash("sha512").update(archive).digest("hex");
  return vi.fn<typeof globalThis.fetch>(async (request, init) => {
    expect(init?.redirect).toBe("error");
    if (request === manifestUrl) {
      return Response.json({
        version,
        url: fault === "url" ? `${url}?redirect=true` : url,
        sha512: fault === "checksum" ? "0".repeat(128) : sha512,
      });
    }
    expect(request).toBe(url);
    return fault === "download" ? new Response(null, { status: 503 }) : new Response(archive);
  });
}

async function expectFirstChunkDuringPause(directory: string, headersAt: number, firstChunkDelay: number) {
  const archive = await makeArchive(directory);
  const version = "1.5.28";
  const fetchRelease = releaseFetch(archive, version);
  const firstChunk = archive.subarray(0, Math.floor(archive.length / 2));
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let now = 0;
  let sentFirstChunk = false;
  const fetch: typeof globalThis.fetch = async (request, init) => {
    if (request === manifestUrl) return fetchRelease(request, init);
    now = headersAt;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!sentFirstChunk) {
          now = headersAt + firstChunkDelay;
          sentFirstChunk = true;
          controller.enqueue(firstChunk);
          return;
        }
        paused.resolve();
        await resume.promise;
        controller.enqueue(archive.subarray(firstChunk.length));
        controller.close();
      },
    }, { highWaterMark: 0 });
    return new Response(body, { headers: { "content-length": String(archive.length) } });
  };
  const progress = createManagedRuntimeProgressReporter("antigravity", () => now);
  const install = installManagedAntigravityRuntime({
    ...appleSilicon, rootDir: path.join(directory, "managed"), fetch, progress, verify: async () => {},
  });
  try {
    await Promise.race([install, paused.promise]);
    await setImmediate();
    // Once the first report interval has elapsed, the first chunk must be visible even while the next is stalled.
    expect(readManagedRuntimeProgress().find((event) => event.runtime === "antigravity")).toMatchObject({
      phase: "downloading", receivedBytes: firstChunk.length, totalBytes: archive.length,
    });
  } finally {
    resume.resolve();
    try {
      await install;
    } finally {
      progress.idle();
    }
  }
}

it("keeps unsupported platforms off the release feed", async () => {
  const options = { platform: "darwin", arch: "x64", fetch: vi.fn<typeof globalThis.fetch>() } as const;
  expect(await readManagedAntigravityStatus(options)).toEqual({ status: "unsupported" });
  await expect(installManagedAntigravityRuntime(options)).rejects.toThrow("Apple Silicon");
  expect(options.fetch).not.toHaveBeenCalled();
});

describe.skipIf(process.platform === "win32")("managed Antigravity activation", () => {
  it("reports the first chunk when headers arrive after 250 ms and the body then stalls", async () => {
    await withRuntimeRoot((directory) => expectFirstChunkDuringPause(directory, 250, 0));
  });

  it("preserves the reporting clock across slow headers and a paused body", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ min: 250, max: 10_000 }),
      fc.integer({ min: 0, max: 249 }),
      (headersAt, firstChunkDelay) => withRuntimeRoot(
        (directory) => expectFirstChunkDuringPause(directory, headersAt, firstChunkDelay),
      ),
    ), { numRuns: 5 });
  });

  it.each(["known", "missing", "encoded"] as const)("reports download bytes with a %s archive length", async (length) => {
    await withRuntimeRoot(async (directory) => {
      const archive = await makeArchive(directory);
      const version = "1.5.28";
      const fetchRelease = releaseFetch(archive, version);
      const fetch: typeof globalThis.fetch = async (request, init) => {
        const response = await fetchRelease(request, init);
        if (request !== manifestUrl && length !== "missing") {
          response.headers.set("content-length", String(length === "encoded" ? 1 : archive.byteLength));
          if (length === "encoded") response.headers.set("content-encoding", "gzip");
        }
        return response;
      };
      let now = 0;
      const progress = createManagedRuntimeProgressReporter("antigravity", () => {
        now += 250;
        return now;
      });
      const onProgress = vi.fn<(event: ManagedRuntimeProgress) => void>();
      const unsubscribe = subscribeManagedRuntimeProgress(onProgress);
      try {
        await installManagedAntigravityRuntime({
          ...appleSilicon, rootDir: path.join(directory, "managed"), fetch, progress, verify: async () => {},
        });
        const downloads = onProgress.mock.calls.map(([event]) => event).filter((event) => event.phase === "downloading");
        expect(downloads.at(-1)).toMatchObject({
          runtime: "antigravity", tag: version, receivedBytes: archive.byteLength,
        });
        // Only the length of the bytes delivered to the installer can determine download progress.
        expect(downloads.at(-1)?.totalBytes).toBe(length === "known" ? archive.byteLength : undefined);
      } finally {
        unsubscribe();
        progress.idle();
      }
    });
  });

  it("protects relative profile pins resolved through a different login-shell PATH", async () => {
    await withRuntimeRoot(async (directory) => {
      const archive = await makeArchive(directory);
      const root = await mkdtemp(path.join(directory, "login-path-"));
      const launchBin = path.join(root, "login-bin");
      const desktopBin = path.join(root, "desktop-bin");
      const configPath = path.join(root, "profiles", "offline", "config.toml");
      vi.stubEnv("PWRAGENT_HOME", root);
      vi.stubEnv("PATH", desktopBin);
      try {
        const install = (offset: number) => installManagedAntigravityRuntime({
          ...appleSilicon, fetch: releaseFetch(archive, `1.5.${offset}`), verify: async () => {},
        });
        const pinned = await install(0);
        await mkdir(launchBin);
        await symlink(pinned.command, path.join(launchBin, "agy"));
        await mkdir(path.dirname(configPath), { recursive: true });
        await writeFile(configPath, '[acp_agents.antigravity]\ncli_path = "agy"\n');
        const [record] = await discoverLocalAcpAgentRecords({
          antigravitySelectionConfigPath: configPath,
          preferences: { antigravity: { overridePath: "agy" } },
          env: { PATH: launchBin },
          discover: async () => [{
            strategyId: "antigravity", backendId: "acp:antigravity", name: "Antigravity",
            args: ["acp"], env: {}, discoveredAt: 0, instances: [{ command: "agy", source: "override" }],
          }],
        });
        expect(record?.launchDescriptor?.managedAntigravityFallback).toBe(false);
        expect(record?.launchDescriptor?.command).toBe(await realpath(pinned.command));
        const unused = await install(1);
        await install(2);
        await install(3);
        expect(await readFile(pinned.command, "utf8")).toBe(fixtureBinary);
        await expect(readFile(unused.command)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  it("starts a standalone executable while a different owner holds the managed lock", async () => {
    await withRuntimeRoot(async (directory) => {
      vi.stubEnv("PWRAGENT_HOME", directory);
      try {
        const root = path.join(directory, "agents", "antigravity");
        await mkdir(root, { recursive: true });
        const command = path.join(directory, "standalone");
        await writeFile(command, fixtureBinary, { mode: 0o700 });
        const transport = new AcpStdioJsonRpcTransport({
          launchDescriptor: {
            backendId: "acp:antigravity", registryId: "antigravity", distributionKind: "local",
            command, args: [], env: {},
          },
          spawn: () => spawn(process.execPath, ["-e", "process.stdin.resume()"], { detached: true }),
        });
        try {
          await withAntigravityRuntimeLock(root, async () => { await transport.connect(); });
        } finally {
          await transport.close();
        }
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("collects abandoned staging and bounds unused releases while preserving every profile selection", async () => {
    await withRuntimeRoot(async (directory) => {
      const archive = await makeArchive(directory);
      await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom("direct", "alias", "clear", "keep"), {
        minLength: 4, maxLength: 8,
      }), async (choices) => {
        const home = await mkdtemp(path.join(directory, "retention-"));
        vi.stubEnv("PWRAGENT_HOME", home);
        try {
          const root = path.join(home, "agents", "antigravity");
          const abandoned = ".install-2147483647-abcdEF";
          const busy = `.install-${process.pid}-abcdEF`;
          const ownerless = ".install-abcdEF";
          for (const name of [abandoned, busy, ownerless]) {
            await mkdir(path.join(root, name), { recursive: true });
          }
          const profiles = ["default", "inactive"].map((profile) => path.join(home, "profiles", profile));
          await Promise.all(profiles.map((profile) => mkdir(profile, { recursive: true })));
          const selections: Array<string | undefined> = [];
          const install = (index: number) => installManagedAntigravityRuntime({
            ...appleSilicon, fetch: releaseFetch(archive, `1.5.${index}`), verify: async () => {},
          });
          let active = await install(0);
          for (const [index, choice] of choices.entries()) {
            const profile = index % profiles.length;
            if (choice !== "keep") {
              selections[profile] = choice === "clear" ? undefined : active.command;
              let chosen = selections[profile];
              if (choice === "alias") {
                chosen = path.join(home, `alias-${index}`);
                await symlink(active.command, chosen);
              }
              await writeFile(path.join(profiles[profile], "config.toml"),
                `[acp_agents.antigravity]\ncli_path = ${JSON.stringify(chosen ?? "")}\n`);
            }
            const previous = active;
            active = await install(index + 1);
            const retained = new Set([active.command, previous.command, ...selections.filter((command) => command !== undefined)]);
            const releases = await readdir(path.join(root, "versions"));
            expect(new Set(releases.map((name) => path.join(root, "versions", name, "agy")))).toEqual(retained);
            expect((await readdir(root)).filter((name) => name.startsWith(".install-")).sort()).toEqual([busy, ownerless].sort());
          }
        } finally {
          vi.unstubAllEnvs();
          await rm(home, { recursive: true, force: true });
        }
      }), { numRuns: 5, examples: [[["direct", "alias", "keep", "keep", "clear", "clear", "keep", "keep"]]] });
    });
  });

  it("keeps aliased releases until every ACP child releases its hold", async () => {
    await withRuntimeRoot(async (directory) => {
      const archive = await makeArchive(directory);
      vi.stubEnv("PWRAGENT_HOME", directory);
      try {
        const install = (index: number) => installManagedAntigravityRuntime({
          ...appleSilicon, fetch: releaseFetch(archive, `1.5.${index}`), verify: async () => {},
        });
        const held = await install(0);
        const alias = path.join(directory, "agy-alias");
        await symlink(held.command, alias);
        const heldPath = await realpath(held.command);
        const startChild = (command: string) => {
          expect(command).toBe(heldPath);
          return spawn(process.execPath, ["-e", "process.stdin.resume()"], { detached: true });
        };
        const starts = [vi.fn(startChild), vi.fn(startChild)];
        const transports = starts.map((spawnChild) => new AcpStdioJsonRpcTransport({
          launchDescriptor: {
            backendId: "acp:antigravity", registryId: "antigravity", distributionKind: "local",
            command: alias, args: [], env: {},
          },
          spawn: spawnChild,
        }));
        try {
          await Promise.all([...transports.map((transport) => transport.connect()), transports[0].connect()]);
          expect(starts[0]).toHaveBeenCalledOnce();
          expect(starts[1]).toHaveBeenCalledOnce();
          const firstChild = starts[0].mock.results[0].value;
          const owner = firstChild.pid;
          expect(owner).toBeTypeOf("number");
          const root = path.join(directory, "agents", "antigravity");
          const busy = path.join(root, `.install-${owner}-abcdef`);
          await mkdir(busy);
          const current = await install(1);
          await rm(alias);
          await symlink(current.command, alias);
          await install(2);
          expect(await readFile(held.command, "utf8")).toBe(fixtureBinary);
          expect(await readdir(busy)).toEqual([]);
          // Broken-pipe recovery reaps the managed process and drops its hold
          // while the other ACP process still protects the release.
          const exited = once(firstChild, "close");
          firstChild.stdout.emit("error", Object.assign(new Error("fixture broken pipe"), { code: "EPIPE" }));
          await exited;
          expect(transports[0].disconnected).toBe(true);
          expect(transports[1].disconnected).toBe(false);
          await transports[0].close();
          await install(3);
          expect(await readFile(held.command, "utf8")).toBe(fixtureBinary);
          await expect(readdir(busy)).rejects.toMatchObject({ code: "ENOENT" });
          await transports[1].close();
          await install(4);
          await expect(readFile(held.command)).rejects.toMatchObject({ code: "ENOENT" });

          // A cached automatic selection can recover, while a saved exact
          // path must never silently change to a different binary.
          for (const command of [held.command, alias]) {
            for (const automatic of [false, true]) {
              const start = vi.fn(() => spawn(process.execPath, ["-e", "process.stdin.resume()"], { detached: true }));
              const transport = new AcpStdioJsonRpcTransport({
                launchDescriptor: {
                  backendId: "acp:antigravity", registryId: "antigravity", distributionKind: "local",
                  command, args: [], env: {}, managedAntigravityFallback: automatic,
                },
                spawn: (executable) => {
                  if (automatic) expect(executable).toContain("1.5.4-");
                  else expect(executable).toBe(command);
                  return start();
                },
              });
              try {
                await transport.connect();
                expect(start).toHaveBeenCalledOnce();
              } finally {
                await transport.close();
              }
            }
          }
        } finally {
          await Promise.allSettled(transports.map((transport) => transport.close()));
        }
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("rejects a managed selection whose publication lost the race with pruning", async () => {
    await withRuntimeRoot(async (directory) => {
      const archive = await makeArchive(directory);
      vi.stubEnv("PWRAGENT_HOME", directory);
      try {
        const store = new DesktopConfigStore({
          configPath: path.join(directory, "profiles", "default", "config.toml"),
        });
        const root = path.join(directory, "agents", "antigravity");
        const install = (index: number) => installManagedAntigravityRuntime({
          ...appleSilicon, fetch: releaseFetch(archive, `1.5.${index}`), verify: async () => {},
        });
        const { command } = await install(0);
        const alias = path.join(directory, "older-agy");
        await symlink(command, alias);
        const select = (cliPath: string) => store.write({ acpAgents: { antigravity: { cliPath } } }, ["providers"]);
        await select(alias);
        const previous = await install(1);
        const active = await install(2);
        expect(await readFile(command, "utf8")).toBe(fixtureBinary);
        await select("");
        const attemptedSelection = Promise.withResolvers<unknown>();
        await withAntigravityRuntimeLock(root, async (assertLocked) => {
          attemptedSelection.resolve(select(alias).catch((error: unknown) => error));
          await pruneAntigravityRuntime(root, active.command, previous.command, assertLocked);
        });
        expect(await attemptedSelection.promise).toMatchObject({
          message: "The selected managed Antigravity release is no longer installed.",
        });
        for (const cliPath of [command, alias]) {
          await expect(select(cliPath)).rejects.toThrow("no longer installed");
        }
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });

  it("activates a release that enforces the ACP v1 initialize client schema", async () => {
    await withRuntimeRoot(async (directory) => {
      const archive = await makeArchive(directory);
      const version = "1.5.14";
      const hostVersion = "93.7.1+validator";
      using _packaged = vi.spyOn(getOwnerHostServices().application, "isPackaged", "get").mockReturnValue(true);
      using _host = vi.spyOn(getOwnerHostServices().application, "getVersion").mockReturnValue(hostVersion);
      const request = vi.spyOn(AcpStdioJsonRpcTransport.prototype, "request").mockImplementation(async (method, params) => {
        expect(method).toBe("initialize");
        expect(params?.protocolVersion).toBe(1);
        expect(params?.clientInfo).toEqual({ name: "pwragent", title: "PwrAgent", version: hostVersion });
        return { protocolVersion: 1, agentInfo: { name: "Antigravity ACP Server", version } };
      });
      try {
        const { version: installed } = await installManagedAntigravityRuntime({
          ...appleSilicon, rootDir: path.join(directory, "managed"), fetch: releaseFetch(archive, version),
        });
        expect(installed).toBe(version);
        expect(request).toHaveBeenCalledOnce();
      } finally {
        request.mockRestore();
      }
    });
  });

  it("only publishes successfully verified releases across upgrades, failures and cancellations", async () => {
    await withRuntimeRoot(async (directory) => {
      const archive = await makeArchive(directory);
      const operation = fc.constantFrom("success", "checksum", "url", "download", "verify", "abort");
      await fc.assert(fc.asyncProperty(
        fc.array(operation, { maxLength: 10 }),
        async (operations) => {
          const rootDir = await mkdtemp(path.join(directory, "runs-"));
          const location = { ...appleSilicon, rootDir };
          let published: ManagedAntigravityRuntime | undefined;
          for (const [index, outcome] of ["success" as const, ...operations].entries()) {
            const version = `1.5.${index}`;
            const abort = new AbortController();
            const previous = published;
            const verify = vi.fn(async (command: string, expectedVersion: string) => {
              expect(expectedVersion).toBe(version);
              expect(await readFile(command, "utf8")).toBe(fixtureBinary);
              expect(await readManagedAntigravityStatus(location)).toEqual(previous
                ? { status: "installed", runtime: previous }
                : { status: "not-installed" });
              if (outcome === "verify") throw new Error("ACP validation failed");
              if (outcome === "abort") abort.abort();
            });
            const fault = outcome === "checksum" || outcome === "url" || outcome === "download" ? outcome : undefined;
            const fetch = releaseFetch(archive, version, fault);
            const install = installManagedAntigravityRuntime({ ...location, fetch, verify, signal: abort.signal });
            if (outcome === "success") {
              published = await install;
              expect(published.version).toBe(version);
            } else {
              await expect(install).rejects.toThrow();
            }
            expect(verify).toHaveBeenCalledTimes(fault ? 0 : 1);
            if (outcome === "url") expect(fetch).toHaveBeenCalledTimes(1);
            expect(await readManagedAntigravityStatus(location)).toEqual({ status: "installed", runtime: published });
            if (previous) expect(await readFile(previous.command, "utf8")).toBe(fixtureBinary);
            expect((await readdir(rootDir)).filter((name) => name.startsWith(".install-"))).toEqual([]);
          }
          await rm(rootDir, { force: true, recursive: true });
        },
      ), { numRuns: 5, examples: [
        [["checksum", "url", "download", "verify", "abort", "success", "verify", "abort", "success"]],
      ] });
    });
  });

  it("rejects concurrent installs in one process and keeps the old runtime visible during verification", async () => {
    await withRuntimeRoot(async (directory) => {
      const archive = await makeArchive(directory);
      const location = { ...appleSilicon, rootDir: path.join(directory, "managed") };
      const first = await installManagedAntigravityRuntime({
        ...location, fetch: releaseFetch(archive, "1.5.13"), verify: async () => {},
      });
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const options = {
        ...location,
        fetch: releaseFetch(archive, "1.5.14"),
        verify: async () => {
          entered.resolve();
          await release.promise;
        },
      };
      const second = installManagedAntigravityRuntime(options);
      await Promise.race([entered.promise, second]);
      try {
        expect(await readManagedAntigravityStatus(location)).toEqual({ status: "installed", runtime: first });
        await expect(installManagedAntigravityRuntime(options)).rejects.toThrow("already in progress");
      } finally {
        release.resolve();
        await second;
      }
      expect((await readManagedAntigravityStatus(location))).toEqual({ status: "installed", runtime: await second });
    });
  });

  async function raceReleases(
    directory: string,
    first: { archive: Buffer<ArrayBuffer>; version: string },
    second: { archive: Buffer<ArrayBuffer>; version: string },
    firstFinishesLast: boolean,
  ): Promise<void> {
    const rootDir = await mkdtemp(path.join(directory, "installs-"));
    // Two lexical paths bypass the process-local guard while sharing the same
    // activation files, as independently running owners do.
    const alias = path.join(directory, "alias");
    await symlink(rootDir, alias);
    try {
      const releases = [first, second];
      const entered = releases.map(() => Promise.withResolvers<void>());
      const finish = releases.map(() => Promise.withResolvers<void>());
      const installs = releases.map(({ archive, version }, index) =>
        installManagedAntigravityRuntime({
          ...appleSilicon,
          rootDir: path.join(index === 0 ? rootDir : alias, "managed"),
          fetch: releaseFetch(archive, version),
          verify: async (command) => {
            entered[index].resolve();
            await finish[index].promise;
            expect(await readFile(command)).not.toHaveLength(0);
          },
        }),
      );
      try {
        await Promise.race([Promise.all(entered.map(({ promise }) => promise)), ...installs]);
        const earlier = firstFinishesLast ? 1 : 0;
        finish[earlier].resolve();
        const earlierRuntime = await installs[earlier];
        finish[1 - earlier].resolve();
        const laterRuntime = await installs[1 - earlier];
        const active = await readManagedAntigravityStatus({ ...appleSilicon, rootDir: path.join(rootDir, "managed") });
        const expectedRuntime = first.version === second.version || firstFinishesLast ? earlierRuntime : laterRuntime;
        expect(active).toMatchObject({ status: "installed", runtime: { version: second.version } });
        if (active.status !== "installed") throw new Error("Expected an active runtime");
        expect(await realpath(active.runtime.command)).toBe(await realpath(expectedRuntime.command));
        expect(await realpath(laterRuntime.command)).toBe(await realpath(active.runtime.command));
      } finally {
        for (const gate of finish) gate.resolve();
        await Promise.allSettled(installs);
      }
    } finally {
      await rm(alias, { force: true });
      await rm(rootDir, { recursive: true, force: true });
    }
  }

  it("keeps 1.5.15 active when a slower installer finishes verifying 1.5.14", async () => {
    await withRuntimeRoot(async (directory) => {
      const archive = await makeArchive(directory);
      await raceReleases(directory, { archive, version: "1.5.14" }, { archive, version: "1.5.15" }, true);
    });
  });

  it("keeps a concurrent activation of the same version when the staged digest differs", async () => {
    await withRuntimeRoot(async (directory) => {
      const original = await makeArchive(directory);
      const rebuilt = await makeArchive(directory, ["antigravity"], "rebuilt executable");
      await raceReleases(directory, { archive: original, version: "1.5.14" }, { archive: rebuilt, version: "1.5.14" }, true);
    });
  });

  it("allows a later explicit reinstall of a rebuilt release with the same version", async () => {
    await withRuntimeRoot(async (directory) => {
      const options = { ...appleSilicon, rootDir: path.join(directory, "managed"), verify: async () => {} };
      const original = await makeArchive(directory);
      const previous = await installManagedAntigravityRuntime({ ...options, fetch: releaseFetch(original, "1.5.14") });
      const rebuilt = await makeArchive(directory, ["antigravity"], "rebuilt executable");
      const active = await installManagedAntigravityRuntime({ ...options, fetch: releaseFetch(rebuilt, "1.5.14") });
      expect(await readFile(active.command, "utf8")).toBe("rebuilt executable");
      expect(await readFile(previous.command, "utf8")).toBe(fixtureBinary);
      expect(await readManagedAntigravityStatus(options)).toEqual({ status: "installed", runtime: active });
    });
  });

  it.each([false, true])("preserves the newest verified version (older release verifies last=%s)", async (firstFinishesLast) => {
    await withRuntimeRoot(async (directory) => {
      const archive = await makeArchive(directory);
      await raceReleases(directory, { archive, version: "1.5.9" }, { archive, version: "1.5.10" }, firstFinishesLast);
    });
  });

  it("rejects a checksummed archive with a symlink or extra file before running ACP", async () => {
    await withRuntimeRoot(async (directory) => {
      await symlink("antigravity", path.join(directory, "extra"));
      const location = { ...appleSilicon, rootDir: path.join(directory, "managed") };
      const verify = vi.fn();
      const extraEntry = await makeArchive(directory, ["antigravity", "extra"]);
      await rm(path.join(directory, "antigravity"));
      await symlink("external", path.join(directory, "antigravity"));
      const linkedEntryPath = path.join(directory, "linked.tar.gz");
      await create({ cwd: directory, gzip: true, file: linkedEntryPath }, ["antigravity"]);
      const linkedEntry = await readFile(linkedEntryPath);
      for (const archive of [extraEntry, linkedEntry]) {
        await expect(installManagedAntigravityRuntime({
          ...location, fetch: releaseFetch(archive, "1.5.14"), verify,
        })).rejects.toThrow("archive layout");
      }
      expect(verify).not.toHaveBeenCalled();
      expect(await readManagedAntigravityStatus(location)).toEqual({ status: "not-installed" });
    });
  });

  it("ignores a runtime pointer escaping the managed release directory", async () => {
    await withRuntimeRoot(async (directory) => {
      const rootDir = path.join(directory, "managed");
      const target = `versions/1.5.14-${"a".repeat(128)}/agy`;
      const external = path.join(directory, "external");
      await mkdir(path.dirname(path.join(external, target)), { recursive: true });
      await writeFile(path.join(external, target), fixtureBinary, { mode: 0o700 });
      await mkdir(rootDir);
      await symlink(path.join(external, "versions"), path.join(rootDir, "versions"));
      await symlink(target, path.join(rootDir, "active"));
      expect(await readManagedAntigravityStatus({ ...appleSilicon, rootDir })).toEqual({ status: "not-installed" });
    });
  });
});

describe("Antigravity release checks", () => {
  it("reuses a recent answer, asks again when forced, and shares one request between callers", async () => {
    resetAntigravityReleaseChecks();
    await withRuntimeRoot(async (rootDir) => {
      const fetch = releaseFetch(await makeArchive(rootDir), "1.5.16");
      let now = 1_000;
      const options = { ...appleSilicon, rootDir, fetch, now: () => now, maxAgeMs: 60_000 };
      const [first, second] = await Promise.all([
        checkLatestAntigravityRelease(options),
        checkLatestAntigravityRelease(options),
      ]);
      expect(first).toEqual({ latestVersion: "1.5.16", checkedAt: 1_000 });
      expect(second).toEqual(first);
      expect(fetch).toHaveBeenCalledTimes(1);
      now += 30_000;
      await checkLatestAntigravityRelease(options);
      expect(fetch).toHaveBeenCalledTimes(1);
      await expect(checkLatestAntigravityRelease({ ...options, maxAgeMs: 0 }))
        .resolves.toEqual({ latestVersion: "1.5.16", checkedAt: 31_000 });
      expect(fetch).toHaveBeenCalledTimes(2);
      now += 61_000;
      await checkLatestAntigravityRelease(options);
      expect(fetch).toHaveBeenCalledTimes(3);
    });
  });

  it("rejects a manifest pointing outside Google's archive, and remembers nothing from it", async () => {
    resetAntigravityReleaseChecks();
    await withRuntimeRoot(async (rootDir) => {
      const archive = await makeArchive(rootDir);
      const options = { ...appleSilicon, rootDir, maxAgeMs: 60_000 };
      await expect(checkLatestAntigravityRelease({ ...options, fetch: releaseFetch(archive, "1.5.16", "url") }))
        .rejects.toThrow("Unexpected archive URL");
      const fetch = releaseFetch(archive, "1.5.16");
      await expect(checkLatestAntigravityRelease({ ...options, fetch })).resolves.toMatchObject({ latestVersion: "1.5.16" });
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  });

  it("fails only the caller whose signal aborts, not the others sharing its request", async () => {
    resetAntigravityReleaseChecks();
    await withRuntimeRoot(async (rootDir) => {
      const fetch = releaseFetch(await makeArchive(rootDir), "1.5.16");
      const options = { ...appleSilicon, rootDir, fetch, maxAgeMs: 0 };
      const leaving = new AbortController();
      const first = checkLatestAntigravityRelease({ ...options, signal: leaving.signal });
      const second = checkLatestAntigravityRelease({ ...options, signal: new AbortController().signal });
      leaving.abort(new Error("window closed"));
      await expect(first).rejects.toThrow("window closed");
      await expect(second).resolves.toMatchObject({ latestVersion: "1.5.16" });
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps unsupported platforms off the manifest", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    await expect(checkLatestAntigravityRelease({ platform: "linux", arch: "x64", fetch })).rejects.toThrow("Apple Silicon");
    expect(fetch).not.toHaveBeenCalled();
  });
});
