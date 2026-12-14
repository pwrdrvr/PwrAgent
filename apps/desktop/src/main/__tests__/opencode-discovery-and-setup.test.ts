import { EventEmitter } from "node:events";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OPENCODE_SETUP_CHANNEL } from "../../shared/ipc";
import type { OpenCodeSetupRequest, OpenCodeSetupResult } from "../../shared/opencode-setup";
import { DEFAULT_ACP_AGENT_ALLOWLIST, defaultAcpAgentAllowlist } from "../acp/acp-agent-allowlist";
import {
  acpAgentCapabilitiesForRegistryId,
  usesManagedAcpConnectionGateway,
} from "../acp/acp-agent-capabilities";
import { ACP_LOCAL_AGENT_STRATEGIES, OPENCODE_ACP_STRATEGY } from "../acp/acp-local-strategies";
import {
  discoverAcpAgentInstances,
  discoverLocalAcpAgentRecords,
} from "../acp/acp-instance-discovery";
import { MANAGED_OPENCODE_ENV } from "../acp/opencode-managed-runtime";
import { opencodeRuntimeView } from "../../renderer/src/features/settings/opencode-runtime-view";

type MockSender = {
  sender: EventEmitter & { id: number };
  senderFrame: { parent: null | object } | null;
};
type AnyHandler = (event: MockSender, request: OpenCodeSetupRequest) => Promise<OpenCodeSetupResult>;

const mock = vi.hoisted(() => ({
  handlers: new Map<string, AnyHandler>(),
  openExternal: vi.fn(async () => undefined),
  readStatus: vi.fn(),
  checkLatest: vi.fn(),
  installRuntime: vi.fn(),
  isFederationWindow: vi.fn(() => false),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: AnyHandler) => {
      mock.handlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      mock.handlers.delete(channel);
    },
  },
  shell: { openExternal: mock.openExternal },
}));

vi.mock("../shell/open-external", () => ({
  openExternal: mock.openExternal,
}));

vi.mock("../shell/window", () => ({
  isFederationWindowWebContents: mock.isFederationWindow,
}));

vi.mock("../managed-runtime-progress", () => ({
  createManagedRuntimeProgressReporter: () => ({
    checking: vi.fn(),
    downloading: vi.fn(() => vi.fn()),
    verifying: vi.fn(),
    unpacking: vi.fn(),
    activating: vi.fn(),
    ready: vi.fn(),
    failed: vi.fn(),
    idle: vi.fn(),
  }),
}));

vi.mock("../acp/opencode-managed-runtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../acp/opencode-managed-runtime")>();
  return {
    ...actual,
    readManagedOpenCodeStatus: (...args: unknown[]) => mock.readStatus(...args),
    checkLatestOpenCodeRelease: (...args: unknown[]) => mock.checkLatest(...args),
    installManagedOpenCodeRuntime: (...args: unknown[]) => mock.installRuntime(...args),
  };
});

import { registerOpenCodeSetupIpc } from "../shell/ipc/opencode-setup";

function mainSender(id = 1): MockSender {
  return {
    sender: Object.assign(new EventEmitter(), { id }),
    senderFrame: { parent: null },
  };
}

afterEach(() => {
  mock.handlers.clear();
  vi.clearAllMocks();
  mock.isFederationWindow.mockReturnValue(false);
});

