import { describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import type { AcpAgentInstance, AcpRejectedAgentInstance } from "@pwragent/shared/contracts/backend";
import { discoverLocalAcpAgentInstances, type LocalAcpDiscoveryOptions } from "@pwrdrvr/agent-acp/discovery";
import { resolveActiveAcpInstance } from "../acp/acp-instance-resolver";
import {
  discoverAcpAgentInstances,
  discoverLocalAcpAgentRecords,
  isLegacyPythonKimiCli,
} from "../acp/acp-instance-discovery";

function instance(
  command: string,
  source: AcpAgentInstance["source"],
  version?: string,
): AcpAgentInstance {
  return { command, source, ...(version !== undefined ? { version } : {}) };
}

function group(
  strategyId: string,
  instances: AcpAgentInstance[],
  rejectedInstances?: AcpRejectedAgentInstance[],
) {
  return {
    strategyId,
    backendId: `acp:${strategyId}`,
    name: strategyId,
    args: ["--acp"],
    env: {},
    instances,
    ...(rejectedInstances !== undefined ? { rejectedInstances } : {}),
    discoveredAt: 0,
  };
}

describe("resolveActiveAcpInstance", () => {
  const path1 = instance("/usr/bin/qwen", "path", "0.17.0");
  const path2 = instance("/opt/homebrew/bin/qwen", "path", "0.16.0");
  const override = instance("/custom/qwen", "override", "0.18.0");

  it("returns undefined for an empty list", () => {
    expect(resolveActiveAcpInstance([], undefined)).toBeUndefined();
  });

  it("prefers an override instance over everything", () => {
    expect(
      resolveActiveAcpInstance([path1, override, path2], {
        selectedPath: path2.command,
      }),
    ).toBe(override);
  });

  it("honors a picked selectedPath when present", () => {
    expect(
      resolveActiveAcpInstance([path1, path2], { selectedPath: path2.command }),
    ).toBe(path2);
  });

  it("falls back to the first instance when selectedPath is gone", () => {
    expect(
      resolveActiveAcpInstance([path1, path2], { selectedPath: "/nope/qwen" }),
    ).toBe(path1);
  });

  it("falls back to the first instance with no preference", () => {
    expect(resolveActiveAcpInstance([path1, path2], undefined)).toBe(path1);
  });
});

describe("managed Antigravity discovery", () => {
  const managed = { command: "/managed/agy", version: "1.5.14" };
  const external = instance("/bin/agy", "path", "1.5.13");
  const manual = instance("/custom/agy", "override", "1.5.12");

  it.each([
    { instances: [], selectedPath: undefined, expected: managed.command },
    { instances: [external], selectedPath: undefined, expected: managed.command },
    { instances: [external], selectedPath: external.command, expected: external.command },
    { instances: [manual, external], selectedPath: external.command, expected: manual.command },
  ])("uses the same active command for Settings and launch ($expected)", async ({ instances, selectedPath, expected }) => {
    const options = {
      enabledRegistryIds: ["antigravity"],
      useManagedAntigravity: true,
      readManagedAntigravity: async () => ({ status: "installed" as const, runtime: managed }),
      discover: async () => instances.length ? [group("antigravity", instances)] : [],
      ...(selectedPath ? { preferences: { antigravity: { selectedPath } } } : {}),
    };
    const [settings, [record]] = await Promise.all([
      discoverAcpAgentInstances(options),
      discoverLocalAcpAgentRecords(options),
    ]);
    const antigravity = settings.get("antigravity");
    expect(antigravity?.activeCommand).toBe(expected);
    expect(antigravity?.instances.map(({ command }) => command)).toEqual([
      ...(instances.includes(manual) ? [manual.command] : []),
      managed.command,
      ...(instances.includes(external) ? [external.command] : []),
    ]);
    expect(record).toMatchObject({
      backendId: "acp:antigravity",
      activeCommand: expected,
      instances: antigravity?.instances,
      launchDescriptor: { command: expected },
    });
    expect(record?.launchDescriptor?.env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe(
      expected === managed.command ? "true" : undefined,
    );
    if (instances.length === 0) {
      expect(record?.launchDescriptor?.args).toEqual(["acp", "--process-per-session"]);
    }
  });

  it("falls back to PATH when managed status cannot be read and skips status when disabled", async () => {
    const readManagedAntigravity = vi.fn(async () => { throw new Error("Unreadable runtime root"); });
    const options = {
      enabledRegistryIds: ["antigravity"],
      useManagedAntigravity: true,
      readManagedAntigravity,
      discover: async () => [group("antigravity", [external])],
    };
    const [record] = await discoverLocalAcpAgentRecords(options);
    expect(record?.activeCommand).toBe(external.command);
    await discoverAcpAgentInstances({ ...options, enabledRegistryIds: [], discover: async () => [] });
    expect(readManagedAntigravity).toHaveBeenCalledTimes(1);
  });
});

describe("discoverAcpAgentInstances", () => {
  it("maps kit groups to a per-registryId view and resolves the active instance", async () => {
    const discover = vi.fn(async () => [
      group("qwen", [
        instance("/usr/bin/qwen", "path", "0.17.0"),
        instance("/opt/homebrew/bin/qwen", "path", "0.16.0"),
      ]),
      group("kimi", [instance("/Users/me/.kimi-code/bin/kimi", "fallback", "0.11.0")]),
    ]);

    const result = await discoverAcpAgentInstances({
      discover,
      readVersionOutput: async () => "kimi-code 0.11.0",
    });

    expect(result.get("qwen")).toEqual({
      instances: [
        { command: "/usr/bin/qwen", version: "0.17.0", source: "path" },
        { command: "/opt/homebrew/bin/qwen", version: "0.16.0", source: "path" },
      ],
      activeCommand: "/usr/bin/qwen",
    });
    expect(result.get("kimi")?.activeCommand).toBe(
      "/Users/me/.kimi-code/bin/kimi",
    );
  });

  it("passes overridePath preferences to the kit and picks the override", async () => {
    const discover = vi.fn(async () => [
      group("grok", [
        instance("/custom/grok", "override", "1.0.92"),
        instance("/usr/bin/grok", "path", "1.0.90"),
      ]),
    ]);

    const result = await discoverAcpAgentInstances({
      discover,
      preferences: { grok: { overridePath: "  /custom/grok  " } },
    });

    expect(discover).toHaveBeenCalledWith(
      expect.objectContaining({ overrides: { grok: "/custom/grok" } }),
    );
    expect(result.get("grok")?.activeCommand).toBe("/custom/grok");
  });

  it("honors a selectedPath preference for the active instance", async () => {
    const discover = vi.fn(async () => [
      group("qwen", [
        instance("/usr/bin/qwen", "path"),
        instance("/opt/homebrew/bin/qwen", "path"),
      ]),
    ]);

    const result = await discoverAcpAgentInstances({
      discover,
      preferences: { qwen: { selectedPath: "/opt/homebrew/bin/qwen" } },
    });

    expect(result.get("qwen")?.activeCommand).toBe("/opt/homebrew/bin/qwen");
    // No override → kit called without an `overrides` key.
    expect(discover).toHaveBeenCalledWith(expect.not.objectContaining({ overrides: expect.anything() }));
  });

  it("passes only enabled strategies to the kit", async () => {
    const discover = vi.fn(
      async (_options?: LocalAcpDiscoveryOptions) => [
        group("kimi", [instance("/Users/me/.kimi-code/bin/kimi", "fallback")]),
      ],
    );

    await discoverAcpAgentInstances({
      discover,
      enabledRegistryIds: ["kimi", "qwen"],
      readVersionOutput: async () => "kimi-code 0.30.0",
    });

    const options = discover.mock.calls[0]?.[0];
    expect(options?.strategies?.map((strategy) => strategy.id)).toEqual([
      "kimi",
      "qwen",
    ]);
  });

  it("recognizes current Qwen help without requiring the hidden ACP flag", async () => {
    const discover = vi.fn(
      async (_options?: LocalAcpDiscoveryOptions) => [],
    );

    await discoverLocalAcpAgentRecords({
      discover,
      enabledRegistryIds: ["qwen"],
    });

    const qwen = discover.mock.calls[0]?.[0]?.strategies?.[0];
    expect(qwen?.id).toBe("qwen");
    expect(qwen?.discoveryProbe.helpMatches).toBeDefined();
    expect(
      qwen?.discoveryProbe.helpMatches?.test(
        "Qwen Code - Launch an interactive CLI, use -p/--prompt",
      ),
    ).toBe(true);
  });

  it("passes a hydrated shell environment to the discovery kit", async () => {
    const discover = vi.fn(async () => []);
    const env = {
      PATH: "/opt/homebrew/bin:/usr/bin",
    };

    await discoverLocalAcpAgentRecords({
      discover,
      enabledRegistryIds: ["qwen"],
      env,
    });

    expect(discover).toHaveBeenCalledWith(
      expect.objectContaining({
        env,
      }),
    );
  });

  it("omits agents with no installed instances", async () => {
    const discover = vi.fn(async () => [group("gemini", [])]);
    const result = await discoverAcpAgentInstances({
      discover,
    });
    expect(result.has("gemini")).toBe(false);
  });

  it("prefers a managed Grok install after an explicit override and before PATH", async () => {
    const managed = "/pwragent/agents/grok/versions/1.0.92-0123456789abcdef/grok";
    const discover = vi.fn(async () => [
      group("grok", [
        instance("/custom/grok", "override", "3.0.0"),
        instance("/usr/local/bin/grok", "path", "1.0.90"),
      ]),
    ]);

    const result = await discoverAcpAgentInstances({
      discover,
      useManagedGrok: true,
      readManagedGrok: async () => ({
        status: "installed",
        runtime: { command: managed, version: "1.0.92" },
      }),
    });

    expect(result.get("grok")?.instances.map((entry) => entry.command)).toEqual([
      "/custom/grok",
      managed,
      "/usr/local/bin/grok",
    ]);
    expect(result.get("grok")?.activeCommand).toBe("/custom/grok");
  });

  it("does not read managed Grok status when Grok is disabled", async () => {
    const readManagedGrok = vi.fn(async () => ({
      status: "installed" as const,
      runtime: { command: "/managed/grok", version: "1.0.92" },
    }));

    await discoverAcpAgentInstances({
      discover: async () => [],
      enabledRegistryIds: ["qwen"],
      useManagedGrok: true,
      readManagedGrok,
    });

    expect(readManagedGrok).not.toHaveBeenCalled();
  });
});

describe("discoverLocalAcpAgentRecords", () => {
  it("keeps every fixture discovery probe under the fixture root", async () => {
    const root = path.resolve(tmpdir(), "acp-discovery-fixture");
    const bin = path.join(root, ".local", "bin");
    const probe = vi.fn(async (_command: string) => {
      throw new Error("No provider executables in the fixture");
    });
    await discoverLocalAcpAgentRecords({
      env: { PATH: bin },
      fallbackRootDir: root,
      pathProbeRootDir: bin,
      discover: (options) => discoverLocalAcpAgentInstances({ ...options, probe }),
    });

    expect(probe).toHaveBeenCalled();
    for (const [command] of probe.mock.calls) {
      expect(command.startsWith(root + path.sep), command).toBe(true);
    }
  });

  it("uses the official Antigravity ACP subcommand and excludes a pre-ACP install", async () => {
    const older = "/fixtures/old/agy";
    const current = "/fixtures/current/agy";
    const [record] = await discoverLocalAcpAgentRecords({
      enabledRegistryIds: ["antigravity"],
      fallbackRootDir: "/fixtures/empty",
      listExecutables: (command) => command === "agy" ? [older, current] : [],
      discover: async (options) => await discoverLocalAcpAgentInstances({
        ...options,
        probe: async (command, args) => {
          if (args.join(" ") === "--version") {
            return { stdout: command === current ? "1.5.14" : "1.4.12" };
          }
          expect(args).toEqual(["acp", "--help"]);
          return {
            stdout: command === current
              ? "Usage: antigravity acp [flags]\n\nStart the Agent Client Protocol (ACP) stdio server"
              : "Usage: antigravity [flags]",
          };
        },
      }),
    });
    expect(record).toMatchObject({
      backendId: "acp:antigravity",
      installStatus: "installed",
      activeCommand: current,
      launchDescriptor: { command: current, args: ["acp", "--process-per-session"] },
      rejectedInstances: [{ command: older, reason: "acp-help-mismatch" }],
    });
  });

  it.skipIf(process.platform !== "win32").each(["path", "fallback"] as const)("uses the Antigravity PowerShell install for Settings and launch via %s", async (source) => {
    const command = path.join(
      process.env.LOCALAPPDATA || path.join(homedir(), "AppData", "Local"),
      "agy", "bin", source === "path" ? "agy.EXE" : "agy.exe",
    );
    const options: Parameters<typeof discoverLocalAcpAgentRecords>[0] = {
      enabledRegistryIds: ["antigravity"],
      env: { Path: "" },
      listExecutables: () => source === "path" ? [command] : [],
      discover: (options) => discoverLocalAcpAgentInstances({
        ...options,
        probe: async (candidate, args) => {
          if (candidate !== command) throw new Error("CLI unavailable");
          return args[0] === "--version"
            ? { stdout: "1.6.7" }
            : { stderr: `Usage: ${path.basename(candidate)} acp [flags]\n\nStart the Agent Client Protocol (ACP) stdio server` };
        },
      }),
    };
    const [settings, [record]] = await Promise.all([
      discoverAcpAgentInstances(options),
      discoverLocalAcpAgentRecords(options),
    ]);
    expect(settings.get("antigravity")?.instances).toEqual([{ command, source, version: "1.6.7" }]);
    expect(settings.get("antigravity")?.activeCommand).toBe(command);
    expect(record).toMatchObject({
      backendId: "acp:antigravity",
      installStatus: "installed",
      launchDescriptor: { command, args: ["acp", "--process-per-session"] },
    });
  });

  it("distinguishes the legacy Python CLI from current Kimi Code output", () => {
    expect(
      isLegacyPythonKimiCli({
        output: "kimi, version 1.46.0",
        version: "1.46.0",
      }),
    ).toBe(true);
    expect(
      isLegacyPythonKimiCli({
        output: "kimi-cli version: 1.49.0\npython version: 3.13.7",
        version: "1.49.0",
      }),
    ).toBe(true);
    expect(
      isLegacyPythonKimiCli({
        output: "kimi-code 0.30.0",
        version: "0.30.0",
      }),
    ).toBe(false);
    expect(
      isLegacyPythonKimiCli({
        output: "0.34.0",
        version: "0.34.0",
      }),
    ).toBe(false);
    // Kimi Code jumped from 0.x to 2.x and prints a bare version, so only
    // 1.x may be treated as legacy when the output carries no product prefix.
    expect(
      isLegacyPythonKimiCli({
        output: "2.0.0",
        version: "2.0.0",
      }),
    ).toBe(false);
    expect(
      isLegacyPythonKimiCli({
        output: undefined,
        version: "2.0.0",
      }),
    ).toBe(false);
    expect(
      isLegacyPythonKimiCli({
        output: "1.46.0",
        version: "1.46.0",
      }),
    ).toBe(true);
  });

  it("selects a Kimi Code 2.x install that prints a bare version", async () => {
    const current = "/Users/me/.kimi-code/bin/kimi";
    const discover = vi.fn(async () => [
      group("kimi", [instance(current, "fallback", "2.0.0")]),
    ]);

    const [record, ...rest] = await discoverLocalAcpAgentRecords({
      discover,
      readVersionOutput: async () => "2.0.0",
    });

    expect(rest).toHaveLength(0);
    expect(record).toMatchObject({
      installStatus: "installed",
      version: "2.0.0",
      activeCommand: current,
      instances: [expect.objectContaining({ command: current })],
      launchDescriptor: { command: current },
    });
    expect(record).not.toHaveProperty("incompatibleInstances");
  });

  it("ignores legacy Kimi on PATH and selects a side-by-side Kimi Code install", async () => {
    const legacy = "/Users/me/.local/bin/kimi";
    const current = "/Users/me/.kimi-code/bin/kimi";
    const discover = vi.fn(async () => [
      group("kimi", [
        instance(legacy, "path", "1.46.0"),
        instance(current, "fallback", "0.30.0"),
      ]),
    ]);

    const [record, ...rest] = await discoverLocalAcpAgentRecords({
      discover,
      readVersionOutput: async (command) =>
        command === legacy ? "kimi, version 1.46.0" : "kimi-code 0.30.0",
    });

    expect(rest).toHaveLength(0);
    expect(record).toMatchObject({
      installStatus: "installed",
      version: "0.30.0",
      activeCommand: current,
      instances: [expect.objectContaining({ command: current })],
      incompatibleInstances: [expect.objectContaining({ command: legacy })],
      launchDescriptor: { command: current },
    });
  });

  it("persists a non-launchable diagnostic when only legacy Python kimi-cli exists", async () => {
    const legacy = "/Users/me/.local/bin/kimi";
    const discover = vi.fn(async () => [
      group("kimi", [instance(legacy, "path", "1.46.0")]),
    ]);

    const [record, ...rest] = await discoverLocalAcpAgentRecords({
      discover,
      now: () => 4242,
      readVersionOutput: async () => "kimi, version 1.46.0",
    });

    expect(rest).toHaveLength(0);
    expect(record).toMatchObject({
      backendId: "acp:kimi",
      installStatus: "unavailable",
      installedAt: 4242,
      instances: [],
      incompatibleInstances: [expect.objectContaining({ command: legacy })],
      lastError: expect.stringContaining(
        "Legacy Python kimi-cli v1.46.0 was found",
      ),
    });
    expect(record).not.toHaveProperty("launchDescriptor");
    expect(record).not.toHaveProperty("runtimeCapabilities");
  });

  it("preserves rejected candidates alongside a legacy Kimi diagnostic", async () => {
    const legacy = "/Users/me/.local/bin/kimi";
    const rejected = "/Users/me/bin/not-kimi";
    const discover = vi.fn(async () => [
      group(
        "kimi",
        [instance(legacy, "path", "1.46.0")],
        [
          {
            command: rejected,
            source: "override",
            reason: "acp-probe-failed",
          },
        ],
      ),
    ]);

    const [record, ...rest] = await discoverLocalAcpAgentRecords({
      discover,
      now: () => 4242,
      readVersionOutput: async () => "kimi, version 1.46.0",
    });

    expect(rest).toHaveLength(0);
    expect(record).toMatchObject({
      installStatus: "unavailable",
      incompatibleInstances: [expect.objectContaining({ command: legacy })],
      rejectedInstances: [
        {
          command: rejected,
          source: "override",
          reason: "acp-probe-failed",
        },
      ],
    });
    expect(record).not.toHaveProperty("launchDescriptor");
  });

  it("builds installed-agent records with a resolved launch descriptor", async () => {
    const discover = vi.fn(async () => [
      group("qwen", [
        instance("/usr/bin/qwen", "path", "0.17.0"),
        instance("/opt/homebrew/bin/qwen", "path", "0.16.0"),
      ]),
    ]);

    const [record, ...rest] = await discoverLocalAcpAgentRecords({
      discover,
      now: () => 4242,
      preferences: { qwen: { selectedPath: "/opt/homebrew/bin/qwen" } },
    });

    expect(rest).toHaveLength(0);
    expect(record).toMatchObject({
      backendId: "acp:qwen",
      registryId: "qwen",
      installStatus: "installed",
      version: "0.16.0", // the picked instance
      activeCommand: "/opt/homebrew/bin/qwen",
      installedAt: 4242,
      launchDescriptor: {
        command: "/opt/homebrew/bin/qwen", // resolved active feeds the spawn
        args: ["--acp"],
      },
    });
    expect(record?.instances).toEqual([
      { command: "/usr/bin/qwen", version: "0.17.0", source: "path" },
      { command: "/opt/homebrew/bin/qwen", version: "0.16.0", source: "path" },
    ]);
  });

  it("omits agents with no installed instances", async () => {
    const discover = vi.fn(async () => [group("gemini", [])]);
    const records = await discoverLocalAcpAgentRecords({
      discover,
    });
    expect(records).toEqual([]);
  });

  it("retains a detected CLI that failed ACP verification as unavailable", async () => {
    const rejectedPath = "/usr/local/bin/qwen";
    const discover = vi.fn(async () => [
      group("qwen", [], [
        {
          command: rejectedPath,
          version: "0.21.0",
          source: "path",
          reason: "acp-probe-failed",
        },
      ]),
    ]);

    const [record, ...rest] = await discoverLocalAcpAgentRecords({
      discover,
      now: () => 4242,
    });

    expect(rest).toHaveLength(0);
    expect(discover).toHaveBeenCalledWith(
      expect.objectContaining({ includeRejectedCandidates: true }),
    );
    expect(record).toMatchObject({
      backendId: "acp:qwen",
      installStatus: "unavailable",
      installedAt: 4242,
      instances: [],
      rejectedInstances: [
        {
          command: rejectedPath,
          version: "0.21.0",
          source: "path",
          reason: "acp-probe-failed",
        },
      ],
      lastError: `${rejectedPath} was found, but PwrAgent could not verify ACP support.`,
    });
    expect(record).not.toHaveProperty("launchDescriptor");
    expect(record).not.toHaveProperty("runtimeCapabilities");
  });

  it("retains a timed-out ACP verification as retryable", async () => {
    const timedOutPath = "/usr/local/bin/qwen";
    const discover = vi.fn(async () => [
      group("qwen", [], [
        {
          command: timedOutPath,
          version: "0.21.0",
          source: "path",
          reason: "probe-timed-out",
        },
      ]),
    ]);

    const [record, ...rest] = await discoverLocalAcpAgentRecords({
      discover,
      now: () => 4242,
    });

    expect(rest).toHaveLength(0);
    expect(record).toMatchObject({
      backendId: "acp:qwen",
      installStatus: "unavailable",
      instances: [],
      rejectedInstances: [
        {
          command: timedOutPath,
          version: "0.21.0",
          source: "path",
          reason: "probe-timed-out",
        },
      ],
      lastError: `${timedOutPath} was found, but its ACP verification timed out. Select Check again in Setup to try again.`,
    });
    expect(record).not.toHaveProperty("launchDescriptor");
  });

  it("passes an empty strategy list when every provider is disabled", async () => {
    const discover = vi.fn(async () => []);
    await discoverLocalAcpAgentRecords({
      discover,
      enabledRegistryIds: [],
    });
    expect(discover).toHaveBeenCalledWith(expect.objectContaining({ strategies: [] }));
  });

  it("surfaces managed Grok when no system installation exists", async () => {
    const discover = vi.fn(async () => []);
    const managedGrokCommand = "/pwragent/agents/grok/versions/1.0.92-0123456789abcdef/grok";

    const [record, ...rest] = await discoverLocalAcpAgentRecords({
      discover,
      useManagedGrok: true,
      readManagedGrok: async () => ({
        status: "installed",
        runtime: { command: managedGrokCommand, version: "1.0.92" },
      }),
      now: () => 4242,
      enabledRegistryIds: ["grok"],
    });

    expect(rest).toHaveLength(0);
    expect(record).toMatchObject({
      backendId: "acp:grok",
      registryId: "grok",
      version: "1.0.92",
      activeCommand: managedGrokCommand,
      launchDescriptor: {
        command: managedGrokCommand,
        args: ["agent", "stdio"],
        env: {
          GROK_INSTALLER: "pwragent",
          NO_COLOR: "1",
        },
      },
      instances: [
        {
          command: managedGrokCommand,
          source: "fallback",
          version: "1.0.92",
        },
      ],
      registryAgent: {
        version: "1.0.92",
      },
    });
  });

  it("allows an explicit Grok override to win over the managed runtime", async () => {
    const discover = vi.fn(async () => [
      group("grok", [instance("/custom/grok", "override", "1.0.91")]),
    ]);

    const [record] = await discoverLocalAcpAgentRecords({
      discover,
      useManagedGrok: true,
      readManagedGrok: async () => ({
        status: "installed",
        runtime: { command: "/pwragent/agents/grok/versions/1.0.92-0123456789abcdef/grok", version: "1.0.92" },
      }),
      preferences: { grok: { overridePath: "/custom/grok" } },
    });

    expect(record?.activeCommand).toBe("/custom/grok");
    expect(record?.launchDescriptor?.env).toEqual({ NO_COLOR: "1" });
  });

  it("marks managed Grok launches as PwrAgent-installed ahead of PATH", async () => {
    const managedGrokCommand = "/pwragent/agents/grok/versions/1.0.92-0123456789abcdef/grok";
    const [record] = await discoverLocalAcpAgentRecords({
      discover: async () => [
        group("grok", [instance("/usr/local/bin/grok", "path", "1.0.90")]),
      ],
      enabledRegistryIds: ["grok"],
      useManagedGrok: true,
      readManagedGrok: async () => ({
        status: "installed",
        runtime: { command: managedGrokCommand, version: "1.0.92" },
      }),
    });

    expect(record).toMatchObject({
      activeCommand: managedGrokCommand,
      version: "1.0.92",
      launchDescriptor: {
        command: managedGrokCommand,
        env: { GROK_INSTALLER: "pwragent", NO_COLOR: "1" },
      },
    });
  });

  it("ignores a below-floor Grok install when an at-floor install is present", async () => {
    const legacy = "/usr/local/bin/grok";
    const supported = "/opt/homebrew/bin/grok";
    const [record, ...rest] = await discoverLocalAcpAgentRecords({
      discover: async () => [
        group("grok", [
          instance(legacy, "path", "1.0.69"),
          instance(supported, "fallback", "1.0.70"),
        ]),
      ],
      enabledRegistryIds: ["grok"],
    });

    expect(rest).toHaveLength(0);
    expect(record).toMatchObject({
      backendId: "acp:grok",
      installStatus: "installed",
      version: "1.0.70",
      activeCommand: supported,
      instances: [expect.objectContaining({ command: supported, version: "1.0.70" })],
      incompatibleInstances: [expect.objectContaining({ command: legacy, version: "1.0.69" })],
      launchDescriptor: { command: supported },
    });
  });

  it("marks Grok unavailable when only below-floor or prerelease-of-floor installs exist", async () => {
    for (const version of ["1.0.69", "1.0.70-alpha.1"]) {
      const legacy = "/usr/local/bin/grok";
      const [record, ...rest] = await discoverLocalAcpAgentRecords({
        discover: async () => [
          group("grok", [instance(legacy, "path", version)]),
        ],
        enabledRegistryIds: ["grok"],
        now: () => 4242,
      });

      expect(rest).toHaveLength(0);
      expect(record).toMatchObject({
        backendId: "acp:grok",
        installStatus: "unavailable",
        installedAt: 4242,
        instances: [],
        incompatibleInstances: [expect.objectContaining({ command: legacy, version })],
        lastError: expect.stringContaining("1.0.70"),
      });
      expect(record).not.toHaveProperty("launchDescriptor");
      expect(record).not.toHaveProperty("runtimeCapabilities");
    }
  });

  it("rejects malformed raw Grok --version probe outputs instead of accepting lossy upstream extraction", async () => {
    const badSuffix = "/fixtures/bad-suffix/grok";
    const badFourthPart = "/fixtures/bad-fourth/grok";
    const badLeadingZero = "/fixtures/bad-zero/grok";
    const badBuild = "/fixtures/bad-build/grok";
    const goodWithMeta = "/fixtures/good/grok";
    const versionOutputs: Record<string, string> = {
      [badSuffix]: "grok 1.0.70foo",
      [badFourthPart]: "grok 1.0.70.1",
      [badLeadingZero]: "grok 1.0.71-01",
      [badBuild]: "grok 1.0.70+.",
      [goodWithMeta]: "grok 1.0.70 (b06756fd)",
    };

    const [record, ...rest] = await discoverLocalAcpAgentRecords({
      enabledRegistryIds: ["grok"],
      fallbackRootDir: "/fixtures/empty",
      listExecutables: (command) =>
        command === "grok"
          ? [badSuffix, badFourthPart, badLeadingZero, badBuild, goodWithMeta]
          : [],
      probe: async (command, args) => {
        if (!(command in versionOutputs)) {
          throw new Error("ENOENT");
        }
        if (args.includes("--version")) {
          return { stdout: `${versionOutputs[command]}\n` };
        }
        return { stdout: "Run the agent over stdio\n" };
      },
    });

    expect(rest).toHaveLength(0);
    expect(record).toMatchObject({
      backendId: "acp:grok",
      installStatus: "installed",
      version: "1.0.70",
      activeCommand: goodWithMeta,
      instances: [expect.objectContaining({ command: goodWithMeta, version: "1.0.70" })],
      incompatibleInstances: [
        expect.objectContaining({ command: badSuffix, version: "1.0.70foo" }),
        expect.objectContaining({ command: badFourthPart, version: "1.0.70.1" }),
        expect.objectContaining({ command: badLeadingZero, version: "1.0.71-01" }),
        expect.objectContaining({ command: badBuild, version: "1.0.70+." }),
      ],
      launchDescriptor: { command: goodWithMeta },
    });

    // Real executable probe path (no mocked discover/probe/readVersionOutput):
    // verifies raw output capture rejects malformed tokens end-to-end without
    // double-spawning `grok --version`.
    if (process.platform !== "win32") {
      const root = mkdtempSync(path.join(tmpdir(), "pwragent-grok-malformed-"));
      try {
        const binDir = path.join(root, "bin");
        mkdirSync(binDir, { recursive: true });
        const counterPath = path.join(root, "version-spawns.log");
        const malformedBin = path.join(binDir, "grok");
        writeFileSync(
          malformedBin,
          `#!/usr/bin/env node
const fs = require("node:fs");
const argv = process.argv.slice(2);
if (argv.includes("--version")) {
  fs.appendFileSync(${JSON.stringify(counterPath)}, "1\\n");
  process.stdout.write("grok 1.0.70foo\\n");
  process.exit(0);
}
process.stdout.write("Run the agent over stdio\\n");
`,
        );
        chmodSync(malformedBin, 0o755);

        const [malformedRecord] = await discoverLocalAcpAgentRecords({
          enabledRegistryIds: ["grok"],
          fallbackRootDir: path.join(root, "empty-fallback"),
          listExecutables: (command) => (command === "grok" ? [malformedBin] : []),
        });
        expect(malformedRecord).toMatchObject({
          backendId: "acp:grok",
          installStatus: "unavailable",
          instances: [],
          incompatibleInstances: [
            expect.objectContaining({ command: malformedBin, version: "1.0.70foo" }),
          ],
          lastError: expect.stringContaining("could not be verified"),
        });
        expect(malformedRecord?.lastError).toContain("1.0.70");
        expect(malformedRecord?.lastError).not.toContain("ACP permission_mode support");
        expect(malformedRecord).not.toHaveProperty("launchDescriptor");
        const spawnCount = readFileSync(counterPath, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
        expect(spawnCount).toBe(1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("classifies Grok raw version probe timeouts into retryable rejectedInstances and empty outputs as unverified incompatibleInstances", async () => {
    const candidate = "/usr/local/bin/grok";
    for (const timeoutError of [
      Object.assign(new Error("Command timed out"), { killed: true, code: "ETIMEDOUT" }),
      Object.assign(new Error("acp probe did not answer within 5000ms"), { name: "TimeoutError" }),
    ]) {
      const [record, ...rest] = await discoverLocalAcpAgentRecords({
        enabledRegistryIds: ["grok"],
        discover: async () => [group("grok", [instance(candidate, "path", "1.0.70")])],
        readVersionOutput: async () => {
          throw timeoutError;
        },
      });
      expect(rest).toHaveLength(0);
      expect(record).toMatchObject({
        backendId: "acp:grok",
        installStatus: "unavailable",
        instances: [],
        rejectedInstances: [{ command: candidate, source: "path", reason: "probe-timed-out" }],
        lastError: expect.stringContaining("timed out"),
      });
      expect(record?.incompatibleInstances).toBeUndefined();
      expect(record).not.toHaveProperty("launchDescriptor");
    }

    const [spawnFailed, ...spawnRest] = await discoverLocalAcpAgentRecords({
      enabledRegistryIds: ["grok"],
      discover: async () => [group("grok", [instance(candidate, "path", "1.0.70")])],
      readVersionOutput: async () => {
        throw new Error("spawn EACCES");
      },
    });
    expect(spawnRest).toHaveLength(0);
    expect(spawnFailed).toMatchObject({
      backendId: "acp:grok",
      installStatus: "unavailable",
      instances: [],
      rejectedInstances: [{ command: candidate, source: "path", reason: "version-probe-failed" }],
      lastError: expect.stringContaining("version check failed"),
    });
    expect(spawnFailed?.incompatibleInstances).toBeUndefined();

    for (const testCase of [
      { name: "returns undefined", readVersionOutput: async () => undefined },
      { name: "returns whitespace", readVersionOutput: async () => "   \n  " },
    ]) {
      const [record, ...rest] = await discoverLocalAcpAgentRecords({
        enabledRegistryIds: ["grok"],
        discover: async () => [group("grok", [instance(candidate, "path", "1.0.70")])],
        readVersionOutput: testCase.readVersionOutput,
      });

      expect(rest, testCase.name).toHaveLength(0);
      expect(record, testCase.name).toMatchObject({
        backendId: "acp:grok",
        installStatus: "unavailable",
        instances: [],
        incompatibleInstances: [{ command: candidate, source: "path" }],
        lastError: expect.stringContaining("could not be verified"),
      });
      expect(record?.incompatibleInstances?.[0]?.version, testCase.name).toBeUndefined();
      expect(record, testCase.name).not.toHaveProperty("launchDescriptor");
    }
  });

  it("does not spawn probes for an already-aborted signal and does not classify mid-probe abort as probe-timed-out", async () => {
    const candidate = "/usr/local/bin/grok";
    const abortedController = new AbortController();
    abortedController.abort(new Error("user cancelled"));

    const readVersionOutput = vi.fn(async () => "grok 1.0.122\n");
    const abortedRecords = await discoverLocalAcpAgentRecords({
      enabledRegistryIds: ["grok"],
      signal: abortedController.signal,
      discover: async () => [group("grok", [instance(candidate, "path", "1.0.122")])],
      readVersionOutput,
    });
    expect(readVersionOutput).not.toHaveBeenCalled();
    expect(abortedRecords).toHaveLength(0);

    // Real default probe with an already-aborted signal must not spawn the binary.
    if (process.platform !== "win32") {
      const root = mkdtempSync(path.join(tmpdir(), "pwragent-grok-aborted-"));
      try {
        const binDir = path.join(root, "bin");
        mkdirSync(binDir, { recursive: true });
        const markerPath = path.join(root, "spawned.log");
        const bin = path.join(binDir, "grok");
        writeFileSync(
          bin,
          `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(markerPath)}, "spawned\\n");
process.stdout.write("grok 1.0.122\\n");
`,
        );
        chmodSync(bin, 0o755);

        const records = await discoverLocalAcpAgentRecords({
          enabledRegistryIds: ["grok"],
          fallbackRootDir: path.join(root, "empty-fallback"),
          listExecutables: (command) => (command === "grok" ? [bin] : []),
          signal: abortedController.signal,
        });
        expect(records).toHaveLength(0);
        expect(() => readFileSync(markerPath, "utf8")).toThrow();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }

    // Mid-probe external cancellation must not classify Grok as probe-timed-out.
    const midController = new AbortController();
    const midRecords = await discoverLocalAcpAgentRecords({
      enabledRegistryIds: ["grok"],
      signal: midController.signal,
      discover: async () => [group("grok", [instance(candidate, "path", "1.0.122")])],
      readVersionOutput: async () => {
        midController.abort(new Error("cancelled mid-probe"));
        const abortError = new Error("acp probe aborted");
        abortError.name = "AbortError";
        throw abortError;
      },
    });
    expect(midRecords).toHaveLength(0);
  });
});
