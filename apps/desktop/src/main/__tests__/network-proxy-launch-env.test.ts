import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pickProxyEnvironment } from "@pwragent/shared/network-proxy";
import { AcpStdioJsonRpcTransport, type AcpStdioSpawn } from "../acp/acp-stdio-transport";
import { claudeEnvironment } from "../claude/claude-executable";
import { StdioJsonRpcTransport } from "../codex-app-server/stdio-transport";
import { setHostSpawnEnvResolver } from "../host-spawn-env";
import { resolveStdioLaunch } from "../mcp-connections/mcp-stdio-launch";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";

/**
 * One rule across every launcher: the proxy settings reach Codex, Claude,
 * ACP and local MCP servers from the shared host spawn environment, with
 * loopback always bypassed and the password joined only there.
 */

const spawned = vi.hoisted(() => [] as Array<{ command: string; env: NodeJS.ProcessEnv }>);

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  class FakeChild extends EventEmitter {
    readonly stdin = new PassThrough();
    readonly stdout = new PassThrough();
    readonly stderr = new PassThrough();
    exitCode: number | null = null;
    signalCode: NodeJS.Signals | null = null;
    pid = undefined;
    kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
      this.signalCode = signal;
      queueMicrotask(() => {
        this.emit("exit", null, signal);
        this.emit("close", null, signal);
      });
      return true;
    }
  }
  return {
    ...actual,
    spawn: vi.fn((command: string, _args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      spawned.push({ command, env: options.env ?? {} });
      return new FakeChild();
    }),
  };
});