describe("OpenCode ACP strategy, discovery, allowlist, and capabilities", () => {
  it("registers OPENCODE_ACP_STRATEGY in ACP_LOCAL_AGENT_STRATEGIES and allowlist", () => {
    expect(ACP_LOCAL_AGENT_STRATEGIES.find((s) => s.id === "opencode")).toBe(OPENCODE_ACP_STRATEGY);
    expect(OPENCODE_ACP_STRATEGY.backendId).toBe("acp:opencode");
    expect(OPENCODE_ACP_STRATEGY.spawn).toEqual({ command: "opencode", args: ["acp"] });
    expect(OPENCODE_ACP_STRATEGY.discoveryProbe.helpArgs).toEqual(["acp", "--help"]);
    expect(OPENCODE_ACP_STRATEGY.discoveryProbe.helpMatches?.test("opencode acp - Agent Client Protocol")).toBe(true);

    expect(DEFAULT_ACP_AGENT_ALLOWLIST.some((rule) => rule.id === "registry-opencode")).toBe(true);
    expect(DEFAULT_ACP_AGENT_ALLOWLIST.some((rule) => rule.id === "local-opencode-cli")).toBe(true);
    expect(
      defaultAcpAgentAllowlist.evaluate({
        id: "opencode",
        backendId: "acp:opencode",
        name: "OpenCode",
        version: "1.4.2",
        description: "OpenCode",
        authors: ["Anomaly"],
        license: "MIT",
        distributionKinds: ["npx"],
        distributions: [{ kind: "npx", packageName: "opencode-ai", args: ["acp"], env: {} }],
        auth: { required: false, methods: ["agent-managed"] },
        raw: {},
      }).allowed,
    ).toBe(true);

    expect(usesManagedAcpConnectionGateway("acp:opencode")).toBe(true);
    expect(acpAgentCapabilitiesForRegistryId("opencode")).toBeDefined();
  });

  it("discovers managed OpenCode ahead of PATH installs and stamps MANAGED_OPENCODE_ENV without secrets", async () => {
    const managedCommand = path.resolve("/tmp/pwragent-managed/agents/opencode/versions/1.4.2-abcdef1234567890/bin/opencode");
    const pathCommand = "/usr/local/bin/opencode";

    const byId = await discoverAcpAgentInstances({
      enabledRegistryIds: ["opencode"],
      useManagedOpenCode: true,
      readManagedOpenCode: async () => ({
        status: "installed",
        runtime: { command: managedCommand, version: "1.4.2" },
      }),
      discover: async () => [
        {
          strategyId: OPENCODE_ACP_STRATEGY.id,
          backendId: OPENCODE_ACP_STRATEGY.backendId,
          name: OPENCODE_ACP_STRATEGY.displayName,
          args: [...OPENCODE_ACP_STRATEGY.spawn.args],
          env: {},
          instances: [
            { command: pathCommand, source: "path", version: "1.3.0" },
          ],
          rejectedInstances: [],
          discoveredAt: 1,
        },
      ],
    });

    const group = byId.get("opencode");
    expect(group).toBeDefined();
    expect(group!.activeCommand).toBe(managedCommand);
    expect(group!.instances.map((i) => i.command)).toEqual([managedCommand, pathCommand]);

    const records = await discoverLocalAcpAgentRecords({
      enabledRegistryIds: ["opencode"],
      useManagedOpenCode: true,
      readManagedOpenCode: async () => ({
        status: "installed",
        runtime: { command: managedCommand, version: "1.4.2" },
      }),
      discover: async () => [
        {
          strategyId: OPENCODE_ACP_STRATEGY.id,
          backendId: OPENCODE_ACP_STRATEGY.backendId,
          name: OPENCODE_ACP_STRATEGY.displayName,
          args: [...OPENCODE_ACP_STRATEGY.spawn.args],
          env: {},
          instances: [{ command: pathCommand, source: "path", version: "1.3.0" }],
          rejectedInstances: [],
          discoveredAt: 1,
        },
      ],
    });

    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record.backendId).toBe("acp:opencode");
    expect(record.version).toBe("1.4.2");
    expect(record.launchDescriptor?.command).toBe(managedCommand);
    expect(record.launchDescriptor?.args).toEqual(["acp"]);
    // launchDescriptor.env persists to SQLite: it may carry non-secret flags
    // (OPENCODE_DISABLE_AUTOUPDATE) but MUST NEVER contain API keys.
    expect(record.launchDescriptor?.env).toEqual(MANAGED_OPENCODE_ENV);
    expect(JSON.stringify(record.launchDescriptor?.env)).not.toContain("API_KEY");
  });
});

