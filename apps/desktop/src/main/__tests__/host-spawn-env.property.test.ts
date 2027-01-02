import { ChildProcess, execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpClientTerminalHost, type AcpClientTerminalChildProcess } from "../acp/acp-client-terminals";
import { AcpStdioJsonRpcTransport, buildAcpChildProcessEnv } from "../acp/acp-stdio-transport";
import * as childProcessEnv from "../child-process-env";
import * as gitRuntime from "../git-runtime";
import { setHostSpawnEnvResolver } from "../host-spawn-env";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";
import { DesktopSettingsService } from "../settings/desktop-settings-service";

vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(),
  execFile: vi.fn(),
}));

vi.mock("../git-runtime", async (original) => {
  const actual = await original<typeof import("../git-runtime")>();
  return {
    ...actual,
    gitRuntimeEnvironment: vi.fn(actual.gitRuntimeEnvironment),
  };
});

vi.mock("../child-process-env", async (original) => {
  const actual = await original<typeof import("../child-process-env")>();
  return {
    ...actual,
    buildPwrAgentChildProcessEnv: vi.fn(actual.buildPwrAgentChildProcessEnv),
  };
});

const MBT_RUNS = Number(process.env.MBT_RUNS ?? 25);
const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

type Probe = {
  child: ChildProcess;
  callback: (error: Error | null, stdout: string, stderr: string) => void;
};

const tempRoots: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function formatMarkedEnv(entries: Record<string, string>): string {
  const lines = Object.entries(entries).map(([key, value]) => `${key}=${value}`);
  return `__PWRAGENT_LOGIN_SHELL_ENV_START__\n${lines.join("\n")}\n__PWRAGENT_LOGIN_SHELL_ENV_END__\n`;
}

class FakeTerminalChild extends EventEmitter implements AcpClientTerminalChildProcess {
  pid: number | undefined = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => {
    this.finish(143);
    return true;
  });

  finish(code = 0): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit("exit", code, null);
    this.emit("close", code, null);
  }
}

function createFakeTerminalChild(): FakeTerminalChild {
  return new FakeTerminalChild();
}

