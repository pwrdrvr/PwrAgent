import { interleaveDiagnostics } from "./fixtures/diagnostic-pipes";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as codexDiscovery from "@pwrdrvr/codex-discovery";
import type { CodexUpdateTarget, CodexUserUpdateState } from "../../shared/codex-user-update";
import {
  appendOutputTail,
  CODEX_LATEST_CHECK_TTL_MS,
  CODEX_NPM_LATEST_URL,
  CodexUserUpdateService,
  fetchLatestCodexVersion,
  resolveCodexUpdateInvocation,
  runCodexUpdateProcess,
  signalCodexUpdateTree,
  type CodexUserUpdateServiceOptions,
  type SpawnCodexUpdate,
} from "../codex-user-update";
import { RELEASE_FIRST_CHECK_DELAY_MS } from "../github-release-cache";
import { CodexDiscoveryCoordinator } from "../codex-discovery-coordinator";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { classifyCodexInstaller } from "../settings/codex-version-advisory";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { DurableConfigSnapshotStore } from "../storage/durable-config-snapshot-store";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb } from "./sqlite-test-utils";

const ALL_EXECUTABLE = async (): Promise<boolean> => true;
const NOT_ON_PATH = async (): Promise<string | undefined> => undefined;

describe("resolveCodexUpdateInvocation", () => {
  const resolve = (params: {
    command: string;
    resolvedPath: string;
    platform?: NodeJS.Platform;
    executables?: string[];
    onPath?: Record<string, string>;
    env?: NodeJS.ProcessEnv;
  }) => {
    const platform = params.platform ?? "darwin";
    return resolveCodexUpdateInvocation({
      classification: classifyCodexInstaller({
        command: params.command,
        resolvedPath: params.resolvedPath,
        platform,
      }),
      command: params.command,
      platform,
      env: params.env ?? {},
      isExecutable: async (candidate) =>
        params.executables === undefined || params.executables.includes(candidate),
      resolveOnPath: async (name) => params.onPath?.[name],
    });
  };

  it("runs the brew beside the cask it upgrades", async () => {
    await expect(resolve({
      command: "/opt/homebrew/bin/codex",
      resolvedPath: "/opt/homebrew/Caskroom/codex/0.172.0/bin/codex",
      executables: ["/opt/homebrew/bin/brew"],
    })).resolves.toEqual({
      file: "/opt/homebrew/bin/brew",
      args: ["upgrade", "--cask", "codex"],
      env: { HOMEBREW_NO_ENV_HINTS: "1", HOMEBREW_NO_COLOR: "1", NONINTERACTIVE: "1" },
    });
  });

  it("pins npm's prefix when only another npm is on PATH", async () => {
    await expect(resolve({
      command: "/Users/x/.nvm/versions/node/v24/bin/codex",
      resolvedPath: "/Users/x/.nvm/versions/node/v24/lib/node_modules/@openai/codex/bin/codex.js",
      executables: ["/usr/local/bin/npm"],
      onPath: { npm: "/usr/local/bin/npm" },
    })).resolves.toEqual({
      file: "/usr/local/bin/npm",
      args: ["install", "-g", "@openai/codex@latest"],
      env: { npm_config_prefix: "/Users/x/.nvm/versions/node/v24" },
    });
  });

  it("wraps a Windows .cmd shim in cmd.exe", async () => {
    await expect(resolve({
      command: "C:\\Users\\x\\AppData\\Roaming\\npm\\codex.cmd",
      resolvedPath: "C:\\Users\\x\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js",
      platform: "win32",
      executables: ["C:\\Program Files\\nodejs\\npm.cmd"],
      onPath: { "npm.cmd": "C:\\Program Files\\nodejs\\npm.cmd" },
      env: { ComSpec: "C:\\Windows\\system32\\cmd.exe" },
    })).resolves.toEqual({
      file: "C:\\Windows\\system32\\cmd.exe",
      args: ["/d", "/s", "/c", '""C:\\Program Files\\nodejs\\npm.cmd" install -g @openai/codex@latest"'],
      windowsVerbatimArguments: true,
      env: { npm_config_prefix: "C:\\Users\\x\\AppData\\Roaming\\npm" },
    });
  });

  it("re-runs OpenAI's install.sh for the install's own CODEX_HOME and bin folder", async () => {
    const invocation = await resolve({
      command: "/Users/x/.local/bin/codex",
      resolvedPath: "/Users/x/.codex/packages/standalone/releases/0.172.0-aarch64-apple-darwin/codex",
      executables: ["/bin/sh", "/usr/bin/curl"],
    });
    expect(invocation).toEqual({
      file: "/bin/sh",
      args: ["-c", expect.stringContaining('"$0" -fsSL "$1"'), "/usr/bin/curl", "https://chatgpt.com/codex/install.sh"],
      env: {
        CODEX_NON_INTERACTIVE: "1",
        CODEX_HOME: "/Users/x/.codex",
        CODEX_INSTALL_DIR: "/Users/x/.local/bin",
      },
    });
  });

  it("re-runs install.ps1 on Windows and leaves CODEX_HOME to the installer's default when the path does not name it", async () => {
    await expect(resolve({
      command: "C:\\Users\\x\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe",
      resolvedPath: "C:\\Users\\x\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe",
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      executables: ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"],
    })).resolves.toEqual({
      file: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      args: [
        "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
        "-Command", "irm https://chatgpt.com/codex/install.ps1 | iex",
      ],
      env: {
        CODEX_NON_INTERACTIVE: "1",
        CODEX_HOME: undefined,
        CODEX_INSTALL_DIR: "C:\\Users\\x\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin",
      },
    });
  });

  it("cannot run an update whose tool is missing", async () => {
    await expect(resolve({
      command: "/Users/x/.bun/bin/codex",
      resolvedPath: "/Users/x/.bun/install/global/node_modules/@openai/codex/bin/codex.js",
      executables: [],
    })).resolves.toBeUndefined();
  });

  it("never resolves a command for an install it does not recognize", async () => {
    await expect(resolve({
      command: "/opt/tools/codex",
      resolvedPath: "/opt/tools/codex",
    })).resolves.toBeUndefined();
  });
});