describe("registerOpenCodeSetupIpc", () => {
  it("handles read, check-update, install, and install-guide from the local main frame", async () => {
    mock.readStatus.mockResolvedValue({
      status: "installed",
      runtime: { command: "/managed/opencode", version: "1.4.2" },
    });
    mock.checkLatest.mockResolvedValue({ latestVersion: "1.4.3", checkedAt: 500 });
    mock.installRuntime.mockResolvedValue({ command: "/managed/opencode-1.4.3", version: "1.4.3" });
    const refresh = vi.fn(async () => undefined);

    const dispose = registerOpenCodeSetupIpc({ refresh });
    try {
      const handler = mock.handlers.get(OPENCODE_SETUP_CHANNEL)!;
      const event = mainSender();

      const readRes = await handler(event, { action: "read" });
      expect(readRes).toEqual({
        ok: true,
        runtime: { status: "installed", runtime: { command: "/managed/opencode", version: "1.4.2" } },
      });

      const checkRes = await handler(event, { action: "check-update", force: true });
      expect(checkRes).toEqual({
        ok: true,
        runtime: { status: "installed", runtime: { command: "/managed/opencode", version: "1.4.2" } },
        release: { latestVersion: "1.4.3", checkedAt: 500 },
      });
      expect(mock.checkLatest).toHaveBeenCalledWith(expect.objectContaining({ maxAgeMs: 0 }));

      const installRes = await handler(event, { action: "install" });
      expect(installRes).toEqual({
        ok: true,
        runtime: { status: "installed", runtime: { command: "/managed/opencode-1.4.3", version: "1.4.3" } },
      });
      expect(refresh).toHaveBeenCalledWith(true, "/managed/opencode-1.4.3");

      const guideRes = await handler(event, { action: "install-guide" });
      expect(guideRes).toEqual({ ok: true });
      expect(mock.openExternal).toHaveBeenCalledWith("https://opencode.ai/docs");
    } finally {
      dispose();
    }
  });

  it("skips npm lookup when updateChecksDisabled is true", async () => {
    mock.readStatus.mockResolvedValue({ status: "not-installed" });
    const dispose = registerOpenCodeSetupIpc({
      refresh: vi.fn(async () => undefined),
      updateChecksDisabled: true,
    });
    try {
      const handler = mock.handlers.get(OPENCODE_SETUP_CHANNEL)!;
      const res = await handler(mainSender(), { action: "check-update", force: true });
      expect(res).toEqual({ ok: true, runtime: { status: "not-installed" } });
      expect(mock.checkLatest).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });
});

describe("opencodeRuntimeView", () => {
  it("computes loading, unsupported, not-installed, and installed states accurately", () => {
    expect(opencodeRuntimeView({})).toEqual({ kind: "loading" });
    expect(opencodeRuntimeView({ runtime: { status: "unsupported" } })).toEqual({ kind: "unsupported" });

    expect(
      opencodeRuntimeView({
        runtime: { status: "not-installed" },
        release: { latestVersion: "1.4.3", checkedAt: 10 },
        entry: { installed: true, version: "1.3.0" },
      }),
    ).toEqual({
      kind: "not-installed",
      latestVersion: "1.4.3",
      checkedAt: 10,
      detectedVersion: "1.3.0",
    });

    expect(
      opencodeRuntimeView({
        runtime: { status: "installed", runtime: { command: "/managed/opencode", version: "1.4.2" } },
        release: { latestVersion: "1.4.3", checkedAt: 20 },
        entry: { enabled: true, activeCommand: "/managed/opencode" },
      }),
    ).toEqual({
      kind: "installed",
      version: "1.4.2",
      command: "/managed/opencode",
      inUse: true,
      latestVersion: "1.4.3",
      checkedAt: 20,
      updateAvailable: true,
    });

    expect(
      opencodeRuntimeView({
        runtime: { status: "installed", runtime: { command: "/managed/opencode", version: "1.4.3" } },
        release: { latestVersion: "1.4.3", checkedAt: 20 },
        entry: { enabled: true, activeCommand: "/usr/local/bin/opencode" },
      }),
    ).toMatchObject({
      kind: "installed",
      inUse: false,
      notInUseReason: "other-install",
      updateAvailable: false,
    });

    expect(
      opencodeRuntimeView({
        runtime: { status: "installed", runtime: { command: "/managed/opencode", version: "1.4.3" } },
        entry: { enabled: false, activeCommand: "/managed/opencode" },
      }),
    ).toMatchObject({
      kind: "installed",
      inUse: false,
      notInUseReason: "disabled",
      updateAvailable: false,
    });
  });
});
