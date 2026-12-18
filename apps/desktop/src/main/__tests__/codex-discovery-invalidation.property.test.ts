import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DesktopCodexDiscoverySnapshot } from "@pwragent/shared/contracts/settings";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { OpenAiCodexRuntime } from "../codex-openai-runtime";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import {
  createOverlayStoreMock,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";

const RUNS = Number(process.env.MBT_RUNS ?? 5);

const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
let activeRegistry: DesktopBackendRegistry | undefined;

vi.mock("electron", () => ({
  app: {
    getPath: vi.fn(() => os.tmpdir()),
    getVersion: vi.fn(() => "0.0.0-test"),
    isPackaged: false,
  },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => Promise<unknown>) => {
      handlers.set(channel, handler);
    }),
    removeHandler: vi.fn((channel: string) => {
      handlers.delete(channel);
    }),
  },
  shell: {
    openExternal: vi.fn(async () => undefined),
  },
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
  },
}));

vi.mock("../app-server/backend-registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app-server/backend-registry")>();
  return {
    ...actual,
    disposeDesktopBackendRegistry: vi.fn(async () => undefined),
    getDesktopBackendRegistry: vi.fn(() => {
      if (!activeRegistry) {
        throw new Error("No active DesktopBackendRegistry in MBT harness");
      }
      return activeRegistry;
    }),
  };
});

vi.mock("../runtime-messaging-lease", () => ({
  getRuntimeMessagingLeaseCoordinator: vi.fn(() => ({
    snapshot: () => ({
      instanceId: "test-instance",
      effectiveMessagingEnabled: false,
      leaseHeld: false,
      disabledReason: undefined,
      ownerPid: undefined,
      ownerInstanceId: undefined,
      ownerHostname: undefined,
      leaseExpiresAt: undefined,
      lastTransitionAt: undefined,
    }),
  })),
}));

vi.mock("../messaging/messaging-runtime", () => ({
  getDesktopMessagingRuntime: vi.fn(() => ({
    isEnabled: () => false,
    getPlatformCredentialMetadata: () => undefined,
  })),
}));

type PathBinary = "none" | "old" | "current" | "broken";
type OpenAiRelease = "v1" | "v2";
type RuntimeKey = "path-old" | "path-current" | "openai-v1" | "openai-v2";

type Command =
  | { kind: "setPath"; binary: PathBinary }
  | { kind: "setDiscoveryError"; on: boolean }
  | { kind: "setHealth"; target: RuntimeKey; healthy: boolean }
  | { kind: "setOpenAiLatest"; release: OpenAiRelease }
  | { kind: "refresh"; installOpenAiCodex: boolean }
  | { kind: "probe" }
  | { kind: "readCached" };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({
    kind: fc.constant("setPath" as const),
    binary: fc.constantFrom<PathBinary>("none", "old", "current", "broken"),
  }),
  fc.record({
    kind: fc.constant("setDiscoveryError" as const),
    on: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("setHealth" as const),
    target: fc.constantFrom<RuntimeKey>("path-old", "path-current", "openai-v1", "openai-v2"),
    healthy: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("setOpenAiLatest" as const),
    release: fc.constantFrom<OpenAiRelease>("v1", "v2"),
  }),
  fc.record({
    kind: fc.constant("refresh" as const),
    installOpenAiCodex: fc.boolean(),
  }),
  fc.constant({ kind: "probe" as const }),
  fc.constant({ kind: "readCached" as const }),
);

type Scenario = {
  initialPath: PathBinary;
  initialOpenAi: "none" | OpenAiRelease;
  initialHealth: Record<RuntimeKey, boolean>;
  commands: Command[];
};

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  initialPath: fc.constantFrom<PathBinary>("none", "old", "current", "broken"),
  initialOpenAi: fc.constantFrom<"none" | OpenAiRelease>("none", "v1", "v2"),
  initialHealth: fc.record({
    "path-old": fc.boolean(),
    "path-current": fc.boolean(),
    "openai-v1": fc.boolean(),
    "openai-v2": fc.boolean(),
  }),
  commands: fc.array(commandArb, { minLength: 2, maxLength: 16, size: "max" }),
});