function fakeSpawn(result: { code: number | null; output?: string; error?: Error }): {
  spawn: SpawnCodexUpdate;
  calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv | undefined }>;
} {
  const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv | undefined }> = [];
  const spawn: SpawnCodexUpdate = (file, args, options) => {
    calls.push({ file, args, env: options.env });
    const child = new EventEmitter() as ChildProcess;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    Object.assign(child, { stdout, stderr, kill: () => true });
    setImmediate(() => {
      if (result.error) {
        child.emit("error", result.error);
        return;
      }
      if (result.output) stdout.write(result.output);
      child.emit("close", result.code, null);
    });
    return child;
  };
  return { spawn, calls };
}

describe("runCodexUpdateProcess", () => {
  it("decodes interleaved UTF-8 independently before trimming the diagnostic tail", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdout, stderr });
    const running = runCodexUpdateProcess(
      { file: "fixture", args: [], env: {} },
      { env: {}, spawn: () => child as unknown as ChildProcess },
    );
    const prefix = "x".repeat(4096);
    stdout.write(prefix);
    const detail = interleaveDiagnostics(stdout, stderr);
    child.emit("close", 1, null);
    expect((await running).outputTail).toBe((prefix + detail).slice(-4096));
    expect(stdout.destroyed && stderr.destroyed).toBe(true);
  });

  it("applies the invocation's variables over the spawn environment and keeps the output tail", async () => {
    const { spawn, calls } = fakeSpawn({ code: 0, output: "upgraded codex 0.173.0\n" });
    const result = await runCodexUpdateProcess(
      { file: "/bin/brew", args: ["upgrade"], env: { CODEX_HOME: undefined, NONINTERACTIVE: "1" } },
      { env: { PATH: "/usr/bin", CODEX_HOME: "/profile/home" }, spawn },
    );
    expect(result).toEqual({ exitCode: 0, signal: null, outputTail: "upgraded codex 0.173.0\n", timedOut: false });
    expect(calls[0]?.env).toMatchObject({ PATH: "/usr/bin", NONINTERACTIVE: "1", NO_COLOR: "1" });
    expect(calls[0]?.env).not.toHaveProperty("CODEX_HOME");
  });

  it("bounds the retained output", () => {
    expect(appendOutputTail("abc", "defg", 5)).toBe("cdefg");
  });
});

describe("fetchLatestCodexVersion", () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(path.join(tmpdir(), "codex-latest-"));
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it("asks npm at most once a day through the shared release budget", async () => {
    const network = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ version: "0.173.0" })));
    let now = 1_000_000;
    const read = () => fetchLatestCodexVersion({ fetch: network, directory, now: () => now });
    // A new root waits before its first automatic request.
    await expect(read()).resolves.toBeUndefined();
    now += RELEASE_FIRST_CHECK_DELAY_MS;
    await expect(read()).resolves.toBe("0.173.0");
    expect(network).toHaveBeenCalledWith(CODEX_NPM_LATEST_URL, expect.anything());
    now += CODEX_LATEST_CHECK_TTL_MS - 1;
    await expect(read()).resolves.toBe("0.173.0");
    expect(network).toHaveBeenCalledTimes(1);
    now += 1;
    await read();
    expect(network).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{ version: "0.174.0-alpha.1" }, /unexpected Codex version/u],
    [{ name: "@openai/codex" }, /has no version/u],
  ])("refuses %j", async (body, message) => {
    let now = 1_000_000;
    const read = () => fetchLatestCodexVersion({
      fetch: async () => new Response(JSON.stringify(body)),
      directory,
      now: () => now,
    });
    await expect(read()).resolves.toBeUndefined();
    now += RELEASE_FIRST_CHECK_DELAY_MS;
    await expect(read()).rejects.toThrow(message);
  });
});

type Harness = {
  service: CodexUserUpdateService;
  states: CodexUserUpdateState[];
  target: { current: CodexUpdateTarget | undefined };
  refreshTargetVersion: ReturnType<typeof vi.fn>;
  restartCodex: ReturnType<typeof vi.fn>;
  calls: ReturnType<typeof fakeSpawn>["calls"];
  probes: ReturnType<typeof fakeSpawn>["calls"];
  settled: () => Promise<CodexUserUpdateState>;
};

