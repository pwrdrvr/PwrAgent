import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AcpClientTerminalHost, type AcpClientTerminalSpawn } from "../acp/acp-client-terminals";
import { AcpStdioJsonRpcTransport, type AcpStdioSpawn } from "../acp/acp-stdio-transport";
import { readAntigravityHeadlessUsageJson } from "../acp/antigravity-usage";
import { bundledGitEnvironment, isInsideDirectory, isPwrAgentGitPath } from "../bundled-git";
import {
  getHostSpawnEnvResolver,
  resolveHostSpawnEnv,
  setHostSpawnEnvResolver,
} from "../host-spawn-env";
import { resolvePwragentRoot } from "../profile";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";

class MockChildProcess extends EventEmitter {
  readonly stdin = new Writable({
    write: (_chunk, _encoding, callback) => callback(),
  });
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.signalCode = signal;
    this.emit("close");
    return true;
  }
}

const tempRoots: string[] = [];

afterEach(() => {
  setHostSpawnEnvResolver(undefined);
  vi.unstubAllEnvs();
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function makeTempRoot(prefix: string): string {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

describe("centralized host spawn environment", () => {
  it("falls back to process.env when no process-wide resolver is registered", async () => {
    expect(getHostSpawnEnvResolver()).toBeUndefined();
    expect(await resolveHostSpawnEnv()).toBe(process.env);
  });

  it("shares one hydrated login-shell environment across host, Codex, and terminal entrypoints", async () => {
    const root = makeTempRoot("pwragent-host-spawn-env-");
    const home = path.join(root, "home");
    const cargoBin = path.join(home, ".cargo", "bin");
    const configPath = path.join(root, "config.toml");
    const resolveCodexShellEnv = vi.fn(() => ({
      HOME: home,
      CARGO_HOME: path.join(home, ".cargo"),
      PATH: [cargoBin, "/opt/homebrew/bin", "/usr/bin", "/bin"].join(path.delimiter),
    }));
    const service = new DesktopSettingsService({
      configPath,
      env: { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin" } as NodeJS.ProcessEnv,
      secretStore: new MemoryDesktopSecretStore(),
      resolveCodexShellEnv,
    });

    const [hostEnv, codexEnv, terminalEnv] = await Promise.all([
      service.resolveHostSpawnEnvAsync(),
      service.resolveCodexSpawnEnvAsync(),
      service.resolveTerminalSpawnEnvAsync(),
    ]);

    for (const env of [hostEnv, codexEnv, terminalEnv]) {
      expect(env.CARGO_HOME).toBe(path.join(home, ".cargo"));
      const entries = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
      expect(entries).toContain(cargoBin);
      expect(entries.indexOf("/opt/homebrew/bin")).toBeGreaterThanOrEqual(0);
      expect(entries.indexOf("/opt/homebrew/bin")).toBeLessThan(entries.indexOf("/usr/bin"));
    }
  });

  it.skipIf(process.platform === "win32")(
    "automatically supplies the hydrated login-shell PATH to ACP transports that omit baseEnv/resolveBaseEnv while preserving Antigravity bundled-Git stripping",
    async () => {
      const root = makeTempRoot("pwragent-central-acp-env-");
      const home = path.join(root, "home");
      const cargoBin = path.join(home, ".cargo", "bin");
      const executable = path.join(root, "agy");
      mkdirSync(home, { recursive: true });
      writeFileSync(executable, "", { mode: 0o700 });

      const hydrated = bundledGitEnvironment({
        HOME: home,
        CARGO_HOME: path.join(home, ".cargo"),
        PATH: [cargoBin, "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
      });
      setHostSpawnEnvResolver(async () => hydrated);
      vi.stubEnv("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");

      const antigravitySpawn = vi.fn<AcpStdioSpawn>(() => new MockChildProcess());
      const antigravityTransport = new AcpStdioJsonRpcTransport({
        launchDescriptor: {
          backendId: "acp:antigravity",
          registryId: "antigravity",
          distributionKind: "local",
          command: executable,
          cwd: root,
          args: ["acp"],
          env: {},
        },
        platform: "darwin",
        spawn: antigravitySpawn,
      });

      const geminiSpawn = vi.fn<AcpStdioSpawn>(() => new MockChildProcess());
      const geminiTransport = new AcpStdioJsonRpcTransport({
        launchDescriptor: {
          backendId: "acp:gemini",
          registryId: "gemini",
          distributionKind: "local",
          command: executable,
          cwd: root,
          args: ["--acp"],
          env: {},
        },
        platform: "darwin",
        spawn: geminiSpawn,
      });

      const isolatedSpawn = vi.fn<AcpStdioSpawn>(() => new MockChildProcess());
      const isolatedTransport = new AcpStdioJsonRpcTransport({
        launchDescriptor: {
          backendId: "acp:antigravity",
          registryId: "antigravity",
          distributionKind: "local",
          command: executable,
          cwd: root,
          args: ["acp"],
          env: {},
        },
        baseEnv: { HOME: root, PATH: "/usr/bin:/bin" },
        platform: "darwin",
        spawn: isolatedSpawn,
      });

      try {
        await antigravityTransport.connect();
        await geminiTransport.connect();
        await isolatedTransport.connect();

        const agyEnv = antigravitySpawn.mock.calls[0]?.[2].env ?? {};
        const agyEntries = (agyEnv.PATH ?? "").split(":").filter(Boolean);
        expect(agyEnv.CARGO_HOME).toBe(path.join(home, ".cargo"));
        expect(agyEntries).toContain(cargoBin);
        expect(agyEntries.indexOf("/opt/homebrew/bin")).toBeLessThan(agyEntries.indexOf("/usr/bin"));
        expect(agyEntries.filter((entry) => isPwrAgentGitPath(entry))).toEqual([]);
        for (const key of ["GIT_CONFIG_SYSTEM", "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "LOCAL_GIT_DIRECTORY"]) {
          const value = agyEnv[key];
          if (value) {
            expect(
              isInsideDirectory(resolvePwragentRoot(), path.resolve(value))
                || isPwrAgentGitPath(value),
            ).toBe(false);
          }
        }

        const geminiEnv = geminiSpawn.mock.calls[0]?.[2].env ?? {};
        const geminiEntries = (geminiEnv.PATH ?? "").split(":").filter(Boolean);
        expect(geminiEntries).toContain(cargoBin);
        expect(geminiEntries.indexOf("/opt/homebrew/bin")).toBeLessThan(geminiEntries.indexOf("/usr/bin"));
        expect(geminiEnv.GIT_EXEC_PATH && isPwrAgentGitPath(geminiEnv.GIT_EXEC_PATH)).toBe(true);

        const isolatedEnv = isolatedSpawn.mock.calls[0]?.[2].env ?? {};
        expect(isolatedEnv.CARGO_HOME).toBeUndefined();
        expect((isolatedEnv.PATH ?? "").split(":")).not.toContain(cargoBin);
      } finally {
        await Promise.all([
          antigravityTransport.close(),
          geminiTransport.close(),
          isolatedTransport.close(),
        ]);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "automatically supplies the hydrated login-shell PATH to AcpClientTerminalHost when no explicit baseEnv is set",
    async () => {
      const root = makeTempRoot("pwragent-central-acp-term-");
      const home = path.join(root, "home");
      const cargoBin = path.join(home, ".cargo", "bin");
      mkdirSync(home, { recursive: true });

      setHostSpawnEnvResolver(async () => ({
        HOME: home,
        CARGO_HOME: path.join(home, ".cargo"),
        PATH: [cargoBin, "/opt/homebrew/bin", "/usr/bin", "/bin"].join(":"),
      }));
      vi.stubEnv("PATH", "/usr/bin:/bin:/usr/sbin:/sbin");

      const spawn = vi.fn<AcpClientTerminalSpawn>(() => new MockChildProcess() as unknown as ReturnType<AcpClientTerminalSpawn>);
      const host = new AcpClientTerminalHost({ spawn });
      try {
        const result = await host.createTerminal({
          sessionId: "sess-1",
          command: "cargo",
          args: ["--version"],
          cwd: root,
          executionMode: "full-access",
          workspaceRoots: [root],
        });
        expect(result.outcome).toBe("allowed");
        const env = spawn.mock.calls[0]?.[2].env ?? {};
        const entries = (env.PATH ?? "").split(":").filter(Boolean);
        expect(env.CARGO_HOME).toBe(path.join(home, ".cargo"));
        expect(entries).toContain(cargoBin);
        expect(entries.indexOf("/opt/homebrew/bin")).toBeLessThan(entries.indexOf("/usr/bin"));
      } finally {
        host.disposeAll();
      }
    },
  );

  it("names the session's thread in an ACP command's environment, over what the agent asks for", async () => {
    const root = makeTempRoot("pwragent-acp-term-thread-");
    const spawn = vi.fn<AcpClientTerminalSpawn>(() => new MockChildProcess() as unknown as ReturnType<AcpClientTerminalSpawn>);
    const host = new AcpClientTerminalHost({ spawn, backendId: "acp:gemini", baseEnv: { PATH: "/usr/bin" } });
    try {
      await host.createTerminal({
        sessionId: "sess-1", command: "node", args: ["server.js"], cwd: root, executionMode: "full-access", workspaceRoots: [root],
        env: { PORT: "3000", PWRAGENT_THREAD_ID: "someone-else" },
      });
      expect(spawn.mock.calls[0]?.[2].env).toMatchObject({ PORT: "3000", PWRAGENT_BACKEND: "acp:gemini", PWRAGENT_THREAD_ID: "sess-1" });
    } finally {
      host.disposeAll();
    }
  });

  it("enforces maxLiveTerminals atomically across concurrent async env resolution and blocks post-disposal spawns", async () => {
    const root = makeTempRoot("pwragent-acp-term-toctou-");
    const envGate = Promise.withResolvers<NodeJS.ProcessEnv>();
    const spawn = vi.fn<AcpClientTerminalSpawn>(
      () => new MockChildProcess() as unknown as ReturnType<AcpClientTerminalSpawn>,
    );
    const host = new AcpClientTerminalHost({
      spawn,
      maxLiveTerminals: 1,
      resolveBaseEnv: () => envGate.promise,
    });
    try {
      const first = host.createTerminal({
        sessionId: "sess-1",
        command: "echo",
        args: ["1"],
        cwd: root,
        executionMode: "full-access",
        workspaceRoots: [root],
      });
      const second = host.createTerminal({
        sessionId: "sess-1",
        command: "echo",
        args: ["2"],
        cwd: root,
        executionMode: "full-access",
        workspaceRoots: [root],
      });
      envGate.resolve({ PATH: "/usr/bin:/bin" });
      const results = await Promise.all([first, second]);
      expect(results.filter((r) => r.outcome === "allowed")).toHaveLength(1);
      expect(results.filter((r) => r.outcome === "denied" && r.reason === "live-terminal-limit-exceeded")).toHaveLength(1);
      expect(spawn).toHaveBeenCalledTimes(1);
    } finally {
      await host.disposeAll();
    }

    // Session disposal while env lookup is in flight must prevent spawn.
    const sessionGate = Promise.withResolvers<NodeJS.ProcessEnv>();
    const sessionSpawn = vi.fn<AcpClientTerminalSpawn>(
      () => new MockChildProcess() as unknown as ReturnType<AcpClientTerminalSpawn>,
    );
    const sessionHost = new AcpClientTerminalHost({
      spawn: sessionSpawn,
      resolveBaseEnv: () => sessionGate.promise,
    });
    try {
      const pending = sessionHost.createTerminal({
        sessionId: "sess-disposed",
        command: "echo",
        cwd: root,
        executionMode: "full-access",
        workspaceRoots: [root],
      });
      await sessionHost.disposeSession("sess-disposed");
      sessionGate.resolve({ PATH: "/usr/bin:/bin" });
      expect(await pending).toEqual({ outcome: "denied", reason: "session-disposed" });
      expect(sessionSpawn).not.toHaveBeenCalled();
    } finally {
      await sessionHost.disposeAll();
    }

    // Host disposal while env lookup is in flight must prevent spawn.
    const hostGate = Promise.withResolvers<NodeJS.ProcessEnv>();
    const disposedSpawn = vi.fn<AcpClientTerminalSpawn>(
      () => new MockChildProcess() as unknown as ReturnType<AcpClientTerminalSpawn>,
    );
    const disposedHost = new AcpClientTerminalHost({
      spawn: disposedSpawn,
      resolveBaseEnv: () => hostGate.promise,
    });
    const pendingHost = disposedHost.createTerminal({
      sessionId: "sess-1",
      command: "echo",
      cwd: root,
      executionMode: "full-access",
      workspaceRoots: [root],
    });
    await disposedHost.disposeAll();
    hostGate.resolve({ PATH: "/usr/bin:/bin" });
    expect(await pendingHost).toEqual({ outcome: "denied", reason: "terminal-host-disposed" });
    expect(disposedSpawn).not.toHaveBeenCalled();
  });

  it("gives explicit baseEnv precedence over resolveBaseEnv in AcpClientTerminalHost", async () => {
    const root = makeTempRoot("pwragent-acp-term-precedence-");
    const resolveBaseEnv = vi.fn(async () => ({ FROM_RESOLVER: "1", PATH: "/resolver/bin" }));
    const spawn = vi.fn<AcpClientTerminalSpawn>(
      () => new MockChildProcess() as unknown as ReturnType<AcpClientTerminalSpawn>,
    );
    const host = new AcpClientTerminalHost({
      spawn,
      baseEnv: { FROM_EXPLICIT: "1", PATH: "/explicit/bin" },
      resolveBaseEnv,
    });
    try {
      const result = await host.createTerminal({
        sessionId: "sess-1",
        command: "echo",
        cwd: root,
        executionMode: "full-access",
        workspaceRoots: [root],
      });
      expect(result.outcome).toBe("allowed");
      expect(resolveBaseEnv).not.toHaveBeenCalled();
      expect(spawn.mock.calls[0]?.[2].env).toMatchObject({
        FROM_EXPLICIT: "1",
        PATH: "/explicit/bin",
      });
      expect(spawn.mock.calls[0]?.[2].env).not.toHaveProperty("FROM_RESOLVER");
    } finally {
      await host.disposeAll();
    }
  });

  it("stops before spawning when aborted while awaiting host env in readAntigravityHeadlessUsageJson", async () => {
    const controller = new AbortController();
    const envGate = Promise.withResolvers<NodeJS.ProcessEnv>();
    setHostSpawnEnvResolver(() => envGate.promise);
    const spawn = vi.fn();
    const pending = readAntigravityHeadlessUsageJson(
      {
        backendId: "acp:antigravity",
        registryId: "antigravity",
        distributionKind: "local",
        command: "/nonexistent/agy",
        args: ["acp"],
        env: {},
      },
      controller.signal,
      { spawn },
    );
    controller.abort();
    envGate.resolve({ PATH: "/usr/bin:/bin" });
    expect(await pending).toBeUndefined();
    expect(spawn).not.toHaveBeenCalled();
  });
});
