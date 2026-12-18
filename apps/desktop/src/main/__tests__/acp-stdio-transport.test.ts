import { spawn as spawnProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";
import { describe, expect, it, vi } from "vitest";
import {
  AcpStdioJsonRpcTransport,
  buildAcpChildProcessEnv,
  relocatableGitRoot,
  type AcpStdioSpawn,
} from "../acp/acp-stdio-transport";
import type { AcpLaunchDescriptor } from "../acp/acp-launch-descriptor";
import { AcpAgentClient, AcpSessionTransferBusyError } from "../acp/acp-client";
import { acpQuotaDelayMs } from "../acp/acp-quota-holds";
import { bundledGitEnvironment, isInsideDirectory, isPwrAgentGitPath } from "../bundled-git";
import { resolvePwragentRoot } from "../profile";
import { AcpSessionStore } from "../storage/acp-session-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

class MockAcpChildProcess extends EventEmitter {
  readonly writes: string[] = [];
  writeError?: Error;
  readonly stdin = new Writable({
    write: (chunk, _encoding, callback) => {
      this.writes.push(chunk.toString());
      callback(this.writeError);
    },
  });
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killCalled = false;

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killCalled = true;
    this.signalCode = signal;
    this.emit("close");
    return true;
  }
}

function createDescriptor(overrides: Partial<AcpLaunchDescriptor> = {}): AcpLaunchDescriptor {
  return {
    backendId: "acp:test-agent" as AcpBackendId,
    registryId: "test-agent",
    distributionKind: "npx",
    command: "npx",
    args: ["--yes", "@example/acp-agent"],
    env: { ACP_TEST: "1" },
    cwd: "/repo",
    ...overrides,
  };
}

function createBundledToolsDirectory(): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), "pwragent-bundled-tools-"));
  const executable = path.join(
    directory,
    process.platform === "win32" ? "rg.exe" : "rg",
  );
  writeFileSync(executable, "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") {
    chmodSync(executable, 0o755);
  }
  return directory;
}