function harness(params: {
  version?: string;
  versionAfter?: string;
  latest?: string;
  brewVersion?: string | null;
  exitCode?: number;
  resolvedPath?: string;
  command?: string;
  overrides?: Partial<CodexUserUpdateServiceOptions>;
}): Harness {
  const target = {
    current: {
      command: params.command ?? "/opt/homebrew/bin/codex",
      version: params.version ?? "0.172.0",
      managedByPwrAgent: false,
    } as CodexUpdateTarget | undefined,
  };
  const { spawn: install, calls } = fakeSpawn({ code: params.exitCode ?? 0, output: "done\n" });
  const brewVersion = params.brewVersion === undefined ? "0.173.0" : params.brewVersion;
  const brewPackage = brewVersion ? [{ name: "codex", current_version: brewVersion, pinned: false }] : [];
  const { spawn: probe, calls: probes } = fakeSpawn({
    code: brewVersion ? 1 : 0,
    output: JSON.stringify({ casks: brewPackage, formulae: brewPackage }),
  });
  const refreshTargetVersion = vi.fn(async () => {
    if (target.current && params.versionAfter) {
      target.current = { ...target.current, version: params.versionAfter };
    }
    return target.current?.version;
  });
  const restartCodex = vi.fn(async () => undefined);
  const states: CodexUserUpdateState[] = [];
  const service = new CodexUserUpdateService({
    readTarget: async () => target.current,
    resolvePath: async () => params.resolvedPath ?? "/opt/homebrew/Caskroom/codex/0.172.0/bin/codex",
    resolveEnv: async () => ({ PATH: "/usr/bin" }),
    fetchLatestVersion: async () => params.latest ?? "0.173.0",
    refreshTargetVersion,
    restartCodex,
    isExecutable: ALL_EXECUTABLE,
    resolveOnPath: NOT_ON_PATH,
    platform: "darwin",
    now: () => 5_000,
    spawn: (file, args, options) => (args[0] === "outdated" ? probe : install)(file, args, options),
    ...params.overrides,
  });
  service.subscribe((state) => states.push(state));
  const settled = async (): Promise<CodexUserUpdateState> => {
    await vi.waitFor(() => {
      const phase = service.snapshot().run?.phase;
      expect(["succeeded", "unchanged", "failed"]).toContain(phase);
    });
    return service.snapshot();
  };
  return { service, states, target, refreshTargetVersion, restartCodex, calls, probes, settled };
}

async function readUntilOffered(service: CodexUserUpdateService): Promise<CodexUserUpdateState> {
  await service.readState();
  await vi.waitFor(() => expect(service.snapshot().offer).toBeDefined());
  return service.snapshot();
}

