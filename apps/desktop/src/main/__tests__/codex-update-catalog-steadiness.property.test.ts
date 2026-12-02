import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  BackendAccountSummary,
  BackendModelOption,
  BackendRateLimitSummary,
  BackendSummary,
  ListBackendsResponse,
} from "@pwragent/shared/contracts/backend";
import type { FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import type { AppServerNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { findModelOption } from "@pwragent/shared/model-menu";
import { managedCodexRoot } from "../codex-build-channel";
import {
  createCodexAppServerGenerationPool,
  type CodexAppServerGenerationPromotion,
} from "../codex-app-server/app-server-generation-pool";
import type { CodexAppServerClient } from "../codex-app-server/desktop-client";
import type { CodexExecutableIdentity } from "../codex-app-server/executable-identity";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import {
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
  FEDERATION_BACKEND_METHODS,
  registerFederationBackendHandlers,
  type FederationBackendOperations,
} from "../federation/federation-backend-bridge";
import { FederationRouter } from "../federation/federation-router";
import type { ManagedCodexSelectionChange } from "../settings/desktop-settings-service";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import { createOverlayStoreMock } from "./helpers/backend-registry-fixture";

/**
 * Model-based test for Codex backend summary and model catalog steadiness
 * across stock updates, external upgrades, managed runtime switches, config
 * invalidations, periodic quota polls, transient failures, and Federation reads.
 *
 * Promises under test:
 * 1. Steadiness: once Codex has discovered live models, any model offered by
 *    every installed Codex version (`gpt-6.2-sol` and a synthetic future model
 *    `gpt-6.4-future` that is never in `OPENAI_FALLBACK_MODELS`) must stay
 *    present in local and federated `listBackends()` and pass thread model
 *    admission across updates, switches, invalidations, quota polls, and
 *    transient `model/list` or rollover failures.
 * 2. Convergence & notification: when a new Codex app server generation
 *    promotes and answers `model/list`, settled local and federated summaries
 *    must reflect that generation's `serverVersion`, `methods`, and exact live
 *    model catalog (adding new models and dropping retired ones), and emit
 *    `backend/providerStatus/updated` when the summary changes.
 * 3. No quota-poll poisoning: `listBackends({ refreshRateLimits: true })`
 *    landing after runtime invalidation or a lazy restart must not freeze
 *    stale models or empty `methods` into `codexBackendSummary`.
 * 4. Monotonicity across overlapping updates: a slow `model/list` from an
 *    older generation must never overwrite a newer generation's catalog.
 */

const CODEX_COMMAND = "/opt/homebrew/bin/codex";
const managedCodexCommand = (version: CodexVersion): string =>
  path.join(managedCodexRoot(), "versions", `v${version}`, "codex");
// 0.172.1 deliberately shares identical methods and models with 0.172.0 to
// exercise version-only promotions and broadcasts.
const VERSIONS = ["0.172.0", "0.172.1", "0.173.0", "0.174.0"] as const;
type CodexVersion = (typeof VERSIONS)[number];

const STEADY_MODELS = ["gpt-6.2-sol", "gpt-6.4-future"] as const;

const MODEL_SPECS: Record<string, BackendModelOption> = {
  "gpt-6.2-sol": {
    id: "gpt-6.2-sol",
    label: "GPT-6.2-Sol",
    supportsReasoning: true,
    supportsFast: true,
    supportsSteering: true,
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "high",
  },
  "gpt-6.4-future": {
    id: "gpt-6.4-future",
    label: "GPT-6.4-Future",
    supportsReasoning: true,
    supportsFast: true,
    supportsSteering: true,
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "high",
  },
  "gpt-6.1-sol": {
    id: "gpt-6.1-sol",
    label: "GPT-6.1-Sol",
    supportsReasoning: true,
    supportsFast: true,
    supportsSteering: true,
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "medium",
  },
  "gpt-6.3-sol": {
    id: "gpt-6.3-sol",
    label: "GPT-6.3-Sol",
    supportsReasoning: true,
    supportsFast: true,
    supportsSteering: true,
    reasoningEfforts: ["low", "medium", "high", "xhigh"],
    defaultReasoningEffort: "high",
  },
};

const MODELS_BY_VERSION: Record<CodexVersion, readonly string[]> = {
  "0.172.0": ["gpt-6.2-sol", "gpt-6.4-future", "gpt-6.1-sol"],
  "0.172.1": ["gpt-6.2-sol", "gpt-6.4-future", "gpt-6.1-sol"],
  "0.173.0": ["gpt-6.2-sol", "gpt-6.4-future", "gpt-6.1-sol", "gpt-6.3-sol"],
  "0.174.0": ["gpt-6.2-sol", "gpt-6.4-future", "gpt-6.3-sol"],
};

const METHODS_BY_VERSION: Record<CodexVersion, readonly string[]> = {
  "0.172.0": ["thread/list", "thread/read", "thread/start", "turn/start"],
  "0.172.1": ["thread/list", "thread/read", "thread/start", "turn/start"],
  "0.173.0": ["thread/list", "thread/read", "thread/start", "turn/start", "turn/interrupt"],
  "0.174.0": ["thread/list", "thread/read", "thread/start", "turn/start", "turn/interrupt", "review/start"],
};

type Command =
  | { kind: "stockUpdate"; version: CodexVersion; waitForRollover: boolean }
  | { kind: "externalUpgrade"; version: CodexVersion }
  | { kind: "managedSwitch"; version: CodexVersion }
  | { kind: "settingsInvalidate" }
  | { kind: "refreshRateLimits" }
  | { kind: "explicitRefresh" }
  | { kind: "readAndAdmit" }
  | { kind: "setRolloverFails"; fails: boolean }
  | { kind: "setModelListFails"; fails: boolean }
  | { kind: "setLaggingModelList"; lags: boolean }
  | { kind: "releasePendingModelLists"; newestFirst: boolean }
  | { kind: "stopProcess" };

const command: fc.Arbitrary<Command> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("stockUpdate" as const),
      version: fc.constantFrom<CodexVersion>(...VERSIONS),
      waitForRollover: fc.boolean(),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("externalUpgrade" as const),
      version: fc.constantFrom<CodexVersion>(...VERSIONS),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("managedSwitch" as const),
      version: fc.constantFrom<CodexVersion>(...VERSIONS),
    }),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "settingsInvalidate" as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: "refreshRateLimits" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "explicitRefresh" as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: "readAndAdmit" as const }) },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("setRolloverFails" as const),
      fails: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("setModelListFails" as const),
      fails: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("setLaggingModelList" as const),
      lags: fc.boolean(),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant("releasePendingModelLists" as const),
      newestFirst: fc.boolean(),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ kind: "stopProcess" as const }) },
);