const PATH_COMMAND = "/usr/local/bin/codex";
const OPENAI_RELEASES: Record<OpenAiRelease, { command: string; version: string; tag: string }> = {
  v1: {
    command: "/pwragent-root/codex-openai/rust-v0.165.0/codex",
    version: "0.165.0",
    tag: "rust-v0.165.0",
  },
  v2: {
    command: "/pwragent-root/codex-openai/rust-v0.170.0/codex",
    version: "0.170.0",
    tag: "rust-v0.170.0",
  },
};

function runtimeKeyFor(command: string, version: string | undefined): RuntimeKey {
  if (command === OPENAI_RELEASES.v1.command) return "openai-v1";
  if (command === OPENAI_RELEASES.v2.command) return "openai-v2";
  return version === "0.100.0" ? "path-old" : "path-current";
}

function modelIdFor(key: RuntimeKey): string {
  return `gpt-model-${key}`;
}

function toOpenAiRuntime(release: OpenAiRelease): OpenAiCodexRuntime {
  const info = OPENAI_RELEASES[release];
  return {
    command: info.command,
    version: info.version,
    versionRoot: path.dirname(info.command),
    metadata: {
      schemaVersion: 1,
      version: info.version,
      target: "aarch64-apple-darwin",
      sha256: "deadbeef",
      installedAt: 1000,
      checkedAt: 1000,
    },
  };
}

let tempRoot = "";
let replaySeq = 0;

beforeAll(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-codex-mbt-"));
});