describe("CodexUserUpdateService", () => {
  // A Homebrew offer exists only when Homebrew reports a newer Codex.
  it.each([
    { installed: "0.172.0", npm: "0.173.0", brew: null, expected: undefined },
    { installed: "0.171.0", npm: "0.173.0", brew: "0.172.0", expected: "0.172.0" },
    { installed: "0.172.0", npm: "0.172.0", brew: "0.173.0", expected: "0.173.0" },
  ])("uses Homebrew availability with installed=$installed, npm=$npm, brew=$brew",
    async ({ installed, npm, brew, expected }) => {
      const h = harness({ version: installed, latest: npm, brewVersion: brew });
      try {
        await h.service.readState();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect((await h.service.readState()).offer?.latestVersion).toBe(expected);
        if (!expected) {
          await expect(h.service.startUpdate()).rejects.toThrow(/cannot run an update/u);
          expect(h.calls).toEqual([]);
        }
      } finally {
        h.service.dispose();
      }
    });

  it("offers a runnable Homebrew update, runs it, verifies the new version, then restarts Codex", async () => {
    const fetchLatestVersion = vi.fn(async () => "0.174.0");
    const h = harness({ versionAfter: "0.173.0", overrides: { fetchLatestVersion } });
    expect((await readUntilOffered(h.service)).offer).toEqual({
      installedVersion: "0.172.0",
      latestVersion: "0.173.0",
      installer: "homebrew",
      upgradeCommand: "brew upgrade --cask codex",
      canRunUpdate: true,
    });
    const started = await h.service.startUpdate();
    expect(started.run?.phase).toBe("updating");
    const done = await h.settled();
    expect(done.run).toMatchObject({ phase: "succeeded", fromVersion: "0.172.0", toVersion: "0.173.0" });
    expect(done.offer).toBeUndefined();
    expect(h.calls).toEqual([expect.objectContaining({
      file: "/opt/homebrew/bin/brew",
      args: ["upgrade", "--cask", "codex"],
    })]);
    expect(fetchLatestVersion).not.toHaveBeenCalled();
    expect(h.probes[0]).toMatchObject({
      file: "/opt/homebrew/bin/brew",
      args: ["outdated", "--json=v2", "--cask", "codex"],
    });
    expect(h.refreshTargetVersion).toHaveBeenCalledExactlyOnceWith("/opt/homebrew/bin/codex");
    expect(h.restartCodex).toHaveBeenCalledTimes(1);
    expect(h.states.map((state) => state.run?.phase).filter(Boolean)).toEqual(
      expect.arrayContaining(["updating", "verifying", "restarting", "succeeded"]),
    );
  });

  it("uses the same Homebrew formula and prefix for the check and upgrade", async () => {
    const h = harness({
      command: "/home/linuxbrew/.linuxbrew/bin/codex",
      resolvedPath: "/home/linuxbrew/.linuxbrew/Cellar/codex/0.172.0/bin/codex",
      versionAfter: "0.173.0",
    });
    try {
      await readUntilOffered(h.service);
      await h.service.startUpdate();
      await h.settled();
      const file = "/home/linuxbrew/.linuxbrew/bin/brew";
      expect(h.probes[0]).toMatchObject({ file, args: ["outdated", "--json=v2", "--formula", "codex"] });
      expect(h.calls[0]).toMatchObject({ file, args: ["upgrade", "--formula", "codex"] });
    } finally {
      h.service.dispose();
    }
  });

  it("does not substitute another Homebrew when the owning prefix has no brew", async () => {
    const h = harness({
      overrides: {
        isExecutable: async (file) => file === "/usr/local/bin/brew",
        resolveOnPath: async () => "/usr/local/bin/brew",
      },
    });
    try {
      expect((await h.service.readState()).offer).toBeUndefined();
      expect(h.probes).toEqual([]);
    } finally {
      h.service.dispose();
    }
  });

  it("shares concurrent Homebrew checks and rechecks availability on click", async () => {
    const available = fakeSpawn({
      code: 1,
      output: JSON.stringify({ casks: [{ name: "codex", current_version: "0.173.0" }] }),
    });
    const pinned = fakeSpawn({
      code: 1,
      output: JSON.stringify({ casks: [{ name: "codex", current_version: "0.173.0", pinned: true }] }),
    });
    const spawn = vi.fn<SpawnCodexUpdate>(available.spawn);
    const h = harness({ overrides: { spawn } });
    try {
      const states = await Promise.all([h.service.readState(), h.service.readState()]);
      expect(states.every((state) => state.offer?.latestVersion === "0.173.0")).toBe(true);
      expect(spawn).toHaveBeenCalledTimes(1);
      spawn.mockImplementation(pinned.spawn);
      await expect(h.service.startUpdate()).rejects.toThrow(/cannot run an update/u);
      expect(h.service.snapshot()).toEqual({});
      expect(spawn.mock.calls.map(([, args]) => args[0])).toEqual(["outdated", "outdated"]);
    } finally {
      h.service.dispose();
    }
  });

  // Every click requires its own positive check for the exact advertised release.
  it.each(["pinned", "newer"] as const)("refuses a click when the fresh Homebrew answer is %s", async (answer) => {
    const cached = fakeSpawn({
      code: 1,
      output: JSON.stringify({ casks: [{ name: "codex", current_version: "0.173.0" }] }),
    });
    const refreshed = fakeSpawn({
      code: 1,
      output: JSON.stringify({
        casks: [{ name: "codex", current_version: "0.174.0", pinned: answer === "pinned" }],
      }),
    });
    const resolving = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let lookups = 0;
    let spawns = 0;
    const spawn = vi.fn<SpawnCodexUpdate>((file, args, options) =>
      (++spawns === 1 ? cached : refreshed).spawn(file, args, options));
    const h = harness({ overrides: {
      spawn,
      isExecutable: async () => {
        if (++lookups === 2 && answer === "pinned") {
          resolving.resolve();
          await resume.promise;
        }
        return true;
      },
    } });
    try {
      const { offerId } = await readUntilOffered(h.service);
      const result = h.service.startUpdate(offerId).then(() => "started", () => "refused");
      if (answer === "pinned") {
        await resolving.promise;
        expect((await h.service.readState()).offerId).toBe(offerId);
        resume.resolve();
      }
      expect(await result).toBe("refused");
      expect(spawn.mock.calls.map(([, args]) => args[0])).toEqual(["outdated", "outdated"]);
      expect((await h.service.readState()).offer?.latestVersion).toBe(answer === "newer" ? "0.174.0" : undefined);
    } finally {
      resume.resolve();
      h.service.dispose();
    }
  });

  it("refuses a stale offer after a Codex symlink moves to another prefix using the same npm", async () => {
    let prefix = "/opt/node-a";
    const h = harness({ command: "/usr/local/bin/codex", overrides: {
      resolvePath: async () => `${prefix}/lib/node_modules/@openai/codex/bin/codex.js`,
      isExecutable: async (file) => file === "/usr/bin/npm",
      resolveOnPath: async () => "/usr/bin/npm",
    } });
    try {
      const first = await readUntilOffered(h.service);
      prefix = "/opt/node-b";
      const second = await h.service.readState();
      await expect(h.service.startUpdate(first.offerId)).rejects.toThrow(/Codex changed/u);
      expect(second.offerId).not.toBe(first.offerId);
      expect(h.calls).toEqual([]);
    } finally {
      h.service.dispose();
    }
  });

  it("retries deferred npm metadata after 15 minutes when leaving Homebrew", async () => {
    vi.useFakeTimers();
    const fetchLatestVersion = vi.fn(async () => undefined);
    const h = harness({ overrides: {
      now: Date.now,
      fetchLatestVersion,
      resolvePath: async (command) => command.startsWith("/opt/homebrew/")
        ? "/opt/homebrew/Caskroom/codex/0.172.0/bin/codex"
        : "/opt/node/lib/node_modules/@openai/codex/bin/codex.js",
      spawn: (_file, _args, _options) => {
        const child = new EventEmitter() as ChildProcess;
        const stdout = new PassThrough();
        Object.assign(child, { stdout, stderr: new PassThrough(), kill: () => true });
        queueMicrotask(() => {
          stdout.write(JSON.stringify({ casks: [] }));
          child.emit("close", 0, null);
        });
        return child;
      },
    } });
    try {
      await h.service.readState();
      h.target.current = { ...h.target.current!, command: "/opt/node/bin/codex" };
      await h.service.readState();
      expect(fetchLatestVersion).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(15 * 60_000);
      expect(fetchLatestVersion).toHaveBeenCalledTimes(2);
    } finally {
      h.service.dispose();
      vi.useRealTimers();
    }
  });

  // The installer must still belong to the Codex the operator accepted.
  it.each(["before click", "before click with another window read", "during check", "during check with another window read", "shutdown during check"] as const)(
    "refuses a Homebrew update when selection becomes stale %s",
    async (when) => {
      const available = fakeSpawn({
        code: 1,
        output: JSON.stringify({ casks: [{ name: "codex", current_version: "0.173.0" }] }),
      });
      const checkStarted = Promise.withResolvers<void>();
      const finishCheck = Promise.withResolvers<void>();
      const spawn = vi.fn<SpawnCodexUpdate>((file, args, options) => {
        if (file !== "/opt/homebrew/bin/brew" || args[0] !== "outdated" || spawn.mock.calls.length !== 2) {
          return available.spawn(file, args, options);
        }
        const child = new EventEmitter() as ChildProcess;
        const stdout = new PassThrough();
        Object.assign(child, { stdout, stderr: new PassThrough(), kill: () => true });
        checkStarted.resolve();
        void finishCheck.promise.then(() => {
          stdout.write(JSON.stringify({ casks: [{ name: "codex", current_version: "0.173.0" }] }));
          child.emit("close", 1, null);
        });
        return child;
      });
      const h = harness({
        overrides: {
          spawn,
          resolvePath: async (command) => command.replace("/bin/codex", "/Caskroom/codex/0.172.0/bin/codex"),
        },
      });
      const switchSelection = () => {
        h.target.current = { ...h.target.current!, command: "/usr/local/bin/codex" };
      };
      try {
        const shown = await readUntilOffered(h.service);
        expect(shown.offerId).toBeDefined();
        const switchedBeforeClick = when.startsWith("before click");
        if (switchedBeforeClick) switchSelection();
        if (when === "before click with another window read") await h.service.readState();
        const verdict = h.service.startUpdate(shown.offerId).then(() => "started", () => "refused");
        if (!switchedBeforeClick) {
          await checkStarted.promise;
          if (when === "shutdown during check") h.service.dispose();
          else switchSelection();
          if (when === "during check with another window read") await h.service.readState();
          finishCheck.resolve();
        }
        expect({
          verdict: await verdict,
          upgrades: spawn.mock.calls.filter(([, args]) => args[0] === "upgrade"),
        }).toEqual({ verdict: "refused", upgrades: [] });
      } finally {
        finishCheck.resolve();
        h.service.dispose();
      }
    },
  );

  it.each([
    ["retains and restarts an in-place upgrade", "updated"],
    ["reports a timed-out probe as a verification failure", "timed_out"],
    ["keeps the executable when its version probe reports a missing interpreter", "not_found"],
    ["rediscovers after the installer removes the retained executable", "removed"],
    ["rejects stale discovery when the removed executable has no replacement", "no_replacement"],
  ] as const)("%s when startup discovery prefers another command", async (_label, outcome) => {
    const root = mkdtempSync(path.join(tmpdir(), "pwragent-codex-update-"));
    const configPath = path.join(root, "config.toml");
    const command = path.join(root, "retained-codex");
    writeFileSync(command, "fixture", { mode: 0o755 });
    const preferred = { command: path.join(root, "preferred-codex"), version: "0.174.0", source: "path" as const };
    const retained = { command, version: "0.172.0", source: "application" as const };
    const configStore = new DesktopConfigStore({ configPath });
    configStore.recordProviderDiscovery("codex", {
      candidates: [retained], selectedCommand: command, selectedVersion: retained.version,
    });
    let removed = false;
    const discover = vi.fn(async () => {
      if (removed && outcome === "no_replacement") return { candidates: [], error: "Codex unavailable" };
      return {
        candidates: [
          { ...preferred, executable: true, selected: true },
          ...(removed ? [] : [{ ...retained, executable: true, selected: false }]),
        ],
        selectedCommand: preferred.command,
        selectedSource: preferred.source,
      };
    });
    const settings = new DesktopSettingsService({
      configPath, configStore, env: { CODEX_HOME: path.join(root, "codex-home") },
      secretStore: new MemoryDesktopSecretStore(),
      resolveCodexShellEnv: () => ({}),
      codexDiscoveryCoordinator: new CodexDiscoveryCoordinator({ discover, resolveEnv: async () => ({}) }),
    });
    const probe = vi.spyOn(codexDiscovery, "readCommandVersion").mockImplementation(async ({ parseVersion }) => {
      if (outcome === "removed" || outcome === "no_replacement") {
        rmSync(command);
        removed = true;
      }
      if (outcome === "timed_out") return { outcome: "timed_out", ran: false };
      if (outcome !== "updated") return { outcome: "not_found", ran: false };
      return { outcome: "ok", ran: true, version: parseVersion("codex-cli 0.173.0") };
    });
    const restartedWith = vi.fn(async () => await settings.resolveCodexCommand());
    const h = harness({ command, overrides: {
      readTarget: async () => await settings.readCodexUpdateTarget(),
      refreshTargetVersion: async (updatedCommand) => await settings.refreshCodexUpdateVersion(
        updatedCommand, issueProviderDiscoveryPermit("settings-user-action"),
      ),
      restartCodex: async () => { await restartedWith(); },
    } });
    try {
      await settings.refreshStartupDiscovery(issueProviderDiscoveryPermit("startup"));
      expect(configStore.read("providers").codex.lastKnownGood?.selectedCommand).toBe(preferred.command);
      await expect(settings.resolveCodexCommand()).resolves.toEqual(retained);
      const published = vi.fn();
      configStore.subscribe(["providers"], published);
      await readUntilOffered(h.service);
      await h.service.startUpdate();
      const { run, offer } = await h.settled();
      expect(probe).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command }));

      // Recovery may select a replacement only when the retained path is gone.
      if (outcome !== "updated") {
        if (outcome === "no_replacement") {
          await expect(settings.resolveCodexCommand()).rejects.toThrow("has not selected an executable");
          expect(offer).toBeUndefined();
        } else {
          await expect(settings.resolveCodexCommand()).resolves.toEqual(removed ? preferred : retained);
        }
        expect(run).toMatchObject({ phase: "failed", failedPhase: "verifying" });
        expect(discover).toHaveBeenCalledTimes(removed ? 2 : 1);
        expect(restartedWith).not.toHaveBeenCalled();
        return;
      }

      // An in-place upgrade advances the retained command and the generation
      // it restarts, even when the next launch has a different preference.
      const updated = { ...retained, version: "0.173.0" };
      expect({
        run,
        selected: await settings.resolveCodexCommand(),
        restarted: await Promise.all(restartedWith.mock.results.map((result) => result.value)),
      }).toEqual({
        run: expect.objectContaining({ phase: "succeeded", fromVersion: retained.version, toVersion: updated.version }),
        selected: updated,
        restarted: [updated],
      });
      expect(published).toHaveBeenCalledOnce();
      expect(configStore.read("providers").codex.lastKnownGood).toMatchObject({
        selectedCommand: preferred.command,
        selectedVersion: preferred.version,
        candidates: [preferred, updated],
      });
      expect(discover).toHaveBeenCalledTimes(1);
    } finally {
      h.service.dispose();
      await settings.closeCommandDiscovery();
      probe.mockRestore();
      configStore.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("persists a verified version while preserving a newer durable selection from another owner", async () => {
    const { dbPath, tempDir } = createTempStateDb("pwragent-codex-version-db-");
    const configPath = path.join(tempDir, "config.toml");
    const retained = { command: path.join(tempDir, "codex"), source: "path", version: "0.172.0" };
    const other = { command: path.join(tempDir, "other-codex"), source: "path", version: "0.175.0" };
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const db = StateDb.open(dbPath);
    const storage = new DurableConfigSnapshotStore(db);
    const configStore = new DesktopConfigStore({ configPath, storage });
    configStore.recordProviderDiscovery("codex", {
      candidates: [retained], selectedCommand: retained.command, selectedVersion: retained.version,
    });
    const settings = new DesktopSettingsService({
      configPath, configStore, env: { CODEX_HOME: path.join(tempDir, "codex-home") },
      secretStore: new MemoryDesktopSecretStore(), resolveCodexShellEnv: () => ({}),
    });
    const probe = vi.spyOn(codexDiscovery, "readCommandVersion")
      .mockResolvedValueOnce({ outcome: "ok", ran: true, version: "0.173.0" })
      .mockResolvedValueOnce({ outcome: "ok", ran: true, version: "0.174.0" });
    const permit = issueProviderDiscoveryPermit("settings-user-action");
    const otherOwner = new DesktopConfigStore({ configPath, storage });
    try {
      await expect(settings.resolveCodexCommand()).resolves.toEqual(retained);
      const { writes } = await measureSqliteWrites(async () => {
        await settings.refreshCodexUpdateVersion(retained.command, permit);
      });
      const updated = { ...retained, version: "0.173.0" };
      expect(storage.readProviders().codex?.lastKnownGood).toMatchObject({
        selectedCommand: retained.command, selectedVersion: updated.version, candidates: [updated],
      });
      expectSqliteWriteBudget({
        scenario: "stock-codex-verified-version",
        note: "one successful in-place stock Codex verification after installer exit",
        writes,
      });

      otherOwner.recordProviderDiscovery("codex", {
        candidates: [other], selectedCommand: other.command, selectedVersion: other.version,
      });
      const subsequent = await measureSqliteWrites(async () => {
        await settings.refreshCodexUpdateVersion(retained.command, permit);
      });
      await expect(settings.resolveCodexCommand()).resolves.toMatchObject({ command: retained.command, version: "0.174.0" });
      expect(storage.readProviders().codex?.lastKnownGood).toMatchObject({
        selectedCommand: other.command, selectedVersion: other.version, candidates: [other],
      });
      expect(subsequent.writes.commits).toBe(0);
    } finally {
      await settings.closeCommandDiscovery();
      probe.mockRestore();
      otherOwner.dispose();
      configStore.dispose();
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });

  it("says the restart failed when Codex updated but would not restart", async () => {
    const h = harness({ versionAfter: "0.173.0" });
    h.restartCodex.mockRejectedValueOnce(new Error("app server did not start"));
    await readUntilOffered(h.service);
    await h.service.startUpdate();
    const done = await h.settled();
    expect(done.run).toMatchObject({
      phase: "failed",
      failedPhase: "restarting",
      toVersion: "0.173.0",
      error: "app server did not start",
    });
  });

  it("reports an installer with nothing newer without restarting Codex", async () => {
    const h = harness({ versionAfter: "0.172.0" });
    await readUntilOffered(h.service);
    await h.service.startUpdate();
    const done = await h.settled();
    expect(done.run).toMatchObject({ phase: "unchanged", toVersion: "0.172.0", targetVersion: "0.173.0" });
    expect(h.restartCodex).not.toHaveBeenCalled();
  });

  it("reports a failed installer with its output and leaves Codex alone", async () => {
    const h = harness({ exitCode: 1 });
    await readUntilOffered(h.service);
    await h.service.startUpdate();
    const done = await h.settled();
    expect(done.run).toMatchObject({
      phase: "failed",
      failedPhase: "updating",
      error: "The update exited with code 1.",
      outputTail: "done\n",
    });
    expect(h.refreshTargetVersion).not.toHaveBeenCalled();
    expect(h.restartCodex).not.toHaveBeenCalled();
  });

  it("runs one update at a time", async () => {
    const h = harness({ versionAfter: "0.173.0" });
    await readUntilOffered(h.service);
    const [first, second] = await Promise.all([h.service.startUpdate(), h.service.startUpdate()]);
    expect(first.run?.id).toBe(second.run?.id);
    await h.settled();
    expect(h.calls).toHaveLength(1);
  });

  it("offers an unrecognized install without ever running anything", async () => {
    const h = harness({ resolvedPath: "/opt/tools/codex", command: "/opt/tools/codex" });
    const state = await readUntilOffered(h.service);
    expect(state.offer).toMatchObject({ installer: "unknown", canRunUpdate: false });
    expect(state.offer?.upgradeCommand).toBeUndefined();
    await expect(h.service.startUpdate()).rejects.toThrow(/cannot run an update/u);
    expect(h.calls).toHaveLength(0);
  });

  it("offers nothing for a current Codex or PwrAgent's own build", async () => {
    const settleReads = async (service: CodexUserUpdateService) => {
      await service.readState();
      // Let the latest-release check land, then read with its answer.
      await new Promise((resolve) => setTimeout(resolve, 0));
      return await service.readState();
    };
    const current = harness({ version: "0.173.0" });
    expect((await settleReads(current.service)).offer).toBeUndefined();

    const managed = harness({});
    managed.target.current = { ...managed.target.current!, managedByPwrAgent: true };
    expect((await settleReads(managed.service)).offer).toBeUndefined();

    // OpenAI's Codex that PwrAgent installed updates itself once a day.
    const openAi = harness({ resolvedPath: "/Users/x/.pwragent/agents/codex/openai/versions/0.172.0/codex" });
    openAi.target.current = { ...openAi.target.current!, openAiInstalledByPwrAgent: true };
    expect((await settleReads(openAi.service)).offer).toBeUndefined();

    // The control: the same harness does offer for an older stock Codex.
    expect((await settleReads(harness({}).service)).offer).toBeDefined();
  });

  it("stays silent and refuses to run when checks are disabled", async () => {
    const fetchLatestVersion = vi.fn(async () => "0.173.0");
    const h = harness({ overrides: { checksDisabled: true, fetchLatestVersion } });
    await expect(h.service.readState()).resolves.toEqual({});
    await expect(h.service.startUpdate()).rejects.toThrow();
    expect(fetchLatestVersion).not.toHaveBeenCalled();
  });
});

describe("review regressions", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("finds npm.cmd on a Windows PATH rather than Node's extensionless npm script", async () => {
    const onPath: Record<string, string> = {
      npm: "C:\\Program Files\\nodejs\\npm",
      "npm.cmd": "C:\\Program Files\\nodejs\\npm.cmd",
    };
    const invocation = await resolveCodexUpdateInvocation({
      classification: classifyCodexInstaller({
        command: "C:\\Users\\x\\AppData\\Roaming\\npm\\codex.cmd",
        resolvedPath: "C:\\Users\\x\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js",
        platform: "win32",
      }),
      command: "C:\\Users\\x\\AppData\\Roaming\\npm\\codex.cmd",
      platform: "win32",
      env: { ComSpec: "cmd.exe" },
      isExecutable: async (candidate) => Object.values(onPath).includes(candidate),
      resolveOnPath: async (name) => onPath[name],
    });
    expect(invocation?.args.at(-1)).toContain('"C:\\Program Files\\nodejs\\npm.cmd"');
  });

  it("settles a run whose grandchild keeps the pipes open after the installer exits", async () => {
    vi.useFakeTimers();
    const spawn: SpawnCodexUpdate = () => {
      const child = new EventEmitter() as ChildProcess;
      Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
      // The process exits, but 'close' never comes while a grandchild holds stdout.
      setTimeout(() => child.emit("exit", 0, null), 10);
      return child;
    };
    const result = runCodexUpdateProcess({ file: "/bin/sh", args: [], env: {} }, { env: {}, spawn });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(result).resolves.toMatchObject({ exitCode: 0, timedOut: false });
  });

  it("ends a timed-out run even when the killed process never reports back", async () => {
    vi.useFakeTimers();
    const kill = vi.fn((_signal?: NodeJS.Signals) => true);
    const spawn: SpawnCodexUpdate = () => {
      const child = new EventEmitter() as ChildProcess;
      Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), kill });
      return child;
    };
    const result = runCodexUpdateProcess({ file: "/bin/sh", args: [], env: {} }, { env: {}, spawn, timeoutMs: 100 });
    // The timeout, a grace after SIGTERM, then a grace after SIGKILL.
    await vi.advanceTimersByTimeAsync(100 + 5_000 + 5_000);
    await expect(result).resolves.toMatchObject({ exitCode: null, timedOut: true });
    expect(kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
  });

  it("does not time out or signal an installer that exits just before the deadline", async () => {
    vi.useFakeTimers();
    const kill = vi.fn((_signal?: NodeJS.Signals) => true);
    const spawn: SpawnCodexUpdate = () => {
      const child = new EventEmitter() as ChildProcess;
      Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), kill });
      // Exits 0, but a grandchild holds the pipes past the deadline.
      setTimeout(() => child.emit("exit", 0, null), 99_000);
      return child;
    };
    const result = runCodexUpdateProcess(
      { file: "/bin/sh", args: [], env: {} },
      { env: {}, spawn, timeoutMs: 100_000 },
    );
    await vi.advanceTimersByTimeAsync(99_000 + 2_000);
    await expect(result).resolves.toEqual({ exitCode: 0, signal: null, outputTail: "", timedOut: false });
    expect(kill).not.toHaveBeenCalled();
  });

  it("starts a POSIX installer in its own process group and signals the group", async () => {
    const options: Array<{ detached?: boolean }> = [];
    const spawn: SpawnCodexUpdate = (_file, _args, spawnOptions) => {
      options.push(spawnOptions);
      const child = new EventEmitter() as ChildProcess;
      Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
      setTimeout(() => child.emit("close", 0, null), 0);
      return child;
    };
    for (const platform of ["darwin", "win32"] as const) {
      await runCodexUpdateProcess({ file: "/bin/sh", args: [], env: {} }, { env: {}, spawn, platform });
    }
    expect(options.map((entry) => entry.detached)).toEqual([true, undefined]);

    const signals = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const kill = vi.fn((_signal?: NodeJS.Signals) => true);
      const child = Object.assign(new EventEmitter(), { pid: 4242, kill }) as unknown as ChildProcess;
      signalCodexUpdateTree(child, "SIGTERM", "linux");
      // The piped `sh`, curl, and git share the group.
      expect(signals).toHaveBeenCalledWith(-4242, "SIGTERM");
      expect(kill).not.toHaveBeenCalled();
      signals.mockImplementation(() => {
        throw Object.assign(new Error("no such process"), { code: "ESRCH" });
      });
      signalCodexUpdateTree(child, "SIGKILL", "darwin");
      expect(kill).toHaveBeenCalledWith("SIGKILL");
    } finally {
      signals.mockRestore();
    }
  });

  it("does not credit the update when Settings selects a different Codex during verification", async () => {
    const h = harness({});
    await readUntilOffered(h.service);
    h.refreshTargetVersion.mockImplementation(async () => {
      h.target.current = { command: "/usr/local/bin/codex", version: "0.173.0", managedByPwrAgent: false };
    });
    await h.service.startUpdate();
    const done = await h.settled();
    expect(done.run?.phase).toBe("unchanged");
    expect(h.restartCodex).not.toHaveBeenCalled();
  });

  it("keeps the background re-check going after a window's read checked in between", async () => {
    vi.useFakeTimers();
    let now = 0;
    const answers: Array<string | undefined> = [undefined, "0.173.0", "0.174.0"];
    const fetchLatestVersion = vi.fn(async () => answers.shift());
    const h = harness({
      resolvedPath: "/opt/node/lib/node_modules/@openai/codex/bin/codex.js",
      overrides: { fetchLatestVersion, now: () => now },
    });
    await h.service.readState();
    await vi.advanceTimersByTimeAsync(0);
    // A deferred first answer schedules a retry in 15 minutes; a window reads at 12.
    now = 12 * 60_000;
    await vi.advanceTimersByTimeAsync(12 * 60_000);
    await h.service.readState();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchLatestVersion).toHaveBeenCalledTimes(2);
    // The 15-minute timer finds a recent check and must schedule the next one.
    now = 15 * 60_000;
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    now = 15 * 60_000 + 6 * 60 * 60_000;
    await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
    expect(fetchLatestVersion).toHaveBeenCalledTimes(3);
    h.service.dispose();
  });

  it("stops reporting a successful update to windows that open well after it", async () => {
    let now = 5_000;
    const h = harness({ versionAfter: "0.173.0", overrides: { now: () => now } });
    await readUntilOffered(h.service);
    await h.service.startUpdate();
    await h.settled();
    expect((await h.service.readState()).run?.phase).toBe("succeeded");
    now += 61_000;
    expect((await h.service.readState()).run).toBeUndefined();
  });
});