type Scenario = {
  commands: Command[];
};

const scenario: fc.Arbitrary<Scenario> = fc.record({
  commands: fc.array(command, { minLength: 1, maxLength: 20, size: "max" }),
});

function federationListBackends(registry: object): () => Promise<BackendSummary[]> {
  const replies: FederationProtocolEnvelope[] = [];
  const router = new FederationRouter({
    localInstanceId: "owner",
    methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
  });
  router.registerConnection({
    peerId: "viewer",
    capabilities: ["thread_detail"],
    sendEnvelope: (envelope) => {
      replies.push(envelope);
    },
  });
  registerFederationBackendHandlers({
    router,
    backend: registry as unknown as FederationBackendOperations,
  });
  let requestCount = 0;
  return async () => {
    const id = `list-${++requestCount}`;
    await router.routeEnvelope({
      sourcePeerId: "viewer",
      envelope: {
        id,
        method: FEDERATION_BACKEND_METHODS.listBackends,
        params: { includeUnavailable: true },
        kind: "request",
        protocolVersion: 1,
        sourceInstanceId: "viewer",
        targetInstanceId: "owner",
        createdAt: 100,
      },
    });
    const response = replies.find(
      (envelope) => "requestId" in envelope && envelope.requestId === id,
    ) as { result?: ListBackendsResponse } | undefined;
    return response?.result?.backends ?? [];
  };
}