class FakeAcpStdioChild extends EventEmitter {
  readonly stdin = new Writable({
    write: (chunk, _encoding, callback) => {
      const payload = JSON.parse(String(chunk)) as { id?: string | number };
      callback();
      if (payload.id !== undefined) {
        setImmediate(() => {
          this.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: payload.id, result: { ok: true } })}\n`);
        });
      }
    },
  });
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly kill = vi.fn((signal: NodeJS.Signals = "SIGTERM") => {
    this.signalCode = signal;
    this.emit("close");
    return true;
  });
}

function createSettingsFixture() {
  const root = createTempDir("host-spawn-env-mbt-");
  const configPath = path.join(root, "config.toml");
  const configStore = new DesktopConfigStore({ configPath });
  const probes: Probe[] = [];
  vi.mocked(execFile).mockImplementation((...args: unknown[]) => {
    const child = new ChildProcess();
    probes.push({ child, callback: args[3] as Probe["callback"] });
    return child;
  });
  let now = 0;
  const codexHome = path.join(root, "codex");
  const service = new DesktopSettingsService({
    env: {
      HOME: root,
      SHELL: "/fixture/shell",
      PATH: "/parent/bin",
      PARENT_ONLY: "parent-value",
      OVERRIDE_ME: "from-parent",
      ELECTRON_RENDERER_URL: "http://parent.invalid",
    },
    configPath,
    configStore,
    codexHome,
    secretStore: new MemoryDesktopSecretStore(),
    now: () => now,
  });
  return {
    root,
    codexHome,
    service,
    configStore,
    probes,
    advanceTime: (ms: number) => {
      now += ms;
    },
  };
}

function totalCollectionEntries(instance: object): number {
  let total = 0;
  for (const value of Object.values(instance)) {
    if (value instanceof Map || value instanceof Set) {
      total += value.size;
    }
  }
  return total;
}

afterEach(() => {
  setHostSpawnEnvResolver(undefined);
  vi.clearAllMocks();
  for (const root of tempRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("DesktopSettingsService host spawn env model & scaling", () => {
  it.skipIf(process.platform === "win32")(
    "removes stale keys on TTL refresh and drops previous custom Git PATH when switching back to bundled Git",
    async () => {
      const { root, service, configStore, probes, advanceTime } = createSettingsFixture();
      try {
        // 1. Initial hydration introduces STALE_KEY and overrides OVERRIDE_ME.
        const first = service.resolveHostSpawnEnvAsync();
        expect(probes).toHaveLength(1);
        probes[0]!.callback(
          null,
          formatMarkedEnv({
            PATH: "/opt/homebrew/bin:/usr/bin",
            STALE_KEY: "old-shell-value",
            OVERRIDE_ME: "from-shell-1",
            ELECTRON_RENDERER_URL: "http://shell.invalid",
          }),
          "",
        );
        probes[0]!.child.emit("close", 0, null);
        const env1 = await first;
        expect(env1.STALE_KEY).toBe("old-shell-value");
        expect(env1.OVERRIDE_ME).toBe("from-shell-1");
        expect(env1.ELECTRON_RENDERER_URL).toBeUndefined();

        // 2. Switch to custom Git path, then back to bundled Git.
        const customGitDir = path.join(root, "custom-git-bin");
        const customGitBin = path.join(customGitDir, "git");
        await service.writeConfigPatchTargeted({ applications: { git: { path: customGitBin } } });
        const envCustom = await service.resolveHostSpawnEnvAsync();
        expect(envCustom).toBe(env1);
        expect(envCustom.GIT_EXEC_PATH).toBeUndefined();
        expect(envCustom.PATH?.split(path.delimiter)).toContain(customGitDir);

        await service.writeConfigPatchTargeted({ applications: { git: { path: "" } } });
        const envBundled = await service.resolveHostSpawnEnvAsync();
        expect(envBundled).toBe(env1);
        expect(envBundled.GIT_EXEC_PATH).toBeDefined();
        expect(envBundled.PATH?.split(path.delimiter)).not.toContain(customGitDir);

        // 3. Expire TTL: serve the already-hydrated env immediately while refreshing in the background.
        advanceTime(10 * 60_000);
        const refresh = service.resolveHostSpawnEnvAsync();
        const concurrent = service.resolveTerminalSpawnEnvAsync();
        expect(probes).toHaveLength(2);
        let immediateResolved = false;
        const immediate = Promise.all([refresh, concurrent]).then((result) => {
          immediateResolved = true;
          return result;
        });
        await drain();
        expect(immediateResolved).toBe(true);
        const [envImmediate, envConcurrent] = await immediate;
        expect(envImmediate).toBe(env1);
        expect(envConcurrent).toBe(env1);
        expect(envImmediate.STALE_KEY).toBe("old-shell-value");

        probes[1]!.callback(
          null,
          formatMarkedEnv({
            PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin",
            FRESH_KEY: "new-shell-value",
          }),
          "",
        );
        probes[1]!.child.emit("close", 0, null);
        await drain();
        const env2 = await service.resolveHostSpawnEnvAsync();
        expect(env2).toBe(env1);
        expect(env2.STALE_KEY).toBeUndefined();
        expect(env2.OVERRIDE_ME).toBe("from-parent");
        expect(env2.FRESH_KEY).toBe("new-shell-value");
        expect(env2.PARENT_ONLY).toBe("parent-value");
      } finally {
        for (const probe of probes) {
          probe.callback(null, "", "");
          probe.child.emit("close", 0, null);
        }
        await service.closeCommandDiscovery();
        configStore.dispose();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps serving the hydrated env non-blockingly when a background TTL refresh returns empty",
    async () => {
      const { service, configStore, probes, advanceTime } = createSettingsFixture();
      try {
        const first = service.resolveHostSpawnEnvAsync();
        expect(probes).toHaveLength(1);
        probes[0]!.callback(
          null,
          formatMarkedEnv({
            PATH: "/opt/homebrew/bin:/usr/bin",
            HYDRATED_KEY: "from-initial",
          }),
          "",
        );
        probes[0]!.child.emit("close", 0, null);
        const env1 = await first;
        expect(env1.HYDRATED_KEY).toBe("from-initial");

        // Trigger a background refresh whose probe fails/returns empty.
        advanceTime(10 * 60_000);
        const staleRead = service.resolveHostSpawnEnvAsync();
        expect(probes).toHaveLength(2);
        let staleSettled = false;
        void staleRead.then(() => { staleSettled = true; });
        await drain();
        expect(staleSettled).toBe(true);
        expect((await staleRead).HYDRATED_KEY).toBe("from-initial");

        // Settle the empty background refresh and any fallback probes.
        for (let attempt = 0; attempt < 8 && probes.length > 1; attempt += 1) {
          const probe = probes[1 + attempt];
          if (!probe) break;
          probe.callback(null, "", "");
          probe.child.emit("close", 0, null);
          await drain();
        }
        const probesAfterEmpty = probes.length;

        // After the short retry TTL expires, the next read still serves stale immediately.
        advanceTime(60_000);
        const retryRead = service.resolveHostSpawnEnvAsync();
        expect(probes.length).toBe(probesAfterEmpty + 1);
        let retrySettled = false;
        void retryRead.then(() => { retrySettled = true; });
        await drain();
        expect(retrySettled).toBe(true);
        expect((await retryRead).HYDRATED_KEY).toBe("from-initial");
      } finally {
        for (const probe of probes) {
          probe.callback(null, "", "");
          probe.child.emit("close", 0, null);
        }
        await service.closeCommandDiscovery();
        configStore.dispose();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "model: interleaved host/codex/terminal env requests, refreshes, Git switches, and close preserve invariants",
    async () => {
      type SettingsStep =
        | { kind: "resolveBurst"; callers: Array<"host" | "codex" | "terminal" | "snapshot"> }
        | { kind: "completeProbe"; mode: "success-a" | "success-b" | "empty" | "error" }
        | { kind: "advanceTime"; ms: number }
        | { kind: "setGit"; mode: "bundled" | "custom-a" | "custom-b" }
        | { kind: "close" };

      const stepArb: fc.Arbitrary<SettingsStep> = fc.oneof(
        fc.record({
          kind: fc.constant("resolveBurst" as const),
          callers: fc.array(
            fc.constantFrom("host" as const, "codex" as const, "terminal" as const, "snapshot" as const),
            { minLength: 1, maxLength: 5 },
          ),
        }),
        fc.record({
          kind: fc.constant("completeProbe" as const),
          mode: fc.constantFrom("success-a" as const, "success-b" as const, "empty" as const, "error" as const),
        }),
        fc.record({
          kind: fc.constant("advanceTime" as const),
          ms: fc.constantFrom(1_000, 35_000, 6 * 60_000),
        }),
        fc.record({
          kind: fc.constant("setGit" as const),
          mode: fc.constantFrom("bundled" as const, "custom-a" as const, "custom-b" as const),
        }),
        fc.record({ kind: fc.constant("close" as const) }),
      );

      await fc.assert(
        fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 20 }), async (steps) => {
          vi.clearAllMocks();
          const { root, codexHome, service, configStore, probes, advanceTime } = createSettingsFixture();
          const gitDirA = path.join(root, "git-a");
          const gitDirB = path.join(root, "git-b");
          const pendingRequests: Promise<NodeJS.ProcessEnv>[] = [];
          let envIdentity: NodeJS.ProcessEnv | undefined;
          let probeCursor = 0;
          let closed = false;
          let probesAtClose: number | undefined;
          let gitMode: "bundled" | "custom-a" | "custom-b" = "bundled";
          const modelState: { lastSucceededShell: "none" | "a" | "b"; hydrated: boolean } = {
            lastSucceededShell: "none",
            hydrated: false,
          };

          const completeNextProbe = (mode: "success-a" | "success-b" | "empty" | "error") => {
            if (probeCursor >= probes.length) return;
            const probe = probes[probeCursor++]!;
            if (mode === "error") {
              probe.callback(new Error("shell failed"), "", "");
              probe.child.emit("close", 1, null);
              return;
            }
            if (mode === "empty") {
              probe.callback(null, "", "");
              probe.child.emit("close", 0, null);
              return;
            }
            const payload: Record<string, string> = mode === "success-a"
              ? {
                  PATH: "/shell-a/bin:/usr/bin",
                  SHELL_A: "yes",
                  OVERRIDE_ME: "shell-a",
                  ELECTRON_RENDERER_URL: "http://bad.invalid",
                }
              : {
                  PATH: "/shell-b/bin:/usr/bin",
                  SHELL_B: "yes",
                  ELECTRON_RENDERER_URL: "http://bad.invalid",
                };
            modelState.lastSucceededShell = mode === "success-a" ? "a" : "b";
            modelState.hydrated = true;
            probe.callback(null, formatMarkedEnv(payload), "");
            probe.child.emit("close", 0, null);
          };

          const settleAllOpenProbes = async () => {
            // Drain up to 8 fallback probes if any were spawned by errors/empty outputs.
            for (let attempt = 0; attempt < 8 && probeCursor < probes.length; attempt += 1) {
              const probe = probes[probeCursor++]!;
              probe.callback(null, "", "");
              probe.child.emit("close", 0, null);
              await drain();
            }
          };

          try {
            for (const step of steps) {
              if (step.kind === "resolveBurst") {
                const probesBefore = probes.length;
                const burstPromises: Promise<NodeJS.ProcessEnv>[] = [];
                for (const caller of step.callers) {
                  if (caller === "snapshot") {
                    const snap = service.readHostSpawnEnvSnapshot();
                    envIdentity ??= snap;
                    expect(snap).toBe(envIdentity);
                    expect(snap.ELECTRON_RENDERER_URL).toBeUndefined();
                    expect(snap.CODEX_HOME).toBe(codexHome);
                  } else {
                    const request = caller === "host"
                      ? service.resolveHostSpawnEnvAsync()
                      : caller === "codex"
                        ? service.resolveCodexSpawnEnvAsync()
                        : service.resolveTerminalSpawnEnvAsync();
                    pendingRequests.push(request);
                    burstPromises.push(request);
                  }
                }
                if (closed) {
                  expect(probes.length).toBe(probesAtClose);
                } else {
                  expect(probes.length - probesBefore).toBeLessThanOrEqual(1);
                }
                if (modelState.hydrated && burstPromises.length > 0) {
                  let burstSettled = false;
                  void Promise.all(burstPromises).then(() => { burstSettled = true; });
                  await drain();
                  expect(burstSettled).toBe(true);
                }
              } else if (step.kind === "completeProbe") {
                completeNextProbe(step.mode);
                await drain();
              } else if (step.kind === "advanceTime") {
                advanceTime(step.ms);
              } else if (step.kind === "setGit") {
                gitMode = step.mode;
                const gitPath = gitMode === "custom-a"
                  ? path.join(gitDirA, "git")
                  : gitMode === "custom-b"
                    ? path.join(gitDirB, "git")
                    : "";
                await service.writeConfigPatchTargeted({ applications: { git: { path: gitPath } } });
              } else if (step.kind === "close") {
                if (!closed) {
                  closed = true;
                  probesAtClose = probes.length;
                  const closing = service.closeCommandDiscovery();
                  await settleAllOpenProbes();
                  await closing;
                }
              }
            }

            // Finish any remaining open probes and check final settled state against model.
            await settleAllOpenProbes();
            const results = await Promise.all(pendingRequests);
            const finalEnv = service.readHostSpawnEnvSnapshot();
            envIdentity ??= finalEnv;
            for (const env of results) {
              expect(env).toBe(envIdentity);
            }
            expect(finalEnv.ELECTRON_RENDERER_URL).toBeUndefined();
            expect(finalEnv.CODEX_HOME).toBe(codexHome);
            expect(finalEnv.PARENT_ONLY).toBe("parent-value");

            const pathEntries = (finalEnv.PATH ?? "").split(path.delimiter);
            if (gitMode === "bundled") {
              expect(finalEnv.GIT_EXEC_PATH).toBeDefined();
              expect(pathEntries).not.toContain(gitDirA);
              expect(pathEntries).not.toContain(gitDirB);
            } else if (gitMode === "custom-a") {
              expect(finalEnv.GIT_EXEC_PATH).toBeUndefined();
              expect(pathEntries[0]).toBe(gitDirA);
              expect(pathEntries).not.toContain(gitDirB);
            } else {
              expect(finalEnv.GIT_EXEC_PATH).toBeUndefined();
              expect(pathEntries[0]).toBe(gitDirB);
              expect(pathEntries).not.toContain(gitDirA);
            }

            if (modelState.lastSucceededShell === "a") {
              expect(finalEnv.SHELL_A).toBe("yes");
              expect(finalEnv.SHELL_B).toBeUndefined();
              expect(finalEnv.OVERRIDE_ME).toBe("shell-a");
            } else if (modelState.lastSucceededShell === "b") {
              expect(finalEnv.SHELL_B).toBe("yes");
              expect(finalEnv.SHELL_A).toBeUndefined();
              expect(finalEnv.OVERRIDE_ME).toBe("from-parent");
            }
          } finally {
            await settleAllOpenProbes();
            await service.closeCommandDiscovery();
            await Promise.all(pendingRequests.map((request) => request.catch(() => undefined)));
            configStore.dispose();
          }
        }),
        { numRuns: MBT_RUNS },
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "scaling: concurrent joiners, warm-cache hits, and stale-while-revalidate bursts keep gitRuntimeEnvironment and probe work O(1) across n, 2n, 4n",
    async () => {
      const countsByBurst: number[] = [];
      const countsByWarmHits: number[] = [];
      const countsByStaleBurst: number[] = [];
      const probesByStaleBurst: number[] = [];
      const countsAfterStaleComplete: number[] = [];

      for (const n of [10, 20, 40]) {
        vi.clearAllMocks();
        const { service, configStore, probes, advanceTime } = createSettingsFixture();
        try {
          const burst = Array.from({ length: n }, (_, index) =>
            index % 3 === 0
              ? service.resolveHostSpawnEnvAsync()
              : index % 3 === 1
                ? service.resolveCodexSpawnEnvAsync()
                : service.resolveTerminalSpawnEnvAsync(),
          );
          expect(probes).toHaveLength(1);
          probes[0]!.callback(null, formatMarkedEnv({ PATH: "/opt/homebrew/bin:/usr/bin", HYDRATED: "1" }), "");
          probes[0]!.child.emit("close", 0, null);
          await Promise.all(burst);
          countsByBurst.push(vi.mocked(gitRuntime.gitRuntimeEnvironment).mock.calls.length);

          vi.mocked(gitRuntime.gitRuntimeEnvironment).mockClear();
          for (let i = 0; i < n; i += 1) {
            await service.resolveHostSpawnEnvAsync();
          }
          countsByWarmHits.push(vi.mocked(gitRuntime.gitRuntimeEnvironment).mock.calls.length);

          // Expire TTL and send n concurrent callers while the background refresh is still open.
          advanceTime(10 * 60_000);
          vi.mocked(gitRuntime.gitRuntimeEnvironment).mockClear();
          const probesBeforeStale = probes.length;
          const staleBurst = Array.from({ length: n }, (_, index) =>
            index % 3 === 0
              ? service.resolveHostSpawnEnvAsync()
              : index % 3 === 1
                ? service.resolveCodexSpawnEnvAsync()
                : service.resolveTerminalSpawnEnvAsync(),
          );
          await Promise.all(staleBurst);
          countsByStaleBurst.push(vi.mocked(gitRuntime.gitRuntimeEnvironment).mock.calls.length);
          probesByStaleBurst.push(probes.length - probesBeforeStale);

          probes[1]!.callback(null, formatMarkedEnv({ PATH: "/opt/homebrew/bin:/usr/bin", HYDRATED: "2" }), "");
          probes[1]!.child.emit("close", 0, null);
          await drain();
          countsAfterStaleComplete.push(vi.mocked(gitRuntime.gitRuntimeEnvironment).mock.calls.length);
        } finally {
          for (const probe of probes) {
            probe.callback(null, "", "");
            probe.child.emit("close", 0, null);
          }
          await service.closeCommandDiscovery();
          configStore.dispose();
        }
      }

      // O(1): initial burst calls gitRuntimeEnvironment twice (base + post-hydration),
      // warm hits and non-blocking SWR bursts perform 0 recomputations with 1 background probe,
      // and completing that single background probe recomputes Git env once.
      expect({
        countsByBurst,
        countsByWarmHits,
        countsByStaleBurst,
        probesByStaleBurst,
        countsAfterStaleComplete,
      }).toEqual({
        countsByBurst: [2, 2, 2],
        countsByWarmHits: [0, 0, 0],
        countsByStaleBurst: [0, 0, 0],
        probesByStaleBurst: [1, 1, 1],
        countsAfterStaleComplete: [1, 1, 1],
      });
    },
  );
});

describe("AcpClientTerminalHost async lifecycle model & scaling", () => {
  it("model: interleaved async creates, disposals, exits, and releases preserve limits, precedence, and zero post-disposal spawns", async () => {
    type TerminalStep =
      | { kind: "create"; session: string; useReject: boolean; useUndefined: boolean }
      | { kind: "settlePending"; index: number }
      | { kind: "exitLive"; index: number }
      | { kind: "releaseTerminal"; index: number }
      | { kind: "disposeSession"; session: string }
      | { kind: "disposeAll" };

    const sessionArb = fc.constantFrom("s1", "s2", "s3");
    const stepArb: fc.Arbitrary<TerminalStep> = fc.oneof(
      fc.record({
        kind: fc.constant("create" as const),
        session: sessionArb,
        useReject: fc.boolean(),
        useUndefined: fc.boolean(),
      }),
      fc.record({ kind: fc.constant("settlePending" as const), index: fc.nat({ max: 8 }) }),
      fc.record({ kind: fc.constant("exitLive" as const), index: fc.nat({ max: 8 }) }),
      fc.record({ kind: fc.constant("releaseTerminal" as const), index: fc.nat({ max: 8 }) }),
      fc.record({ kind: fc.constant("disposeSession" as const), session: sessionArb }),
      fc.record({ kind: fc.constant("disposeAll" as const) }),
    );

    const workspace = createTempDir("acp-terminal-mbt-");

    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.array(stepArb, { minLength: 1, maxLength: 30 }),
        async (useExplicitBaseEnv, steps) => {
          setHostSpawnEnvResolver(async () => ({ PATH: "/global-host/bin", ENV_SOURCE: "global" }));

          const pendingResolvers: Array<{
            sessionId: string;
            cancelledBySession: boolean;
            cancelledByAll: boolean;
            settle: () => void;
          }> = [];
          const spawned: Array<{
            terminalId?: string;
            sessionId: string;
            child: ReturnType<typeof createFakeTerminalChild>;
            env: NodeJS.ProcessEnv;
            exited: boolean;
            released: boolean;
          }> = [];
          const pendingCreates: Array<{
            sessionId: string;
            cancelledBySession: boolean;
            cancelledByAll: boolean;
            promise: Promise<unknown>;
          }> = [];
          let hostDisposed = false;
          let spawnWhileDisposed = false;
          const maxLive = 2;
          const maxUnreleased = 4;

          let nextCreateMode: { reject: boolean; undef: boolean } = { reject: false, undef: false };

          const host = new AcpClientTerminalHost({
            maxLiveTerminals: maxLive,
            maxUnreleasedTerminals: maxUnreleased,
            ...(useExplicitBaseEnv ? { baseEnv: { PATH: "/explicit/bin", ENV_SOURCE: "explicit" } } : {}),
            resolveBaseEnv: () => {
              const mode = nextCreateMode;
              const deferred = Promise.withResolvers<NodeJS.ProcessEnv | undefined>();
              pendingResolvers.push({
                sessionId: currentSessionId,
                cancelledBySession: false,
                cancelledByAll: false,
                settle: () => {
                  if (mode.reject) deferred.reject(new Error("env lookup failed"));
                  else if (mode.undef) deferred.resolve(undefined);
                  else deferred.resolve({ PATH: "/resolver/bin", ENV_SOURCE: "resolver" });
                },
              });
              return deferred.promise;
            },
            spawn: (_command, _args, options) => {
              if (hostDisposed) spawnWhileDisposed = true;
              const child = createFakeTerminalChild();
              spawned.push({
                sessionId: currentSessionId,
                child,
                env: (options.env ?? {}) as NodeJS.ProcessEnv,
                exited: false,
                released: false,
              });
              return child;
            },
          });

          let currentSessionId = "s1";
          const assertLiveAndUnreleasedCaps = () => {
            const liveCount = spawned.filter((entry) => !entry.exited).length;
            const unreleasedCount = spawned.filter((entry) => !entry.released).length;
            expect(liveCount).toBeLessThanOrEqual(maxLive);
            expect(unreleasedCount).toBeLessThanOrEqual(maxUnreleased);
            expect(spawnWhileDisposed).toBe(false);
          };

          try {
            for (const step of steps) {
              if (step.kind === "create") {
                currentSessionId = step.session;
                nextCreateMode = { reject: step.useReject, undef: step.useUndefined };
                const createRecord = {
                  sessionId: step.session,
                  cancelledBySession: false,
                  cancelledByAll: false,
                  promise: host.createTerminal({
                    sessionId: step.session,
                    command: "echo",
                    args: ["hi"],
                    cwd: workspace,
                    executionMode: "full-access",
                    workspaceRoots: [workspace],
                  }).then((result) => {
                    if (result.outcome === "allowed") {
                      expect(createRecord.cancelledBySession).toBe(false);
                      expect(createRecord.cancelledByAll).toBe(false);
                      const lastSpawn = spawned.findLast((entry) => entry.terminalId === undefined);
                      if (lastSpawn) {
                        lastSpawn.terminalId = result.terminalId;
                        lastSpawn.sessionId = step.session;
                        const expectedSource = useExplicitBaseEnv
                          ? "explicit"
                          : step.useUndefined
                            ? "global"
                            : "resolver";
                        expect(lastSpawn.env.ENV_SOURCE).toBe(expectedSource);
                      }
                    }
                    assertLiveAndUnreleasedCaps();
                    return result;
                  }).catch(() => undefined),
                };
                pendingCreates.push(createRecord);
                await drain();
              } else if (step.kind === "settlePending") {
                if (pendingResolvers.length > 0) {
                  const [entry] = pendingResolvers.splice(step.index % pendingResolvers.length, 1);
                  entry!.settle();
                  await drain();
                  await drain();
                }
              } else if (step.kind === "exitLive") {
                const live = spawned.filter((entry) => !entry.exited && entry.terminalId !== undefined);
                if (live.length > 0) {
                  const target = live[step.index % live.length]!;
                  target.exited = true;
                  target.child.finish(0);
                  await drain();
                }
              } else if (step.kind === "releaseTerminal") {
                const unreleased = spawned.filter((entry) => !entry.released && entry.terminalId !== undefined);
                if (unreleased.length > 0) {
                  const target = unreleased[step.index % unreleased.length]!;
                  target.released = true;
                  target.exited = true;
                  await host.releaseTerminal({
                    sessionId: target.sessionId,
                    terminalId: target.terminalId!,
                  });
                }
              } else if (step.kind === "disposeSession") {
                for (const pending of pendingCreates) {
                  if (pending.sessionId === step.session) pending.cancelledBySession = true;
                }
                for (const entry of spawned) {
                  if (entry.sessionId === step.session) {
                    entry.exited = true;
                    entry.released = true;
                  }
                }
                await host.disposeSession(step.session);
              } else if (step.kind === "disposeAll") {
                hostDisposed = true;
                for (const pending of pendingCreates) pending.cancelledByAll = true;
                for (const entry of spawned) {
                  entry.exited = true;
                  entry.released = true;
                }
                await host.disposeAll();
              }
              assertLiveAndUnreleasedCaps();
            }

            while (pendingResolvers.length > 0) {
              pendingResolvers.shift()!.settle();
              await drain();
            }
            await Promise.all(pendingCreates.map((entry) => entry.promise));
            assertLiveAndUnreleasedCaps();
          } finally {
            while (pendingResolvers.length > 0) pendingResolvers.shift()!.settle();
            await host.disposeAll();
            await Promise.all(pendingCreates.map((entry) => entry.promise));
          }
        },
      ),
      { numRuns: MBT_RUNS },
    );
  });

  it("scaling: disposing n, 2n, 4n sessions retains O(0) internal map/set entries at rest", async () => {
    const workspace = createTempDir("acp-terminal-scale-");
    const retainedCounts: number[] = [];

    for (const n of [100, 200, 400]) {
      const host = new AcpClientTerminalHost({
        baseEnv: { PATH: "/usr/bin" },
        spawn: () => createFakeTerminalChild(),
      });
      for (let i = 0; i < n; i += 1) {
        const sessionId = `session-${i}`;
        const created = await host.createTerminal({
          sessionId,
          command: "echo",
          args: ["ok"],
          cwd: workspace,
          executionMode: "full-access",
          workspaceRoots: [workspace],
        });
        expect(created.outcome).toBe("allowed");
        await host.disposeSession(sessionId);
      }
      retainedCounts.push(totalCollectionEntries(host));
      await host.disposeAll();
    }

    expect(retainedCounts).toEqual([0, 0, 0]);
  });
});

describe("AcpStdioJsonRpcTransport async env & buildAcpChildProcessEnv scaling", () => {
  it("model: close during pending resolveBaseEnv never spawns and rejection allows reconnect", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("resolve", "undefined", "reject"),
        fc.boolean(),
        async (firstOutcome, closeWhilePending) => {
          setHostSpawnEnvResolver(async () => ({ PATH: "/global-host/bin", ENV_MARKER: "global" }));
          let attempt = 0;
          const pending = Promise.withResolvers<NodeJS.ProcessEnv | undefined>();
          const spawnedEnvs: NodeJS.ProcessEnv[] = [];

          const transport = new AcpStdioJsonRpcTransport({
            launchDescriptor: {
              backendId: "acp:fixture",
              registryId: "fixture",
              distributionKind: "local",
              command: "fixture-agent",
              args: [],
              env: {},
              cwd: "/tmp",
            },
            resolveBaseEnv: async () => {
              attempt += 1;
              if (attempt === 1) return await pending.promise;
              return { PATH: "/reconnect/bin", ENV_MARKER: "reconnect" };
            },
            spawn: (_command, _args, options) => {
              spawnedEnvs.push((options.env ?? {}) as NodeJS.ProcessEnv);
              return new FakeAcpStdioChild();
            },
          });

          try {
            const firstRequest = transport.request("ping").then(
              () => "resolved" as const,
              () => "rejected" as const,
            );
            await drain();

            let closing: Promise<void> | undefined;
            if (closeWhilePending) {
              closing = transport.close();
            }

            if (firstOutcome === "reject") pending.reject(new Error("env failed"));
            else if (firstOutcome === "undefined") pending.resolve(undefined);
            else pending.resolve({ PATH: "/resolved/bin", ENV_MARKER: "resolved" });

            const result = await firstRequest;
            if (closing) await closing;

            if (closeWhilePending) {
              expect(result).toBe("rejected");
              expect(spawnedEnvs).toHaveLength(0);
            } else if (firstOutcome === "reject") {
              expect(result).toBe("rejected");
              expect(spawnedEnvs).toHaveLength(0);
              // Transport is still open, so a subsequent request reconnects cleanly.
              await expect(transport.request("ping")).resolves.toEqual({ ok: true });
              expect(spawnedEnvs).toHaveLength(1);
              expect(spawnedEnvs[0]?.ENV_MARKER).toBe("reconnect");
            } else {
              expect(result).toBe("resolved");
              expect(spawnedEnvs).toHaveLength(1);
              expect(spawnedEnvs[0]?.ENV_MARKER).toBe(
                firstOutcome === "undefined" ? "global" : "resolved",
              );
            }
          } finally {
            await transport.close();
          }
        },
      ),
      { numRuns: MBT_RUNS },
    );
  });

  it("scaling: buildAcpChildProcessEnv runs a single child-env normalization pass across growing PATH sizes", () => {
    const passesBySize: number[] = [];
    for (const n of [20, 40, 80]) {
      vi.mocked(childProcessEnv.buildPwrAgentChildProcessEnv).mockClear();
      const entries = Array.from({ length: n }, (_, index) => `/custom/bin-${index}`);
      const env = buildAcpChildProcessEnv(
        {
          HOME: "/Users/operator",
          PATH: entries.join(":"),
          ELECTRON_RENDERER_URL: "http://localhost:5173",
        },
        { EXTRA: "1" },
        { platform: "darwin" },
      );
      passesBySize.push(vi.mocked(childProcessEnv.buildPwrAgentChildProcessEnv).mock.calls.length);
      expect(env.ELECTRON_RENDERER_URL).toBeUndefined();
      expect(env.PATH?.split(":").slice(0, n)).toEqual(entries);
    }
    expect(passesBySize).toEqual([1, 1, 1]);
  });
});