describe("AcpStdioJsonRpcTransport", () => {
  it.each([
    { version: "1.5.19", probe: "mismatch", plain: false },
    { version: "1.5.20", probe: "mismatch", plain: false },
    { version: "1.5.21", probe: "matched", plain: true },
    { version: "1.6.0", probe: "matched", plain: true },
    { version: "1.10.0", probe: "matched", plain: true },
    { version: "2.0.1", probe: "matched", plain: true },
    { version: "unknown", probe: "mismatch", plain: false },
    { version: "1.6.0", probe: "replaced", plain: false },
    { version: "1.6.0", probe: "timeout", plain: false },
    { version: "1.6.0", probe: "error", plain: false },
  ])("checks Antigravity $version before removing the worker flag ($probe)", async ({ version, probe, plain }) => {
    const owner = mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-version-"));
    const executable = path.join(owner, process.platform === "win32" ? "agy.exe" : "agy");
    writeFileSync(executable, "", { mode: 0o700 });
    const readAntigravityVersion = vi.fn(async () => {
      if (probe === "replaced") writeFileSync(executable, "replacement");
      if (probe === "timeout") throw Object.assign(new Error("private output"), { killed: true, code: null });
      if (probe === "error") throw new Error("private output");
      return version;
    });
    const spawn = vi.fn<AcpStdioSpawn>(() => new MockAcpChildProcess());
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor({
        backendId: "acp:antigravity", registryId: "antigravity", distributionKind: "local",
        command: "." + path.sep + path.basename(executable), cwd: owner,
        args: ["acp", "--process-per-session"], antigravityWorkspaceScoped: true,
      }),
      readAntigravityVersion,
      spawn,
    });
    try {
      await transport.connect();
      const [resolved, args] = spawn.mock.calls[0]!;
      expect(readAntigravityVersion).toHaveBeenCalledExactlyOnceWith(realpathSync(executable), expect.any(String), expect.any(Object));
      expect(realpathSync(resolved)).toBe(realpathSync(executable));
      expect(args).toEqual(plain ? ["acp"] : ["acp", "--process-per-session"]);
      expect(transport.antigravityPlain).toBe(plain);
      expect(transport.antigravityLaunch).toEqual({
        mode: plain ? "plain" : "worker", probe, probeMs: expect.any(Number),
      });
    } finally {
      await transport.close();
      rmSync(owner, { recursive: true, force: true });
    }
  });

  it("never spawns an ACP process when the in-flight Antigravity probe is cancelled", async () => {
    const controller = new AbortController();
    const probing = Promise.withResolvers<void>();
    const spawn = vi.fn<AcpStdioSpawn>(() => new MockAcpChildProcess());
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor({
        backendId: "acp:antigravity", registryId: "antigravity", distributionKind: "local",
        command: process.execPath, args: ["acp", "--process-per-session"], antigravityWorkspaceScoped: true,
      }),
      readAntigravityVersion: async () => {
        probing.resolve();
        await once(controller.signal, "abort");
        throw controller.signal.reason;
      },
      spawn,
    });
    try {
      const connecting = transport.connect();
      await probing.promise;
      controller.abort();
      await expect.soft(connecting).rejects.toBe(controller.signal.reason);
      expect(spawn.mock.calls).toHaveLength(0);
    } finally {
      await transport.close();
    }
  });

  it.skipIf(process.platform === "win32")("launches the active worker when the verified Antigravity binary disappears", async () => {
    const owner = mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-disappears-"));
    vi.stubEnv("PWRAGENT_HOME", owner);
    const managed = path.join(owner, "agents", "antigravity");
    const old = path.join(managed, "versions", `1.6.0-${"a".repeat(128)}`, "agy");
    const active = path.join(managed, "versions", `1.6.1-${"b".repeat(128)}`, "agy");
    const spawn = vi.fn<AcpStdioSpawn>(() => new MockAcpChildProcess());
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor({
        backendId: "acp:antigravity", registryId: "antigravity", distributionKind: "local",
        command: old, cwd: owner, managedAntigravityFallback: true,
        args: ["acp", "--process-per-session"], antigravityWorkspaceScoped: true,
      }),
      readAntigravityVersion: async (executable) => {
        expect(executable).toBe(realpathSync(old));
        rmSync(old);
        return "1.6.0";
      },
      spawn,
    });
    try {
      for (const executable of [old, active]) {
        mkdirSync(path.dirname(executable), { recursive: true });
        writeFileSync(executable, "", { mode: 0o700 });
      }
      symlinkSync(path.relative(managed, active), path.join(managed, "active"));
      await transport.connect();
      expect(spawn).toHaveBeenCalledExactlyOnceWith(
        realpathSync(active), ["acp", "--process-per-session"], expect.any(Object),
      );
      expect(transport.antigravityPlain).toBe(false);
    } finally {
      await transport.close();
      vi.unstubAllEnvs();
      rmSync(owner, { recursive: true, force: true });
    }
  });

  // Rule: Antigravity's Auto-mode terminal sandbox cannot read PwrAgent's
  // root, and its commands inherit agy's environment. Whatever PwrAgent
  // inherited (a shell or dev profile started from PwrAgent carries the
  // bundled-Git environment), agy must not point Git at a config, helper
  // directory or template directory there, nor put PwrAgent's Git first on
  // PATH. Other ACP agents keep the bundled Git.
  describe.skipIf(process.platform === "win32")("bundled Git environment", () => {
    const pwragentGitKeys = ["GIT_CONFIG_SYSTEM", "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "LOCAL_GIT_DIRECTORY"];

    async function spawnedEnv(
      backendId: AcpBackendId,
      baseEnv: NodeJS.ProcessEnv,
      platform?: NodeJS.Platform,
    ): Promise<NodeJS.ProcessEnv> {
      const owner = mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-git-env-"));
      const executable = path.join(owner, "agy");
      writeFileSync(executable, "", { mode: 0o700 });
      const spawn = vi.fn<AcpStdioSpawn>(() => new MockAcpChildProcess());
      const transport = new AcpStdioJsonRpcTransport({
        launchDescriptor: createDescriptor({
          backendId, registryId: "antigravity", distributionKind: "local",
          command: executable, cwd: owner, args: ["acp"], env: {},
        }),
        baseEnv,
        spawn,
        ...(platform ? { platform } : {}),
      });
      try {
        await transport.connect();
        return spawn.mock.calls[0]![2].env ?? {};
      } finally {
        await transport.close();
        rmSync(owner, { recursive: true, force: true });
      }
    }

    function pwragentGitPaths(env: NodeJS.ProcessEnv): string[] {
      const owned = (value: string) => isInsideDirectory(resolvePwragentRoot(), path.resolve(value))
        || isPwrAgentGitPath(value);
      return [
        ...pwragentGitKeys.filter((key) => env[key] && owned(env[key]!)).map((key) => `${key}=${env[key]}`),
        ...(env.PATH ?? "").split(path.delimiter).filter((entry) => entry && isPwrAgentGitPath(entry))
          .map((entry) => `PATH:${entry}`),
      ];
    }

    const inherited = { HOME: os.homedir(), PATH: ["/usr/bin", "/bin"].join(path.delimiter) };

    it.each([
      ["a PwrAgent shell", () => bundledGitEnvironment(inherited)],
      ["a dev profile started from one", () => bundledGitEnvironment(bundledGitEnvironment(inherited))],
    ])("drops PwrAgent's Git for Antigravity when it inherits %s", async (_source, build) => {
      const baseEnv = build();
      expect(pwragentGitPaths(baseEnv)).not.toEqual([]);
      const env = await spawnedEnv("acp:antigravity", baseEnv);
      expect(pwragentGitPaths(env)).toEqual([]);
      expect(env.PATH?.split(path.delimiter)).toEqual(expect.arrayContaining(["/usr/bin", "/bin"]));
    });

    it("keeps the operator's own system config for Antigravity", async () => {
      const directory = mkdtempSync(path.join(os.tmpdir(), "pwragent-operator-git-config-"));
      const operatorConfig = path.join(directory, "gitconfig");
      writeFileSync(operatorConfig, "[core]\n\tautocrlf = input\n");
      try {
        const env = await spawnedEnv("acp:antigravity", bundledGitEnvironment({ ...inherited, GIT_CONFIG_SYSTEM: operatorConfig }));
        expect(env.GIT_CONFIG_SYSTEM).toBe(operatorConfig);
        expect(pwragentGitPaths(env)).toEqual([]);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    // A dev build started from the installed app's terminal inherits that
    // app's Git ahead of its own on PATH. This build cannot name it as its
    // bundle, but agy's sandbox cannot use it either.
    it("drops another PwrAgent build's Git from Antigravity's PATH", async () => {
      const directory = mkdtempSync(path.join(os.tmpdir(), "pwragent-installed-app-"));
      const installed = path.join(directory, "PwrAgent.app", "Contents", "Resources", "git");
      for (const child of ["bin", path.join("libexec", "git-core"), "etc"]) {
        mkdirSync(path.join(installed, child), { recursive: true });
      }
      writeFileSync(path.join(installed, "bin", "git"), "", { mode: 0o755 });
      writeFileSync(path.join(installed, "etc", "gitconfig"), "");
      const installedEntries = [path.join(installed, "bin"), path.join(installed, "libexec", "git-core")];
      try {
        const baseEnv = bundledGitEnvironment(bundledGitEnvironment(inherited, { root: installed }));
        expect(baseEnv.PATH?.split(path.delimiter)).toEqual(expect.arrayContaining(installedEntries));
        const env = await spawnedEnv("acp:antigravity", baseEnv);
        const entries = env.PATH?.split(path.delimiter) ?? [];
        expect(entries.filter((entry) => installedEntries.includes(entry))).toEqual([]);
        expect(pwragentGitPaths(env)).toEqual([]);
        expect(entries).toEqual(expect.arrayContaining(["/usr/bin", "/bin"]));
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    // Rule: only a Git distribution an app ships leaves agy's PATH. A prefix
    // where the operator installed Git from source looks similar (git-core,
    // and etc/gitconfig after `git config --system`), but its bin holds their
    // other tools as well.
    it.each([
      ["a downloaded PwrDrvr Git release", path.join("runtimes", "git", "2.50.1-pwrdrvr.1"), true, false],
      ["an operator's source-built Git prefix", "local", false, true],
    ])("keeps Antigravity's PATH clear of only an app's Git: %s", async (_case, relative, dropped, systemConfig) => {
      const directory = mkdtempSync(path.join(os.tmpdir(), "pwragent-git-prefix-"));
      const root = path.join(directory, relative);
      for (const child of ["bin", path.join("libexec", "git-core"), "etc"]) {
        mkdirSync(path.join(root, child), { recursive: true });
      }
      writeFileSync(path.join(root, "bin", "git"), "", { mode: 0o755 });
      if (systemConfig) writeFileSync(path.join(root, "etc", "gitconfig"), "[core]\n\tautocrlf = input\n");
      if (dropped) writeFileSync(path.join(root, "pwrgit-build.json"), "{}");
      const entries = [path.join(root, "bin"), path.join(root, "libexec", "git-core")];
      try {
        const env = await spawnedEnv("acp:antigravity", { ...inherited, PATH: [...entries, inherited.PATH].join(path.delimiter) });
        const kept = (env.PATH?.split(path.delimiter) ?? []).filter((entry) => entries.includes(entry));
        expect(kept).toEqual(dropped ? [] : entries);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it("does not probe process.cwd() as a relocatable Git root for empty or blank PATH entries", () => {
      const directory = mkdtempSync(path.join(os.tmpdir(), "pwragent-empty-path-git-"));
      const root = path.join(directory, "runtimes", "git", "2.50.1-pwrdrvr.1");
      const relocatableBin = path.join(root, "bin");
      for (const child of ["bin", path.join("libexec", "git-core")]) {
        mkdirSync(path.join(root, child), { recursive: true });
      }
      writeFileSync(path.join(root, "pwrgit-build.json"), "{}");
      const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(relocatableBin);
      try {
        expect(relocatableGitRoot(relocatableBin)).toBe(root);
        expect(relocatableGitRoot("")).toBeUndefined();
        expect(relocatableGitRoot("   ")).toBeUndefined();
      } finally {
        cwdSpy.mockRestore();
        rmSync(directory, { recursive: true, force: true });
      }
    });

    // Windows has no sandbox, and the bundled Git may be its only Git.
    it("leaves the bundled Git in place for Antigravity on Windows", async () => {
      const env = await spawnedEnv("acp:antigravity", bundledGitEnvironment(inherited), "win32");
      expect(env.GIT_EXEC_PATH && isPwrAgentGitPath(env.GIT_EXEC_PATH)).toBe(true);
    });

    it("leaves the bundled Git in place for other ACP agents", async () => {
      const env = await spawnedEnv("acp:test-agent" as AcpBackendId, bundledGitEnvironment(inherited));
      expect(env.GIT_CONFIG_SYSTEM && isInsideDirectory(resolvePwragentRoot(), env.GIT_CONFIG_SYSTEM)).toBe(true);
      expect(env.GIT_EXEC_PATH && isPwrAgentGitPath(env.GIT_EXEC_PATH)).toBe(true);
    });

    it("stages a sandbox-readable GIT_CONFIG_GLOBAL for Antigravity when ~/.gitconfig includes other files and removes it on close", async () => {
      const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-global-cfg-"));
      const home = path.join(root, "home");
      const executable = path.join(root, "agy");
      mkdirSync(home, { recursive: true });
      writeFileSync(executable, "", { mode: 0o700 });
      writeFileSync(
        path.join(home, ".gitconfig"),
        '[includeIf "hasconfig:remote.*.url:git@github.com:org/**"]\n\tpath = ~/.gitconfig-org\n',
      );
      writeFileSync(path.join(home, ".gitconfig-org"), "[user]\n\temail = org@example.com\n");
      const spawn = vi.fn<AcpStdioSpawn>(() => new MockAcpChildProcess());
      const transport = new AcpStdioJsonRpcTransport({
        launchDescriptor: createDescriptor({
          backendId: "acp:antigravity",
          registryId: "antigravity",
          distributionKind: "local",
          command: executable,
          cwd: root,
          args: ["acp"],
          env: {},
        }),
        baseEnv: { HOME: home, XDG_CONFIG_HOME: path.join(root, "xdg"), PATH: "/usr/bin:/bin" },
        spawn,
      });
      try {
        await transport.connect();
        const env = spawn.mock.calls[0]?.[2].env ?? {};
        expect(env.GIT_CONFIG_GLOBAL).toBeDefined();
        expect(existsSync(env.GIT_CONFIG_GLOBAL!)).toBe(true);
        const stagedDir = path.dirname(env.GIT_CONFIG_GLOBAL!);
        const stagedContent = readFileSync(env.GIT_CONFIG_GLOBAL!, "utf8");
        expect(stagedContent).not.toContain("~/.gitconfig-org");
        expect(stagedContent).toContain(stagedDir);

        await transport.close();
        expect(existsSync(stagedDir)).toBe(false);
      } finally {
        await transport.close();
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("leaves GIT_CONFIG_GLOBAL unset when Antigravity's ~/.gitconfig has no includes", async () => {
      const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-plain-cfg-"));
      const home = path.join(root, "home");
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, ".gitconfig"), "[user]\n\tname = Plain\n");
      try {
        const env = await spawnedEnv("acp:antigravity", {
          HOME: home,
          XDG_CONFIG_HOME: path.join(root, "xdg"),
          PATH: "/usr/bin:/bin",
        });
        expect(env.GIT_CONFIG_GLOBAL).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("does not stage GIT_CONFIG_GLOBAL for non-Antigravity ACP agents", async () => {
      const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-other-acp-cfg-"));
      const home = path.join(root, "home");
      mkdirSync(home, { recursive: true });
      writeFileSync(path.join(home, ".gitconfig"), "[include]\n\tpath = ~/.gitconfig-org\n");
      writeFileSync(path.join(home, ".gitconfig-org"), "[user]\n\temail = org@example.com\n");
      try {
        const env = await spawnedEnv("acp:test-agent" as AcpBackendId, {
          HOME: home,
          XDG_CONFIG_HOME: path.join(root, "xdg"),
          PATH: "/usr/bin:/bin",
        });
        expect(env.GIT_CONFIG_GLOBAL).toBeUndefined();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("inherits hydrated macOS login-shell PATH via resolveBaseEnv while stripping bundled Git for Antigravity", async () => {
      const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-hydrated-path-"));
      const home = path.join(root, "home");
      const cargoBin = path.join(home, ".cargo", "bin");
      const operatorConfig = path.join(root, "operator-gitconfig");
      const executable = path.join(root, "agy");
      mkdirSync(home, { recursive: true });
      writeFileSync(operatorConfig, "[core]\n\tautocrlf = input\n");
      writeFileSync(executable, "", { mode: 0o700 });

      const launchdPath = "/usr/bin:/bin:/usr/sbin:/sbin";
      const hydratedLoginEnv = bundledGitEnvironment({
        HOME: home,
        PATH: [cargoBin, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
        CARGO_HOME: path.join(home, ".cargo"),
        GIT_CONFIG_SYSTEM: operatorConfig,
      });

      const spawn = vi.fn<AcpStdioSpawn>(() => new MockAcpChildProcess());
      const resolveBaseEnv = vi.fn(async () => hydratedLoginEnv);
      vi.stubEnv("PATH", launchdPath);
      const transport = new AcpStdioJsonRpcTransport({
        launchDescriptor: createDescriptor({
          backendId: "acp:antigravity",
          registryId: "antigravity",
          distributionKind: "local",
          command: executable,
          cwd: root,
          args: ["acp"],
          env: {},
        }),
        resolveBaseEnv,
        platform: "darwin",
        spawn,
      });
      try {
        await transport.connect();
        expect(resolveBaseEnv).toHaveBeenCalledOnce();
        const env = spawn.mock.calls[0]?.[2].env ?? {};
        const entries = (env.PATH ?? "").split(":").filter(Boolean);
        expect(env.CARGO_HOME).toBe(path.join(home, ".cargo"));
        expect(entries).toContain(cargoBin);
        expect(entries.indexOf(cargoBin)).toBeLessThan(entries.indexOf("/usr/bin"));
        expect(entries.indexOf("/opt/homebrew/bin")).toBeGreaterThanOrEqual(0);
        expect(entries.indexOf("/opt/homebrew/bin")).toBeLessThan(entries.indexOf("/usr/bin"));
        expect(entries.indexOf(`${home}/.local/bin`)).toBeGreaterThan(entries.indexOf("/sbin"));
        expect(entries.indexOf(`${home}/bin`)).toBeGreaterThan(entries.indexOf("/sbin"));
        expect(env.GIT_CONFIG_SYSTEM).toBe(operatorConfig);
        expect(pwragentGitPaths(env)).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        await transport.close();
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("inherits hydrated macOS login-shell PATH via resolveBaseEnv and keeps bundled Git for non-Antigravity ACP agents", async () => {
      const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-acp-hydrated-path-"));
      const home = path.join(root, "home");
      const cargoBin = path.join(home, ".cargo", "bin");
      const executable = path.join(root, "gemini");
      mkdirSync(home, { recursive: true });
      writeFileSync(executable, "", { mode: 0o700 });

      const hydratedLoginEnv = bundledGitEnvironment({
        HOME: home,
        PATH: [cargoBin, "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
      });

      const spawn = vi.fn<AcpStdioSpawn>(() => new MockAcpChildProcess());
      vi.stubEnv("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");
      const transport = new AcpStdioJsonRpcTransport({
        launchDescriptor: createDescriptor({
          backendId: "acp:gemini",
          registryId: "gemini",
          distributionKind: "local",
          command: executable,
          cwd: root,
          args: ["--acp"],
          env: {},
        }),
        resolveBaseEnv: async () => hydratedLoginEnv,
        platform: "darwin",
        spawn,
      });
      try {
        await transport.connect();
        const env = spawn.mock.calls[0]?.[2].env ?? {};
        const entries = (env.PATH ?? "").split(":").filter(Boolean);
        expect(entries).toContain(cargoBin);
        expect(entries.indexOf("/opt/homebrew/bin")).toBeLessThan(entries.indexOf("/usr/bin"));
        expect(env.GIT_CONFIG_SYSTEM && isInsideDirectory(resolvePwragentRoot(), env.GIT_CONFIG_SYSTEM)).toBe(true);
        expect(env.GIT_EXEC_PATH && isPwrAgentGitPath(env.GIT_EXEC_PATH)).toBe(true);
      } finally {
        vi.unstubAllEnvs();
        await transport.close();
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("keeps appendExecutableSearchPaths as a fallback without overriding login-shell PATH precedence", () => {
      const home = "/Users/alice";
      const hydrated = buildAcpChildProcessEnv(
        {
          HOME: home,
          PATH: `${home}/.cargo/bin:/opt/homebrew/bin:/usr/bin:/bin`,
        },
        undefined,
        { platform: "darwin" },
      );
      const hydratedEntries = (hydrated.PATH ?? "").split(":").filter(Boolean);
      expect(hydratedEntries.indexOf(`${home}/.cargo/bin`)).toBeLessThan(
        hydratedEntries.indexOf("/opt/homebrew/bin"),
      );
      expect(hydratedEntries.indexOf("/opt/homebrew/bin")).toBeLessThan(
        hydratedEntries.indexOf("/usr/bin"),
      );
      expect(hydratedEntries.indexOf("/usr/local/bin")).toBeGreaterThan(
        hydratedEntries.indexOf("/bin"),
      );
      expect(hydratedEntries.indexOf(`${home}/.local/bin`)).toBeGreaterThan(
        hydratedEntries.indexOf("/bin"),
      );
      expect(hydratedEntries.indexOf(`${home}/bin`)).toBeGreaterThan(
        hydratedEntries.indexOf("/bin"),
      );

      const fallbackOnly = buildAcpChildProcessEnv(
        {
          HOME: home,
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        },
        undefined,
        { platform: "darwin" },
      );
      expect((fallbackOnly.PATH ?? "").split(":").filter(Boolean)).toEqual(
        expect.arrayContaining([
          "/usr/bin",
          "/bin",
          "/opt/homebrew/bin",
          "/usr/local/bin",
          `${home}/.local/bin`,
          `${home}/bin`,
        ]),
      );

      const withoutHome = buildAcpChildProcessEnv(
        { PATH: "/usr/bin:/bin" },
        undefined,
        { platform: "darwin" },
      );
      expect((withoutHome.PATH ?? "").split(":")).not.toContain("/.local/bin");

      const windowsEnv = buildAcpChildProcessEnv(
        { PATH: "C:\\Windows\\System32" },
        undefined,
        { platform: "win32" },
      );
      expect(windowsEnv.PATH).not.toContain("/opt/homebrew/bin");
      expect(windowsEnv.PATH).not.toContain("/usr/local/bin");
    });
  });

  it("reads a 429 retry delay before JSON-RPC truncates the display error", async () => {
    const child = new MockAcpChildProcess();
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor({ backendId: "acp:gemini" }),
      spawn: () => child as unknown as ReturnType<AcpStdioSpawn>,
    });
    try {
      const pending = transport.request("session/prompt");
      await vi.waitFor(() => expect(child.writes).toHaveLength(1));
      const { id } = JSON.parse(child.writes[0]!);
      child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: {
        code: 429, message: "Quota exhausted",
        data: { details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "600s" }], extra: "x".repeat(1600) },
      } })}\n`);
      const delay = await pending.then(() => undefined, (error) => acpQuotaDelayMs("acp:gemini", { error }));
      expect(delay).toBe(600_000);
    } finally {
      await transport.close();
    }
  });

  it.each([false, true])("isolates a relative Antigravity executable with a worktree temp root set to %s", async (worktreeTemp) => {
    const owner = mkdtempSync(path.join(os.tmpdir(), "pwragent-agy-owner-"));
    const executable = path.join(owner, process.platform === "win32" ? "agy.exe" : "agy");
    writeFileSync(executable, "", { mode: 0o700 });
    const spawn = vi.fn<AcpStdioSpawn>(() => new MockAcpChildProcess());
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor({
        backendId: "acp:antigravity", registryId: "antigravity", distributionKind: "local",
        command: "./" + path.basename(executable), cwd: owner, args: ["acp"],
      }),
      spawn,
    });
    try {
      if (worktreeTemp) {
        const nested = path.join(owner, "tmp");
        const linked = path.join(owner, "linked-tmp");
        mkdirSync(nested);
        writeFileSync(path.join(owner, ".git"), "gitdir: worktree-metadata\n");
        symlinkSync(nested, linked, process.platform === "win32" ? "junction" : "dir");
        vi.stubEnv("TMPDIR", linked);
        vi.stubEnv("TMP", linked);
        vi.stubEnv("TEMP", linked);
      }
      await transport.connect();
      expect(spawn).toHaveBeenCalledTimes(1);
      const [command, args, options] = spawn.mock.calls[0]!;
      expect(realpathSync(command)).toBe(realpathSync(executable));
      expect(args).toEqual(["acp"]);
      expect(options.cwd && realpathSync(options.cwd as string)).not.toBe(realpathSync(owner));
      const relative = path.relative(realpathSync(owner), realpathSync(String(options.cwd)));
      expect(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)).toBe(true);
      expect(options.cwd && existsSync(options.cwd)).toBe(true);
      await transport.close();
      expect(options.cwd && existsSync(options.cwd)).toBe(false);
    } finally {
      if (worktreeTemp) vi.unstubAllEnvs();
      await transport.close();
      rmSync(owner, { recursive: true, force: true });
    }
  });

  it("wakes Antigravity transfer waiters when its worker exits with native work outstanding", async () => {
    const child = new MockAcpChildProcess();
    const backendId = "acp:antigravity";
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor({ backendId }),
      spawn: () => child,
    });
    const state = openInMemoryStateDb();
    const client = new AcpAgentClient({ backendId, store: new AcpSessionStore(state), transport });
    const respond = async (method: string, result: Record<string, unknown>) => {
      const findRequest = () => child.writes.map((line) => JSON.parse(line)).find((request) => request.method === method);
      const request = await vi.waitFor(() => {
        const pending = findRequest();
        expect(pending).toBeDefined();
        return pending;
      });
      child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, result })}\n`);
    };
    try {
      const initialize = client.initialize();
      await respond("initialize", { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } });
      await initialize;
      const start = client.startSession({ cwd: "/repo", executionMode: "default", mcpServers: "none" });
      await respond("session/new", { sessionId: "garden" });
      const { sessionId } = await start;
      const updateSeen = new Promise<void>((resolve) => {
        const unsubscribe = transport.onNotification(() => {
          unsubscribe();
          resolve();
        });
      });
      child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: "run", name: "run_command", status: "in_progress" },
      } })}\n`);
      await updateSeen;
      const busy = await client.closeSessionForTransfer(sessionId).catch((error: unknown) => error);
      expect(busy).toBeInstanceOf(AcpSessionTransferBusyError);
      const wake = vi.fn(() => expect(transport.disconnected).toBe(true));
      void (busy as AcpSessionTransferBusyError).ready.then(wake);

      child.exitCode = 1;
      child.emit("close");
      await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(1));
    } finally {
      await client.dispose();
      state.close();
    }
  });

  it("prepends PwrAgent's bundled ripgrep for external ACP runtimes", async () => {
    const child = new MockAcpChildProcess();
    const spawnCalls: Array<Parameters<AcpStdioSpawn>> = [];
    const bundledToolsDirectory = createBundledToolsDirectory();
    const externalRuntimeDirectory = path.join(os.tmpdir(), "custom-acp-runtime");
    const originalPath = [externalRuntimeDirectory, "/usr/bin"].join(path.delimiter);
    const spawn: AcpStdioSpawn = (command, args, options) => {
      spawnCalls.push([command, args, options]);
      return child;
    };
    try {
      const transport = new AcpStdioJsonRpcTransport({
        bundledToolsDirectory,
        launchDescriptor: createDescriptor({
          command: path.join(externalRuntimeDirectory, "agent"),
          distributionKind: "local",
          env: { PATH: originalPath },
        }),
        spawn,
      });

      await transport.connect();

      expect(spawnCalls[0]?.[0]).toBe(path.join(externalRuntimeDirectory, "agent"));
      expect(String(spawnCalls[0]?.[2].env?.PATH).split(path.delimiter)[0]).toBe(
        bundledToolsDirectory,
      );
      expect(String(spawnCalls[0]?.[2].env?.PATH)).toContain(originalPath);

      await transport.close();
    } finally {
      rmSync(bundledToolsDirectory, { recursive: true, force: true });
    }
  });

  it("launches the descriptor command directly and writes newline JSON-RPC", async () => {
    const child = new MockAcpChildProcess();
    const spawnCalls: Array<Parameters<AcpStdioSpawn>> = [];
    const spawn: AcpStdioSpawn = (command, args, options) => {
      spawnCalls.push([command, args, options]);
      return child;
    };
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor(),
      spawn,
    });

    const request = transport.request("initialize", { hello: true });
    await vi.waitFor(() => expect(child.writes).toHaveLength(1));

    const [command, args, options] = spawnCalls[0];
    expect(command).toBe("npx");
    expect(args).toEqual(["--yes", "@example/acp-agent"]);
    expect(options).toMatchObject({
      stdio: ["pipe", "pipe", "pipe"],
      cwd: "/repo",
    });
    expect(options.env).toMatchObject({ ACP_TEST: "1" });
    if (process.platform === "win32") {
      // The product only prepends the common Unix bin dirs to PATH on
      // non-Windows platforms (appendExecutableSearchPaths short-circuits on
      // win32), so assert those POSIX-only dirs are absent and the inherited
      // PATH is preserved verbatim instead.
      expect(String(options.env?.PATH)).not.toContain("/opt/homebrew/bin");
      expect(String(options.env?.PATH)).not.toContain("/usr/local/bin");
      expect(options.env?.PATH).toBe(process.env.PATH);
    } else {
      expect(String(options.env?.PATH)).toContain("/opt/homebrew/bin");
      expect(String(options.env?.PATH)).toContain("/usr/local/bin");
    }

    const envelope = JSON.parse(child.writes[0]) as { id: string; method: string };
    expect(child.writes[0]).toMatch(/\n$/);
    expect(envelope).toMatchObject({
      jsonrpc: "2.0",
      method: "initialize",
      params: { hello: true },
    });

    child.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: envelope.id, result: { ok: true } })}\n`,
    );
    await expect(request).resolves.toEqual({ ok: true });
  });

  it("launches a resolved Windows batch shim through ComSpec", async () => {
    const child = new MockAcpChildProcess();
    const spawnCalls: Array<Parameters<AcpStdioSpawn>> = [];
    const spawn: AcpStdioSpawn = (command, args, options) => {
      spawnCalls.push([command, args, options]);
      return child;
    };
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor({
        command: "C:\\npm & tools\\qwen.cmd",
        args: ["--acp", "value & whoami"],
        env: { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      }),
      platform: "win32",
      spawn,
    });

    await transport.connect();

    expect(spawnCalls[0]?.[0]).toMatch(/^C:\\Windows\\System32\\cmd\.exe$/i);
    expect(spawnCalls[0]?.[1].slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(spawnCalls[0]?.[1][3]).toContain(
      "C:\\npm^ ^&^ tools\\qwen.cmd ^\"--acp^\"",
    );
    expect(spawnCalls[0]?.[1][3]).toContain("^\"value^ ^&^ whoami^\"");
    expect(spawnCalls[0]?.[2]).toMatchObject({
      stdio: ["pipe", "pipe", "pipe"],
      windowsVerbatimArguments: true,
    });

    await transport.close();
  });

  it("does not pass PwrAgent's renderer URL to ACP agent sessions", async () => {
    const child = new MockAcpChildProcess();
    const spawnCalls: Array<Parameters<AcpStdioSpawn>> = [];
    const spawn: AcpStdioSpawn = (command, args, options) => {
      spawnCalls.push([command, args, options]);
      return child;
    };
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor({
        env: {
          ACP_TEST: "1",
          ELECTRON_RENDERER_URL: "http://localhost:5175",
        },
      }),
      spawn,
    });

    await transport.connect();

    expect(spawnCalls[0]?.[2].env).toMatchObject({ ACP_TEST: "1" });
    expect(spawnCalls[0]?.[2].env).not.toHaveProperty("ELECTRON_RENDERER_URL");
    await transport.close();
  });

  it("adds Gemini session trust when launching persisted local descriptors", async () => {
    const child = new MockAcpChildProcess();
    const spawnCalls: Array<Parameters<AcpStdioSpawn>> = [];
    const spawn: AcpStdioSpawn = (command, args, options) => {
      spawnCalls.push([command, args, options]);
      return child;
    };
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor({
        backendId: "acp:gemini" as AcpBackendId,
        registryId: "gemini",
        distributionKind: "local",
        command: "gemini",
        args: ["--acp"],
      }),
      spawn,
    });

    const request = transport.request("initialize");
    await vi.waitFor(() => expect(child.writes).toHaveLength(1));

    expect(spawnCalls[0]?.[0]).toBe("gemini");
    expect(spawnCalls[0]?.[1]).toEqual(["--acp", "--skip-trust"]);
    expect(spawnCalls[0]?.[2].env).toEqual(
      expect.objectContaining({ GEMINI_CLI_TRUST_WORKSPACE: "true" }),
    );

    const envelope = JSON.parse(child.writes[0]) as { id: string };
    child.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: envelope.id, result: { ok: true } })}\n`,
    );
    await expect(request).resolves.toEqual({ ok: true });
  });

  it("disables color when launching Grok ACP", async () => {
    const child = new MockAcpChildProcess();
    const spawnCalls: Array<Parameters<AcpStdioSpawn>> = [];
    const spawn: AcpStdioSpawn = (command, args, options) => {
      spawnCalls.push([command, args, options]);
      return child;
    };
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor({
        backendId: "acp:grok" as AcpBackendId,
        registryId: "grok",
        distributionKind: "local",
        command: "grok",
        args: ["agent", "stdio"],
      }),
      spawn,
    });

    const request = transport.request("initialize");
    await vi.waitFor(() => expect(child.writes).toHaveLength(1));

    expect(spawnCalls[0]?.[0]).toBe("grok");
    expect(spawnCalls[0]?.[1]).toEqual(["agent", "stdio"]);
    expect(spawnCalls[0]?.[2].env).toEqual(
      expect.objectContaining({ NO_COLOR: "1" }),
    );

    const envelope = JSON.parse(child.writes[0]) as { id: string };
    child.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: envelope.id, result: { ok: true } })}\n`,
    );
    await expect(request).resolves.toEqual({ ok: true });
  });

  it("fans out ACP notifications until listeners unsubscribe", async () => {
    const child = new MockAcpChildProcess();
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor(),
      spawn: () => child,
    });
    const listener = vi.fn();
    const unsubscribe = transport.onNotification(listener);

    await transport.connect();
    child.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "s1" },
      })}\n`,
    );
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));

    unsubscribe();
    child.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "s2" },
      })}\n`,
    );
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(listener).toHaveBeenCalledWith("session/update", { sessionId: "s1" });
    expect(listener).toHaveBeenCalledTimes(1);
    await transport.close();
    expect(child.killCalled).toBe(true);
  });

  it("forwards ACP JSON-RPC requests and writes handler responses", async () => {
    const child = new MockAcpChildProcess();
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor(),
      spawn: () => child,
    });
    const requests: Array<{
      method: string;
      params: Record<string, unknown>;
      id?: string | number;
    }> = [];
    transport.onRequest((method, params, id) => {
      requests.push({ method, params, id });
      return { ok: true };
    });

    await transport.connect();
    child.stdout.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "session/request_permission",
        params: { sessionId: "s1" },
      })}\n`,
    );

    await vi.waitFor(() => expect(requests).toHaveLength(1));
    expect(requests[0]).toEqual({
      method: "session/request_permission",
      params: { sessionId: "s1" },
      id: 7,
    });
    await vi.waitFor(() => expect(child.writes).toHaveLength(1));
    expect(JSON.parse(child.writes[0])).toEqual({
      jsonrpc: "2.0",
      id: 7,
      result: { ok: true },
    });
    await transport.close();
  });

  it("prevents reconnect and late requests after close", async () => {
    const child = new MockAcpChildProcess();
    const spawn = vi.fn(() => child);
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor(),
      spawn,
    });

    await transport.connect();
    await transport.close();

    await expect(transport.connect()).rejects.toThrow("transport is closed");
    await expect(transport.request("session/new")).rejects.toThrow(
      "transport is closed",
    );
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("cleans up a child whose stdio pipes are unavailable", async () => {
    const child = new MockAcpChildProcess();
    Object.defineProperty(child, "stderr", { value: null });
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor(),
      spawn: () => child,
    });

    await expect(transport.connect()).rejects.toThrow(
      "ACP stdio pipes unavailable",
    );
    expect(child.killCalled).toBe(true);
  });

  it("reports an unexpected ACP exit with its exit code and stderr", async () => {
    const child = new MockAcpChildProcess();
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor({
        backendId: "acp:kimi" as AcpBackendId,
        registryId: "kimi",
      }),
      spawn: () => child,
    });

    const request = transport.request("initialize");
    await vi.waitFor(() => expect(child.writes).toHaveLength(1));
    child.stderr.write("\u001b[31mSelected model is no longer available.\u001b[0m\n");
    child.exitCode = 1;
    child.emit("close", 1, null);

    await expect(request).rejects.toThrow(
      "Kimi ACP agent exited unexpectedly (code 1): Selected model is no longer available.",
    );
  });

  it("rejects and reaps an ACP child when writing session/new fails after initialize", async () => {
    const child = new MockAcpChildProcess();
    const kill = vi.spyOn(child, "kill");
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor(),
      requestTimeoutMs: 1_000,
      spawn: () => child,
    });
    try {
      const initialize = transport.request("initialize");
      await vi.waitFor(() => expect(child.writes).toHaveLength(1));
      const { id } = JSON.parse(child.writes[0]);
      const result = { protocolVersion: 1 };
      child.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
      await expect(initialize).resolves.toEqual(result);

      const error = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      child.writeError = error;
      await expect(transport.request("session/new")).rejects.toBe(error);
      expect(kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    } finally {
      await transport.close();
    }
    expect(kill).toHaveBeenCalledTimes(1);
  });

  // Closing fd 0 in this subprocess fixture produces a kernel pipe error on
  // POSIX. On Windows CI the request timed out waiting for a reply.
  it.runIf(process.platform !== "win32")("rejects and reaps a live POSIX ACP child that closes stdin after initialize", async () => {
    const pipeErrors: string[] = [];
    let exited: Promise<unknown[]> | undefined;
    const spawn: AcpStdioSpawn = (_command, _args, options) => {
      const child = spawnProcess(process.execPath, ["-e", String.raw`
        const { closeSync, readSync } = require("node:fs");
        let line = "";
        const byte = Buffer.alloc(1);
        while (readSync(0, byte, 0, 1) && byte[0] !== 10) line += byte.toString();
        const { id } = JSON.parse(line);
        closeSync(0);
        setInterval(() => {}, 1000);
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1 } }) + "\n");
      `], options);
      // Record the kernel error and keep the worker alive on the pre-fix code.
      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code) pipeErrors.push(error.code);
      });
      exited = once(child, "exit");
      return child;
    };
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor({ cwd: os.tmpdir() }),
      requestTimeoutMs: 1_000,
      spawn,
    });

    try {
      await expect(transport.request("initialize")).resolves.toEqual({ protocolVersion: 1 });
      await expect(transport.request("session/new")).rejects.toThrow(/broken pipe|EPIPE/u);
      expect(pipeErrors).toEqual(["EPIPE"]);
      await exited;
    } finally {
      await transport.close();
    }
  });

  it("rejects a request whose outbound observer is still waiting when stdin fails", async () => {
    const child = new MockAcpChildProcess();
    const observing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor(),
      spawn: () => child,
      observer: {
        onMessage: () => {
          observing.resolve();
          return release.promise;
        },
      },
    });
    try {
      const pending = expect(transport.request("session/new")).rejects.toThrow("fixture EPIPE");
      await observing.promise;
      child.stdin.destroy(new Error("fixture EPIPE"));
      await pending;
      expect(child.writes).toEqual([]);
      expect(child.killCalled).toBe(true);
    } finally {
      release.resolve();
      await transport.close();
    }
  });

  it("waits for the failed child to exit before restarting and drops its late reply", async () => {
    const child = new MockAcpChildProcess();
    const replacement = new MockAcpChildProcess();
    const signalled = Promise.withResolvers<void>();
    child.kill = vi.fn(() => {
      signalled.resolve();
      return true;
    });
    const spawn = vi.fn().mockReturnValueOnce(child).mockReturnValueOnce(replacement);
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: createDescriptor(),
      spawn,
    });
    const handling = Promise.withResolvers<void>();
    const handlerResult = Promise.withResolvers<unknown>();
    transport.onRequest(() => {
      handling.resolve();
      return handlerResult.promise;
    });
    const exit = () => {
      child.signalCode = "SIGTERM";
      child.emit("close");
    };
    try {
      await transport.connect();
      child.stdout.write('{"jsonrpc":"2.0","id":1,"method":"session/request_permission"}\n');
      await handling.promise;
      child.stdin.destroy(new Error("fixture EPIPE"));
      await signalled.promise;
      const restarting = transport.connect();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(spawn).toHaveBeenCalledTimes(1);
      child.stderr.destroy(new Error("late fixture EPIPE"));
      exit();
      await restarting;
      expect(spawn).toHaveBeenCalledTimes(2);
      handlerResult.resolve({ outcome: "cancelled" });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(replacement.writes).toEqual([]);
      expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    } finally {
      handlerResult.resolve(undefined);
      exit();
      await transport.close();
    }
  });

  it("waits for ACP exit and escalates when SIGTERM is resisted", async () => {
    vi.useFakeTimers();
    try {
      const child = new MockAcpChildProcess();
      child.kill = vi.fn(() => false);
      const transport = new AcpStdioJsonRpcTransport({
        launchDescriptor: createDescriptor(),
        spawn: () => child,
      });
      await transport.connect();

      const close = transport.close();
      await Promise.resolve();
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");

      await vi.advanceTimersByTimeAsync(5_000);
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      child.signalCode = "SIGKILL";
      child.emit("close");

      await expect(close).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a timed-out ACP child fenced until it eventually exits", async () => {
    vi.useFakeTimers();
    const child = new MockAcpChildProcess();
    child.kill = vi.fn(() => false);
    const spawn = vi.fn().mockReturnValueOnce(child).mockReturnValueOnce(new MockAcpChildProcess());
    const transport = new AcpStdioJsonRpcTransport({ launchDescriptor: createDescriptor(), spawn });
    try {
      await transport.connect();
      child.stdin.emit("error", new Error("fixture EPIPE"));
      const first = transport.connect().catch((error: Error) => error.message);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(first).resolves.toContain("SIGKILL");
      await expect(transport.connect()).rejects.toThrow("SIGKILL");
      expect(spawn).toHaveBeenCalledTimes(1);

      child.exitCode = 0;
      child.emit("close");
      await transport.connect();
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(vi.mocked(child.kill).mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    } finally {
      const close = transport.close().catch(() => undefined);
      await vi.advanceTimersByTimeAsync(0);
      await close;
      vi.useRealTimers();
    }
  });
});