async function flushMicrotasks(rounds = 14): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function replay(
  input: Scenario,
  options: { skipFinalQuotaPoll?: boolean; keepFailuresAtEnd?: boolean } = {},
): Promise<BackendSummary> {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pwragent-codex-update-catalog-"));
  const configPath = path.join(tempRoot, "config.toml");
  await writeFile(configPath, "");
  const configStore = new DesktopConfigStore({ configPath });

  let installedVersion: CodexVersion = "0.172.0";
  let installedCommand = CODEX_COMMAND;
  let inode = 1;
  let rolloverFails = false;
  let modelListFails = false;
  let laggingModelList = false;
  let clock = 1_000_000;
  const pendingModelLists: Array<() => void> = [];

  const drainPendingModelLists = async (newestFirst = false): Promise<void> => {
    const batch = pendingModelLists.splice(0);
    if (newestFirst) batch.reverse();
    for (const release of batch) {
      release();
      await flushMicrotasks(2);
    }
  };

  const currentExecutable = (): CodexExecutableIdentity => ({
    command: installedCommand,
    realPath: installedCommand === CODEX_COMMAND
      ? `/opt/homebrew/Caskroom/codex/${installedVersion}/bin/codex`
      : installedCommand,
    ino: inode,
    version: installedVersion,
  });

  configStore.recordProviderDiscovery("codex", {
    candidates: [
      {
        command: CODEX_COMMAND,
        version: installedVersion,
        source: "application",
      },
    ],
    selectedCommand: CODEX_COMMAND,
    selectedVersion: installedVersion,
  });

  const onPromotedRef: { current?: (event: CodexAppServerGenerationPromotion) => void } = {};
  let managedListener: ((change: ManagedCodexSelectionChange) => void) | undefined;
  let generationsCreated = 0;
  let currentGenerationState: { version: CodexVersion; running: boolean } = {
    version: installedVersion,
    running: false,
  };
  const closeCurrentHandlers: Array<() => Promise<void>> = [];

  const createGenerationClient = (): CodexAppServerClient => {
    const genIndex = ++generationsCreated;
    let launchedFrom = currentExecutable();
    let initialized = false;
    let closed = false;
    let retired = false;
    const notifications = new Set<(event: AppServerNotification) => void>();

    const launch = (): void => {
      if (!initialized) {
        launchedFrom = currentExecutable();
      }
      initialized = true;
      closed = false;
      currentGenerationState = {
        version: launchedFrom.version as CodexVersion,
        running: true,
      };
    };

    const ensureLaunched = (): void => {
      if (!initialized && genIndex > 1 && rolloverFails) {
        throw new Error("codex executable temporarily unavailable during update");
      }
      launch();
    };

    const raw = {
      getInitializeResult: async () => {
        if (retired) throw new Error("codex app server generation retired");
        ensureLaunched();
        const version = launchedFrom.version as CodexVersion;
        return {
          serverInfo: { name: "Codex App Server", version },
          userAgent: `codex_cli_rs/${version} (fixture)`,
          methods: [...METHODS_BY_VERSION[version]],
        };
      },
      listModels: async (): Promise<BackendModelOption[]> => {
        if (retired) throw new Error("codex app server generation retired");
        if (!initialized && genIndex > 1 && rolloverFails) {
          throw new Error("codex executable temporarily unavailable during update");
        }
        if (laggingModelList) {
          await new Promise<void>((resolve) => {
            pendingModelLists.push(resolve);
          });
        }
        if (modelListFails) {
          throw new Error("transient model/list failure");
        }
        ensureLaunched();
        const version = launchedFrom.version as CodexVersion;
        return MODELS_BY_VERSION[version].map((id) => ({ ...MODEL_SPECS[id]! }));
      },
      readAccount: async (): Promise<BackendAccountSummary> => {
        ensureLaunched();
        return { type: "chatgpt", email: "operator@example.com", planType: "pro" };
      },
      readRateLimits: async (): Promise<BackendRateLimitSummary[]> => {
        ensureLaunched();
        return [
          {
            name: "5h limit",
            limitId: "codex",
            limitName: "Codex",
            windowKey: "primary",
            usedPercent: 10,
            remaining: 90,
            windowMinutes: 300,
          },
        ];
      },
      listThreads: async () => {
        ensureLaunched();
        return [];
      },
      readAppServerExecutable: () => (initialized && !closed ? launchedFrom : undefined),
      hasAppServerProcess: () => initialized && !closed,
      threadDependsOnAppServer: () => false,
      releaseThread: async () => false,
      retireAppServerWhenIdle: async () => {
        retired = true;
        closed = true;
        return { kind: "retired" as const };
      },
      close: async () => {
        closed = true;
        initialized = false;
      },
      resetAppServerRestarts: () => undefined,
      modelProviderForThread: () => undefined,
      onNotification: (listener: (event: AppServerNotification) => void) => {
        notifications.add(listener);
        return () => notifications.delete(listener);
      },
      onRequest: () => () => undefined,
      onAppServerUnexpectedExit: () => () => undefined,
    };
    closeCurrentHandlers.push(raw.close);
    return raw as unknown as CodexAppServerClient;
  };

  const promotedGeneration: { version: CodexVersion; running: boolean } = {
    version: installedVersion,
    running: false,
  };

  const pool = createCodexAppServerGenerationPool(createGenerationClient, {
    isThreadBusy: () => false,
    isThreadPinned: () => false,
    readExecutable: async () => currentExecutable(),
    onGenerationPromoted: (event) => {
      if (event.current?.version) {
        promotedGeneration.version = event.current.version as CodexVersion;
        promotedGeneration.running = true;
      }
      onPromotedRef.current?.(event);
    },
    checkIntervalMs: 0,
    minCheckIntervalMs: 0,
    retireSettleMs: 1,
    retireRetryMs: 10,
    failureBackoffMs: { initial: 1, max: 1 },
    now: () => {
      clock += 10;
      return clock;
    },
  });

  const registry = createDesktopBackendRegistry({
    codexClient: pool as never,
    configStore,
    overlayStore: createOverlayStoreMock(),
    discoverLocalAcpAgents: async () => [],
    isBootstrapMode: () => false,
    isCodexBootstrapDeferred: () => false,
    resolveCodexDiscoveryPending: () => false,
    watchManagedCodexRuntime: (listener) => {
      managedListener = listener;
      return () => {
        managedListener = undefined;
      };
    },
    resolveCodexRuntimeCommand: async () => ({
      command: installedCommand,
      version: installedVersion,
    }),
  });

  onPromotedRef.current = (event) => {
    registry.constructionPorts().handleCodexAppServerGenerationPromoted(event);
  };

  let providerStatusUpdateCount = 0;
  const unsubscribeEvents = registry.onEvent((event) => {
    if (event.backend === "codex" && event.notification.method === "backend/providerStatus/updated") {
      providerStatusUpdateCount += 1;
    }
  });

  const federationBackends = federationListBackends(registry);

  let failedColdExplicitRefresh = false;

  const checkSteadiness = async (label: string, checkAdmission = true): Promise<BackendSummary> => {
    const localResponse = await registry.listBackends({ includeUnavailable: true });
    const federated = await federationBackends();
    const localCodex = localResponse.backends.find((b) => b.kind === "codex");
    const federatedCodex = federated.find((b) => b.kind === "codex");

    for (const [surface, summary] of [
      ["local", localCodex],
      ["federation", federatedCodex],
    ] as const) {
      const models = summary?.launchpadOptions?.models ?? [];
      for (const steadyModel of STEADY_MODELS) {
        expect({
          label,
          surface,
          steadyModel,
          // An explicit Settings refresh whose very first handshake on a
          // stopped, newly invalidated binary rejects intentionally caches
          // `available: false` until a subsequent handshake succeeds.
          ...(failedColdExplicitRefresh ? {} : { available: summary?.available }),
          present: Boolean(findModelOption(models, steadyModel)),
          modelIds: models.map((m) => m.id),
        }).toEqual({
          label,
          surface,
          steadyModel,
          ...(failedColdExplicitRefresh ? {} : { available: true }),
          present: true,
          modelIds: expect.arrayContaining([steadyModel]),
        });
      }
    }

    if (checkAdmission && !laggingModelList) {
      for (const steadyModel of STEADY_MODELS) {
        await expect(
          registryModules(registry).threadModelSettings.assertRequestedThreadModelAvailable({
            backend: "codex",
            threadId: "thread-steady",
            model: steadyModel,
          }),
        ).resolves.toBeUndefined();
      }
    }

    return localCodex!;
  };

  try {
    await registry.refreshProvidersAtStartup(issueProviderDiscoveryPermit("startup"));
    promotedGeneration.running = pool.hasAppServerProcess?.() === true;
    await checkSteadiness("after-startup");

    for (const [stepIndex, cmd] of input.commands.entries()) {
      const label = `step-${stepIndex}:${cmd.kind}`;
      if (cmd.kind === "setRolloverFails") {
        rolloverFails = cmd.fails;
      } else if (cmd.kind === "setModelListFails") {
        modelListFails = cmd.fails;
      } else if (cmd.kind === "setLaggingModelList") {
        laggingModelList = cmd.lags;
        if (!cmd.lags) {
          await drainPendingModelLists(false);
          await flushMicrotasks();
        }
      } else if (cmd.kind === "releasePendingModelLists") {
        await drainPendingModelLists(cmd.newestFirst);
        await flushMicrotasks();
        await checkSteadiness(label, false);
      } else if (cmd.kind === "stopProcess") {
        const latestClose = closeCurrentHandlers.at(-1);
        if (latestClose) await latestClose();
        promotedGeneration.running = false;
        currentGenerationState.running = false;
      } else if (cmd.kind === "stockUpdate") {
        const changed = cmd.version !== installedVersion || installedCommand !== CODEX_COMMAND;
        installedVersion = cmd.version;
        installedCommand = CODEX_COMMAND;
        if (changed) inode += 1;
        configStore.recordCodexVersion(CODEX_COMMAND, cmd.version, changed);
        failedColdExplicitRefresh = false;
        await registry.invalidateProviderRuntimeSelections({ acp: false, codex: true });
        await checkSteadiness(`${label}:immediate`, false);
        if (cmd.waitForRollover) {
          await flushMicrotasks();
          await checkSteadiness(`${label}:settled`, !laggingModelList);
        }
      } else if (cmd.kind === "externalUpgrade") {
        const versionChanged = cmd.version !== installedVersion;
        installedVersion = cmd.version;
        if (versionChanged) inode += 1;
        await pool.checkAppServerInstallation();
        await flushMicrotasks();
        await checkSteadiness(label, !laggingModelList);
      } else if (cmd.kind === "managedSwitch") {
        const nextCommand = managedCodexCommand(cmd.version);
        const changed = cmd.version !== installedVersion || installedCommand !== nextCommand;
        installedVersion = cmd.version;
        installedCommand = nextCommand;
        if (changed) inode += 1;
        managedListener?.({
          enabled: true,
          reason: "update",
          runtime: {
            command: nextCommand,
            appServerCommand: nextCommand,
            codeModeHostCommand: nextCommand,
            metadata: {
              asset: "codex",
              checkedAt: clock,
              installedAt: clock,
              repository: "pwrdrvr/codex",
              schemaVersion: 1,
              sha256: "fixture",
              tag: `v${cmd.version}`,
              version: cmd.version,
            },
          },
        });
        await checkSteadiness(`${label}:immediate`, false);
        await flushMicrotasks();
        await checkSteadiness(`${label}:settled`, !laggingModelList);
      } else if (cmd.kind === "settingsInvalidate") {
        failedColdExplicitRefresh = false;
        await registry.invalidateProviderRuntimeSelections({ acp: false, codex: true });
        await checkSteadiness(`${label}:immediate`, false);
        await flushMicrotasks();
        await checkSteadiness(`${label}:settled`, !laggingModelList);
      } else if (cmd.kind === "refreshRateLimits") {
        if (!laggingModelList) {
          const nowSpy = vi.spyOn(Date, "now").mockReturnValue((clock += 10_000));
          try {
            await registry.listBackends({ includeUnavailable: true, refreshRateLimits: true });
          } finally {
            nowSpy.mockRestore();
          }
          await checkSteadiness(label);
        }
      } else if (cmd.kind === "explicitRefresh") {
        if (!laggingModelList) {
          let rejected = false;
          await registry
            .listBackends(
              { includeUnavailable: true, refreshModels: "codex" },
              issueProviderDiscoveryPermit("settings-user-action"),
            )
            .catch(() => {
              rejected = true;
            });
          if (rejected && !currentGenerationState.running) {
            failedColdExplicitRefresh = true;
          } else if (!rejected) {
            failedColdExplicitRefresh = false;
          }
          await checkSteadiness(label);
        }
      } else if (cmd.kind === "readAndAdmit") {
        await checkSteadiness(label, !laggingModelList);
      }
    }

    // Final convergence check: clear transient failures, drain lagging replies,
    // and let any deferred rollover + summary refresh settle.
    if (!options.keepFailuresAtEnd) {
      rolloverFails = false;
      modelListFails = false;
      laggingModelList = false;
      await drainPendingModelLists(false);
      await flushMicrotasks();
      await registryModules(registry).codexRuntimeSupervisor.maybeRestartCodexForManagedRuntimeChange();
      await flushMicrotasks();
      if (failedColdExplicitRefresh) {
        await registry.listBackends(
          { includeUnavailable: true, refreshModels: "codex" },
          issueProviderDiscoveryPermit("settings-user-action"),
        );
        failedColdExplicitRefresh = false;
      }
      if (!options.skipFinalQuotaPoll) {
        // Run one quota poll (which also wakes any lazy-restarted runtime).
        const nowSpy = vi.spyOn(Date, "now").mockReturnValue((clock += 10_000));
        try {
          await registry.listBackends({ includeUnavailable: true, refreshRateLimits: true });
        } finally {
          nowSpy.mockRestore();
        }
        await flushMicrotasks();
      }
    }
    const finalCodex = await checkSteadiness("final", !options.keepFailuresAtEnd);
    const finalFederated = (await federationBackends()).find((b) => b.kind === "codex");

    // Once the live server is running on installedVersion (either via promotion
    // or lazy launch), both local and federated summaries must agree on that
    // version's exact live methods and model catalog.
    if (!options.keepFailuresAtEnd && currentGenerationState.running && currentGenerationState.version === installedVersion) {
      const expected = {
        serverVersion: installedVersion,
        methods: [...METHODS_BY_VERSION[installedVersion]],
        modelIds: [...MODELS_BY_VERSION[installedVersion]],
      };
      expect({
        surface: "local",
        serverVersion: finalCodex.serverVersion,
        methods: finalCodex.methods,
        modelIds: (finalCodex.launchpadOptions?.models ?? []).map((m) => m.id),
      }).toEqual({ surface: "local", ...expected });
      expect({
        surface: "federation",
        serverVersion: finalFederated?.serverVersion,
        methods: finalFederated?.methods,
        modelIds: (finalFederated?.launchpadOptions?.models ?? []).map((m) => m.id),
      }).toEqual({ surface: "federation", ...expected });
      // If version or runtimeBuild moved off initial 0.172.0 stock via
      // promotion/recovery, windows must have received at least one
      // `backend/providerStatus/updated` broadcast.
      if (
        (installedVersion !== "0.172.0" || installedCommand !== CODEX_COMMAND)
        && promotedGeneration.running
        && promotedGeneration.version === installedVersion
      ) {
        expect(providerStatusUpdateCount).toBeGreaterThan(0);
      }
    }
    return finalCodex;
  } finally {
    await drainPendingModelLists(false);
    unsubscribeEvents();
    await registry.close();
    configStore.dispose();
    await rm(tempRoot, { recursive: true, force: true });
  }
}