afterAll(() => {
  if (tempRoot) {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

async function replay(scenario: Scenario): Promise<void> {
  const { registerSettingsIpcHandlers, disposeSettingsIpcHandlers } = await import(
    "../shell/ipc/settings"
  );
  const { SETTINGS_REFRESH_CODEX_DISCOVERY_CHANNEL } = await import("../../shared/ipc");

  let pathBinary: PathBinary = scenario.initialPath;
  let openAiInstalled: "none" | OpenAiRelease = scenario.initialOpenAi;
  let openAiLatest: OpenAiRelease = "v1";
  let discoveryError = false;
  const health: Record<RuntimeKey, boolean> = { ...scenario.initialHealth };
  let lastPeekedDiscovery: DesktopCodexDiscoverySnapshot | undefined;

  const buildDiscovery = (): DesktopCodexDiscoverySnapshot => {
    if (discoveryError) {
      return {
        candidates: [],
        error: "PATH scan failed",
      };
    }
    if (pathBinary === "none") {
      return { candidates: [] };
    }
    if (pathBinary === "broken") {
      return {
        candidates: [{
          command: PATH_COMMAND,
          source: "path",
          executable: false,
          selected: false,
          failureReason: `Command failed: ${PATH_COMMAND} --version`,
        }],
      };
    }
    const version = pathBinary === "old" ? "0.100.0" : "0.165.0";
    return {
      selectedCommand: PATH_COMMAND,
      selectedSource: "path",
      candidates: [{
        command: PATH_COMMAND,
        source: "path",
        executable: true,
        selected: true,
        version,
      }],
    };
  };

  const configPath = path.join(tempRoot, `config-${++replaySeq}.toml`);
  const configStore = new DesktopConfigStore({ configPath });
  const service = new DesktopSettingsService({
    configPath,
    configStore,
    env: {},
    secretStore: new MemoryDesktopSecretStore(),
    now: () => 1000,
    codexDiscoveryCoordinator: {
      discover: async () => {
        lastPeekedDiscovery = buildDiscovery();
        return lastPeekedDiscovery;
      },
      resolve: async () => {
        const snapshot = buildDiscovery();
        lastPeekedDiscovery = snapshot;
        const selected = snapshot.candidates.find((c) => c.selected);
        if (!selected) {
          throw new Error("No Codex executable was found on this machine.");
        }
        return {
          command: selected.command,
          source: selected.source,
          ...(selected.version ? { version: selected.version } : {}),
        };
      },
      invalidate: () => {
        lastPeekedDiscovery = undefined;
      },
      peek: () => lastPeekedDiscovery,
    },
    ensureOpenAiCodexRuntime: async ({ checkMode }) => {
      if (checkMode === "force") {
        openAiInstalled = openAiLatest;
      }
      return openAiInstalled === "none" ? undefined : toOpenAiRuntime(openAiInstalled);
    },
  });

  // Model a real ReconnectableAppServerClient: once initialized, it keeps
  // running the launched binary until `close()` resets it on runtime switch.
  let pinnedRuntime: { command: string; version?: string } | undefined;
  const resolveActiveRuntime = (): { command: string; version?: string } => {
    if (!pinnedRuntime) {
      const selected = service.readSelectedCodexSelection();
      if (!selected.command) {
        throw new Error("No Codex executable was found on this machine.");
      }
      pinnedRuntime = {
        command: selected.command,
        ...(selected.version ? { version: selected.version } : {}),
      };
    }
    return pinnedRuntime;
  };

  const codexClient = new MockBackendClient({
    initializeResult: {
      methods: ["model/list", "thread/list", "account/read"],
      serverInfo: { version: "0.165.0" },
    },
    models: [],
  });
  Object.assign(codexClient, {
    getInitializeResult: async () => {
      const rt = resolveActiveRuntime();
      const key = runtimeKeyFor(rt.command, rt.version);
      if (!health[key]) {
        // Real client tears down a failed spawn so retries re-resolve.
        pinnedRuntime = undefined;
        throw new Error(`codex app-server exited for ${key}`);
      }
      return {
        methods: ["model/list", "thread/list", "account/read"],
        serverInfo: { version: rt.version ?? "0.165.0" },
      };
    },
    listModels: async () => {
      const rt = resolveActiveRuntime();
      const key = runtimeKeyFor(rt.command, rt.version);
      if (!health[key]) {
        pinnedRuntime = undefined;
        throw new Error(`codex app-server exited for ${key}`);
      }
      return [{
        id: modelIdFor(key),
        label: `Model ${key}`,
        supportsReasoning: true,
      }];
    },
    close: async () => {
      pinnedRuntime = undefined;
    },
  });

  const registry = createDesktopBackendRegistry({
    codexClient,
    configStore,
    overlayStore: createOverlayStoreMock(),
    resolveCodexDiscoveryPending: () => false,
    resolveCodexRuntimeCommand: async () => {
      const selected = service.readSelectedCodexSelection();
      if (!selected.command) {
        throw new Error("No Codex executable was found on this machine.");
      }
      return {
        command: selected.command,
        source: "path",
        ...(selected.version ? { version: selected.version } : {}),
      };
    },
  });
  activeRegistry = registry;
  registerSettingsIpcHandlers(service);

  const refreshHandler = handlers.get(SETTINGS_REFRESH_CODEX_DISCOVERY_CHANNEL);
  expect(refreshHandler).toBeDefined();

  // Oracle state:
  // Track the currently selected (command, version) and whether THAT exact
  // selection has ever succeeded a probe or only failed.
  let selectedKey: string | undefined;
  let selectedRuntime: { command: string; version?: string } | undefined;
  let healthState: "unprobed" | "healthy" | "failed-never-healthy" = "unprobed";
  let lastHealthyModelId: string | undefined;
  const permit = issueProviderDiscoveryPermit("settings-user-action");

  const assertCachedInvariants = async (stepLabel: string): Promise<void> => {
    const cached = await registry.listBackends({ includeUnavailable: true });
    const codex = cached.backends.find((b) => b.kind === "codex");
    expect(codex, `${stepLabel}: codex summary missing`).toBeDefined();

    // Invariant 1: If the current selection was probed and has never succeeded,
    // a cached read must NEVER claim it is available ("Ready").
    if (healthState === "failed-never-healthy") {
      expect(
        { stepLabel, selectedKey, available: codex?.available, reason: codex?.unavailableReason },
      ).toEqual(
        expect.objectContaining({
          stepLabel,
          available: false,
        }),
      );
    }

    // Invariant 2: If discovery settled with no valid selection and no prior
    // healthy runtime is cached, cached summary must not report available: true.
    if (selectedRuntime === undefined && healthState !== "healthy") {
      expect(
        { stepLabel, available: codex?.available, reason: codex?.unavailableReason },
      ).toEqual(
        expect.objectContaining({
          stepLabel,
          available: false,
        }),
      );
    }

    // Invariant 3: If the current selection is healthy, cached models must
    // reflect this selection's model (not a stale previous binary's models).
    if (healthState === "healthy" && lastHealthyModelId) {
      const modelIds = codex?.launchpadOptions?.models?.map((m) => m.id) ?? [];
      expect({ stepLabel, available: codex?.available, modelIds }).toEqual(
        expect.objectContaining({
          stepLabel,
          available: true,
          modelIds: expect.arrayContaining([lastHealthyModelId]),
        }),
      );
    }
  };

  try {
    for (const [index, cmd] of scenario.commands.entries()) {
      const label = `step ${index} (${cmd.kind})`;
      if (cmd.kind === "setPath") {
        pathBinary = cmd.binary;
      } else if (cmd.kind === "setDiscoveryError") {
        discoveryError = cmd.on;
      } else if (cmd.kind === "setHealth") {
        health[cmd.target] = cmd.healthy;
      } else if (cmd.kind === "setOpenAiLatest") {
        openAiLatest = cmd.release;
      } else if (cmd.kind === "refresh") {
        const result = (await refreshHandler!(
          {},
          {
            discoveryIntent: "settings-user-action",
            ...(cmd.installOpenAiCodex ? { installOpenAiCodex: true } : {}),
          },
        )) as { snapshot: { models: { codex: { discovery: DesktopCodexDiscoverySnapshot } } } };
        const disc = result.snapshot.models.codex.discovery;
        const selected = disc.candidates.find(
          (c) =>
            (disc.selectedCommand ? c.command === disc.selectedCommand : c.selected)
            && c.executable
            && !c.failureReason
            && !c.versionFailureReason,
        );
        const nextRuntime = selected
          ? { command: selected.command, version: selected.version }
          : undefined;
        // A discovery scan error intentionally preserves lastKnownGood in
        // DesktopConfigStore rather than clearing the selected runtime.
        if (!(disc.error && nextRuntime === undefined)) {
          const nextKey = nextRuntime
            ? `${nextRuntime.command}@${nextRuntime.version ?? ""}`
            : undefined;
          if (nextKey !== selectedKey) {
            selectedKey = nextKey;
            selectedRuntime = nextRuntime;
            healthState = "unprobed";
            lastHealthyModelId = undefined;
          }
        }
        await assertCachedInvariants(label);
      } else if (cmd.kind === "probe") {
        if (selectedRuntime === undefined) {
          // Probing with no selected binary must fail or report unavailable.
          try {
            const probed = await registry.listBackends(
              { includeUnavailable: true, refreshModels: "codex" },
              permit,
            );
            const codex = probed.backends.find((b) => b.kind === "codex");
            expect({ label, available: codex?.available }).toEqual({
              label,
              available: false,
            });
          } catch {
            // Rejection on missing binary is acceptable if prior healthy existed.
          }
        } else {
          const rKey = runtimeKeyFor(selectedRuntime.command, selectedRuntime.version);
          if (health[rKey]) {
            const probed = await registry.listBackends(
              { includeUnavailable: true, refreshModels: "codex" },
              permit,
            );
            const codex = probed.backends.find((b) => b.kind === "codex");
            const expectedModel = modelIdFor(rKey);
            const modelIds = codex?.launchpadOptions?.models?.map((m) => m.id) ?? [];
            expect({
              label,
              available: codex?.available,
              serverVersion: codex?.serverVersion,
              modelIds,
            }).toEqual(
              expect.objectContaining({
                label,
                available: true,
                serverVersion: selectedRuntime.version,
                modelIds: expect.arrayContaining([expectedModel]),
              }),
            );
            healthState = "healthy";
            lastHealthyModelId = expectedModel;
          } else {
            // Current binary's app-server is unhealthy.
            let threw = false;
            try {
              const probed = await registry.listBackends(
                { includeUnavailable: true, refreshModels: "codex" },
                permit,
              );
              const codex = probed.backends.find((b) => b.kind === "codex");
              expect({ label, available: codex?.available }).toEqual({
                label,
                available: false,
              });
            } catch {
              threw = true;
            }
            if (healthState !== "healthy") {
              healthState = "failed-never-healthy";
            } else {
              // If already healthy, transient failure should reject and retain healthy.
              expect(threw).toBe(true);
            }
          }
        }
        await assertCachedInvariants(label);
      } else if (cmd.kind === "readCached") {
        await assertCachedInvariants(label);
      }
    }
  } finally {
    disposeSettingsIpcHandlers();
    activeRegistry = undefined;
    await registry.close();
    configStore.dispose();
  }
}

// Shrunk counterexample #1 (run 2): readActiveCodexDiscovery returned raw
// coordinator peek() without applyOpenAiCodexFallback, so fresh one-click
// installs returned an empty discovery snapshot while configStore held the
// installed binary.
const freshOpenAiInstallSnapshot: Scenario = {
  initialPath: "none",
  initialOpenAi: "none",
  initialHealth: {
    "path-old": false,
    "path-current": false,
    "openai-v1": false,
    "openai-v2": false,
  },
  commands: [{ kind: "refresh", installOpenAiCodex: true }],
};

// Shrunk counterexample #2 (run 5): discoverCodexBackend treated synthetic
// pre-probe `lastKnownGood` availability as a verified healthy summary and
// threw without caching `available: false` when the first probe failed.
const firstProbeFailureAfterInstall: Scenario = {
  initialPath: "none",
  initialOpenAi: "none",
  initialHealth: {
    "path-old": false,
    "path-current": false,
    "openai-v1": false,
    "openai-v2": false,
  },
  commands: [
    { kind: "refresh", installOpenAiCodex: true },
    { kind: "probe" },
  ],
};

// Shrunk counterexample #3 (run 25): settings.ts invalidated BackendRegistry
// whenever `installOpenAiCodex: true` returned a command, even when command
// and version were unchanged, erasing cached `available: false` into "Ready".
const unchangedReinstallAfterFailure: Scenario = {
  initialPath: "none",
  initialOpenAi: "none",
  initialHealth: {
    "path-old": false,
    "path-current": false,
    "openai-v1": false,
    "openai-v2": false,
  },
  commands: [
    { kind: "refresh", installOpenAiCodex: true },
    { kind: "probe" },
    { kind: "refresh", installOpenAiCodex: true },
    { kind: "readCached" },
  ],
};

// Shrunk counterexample #4 (run 1960): a discovery scan error keeps
// lastKnownGood in DesktopConfigStore, but settings.ts saw `after = {}` and
// invalidated BackendRegistry, turning cached `available: false` into "Ready".
const discoveryErrorAfterFailure: Scenario = {
  initialPath: "current",
  initialOpenAi: "none",
  initialHealth: {
    "path-old": false,
    "path-current": false,
    "openai-v1": false,
    "openai-v2": false,
  },
  commands: [
    { kind: "refresh", installOpenAiCodex: false },
    { kind: "probe" },
    { kind: "setDiscoveryError", on: true },
    { kind: "refresh", installOpenAiCodex: false },
    { kind: "readCached" },
  ],
};

// Runtime switch path: replacing an outdated PATH Codex with a fresh OpenAI
// Codex install invalidates the old runtime and serves the new binary's models.
const upgradeFromOldPathCodex: Scenario = {
  initialPath: "old",
  initialOpenAi: "none",
  initialHealth: {
    "path-old": true,
    "path-current": true,
    "openai-v1": true,
    "openai-v2": true,
  },
  commands: [
    { kind: "refresh", installOpenAiCodex: false },
    { kind: "probe" },
    { kind: "refresh", installOpenAiCodex: true },
    { kind: "probe" },
    { kind: "readCached" },
  ],
};

describe("Codex discovery, install, and runtime invalidation model", () => {
  it("exposes a newly installed OpenAI Codex in the refresh snapshot", () =>
    replay(freshOpenAiInstallSnapshot));

  it("caches app-server unavailability when the first probe of a newly installed Codex fails", () =>
    replay(firstProbeFailureAfterInstall));

  it("preserves cached unavailability when installOpenAiCodex leaves the selected binary unchanged", () =>
    replay(unchangedReinstallAfterFailure));

  it("preserves cached unavailability when a discovery scan error keeps lastKnownGood", () =>
    replay(discoveryErrorAfterFailure));

  it("switches models and version cleanly when installing OpenAI Codex replaces an outdated PATH binary", () =>
    replay(upgradeFromOldPathCodex));

  it("preserves unavailability on unchanged runtimes and switches cleanly on selection changes", async () => {
    await fc.assert(fc.asyncProperty(scenarioArb, replay), {
      numRuns: RUNS,
    });
  });
});