class AcpChild extends EventEmitter {
  readonly stdin = new PassThrough();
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

const PASSWORD = "Pr0xy-P@ss:w0rd";
const LOOPBACK = "localhost,127.0.0.1,::1";
const tempRoots: string[] = [];

afterEach(() => {
  setHostSpawnEnvResolver(undefined);
  spawned.length = 0;
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function proxiedService(options: {
  toml: string;
  /** `false` leaves no resolver, so only the cached synchronous env is usable. */
  shellEnv?: NodeJS.ProcessEnv | false;
  password?: string;
}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-network-proxy-"));
  tempRoots.push(root);
  const configPath = path.join(root, "config.toml");
  writeFileSync(configPath, options.toml);
  const secretStore = new MemoryDesktopSecretStore();
  if (options.password) await secretStore.setSecret("networkHttpsProxyPassword", options.password);
  const env = {
    HOME: root,
    PATH: "/usr/bin:/bin",
    https_proxy: "http://inherited.example:8080",
  } as NodeJS.ProcessEnv;
  const service = new DesktopSettingsService({
    configPath,
    env,
    secretStore,
    // A stand-in login shell: the real one would spawn through the mock.
    ...(options.shellEnv === false
      ? {}
      : { resolveCodexShellEnv: () => ({ ...env, ...(options.shellEnv || {}) }) }),
  });
  return { root, configPath, service };
}

const MANUAL_TOML = `# my proxy notes
[network.proxy]
mode = "manual"
https_proxy = "http://alice@proxy.corp.example:3128"
all_proxy = "socks5h://proxy.corp.example:1080"
no_proxy = [".corp.example", "10.0.0.0/8"]
`;

const EXPECTED_HTTPS = `http://alice:${encodeURIComponent(PASSWORD)}@proxy.corp.example:3128`;
const EXPECTED_NO_PROXY = `${LOOPBACK},.corp.example,10.0.0.0/8`;

function expectManualProxy(env: NodeJS.ProcessEnv) {
  expect(pickProxyEnvironment(env)).toEqual(process.platform === "win32"
    ? { HTTPS_PROXY: EXPECTED_HTTPS, ALL_PROXY: "socks5h://proxy.corp.example:1080", NO_PROXY: EXPECTED_NO_PROXY }
    : {
        HTTPS_PROXY: EXPECTED_HTTPS,
        https_proxy: EXPECTED_HTTPS,
        ALL_PROXY: "socks5h://proxy.corp.example:1080",
        all_proxy: "socks5h://proxy.corp.example:1080",
        NO_PROXY: EXPECTED_NO_PROXY,
        no_proxy: EXPECTED_NO_PROXY,
      });
}

describe("network proxy in the host spawn environment", () => {
  it("replaces inherited proxies in the cached host env and follows a config change", async () => {
    const { service } = await proxiedService({ toml: MANUAL_TOML, password: PASSWORD, shellEnv: false });
    expectManualProxy(service.readHostSpawnEnvSnapshot());

    await service.writeConfigPatchTargeted({ network: { proxy: { mode: "none" } } });
    expect(pickProxyEnvironment(service.readHostSpawnEnvSnapshot())).toEqual({});

    await service.writeConfigPatchTargeted({ network: { proxy: { mode: "system" } } });
    expect(pickProxyEnvironment(service.readHostSpawnEnvSnapshot())).toEqual(process.platform === "win32"
      ? { https_proxy: "http://inherited.example:8080", NO_PROXY: LOOPBACK }
      : { https_proxy: "http://inherited.example:8080", NO_PROXY: LOOPBACK, no_proxy: LOOPBACK });
  });

  it("applies to the login-shell env every provider, terminal and MCP server awaits", async () => {
    const { service } = await proxiedService({
      toml: MANUAL_TOML,
      password: PASSWORD,
      shellEnv: { HTTP_PROXY: "http://shell.example:3128", PATH: "/opt/homebrew/bin:/usr/bin:/bin" },
    });
    const [host, codex, terminal] = await Promise.all([
      service.resolveHostSpawnEnvAsync(),
      service.resolveCodexSpawnEnvAsync(),
      service.resolveTerminalSpawnEnvAsync(),
    ]);
    for (const env of [host, codex, terminal]) {
      expectManualProxy(env);
      expect(env.PATH).toContain("/opt/homebrew/bin");
    }
  });

  it("keeps the password out of config.toml, the Settings snapshot and the refused patch", async () => {
    const { configPath, service } = await proxiedService({ toml: MANUAL_TOML, password: PASSWORD });
    await expect(service.writeConfigPatchTargeted({
      network: { proxy: { httpProxy: `http://bob:${PASSWORD}@proxy.corp.example:3128` } },
    })).rejects.toThrow("enter the password in its Password field");
    await expect(service.writeConfigPatchTargeted({
      network: { proxy: { noProxy: ["ok.example", "host!"] } },
    })).rejects.toThrow("host!");

    await service.writeConfigPatchTargeted({
      network: { proxy: { httpProxy: "HTTP://Bob@Proxy.Corp.Example:3128/", noProxy: ["B.example", "localhost", "b.example"] } },
    });
    const file = readFileSync(configPath, "utf8");
    expect(file).toContain("# my proxy notes");
    // Scheme and host are case-insensitive; a user name is not.
    expect(file).toContain('http_proxy = "http://Bob@proxy.corp.example:3128"');
    // Kept as written, without the protected host or the case-insensitive repeat.
    expect(file).toMatch(/no_proxy = \[\s*"B\.example",?\s*\]/);
    expect(file).not.toContain(PASSWORD);

    const snapshot = await service.readSettingsProjection();
    expect(snapshot.network?.proxy).toMatchObject({
      mode: { value: "manual", source: "config" },
      httpProxy: { value: "http://Bob@proxy.corp.example:3128", source: "config" },
      noProxy: { value: ["B.example"], source: "config" },
      passwords: { https: { configured: true }, http: { configured: false } },
    });
    expect(JSON.stringify(snapshot)).not.toContain(PASSWORD);
    expect(JSON.stringify(snapshot)).not.toContain(encodeURIComponent(PASSWORD));
  });
});

describe("host env work budget", () => {
  // Every provider, terminal, MCP header expansion and directory operation
  // resolves this env, so its proxy work stays a small constant per call:
  // no secret reads outside Manual, at most one per proxy kind inside it.
  it.each([
    ["system", 0, "[network.proxy]\nmode = \"system\"\n"],
    ["direct", 0, "[network.proxy]\nmode = \"none\"\n"],
    ["manual without users", 0, "[network.proxy]\nmode = \"manual\"\nhttps_proxy = \"http://proxy.corp.example:3128\"\n"],
    ["manual", 1, MANUAL_TOML],
  ] as const)("%s reads %i proxy secrets per resolve", async (_mode, perCall, toml) => {
    const { service } = await proxiedService({ toml, password: PASSWORD, shellEnv: false });
    const store = (service as unknown as { options: { secretStore: MemoryDesktopSecretStore } }).options.secretStore;
    let reads = 0;
    const read = store.getSecretSync.bind(store);
    store.getSecretSync = (name) => {
      if (name.startsWith("network")) reads += 1;
      return read(name);
    };
    for (let call = 0; call < 10; call += 1) service.readHostSpawnEnvSnapshot();
    expect(reads).toBe(10 * perCall);
  });
});

describe("a password typed into config.toml by hand", () => {
  it("reaches the launcher but not the Settings snapshot", async () => {
    const { service } = await proxiedService({
      toml: `[network.proxy]
mode = "manual"
https_proxy = "http://bob:HandTyped99@proxy.corp.example:3128"
`,
    });
    const snapshot = await service.readSettingsProjection();
    expect(snapshot.network?.proxy.httpsProxy.value).toBe("http://bob@proxy.corp.example:3128");
    expect(JSON.stringify(snapshot)).not.toContain("HandTyped99");
    expect(pickProxyEnvironment(await service.resolveHostSpawnEnvAsync()).HTTPS_PROXY)
      .toBe("http://bob:HandTyped99@proxy.corp.example:3128");
  });
});

describe("network proxy at each launcher", () => {
  it("reaches the Codex app server", async () => {
    const { root, service } = await proxiedService({ toml: MANUAL_TOML, password: PASSWORD });
    const transport = new StdioJsonRpcTransport({
      command: "codex",
      authenticationRecovery: true,
      bundledToolsDirectory: path.join(root, "bundled-tools"),
      resolveEnv: async () => await service.resolveCodexSpawnEnvAsync(),
      resolveCommand: async () => ({ command: path.join(root, "codex"), source: "config" }) as never,
      readExecutableIdentity: async () => ({}) as never,
    });
    try {
      await transport.connect();
      expect(spawned).toHaveLength(1);
      expectManualProxy(spawned[0]!.env);
    } finally {
      await transport.close().catch(() => undefined);
    }
  });

  it("reaches Claude after its own environment adjustments", async () => {
    const { service } = await proxiedService({ toml: MANUAL_TOML, password: PASSWORD });
    expectManualProxy(claudeEnvironment(await service.resolveHostSpawnEnvAsync()));
  });

  it.skipIf(process.platform === "win32")("reaches ACP agents through the shared host env resolver", async () => {
    const { root, service } = await proxiedService({ toml: MANUAL_TOML, password: PASSWORD });
    const executable = path.join(root, "agent");
    mkdirSync(path.join(root, "work"), { recursive: true });
    writeFileSync(executable, "", { mode: 0o700 });
    setHostSpawnEnvResolver(async () => await service.resolveHostSpawnEnvAsync());
    const spawn = vi.fn<AcpStdioSpawn>(() => new AcpChild() as unknown as ReturnType<AcpStdioSpawn>);
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: {
        backendId: "acp:gemini",
        registryId: "gemini",
        distributionKind: "local",
        command: executable,
        cwd: path.join(root, "work"),
        args: ["--acp"],
        env: {},
      },
      platform: "darwin",
      spawn,
    });
    try {
      await transport.connect();
      expectManualProxy(spawn.mock.calls[0]?.[2].env ?? {});
    } finally {
      await transport.close().catch(() => undefined);
    }
  });

  it("reaches local MCP servers, whose own variables still win", async () => {
    const { service } = await proxiedService({ toml: MANUAL_TOML, password: PASSWORD });
    const hostEnv = await service.resolveHostSpawnEnvAsync();
    const launch = (env: Array<{ name: string; secret: boolean; value?: string }>) => resolveStdioLaunch({
      launch: { command: "/usr/local/bin/mcp-server", args: [], env },
      secretValues: {},
      processEnv: { HOME: "/home/op", https_proxy: "http://inherited.example:8080" },
      proxyEnvironment: pickProxyEnvironment(hostEnv),
      platform: "darwin",
    }).env;
    expectManualProxy(launch([]));
    expect(launch([{ name: "HTTPS_PROXY", secret: false, value: "http://own.example:1" }]).HTTPS_PROXY)
      .toBe("http://own.example:1");
  });
});