describe("Codex update catalog steadiness", () => {
  it("keeps discovered models steady immediately and converges after a stock Codex update without waiting for a quota poll", async () => {
    await replay(
      {
        commands: [
          { kind: "stockUpdate", version: "0.173.0", waitForRollover: true },
          { kind: "readAndAdmit" },
        ],
      },
      { skipFinalQuotaPoll: true },
    );
  });

  it("keeps discovered models steady across Settings invalidation and quota polling", async () => {
    await replay({
      commands: [
        { kind: "settingsInvalidate" },
        { kind: "refreshRateLimits" },
        { kind: "readAndAdmit" },
      ],
    });
  });

  it("recovers live methods and new models when a stopped Codex updates lazily then wakes for quotas", async () => {
    await replay({
      commands: [
        { kind: "stopProcess" },
        { kind: "stockUpdate", version: "0.173.0", waitForRollover: true },
        { kind: "refreshRateLimits" },
      ],
    });
  });

  it("survives transient model/list failure during update and converges once healthy", async () => {
    await replay({
      commands: [
        { kind: "setModelListFails", fails: true },
        { kind: "stockUpdate", version: "0.174.0", waitForRollover: true },
        { kind: "readAndAdmit" },
        { kind: "setModelListFails", fails: false },
        { kind: "refreshRateLimits" },
      ],
    });
  });

  it("does not let a slow older generation model/list overwrite a newer update or retained models", async () => {
    const finalCodex = await replay(
      {
        commands: [
          { kind: "setLaggingModelList", lags: true },
          { kind: "externalUpgrade", version: "0.173.0" },
          { kind: "externalUpgrade", version: "0.174.0" },
          { kind: "releasePendingModelLists", newestFirst: true },
          { kind: "setLaggingModelList", lags: false },
          // Fail subsequent `model/list` and invalidate so the summary must
          // read `lastDiscoveredCodexOwnModels` directly — proving 0.173.0's
          // stale reply did not overwrite 0.174.0's retained catalog.
          { kind: "setModelListFails", fails: true },
          { kind: "settingsInvalidate" },
        ],
      },
      { skipFinalQuotaPoll: true, keepFailuresAtEnd: true },
    );
    expect((finalCodex.launchpadOptions?.models ?? []).map((model) => model.id)).toEqual([
      "gpt-6.2-sol",
      "gpt-6.4-future",
      "gpt-6.3-sol",
    ]);
  });

  it("broadcasts backend/providerStatus/updated on a version-only promotion with identical methods and models", async () => {
    await replay(
      {
        commands: [
          { kind: "externalUpgrade", version: "0.172.1" },
          { kind: "readAndAdmit" },
        ],
      },
      { skipFinalQuotaPoll: true },
    );
  });

  it("broadcasts backend/providerStatus/updated on a managed switch with identical version, methods, and models", async () => {
    await replay(
      {
        commands: [
          { kind: "managedSwitch", version: "0.172.0" },
          { kind: "readAndAdmit" },
        ],
      },
      { skipFinalQuotaPoll: true },
    );
  });

  it("preserves discovered models when explicit Settings refresh fails against an unstartable binary after invalidation", async () => {
    await replay({
      commands: [
        { kind: "stopProcess" },
        { kind: "settingsInvalidate" },
        { kind: "setRolloverFails", fails: true },
        { kind: "explicitRefresh" },
        { kind: "readAndAdmit" },
      ],
    });
  });

  it("updates retained OpenAI models when refreshCodexProviderCatalogs publishes a newer catalog", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pwragent-codex-provider-refresh-"));
    const configPath = path.join(tempRoot, "config.toml");
    await writeFile(configPath, "");
    const configStore = new DesktopConfigStore({ configPath });
    let liveModels: BackendModelOption[] = [
      { ...MODEL_SPECS["gpt-6.2-sol"]! },
      { ...MODEL_SPECS["gpt-6.4-future"]! },
    ];
    const client: Partial<CodexAppServerClient> = {
      getInitializeResult: async () => ({
        serverInfo: { name: "Codex App Server", version: "0.173.0" },
        userAgent: "codex_cli_rs/0.173.0 (fixture)",
        methods: [...METHODS_BY_VERSION["0.173.0"]],
      }),
      listModels: async () => liveModels.map((model) => ({ ...model })),
      readAccount: async () => ({ type: "chatgpt", email: "operator@example.com", planType: "pro" }),
      readRateLimits: async () => [],
      listThreads: async () => [],
      close: async () => undefined,
      resetAppServerRestarts: () => undefined,
      onNotification: () => () => undefined,
      onRequest: () => () => undefined,
      onAppServerUnexpectedExit: () => () => undefined,
    };
    const registry = createDesktopBackendRegistry({
      codexClient: client as CodexAppServerClient,
      configStore,
      overlayStore: createOverlayStoreMock(),
      discoverLocalAcpAgents: async () => [],
      isBootstrapMode: () => false,
      isCodexBootstrapDeferred: () => false,
      resolveCodexDiscoveryPending: () => false,
      resolveCodexRuntimeCommand: async () => ({
        command: CODEX_COMMAND,
        version: "0.173.0",
      }),
    });
    try {
      await registry.refreshProvidersAtStartup(issueProviderDiscoveryPermit("startup"));
      liveModels = [
        { ...MODEL_SPECS["gpt-6.2-sol"]! },
        { ...MODEL_SPECS["gpt-6.4-future"]! },
        { ...MODEL_SPECS["gpt-6.3-sol"]! },
      ];
      await registry.applyCodexModelProviderConfigChange();
      await registry.invalidateProviderRuntimeSelections({ acp: false, codex: true });
      const afterInvalidation = await registry.listBackends({ includeUnavailable: true });
      const codex = afterInvalidation.backends.find((backend) => backend.kind === "codex");
      expect((codex?.launchpadOptions?.models ?? []).map((model) => model.id)).toEqual([
        "gpt-6.2-sol",
        "gpt-6.4-future",
        "gpt-6.3-sol",
      ]);
    } finally {
      await registry.close();
      configStore.dispose();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  // Shrunk counterexample: a managed runtime switch while Codex was stopped
  // took the lazy-restart path without invalidating the old model catalog or
  // marking the summary undiscovered, leaving methods and models stuck on the
  // old version after the new binary launched.
  it("refreshes methods and models after a managed switch while Codex was stopped", async () => {
    await replay({
      commands: [
        { kind: "stopProcess" },
        { kind: "managedSwitch", version: "0.173.0" },
      ],
    });
  });

  // Shrunk counterexample: Codex was stopped (idle-recycled or closed),
  // upgraded externally on disk, and relaunched lazily without a generation
  // rollover. The summary must detect the new running version and refresh its
  // methods and model catalog.
  it("refreshes version, methods, and models when a stopped Codex upgrades externally and relaunches", async () => {
    await replay({
      commands: [
        { kind: "stopProcess" },
        { kind: "externalUpgrade", version: "0.173.0" },
        { kind: "readAndAdmit" },
      ],
    });
  });

  it("holds model availability and converges across update, rollover, quota, and failure sequences", async () => {
    await fc.assert(
      fc.asyncProperty(scenario, async (nextScenario) => {
        await replay(nextScenario);
      }),
      {
        numRuns: Number(process.env.MBT_RUNS ?? 5),
      },
    );
  });
});
