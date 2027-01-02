import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  ACP_PERMISSION_MODE_OPTION_ID,
  acpRuntimeModeSelector,
} from "@pwragent/shared/acp-permission-mode";
import type { AcpAgentInstance } from "@pwragent/shared/contracts/backend";
import type { AcpBackendId } from "@pwragent/shared/contracts/normalized-app-server";
import {
  compareGrokCliVersionToMinimum,
  extractRawGrokCliVersionToken,
  hasGrokPermissionModeConfigOption,
  hasUnsupportedGrokModeCatalog,
  isSupportedGrokCliVersion,
  MINIMUM_GROK_CLI_VERSION,
} from "../acp/acp-agent-capabilities";
import {
  hasSupportedCachedGrokCapabilities,
  shouldReprobeAcpCapabilities,
} from "../acp/acp-capability-freshness";
import type { AcpJsonRpcTransport } from "../acp/acp-client";
import {
  acpDiscoveryActionRequiredMessage,
  formatGrokMissingPermissionModeError,
  formatGrokUnsupportedVersionError,
} from "../acp/acp-discovery-error";
import {
  discoverAcpAgentInstances,
  discoverLocalAcpAgentRecords,
} from "../acp/acp-instance-discovery";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import { discoverAcpRuntimeCapabilities } from "../acp/acp-runtime-discovery";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import {
  AcpBackendAdapter,
  describeInstalledAcpBackend,
} from "../app-server/acp-backend-adapter";
import { issueProviderDiscoveryPermit } from "../settings/provider-discovery-permit";
import {
  installedAcpAgentSettingsEntry,
  keepConcurrentAcpDiscovery,
} from "../shell/ipc/settings";
import {
  createAcpAgentStoreMock,
  createAcpSessionStoreMock,
} from "./helpers/backend-registry-fixture";
import {
  createSimulatedClock,
  drainSchedulerUntil,
  dstRunCount,
} from "./helpers/dst-kit";

const FLOOR_TUPLE = [1, 0, 70] as const;

function oracleCompareToFloor(
  major: number,
  minor: number,
  patch: number,
  prerelease: string | undefined,
): -1 | 0 | 1 {
  const parts = [major, minor, patch] as const;
  for (let index = 0; index < FLOOR_TUPLE.length; index += 1) {
    const diff = parts[index]! - FLOOR_TUPLE[index]!;
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return prerelease ? -1 : 0;
}

function buildGrokAgent(version: string | undefined): AcpInstalledAgentRecord {
  const backendId = "acp:grok" as AcpBackendId;
  return {
    backendId,
    registryId: "grok",
    name: "Grok",
    ...(version !== undefined ? { version } : {}),
    distributionKind: "local",
    distributionSource: "grok agent stdio",
    installStatus: "installed",
    authStatus: "not-required",
    verificationStatus: "not-applicable",
    allowlistRuleId: "local-grok-cli",
    installedAt: 1_000,
    updatedAt: 1_000,
    launchDescriptor: {
      backendId,
      registryId: "grok",
      distributionKind: "local",
      command: "/fixture/grok",
      args: ["agent", "stdio"],
      env: {},
    },
  };
}

type GrokCatalogVariant =
  | "planning-only-modes"
  | "planning-config-option"
  | "wrong-category-permission-mode"
  | "single-value-permission-mode"
  | "duplicate-value-permission-mode"
  | "official-multi-slot-no-modes"
  | "valid-permission-mode-only"
  | "valid-permission-mode-with-planning-modes";

function sessionNewResponseForVariant(
  variant: GrokCatalogVariant,
): Record<string, unknown> {
  const planningModes = {
    currentModeId: "build",
    availableModes: [
      { id: "build", name: "Build" },
      { id: "plan", name: "Plan" },
    ],
  };
  const validPermissionOption = {
    id: "permission_mode",
    name: "Permissions",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "auto", name: "Auto" },
      { value: "yolo", name: "Full Access" },
    ],
  };
  switch (variant) {
    case "planning-only-modes":
      return { sessionId: "grok-session", modes: planningModes };
    case "planning-config-option":
      return {
        sessionId: "grok-session",
        modes: planningModes,
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "build",
            options: [
              { value: "build", name: "Build" },
              { value: "plan", name: "Plan" },
            ],
          },
        ],
      };
    case "wrong-category-permission-mode":
      return {
        sessionId: "grok-session",
        modes: planningModes,
        configOptions: [
          {
            ...validPermissionOption,
            category: "other",
          },
        ],
      };
    case "single-value-permission-mode":
      return {
        sessionId: "grok-session",
        modes: planningModes,
        configOptions: [
          {
            ...validPermissionOption,
            options: [{ value: "default", name: "Default" }],
          },
        ],
      };
    case "duplicate-value-permission-mode":
      return {
        sessionId: "grok-session",
        modes: planningModes,
        configOptions: [
          {
            ...validPermissionOption,
            options: [
              { value: "default", name: "Default" },
              { value: "default", name: "Default Copy" },
            ],
          },
        ],
      };
    case "official-multi-slot-no-modes":
      return {
        sessionId: "grok-session",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "grok-4.20",
            options: [{ value: "grok-4.20", name: "Grok 4.20" }],
          },
          {
            id: "reasoning_effort",
            name: "Reasoning Effort",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ],
      };
    case "valid-permission-mode-only":
      return {
        sessionId: "grok-session",
        configOptions: [validPermissionOption],
      };
    case "valid-permission-mode-with-planning-modes":
      return {
        sessionId: "grok-session",
        modes: planningModes,
        configOptions: [validPermissionOption],
      };
  }
}

describe("Grok CLI version floor and permission_mode discovery", () => {
  it("matches the semver oracle against MINIMUM_GROK_CLI_VERSION (1.0.70)", () => {
    expect(MINIMUM_GROK_CLI_VERSION).toBe("1.0.70");

    const versionTupleArb = fc.oneof(
      // Focus near the 1.0.70 boundary as well as arbitrary versions.
      fc.record({
        major: fc.constant(1),
        minor: fc.constant(0),
        patch: fc.integer({ min: 65, max: 75 }),
      }),
      fc.record({
        major: fc.integer({ min: 0, max: 3 }),
        minor: fc.integer({ min: 0, max: 5 }),
        patch: fc.integer({ min: 0, max: 120 }),
      }),
    );

    fc.assert(
      fc.property(
        versionTupleArb,
        fc.constantFrom("", "v", "V"),
        fc.option(fc.constantFrom("alpha.1", "rc.1", "pwragent.2"), { nil: undefined }),
        fc.option(fc.constantFrom("build.1", "abc123"), { nil: undefined }),
        fc.option(fc.constantFrom("(b06756fd)"), { nil: undefined }),
        ({ major, minor, patch }, prefix, prerelease, buildMeta, trailing) => {
          const raw =
            `${prefix}${major}.${minor}.${patch}`
            + (prerelease ? `-${prerelease}` : "")
            + (buildMeta ? `+${buildMeta}` : "")
            + (trailing ? ` ${trailing}` : "");
          const expected = oracleCompareToFloor(major, minor, patch, prerelease);
          expect(compareGrokCliVersionToMinimum(raw)).toBe(expected);
          expect(isSupportedGrokCliVersion(raw)).toBe(expected >= 0);

          const unsupportedMsg = formatGrokUnsupportedVersionError(raw);
          const missingPermMsg = formatGrokMissingPermissionModeError(raw);
          expect(acpDiscoveryActionRequiredMessage("grok", unsupportedMsg)).toBe(unsupportedMsg);
          expect(acpDiscoveryActionRequiredMessage("grok", missingPermMsg)).toBe(missingPermMsg);
        },
      ),
    );

    expect(compareGrokCliVersionToMinimum("1.0.71-0a")).toBe(1);
    expect(compareGrokCliVersionToMinimum("1.0.70+001")).toBe(0);
    expect(compareGrokCliVersionToMinimum("1.0.70+build.1 (b06756fd)")).toBe(0);

    for (const invalid of [
      undefined,
      "",
      "   ",
      "grok",
      "1.0",
      "1.0.70.1",
      "1.0.70foo",
      "01.0.70",
      "1.0.70+.",
      "1.0.70+a.",
      "1.0.70+",
      "1.0.71-01",
      "1.0.71-",
      "1.0.71-a..b",
      "1.0.70-.a",
      "1.0.70-a+b+c",
    ]) {
      expect(compareGrokCliVersionToMinimum(invalid)).toBeUndefined();
      expect(isSupportedGrokCliVersion(invalid)).toBe(false);
    }
  });

  it("partitions below-floor and supported Grok instances consistently across discovery views", async () => {
    const versionArb = fc.constantFrom(
      undefined,
      "0.9.9",
      "1.0.45-pwragent.2",
      "1.0.69",
      "1.0.70-alpha.1",
      "1.0.70",
      "1.0.70+build.1",
      "1.0.71-alpha.1",
      "1.0.92",
      "1.0.104",
      "2.0.0",
    );
    const sourceArb = fc.constantFrom<AcpAgentInstance["source"]>("override", "path", "fallback");

    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ version: versionArb, source: sourceArb }), {
          minLength: 1,
          maxLength: 5,
          size: "max",
        }),
        async (specs) => {
          const candidates: AcpAgentInstance[] = specs.map((spec, index) => ({
            command: `/fixture/bin/grok-${index}`,
            source: spec.source,
            ...(spec.version !== undefined ? { version: spec.version } : {}),
          }));
          const options = {
            enabledRegistryIds: ["grok"],
            now: () => 4242,
            discover: async () => [
              {
                strategyId: "grok",
                backendId: "acp:grok",
                name: "Grok",
                args: ["agent", "stdio"],
                env: {},
                instances: candidates,
                discoveredAt: 4242,
              },
            ],
          };

          const [instanceMap, [record]] = await Promise.all([
            discoverAcpAgentInstances(options),
            discoverLocalAcpAgentRecords(options),
          ]);
          const expectedSupported = candidates.filter((candidate) =>
            isSupportedGrokCliVersion(candidate.version),
          );
          const expectedIncompatible = candidates.filter(
            (candidate) => !isSupportedGrokCliVersion(candidate.version),
          );

          const entry = instanceMap.get("grok");
          expect(entry?.instances).toEqual(expectedSupported);
          expect(entry?.incompatibleInstances ?? []).toEqual(expectedIncompatible);

          expect(record).toBeDefined();
          expect(record?.instances).toEqual(expectedSupported);
          expect(record?.incompatibleInstances ?? []).toEqual(expectedIncompatible);

          if (expectedSupported.length > 0) {
            expect(record?.installStatus).toBe("installed");
            expect(record?.activeCommand).toBe(entry?.activeCommand);
            expect(record?.launchDescriptor?.command).toBe(entry?.activeCommand);
            const active = expectedSupported.find(
              (candidate) => candidate.command === record?.activeCommand,
            );
            expect(active).toBeDefined();
            expect(isSupportedGrokCliVersion(active?.version)).toBe(true);
          } else {
            expect(entry?.activeCommand).toBeUndefined();
            expect(record?.installStatus).toBe("unavailable");
            expect(record?.launchDescriptor).toBeUndefined();
            expect(record?.runtimeCapabilities).toBeUndefined();
            expect(record?.lastError).toContain(MINIMUM_GROK_CLI_VERSION);
            const summary = describeInstalledAcpBackend(record!);
            expect(summary.available).toBe(false);
            expect(summary.unavailableReason).toContain(MINIMUM_GROK_CLI_VERSION);
          }
        },
      ),
    );
  });

  it("enforces Grok's version floor and permission_mode config option during ACP runtime discovery", async () => {
    const versionArb = fc.constantFrom(
      undefined,
      "1.0.45",
      "1.0.69",
      "1.0.69 (b06756fd)",
      "1.0.70-alpha.1",
      "1.0.70",
      "1.0.70 (b06756fd)",
      "v1.0.70",
      "1.0.71-alpha.1",
      "1.0.92",
      "1.0.122",
    );
    const variantArb = fc.constantFrom<GrokCatalogVariant>(
      "planning-only-modes",
      "planning-config-option",
      "wrong-category-permission-mode",
      "single-value-permission-mode",
      "duplicate-value-permission-mode",
      "official-multi-slot-no-modes",
      "valid-permission-mode-only",
      "valid-permission-mode-with-planning-modes",
    );

    await fc.assert(
      fc.asyncProperty(
        versionArb,
        versionArb,
        variantArb,
        async (recordVersion, initializeVersion, variant) => {
          const methods: string[] = [];
          const close = vi.fn(async () => undefined);
          const transport: AcpJsonRpcTransport = {
            request: async (method) => {
              methods.push(method);
              if (method === "initialize") {
                return {
                  protocolVersion: 1,
                  ...(initializeVersion !== undefined
                    ? { agentInfo: { name: "grok", version: initializeVersion } }
                    : {}),
                };
              }
              if (method === "session/new") {
                return sessionNewResponseForVariant(variant);
              }
              return {};
            },
            close,
            onNotification: () => () => undefined,
          };

          const effectiveVersion = initializeVersion ?? recordVersion;
          const versionOk = isSupportedGrokCliVersion(effectiveVersion);
          const catalogOk =
            variant === "official-multi-slot-no-modes"
            || variant === "valid-permission-mode-only"
            || variant === "valid-permission-mode-with-planning-modes";

          const agent = buildGrokAgent(recordVersion);
          if (!versionOk) {
            const expectedMessage = formatGrokUnsupportedVersionError(effectiveVersion);
            await expect(
              discoverAcpRuntimeCapabilities(agent, {
                cwd: "/repo",
                now: () => 1_000,
                transportFactory: () => transport,
              }),
            ).rejects.toThrow(expectedMessage);
            // Below-floor binaries fail right after initialize without opening a session.
            expect(methods).toEqual(["initialize"]);
            expect(acpDiscoveryActionRequiredMessage("grok", expectedMessage)).toBe(
              expectedMessage,
            );
            expect(acpDiscoveryActionRequiredMessage("antigravity", expectedMessage)).toBeUndefined();
          } else if (!catalogOk) {
            const expectedMessage = formatGrokMissingPermissionModeError(effectiveVersion);
            await expect(
              discoverAcpRuntimeCapabilities(agent, {
                cwd: "/repo",
                now: () => 1_000,
                transportFactory: () => transport,
              }),
            ).rejects.toThrow(expectedMessage);
            expect(methods).toEqual(["initialize", "session/new"]);
            expect(acpDiscoveryActionRequiredMessage("grok", expectedMessage)).toBe(
              expectedMessage,
            );
            expect(acpDiscoveryActionRequiredMessage("kimi", expectedMessage)).toBeUndefined();
          } else {
            const result = await discoverAcpRuntimeCapabilities(agent, {
              cwd: "/repo",
              now: () => 1_000,
              transportFactory: () => transport,
            });
            expect(hasUnsupportedGrokModeCatalog(result.runtimeCapabilities)).toBe(false);
            if (variant === "official-multi-slot-no-modes") {
              expect(hasGrokPermissionModeConfigOption(result.runtimeCapabilities)).toBe(false);
              expect(acpRuntimeModeSelector(result.runtimeCapabilities)).toBeUndefined();
              const summary = describeInstalledAcpBackend({
                ...agent,
                version: effectiveVersion,
                runtimeCapabilities: result.runtimeCapabilities,
              });
              expect(summary.available).toBe(true);
              expect(summary.executionModes.map((mode) => mode.mode)).toEqual([
                "default",
                "auto",
                "full-access",
              ]);
            } else {
              expect(hasGrokPermissionModeConfigOption(result.runtimeCapabilities)).toBe(true);
              expect(acpRuntimeModeSelector(result.runtimeCapabilities)?.optionId).toBe(
                ACP_PERMISSION_MODE_OPTION_ID,
              );
            }
            expect(
              shouldReprobeAcpCapabilities(
                {
                  ...agent,
                  runtimeCapabilities: result.runtimeCapabilities,
                  lastDiscoveredAt: 1_000,
                },
                recordVersion,
                1_000,
              ),
            ).toBe(recordVersion !== undefined && !isSupportedGrokCliVersion(recordVersion));
          }

          expect(close).toHaveBeenCalledOnce();
        },
      ),
    );
  });

  it("refuses normal, multi-slot, and ephemeral launches for rejected or below-floor Grok records", async () => {
    for (const badRecord of [
      {
        ...buildGrokAgent("1.0.70"),
        lastDiscoveryError: formatGrokMissingPermissionModeError("1.0.70 (b06756fd)"),
      },
      {
        ...buildGrokAgent("1.0.69"),
      },
    ]) {
      const store = createAcpAgentStoreMock([badRecord]);
      const createAcpTransport = vi.fn();
      const adapter = new AcpBackendAdapter({
        acpAgentStore: store,
        acpRolloutStore: null,
        acpSessionStore: null,
        captureStores: [],
        checkGrokCliUpdate: null,
        discoverLocalAcpAgents: async () => [],
        createAcpTransport,
        emit: async () => undefined,
        handleServerRequest: async () => ({ decision: "accept" }),
      });
      try {
        await expect(adapter.resolveInstalledAgent("acp:grok")).rejects.toThrow(/1\.0\.70/u);
        await expect(adapter.getClient("acp:grok")).rejects.toThrow(/1\.0\.70/u);
        await expect(
          adapter.runEphemeralPrompt("acp:grok", {
            cwd: "/repo",
            prompt: "hello",
            timeoutMs: 1_000,
            maxOutputChars: 1_000,
          }),
        ).rejects.toThrow(/1\.0\.70/u);
        expect(createAcpTransport).not.toHaveBeenCalled();
      } finally {
        await adapter.close();
      }
    }
  });

  it("persists valid live Grok capability updates across all execution modes and blocks stale, rejected, or superseded runtimes", async () => {
    const validPermissionOption = {
      id: "permission_mode",
      name: "Permissions",
      category: "mode",
      type: "select",
      currentValue: "default",
      options: [
        { value: "default", name: "Default" },
        { value: "auto", name: "Auto" },
        { value: "yolo", name: "Full Access" },
      ],
    };

    // Positive coverage: each Grok execution mode adds process access flags
    // (--permission-mode default/auto or --always-approve) before creating the
    // client, yet valid live capability/model/permission updates must persist.
    for (const mode of ["default", "auto", "full-access"] as const) {
      const baseAgent = buildGrokAgent("1.0.70");
      const store = createAcpAgentStoreMock([baseAgent]);
      const adapter = new AcpBackendAdapter({
        acpAgentStore: store,
        acpRolloutStore: null,
        acpSessionStore: createAcpSessionStoreMock([]),
        captureStores: [],
        checkGrokCliUpdate: null,
        discoverLocalAcpAgents: async () => [],
        createAcpTransport: () =>
          new class extends FakeAcpAgentTransport {
            override async request(method: string) {
              if (method === "initialize") {
                return {
                  protocolVersion: 1,
                  agentInfo: { name: "grok", version: "1.0.70" },
                };
              }
              if (method === "session/new") {
                return {
                  sessionId: `grok-valid-${mode}`,
                  models: {
                    currentModelId: "grok-4.5",
                    availableModels: [
                      { modelId: "grok-4.5", name: "Grok 4.5" },
                    ],
                  },
                  configOptions: [validPermissionOption],
                };
              }
              return {};
            }
          }(),
        emit: async () => undefined,
        handleServerRequest: async () => ({ decision: "accept" }),
      });
      try {
        const client = await adapter.getClient("acp:grok", mode);
        await client.startSession({
          cwd: "/repo",
          executionMode: mode,
          mcpServers: "none",
        });
        const persisted = store.getInstalledAgent("acp:grok");
        expect(hasGrokPermissionModeConfigOption(persisted?.runtimeCapabilities)).toBe(true);
        expect(persisted?.runtimeCapabilities?.models?.currentModelId).toBe("grok-4.5");
        expect(
          persisted?.runtimeCapabilities?.models?.availableModels.map((model) => model.id),
        ).toEqual(["grok-4.5"]);
      } finally {
        await adapter.close();
      }
    }

    // Negative coverage: planning-only responses are rejected, and once the
    // installed record is rejected or superseded (by path or version), an old
    // client returning that exact same valid catalog cannot overwrite the store.
    const baseAgent = buildGrokAgent("1.0.70");
    const store = createAcpAgentStoreMock([baseAgent]);
    const rejection = formatGrokMissingPermissionModeError("1.0.70");
    let phase:
      | "planning-only"
      | "rejected-with-valid-catalog"
      | "superseded-path-with-valid-catalog"
      | "superseded-version-with-valid-catalog" = "planning-only";
    const adapter = new AcpBackendAdapter({
      acpAgentStore: store,
      acpRolloutStore: null,
      acpSessionStore: createAcpSessionStoreMock([]),
      captureStores: [],
      checkGrokCliUpdate: null,
      discoverLocalAcpAgents: async () => [],
      createAcpTransport: () =>
        new class extends FakeAcpAgentTransport {
          override async request(method: string) {
            if (method === "initialize") {
              return {
                protocolVersion: 1,
                agentInfo: { name: "grok", version: "1.0.70" },
              };
            }
            if (method === "session/new") {
              if (phase === "planning-only") {
                return {
                  sessionId: "grok-session-planning",
                  modes: {
                    currentModeId: "build",
                    availableModes: [
                      { id: "build", name: "Build" },
                      { id: "plan", name: "Plan" },
                    ],
                  },
                };
              }
              return {
                sessionId: `grok-session-${phase}`,
                models: {
                  currentModelId: "grok-stale-model",
                  availableModels: [
                    { modelId: "grok-stale-model", name: "Stale Model" },
                  ],
                },
                configOptions: [validPermissionOption],
              };
            }
            return {};
          }
        }(),
      emit: async () => undefined,
      handleServerRequest: async () => ({ decision: "accept" }),
    });
    try {
      const client = await adapter.getClient("acp:grok", "default");
      await client.startSession({
        cwd: "/repo",
        executionMode: "default",
        mcpServers: "none",
      });
      // `initialize` carried no planning-only modes; the subsequent `session/new`
      // planning-only modes (`build`/`plan`) must be blocked from persisting.
      expect(store.getInstalledAgent("acp:grok")?.runtimeCapabilities?.modes).toBeUndefined();
      expect(store.getInstalledAgent("acp:grok")?.runtimeCapabilities?.source).toBe("initialize");

      store.upsertInstalledAgent({
        ...baseAgent,
        runtimeCapabilities: undefined,
        lastDiscoveryError: rejection,
      });
      phase = "rejected-with-valid-catalog";
      await client.startSession({
        cwd: "/repo",
        executionMode: "default",
        mcpServers: "none",
      });
      expect(store.getInstalledAgent("acp:grok")).toMatchObject({
        runtimeCapabilities: undefined,
        lastDiscoveryError: rejection,
      });

      const supersededPathAgent: AcpInstalledAgentRecord = {
        ...baseAgent,
        launchDescriptor: {
          ...baseAgent.launchDescriptor!,
          command: "/fixture/grok-new",
        },
        runtimeCapabilities: undefined,
        lastDiscoveryError: undefined,
      };
      store.upsertInstalledAgent(supersededPathAgent);
      phase = "superseded-path-with-valid-catalog";
      await client.startSession({
        cwd: "/repo",
        executionMode: "default",
        mcpServers: "none",
      });
      expect(store.getInstalledAgent("acp:grok")?.runtimeCapabilities).toBeUndefined();

      store.upsertInstalledAgent({
        ...baseAgent,
        version: "1.0.92",
        runtimeCapabilities: undefined,
        lastDiscoveryError: undefined,
      });
      phase = "superseded-version-with-valid-catalog";
      await client.startSession({
        cwd: "/repo",
        executionMode: "default",
        mcpServers: "none",
      });
      expect(store.getInstalledAgent("acp:grok")?.runtimeCapabilities).toBeUndefined();
    } finally {
      await adapter.close();
    }
  });

  it("evicts a stale planning-only Grok catalog on startup discovery even after a prior transient timeout and preserves actionable errors", async () => {
    const planningOnlyCapabilities = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      discoveredAt: 500,
      modes: {
        currentModeId: "build",
        availableModes: [
          { id: "build", label: "Build" },
          { id: "plan", label: "Plan" },
        ],
      },
    };
    const validCatalog = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      discoveredAt: 2_000,
      configOptions: [
        {
          id: "permission_mode",
          label: "Permissions",
          category: "mode",
          type: "select" as const,
          currentValue: "default",
          values: [
            { value: "default", label: "Default" },
            { value: "auto", label: "Auto" },
          ],
        },
      ],
    };

    for (const priorError of [undefined, "ACP request timed out"]) {
      const staleCached: AcpInstalledAgentRecord = {
        ...buildGrokAgent("1.0.70"),
        lastDiscoveredAt: 500,
        ...(priorError !== undefined ? { lastDiscoveryError: priorError } : {}),
        runtimeCapabilities: planningOnlyCapabilities,
      };
      const store = createAcpAgentStoreMock([staleCached]);
      const probed: AcpInstalledAgentRecord[] = [];
      const probeDone = Promise.withResolvers<void>();
      const adapter = new AcpBackendAdapter({
        acpAgentStore: store,
        acpRolloutStore: null,
        acpSessionStore: null,
        captureStores: [],
        checkGrokCliUpdate: null,
        discoverLocalAcpAgents: async () => [buildGrokAgent("1.0.70")],
        probeAcpRuntimeCapabilities: async (agent) => {
          probed.push(agent);
          probeDone.resolve();
          return {
            ...agent,
            runtimeCapabilities: validCatalog,
            lastDiscoveredAt: 2_000,
            lastDiscoveryError: undefined,
          };
        },
        emit: async () => undefined,
        handleServerRequest: async () => ({ decision: "accept" }),
      });
      try {
        const [discovered] = await adapter.discoverAvailableAgents(
          issueProviderDiscoveryPermit("startup"),
        );
        // Startup discovery evicted the planning-only cache and any prior
        // transient timeout so exactly one recovery probe is scheduled.
        expect(discovered?.runtimeCapabilities).toBeUndefined();
        expect(discovered?.lastDiscoveredAt).toBeUndefined();
        expect(discovered?.lastDiscoveryError).toBeUndefined();
        await probeDone.promise;
        expect(probed).toHaveLength(1);
        expect(probed[0]?.runtimeCapabilities).toBeUndefined();
        expect(probed[0]?.lastDiscoveryError).toBeUndefined();
      } finally {
        await adapter.close();
      }
    }

    // Actionable incompatibility errors must be preserved across eviction so
    // startup does not clear the restriction or re-probe an already-rejected CLI.
    const actionableError = formatGrokMissingPermissionModeError("1.0.70");
    const actionableStore = createAcpAgentStoreMock([
      {
        ...buildGrokAgent("1.0.70"),
        lastDiscoveredAt: 500,
        lastDiscoveryError: actionableError,
        runtimeCapabilities: planningOnlyCapabilities,
      },
    ]);
    const actionableProbe = vi.fn();
    const actionableAdapter = new AcpBackendAdapter({
      acpAgentStore: actionableStore,
      acpRolloutStore: null,
      acpSessionStore: null,
      captureStores: [],
      checkGrokCliUpdate: null,
      discoverLocalAcpAgents: async () => [buildGrokAgent("1.0.70")],
      probeAcpRuntimeCapabilities: actionableProbe,
      emit: async () => undefined,
      handleServerRequest: async () => ({ decision: "accept" }),
    });
    try {
      const [discovered] = await actionableAdapter.discoverAvailableAgents(
        issueProviderDiscoveryPermit("startup"),
      );
      expect(discovered?.runtimeCapabilities).toBeUndefined();
      expect(discovered?.lastDiscoveredAt).toBeUndefined();
      expect(discovered?.lastDiscoveryError).toBe(actionableError);
      expect(actionableProbe).not.toHaveBeenCalled();
    } finally {
      await actionableAdapter.close();
    }
  });

  it("suppresses incompatible catalogs and disables below-floor durable Grok records before discovery and when discovery returns no Grok candidate", async () => {
    const planningOnlyCapabilities = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      discoveredAt: 500,
      modes: {
        currentModeId: "build",
        availableModes: [
          { id: "build", label: "Build" },
          { id: "plan", label: "Plan" },
        ],
      },
    };
    const legacyDurable: AcpInstalledAgentRecord = {
      ...buildGrokAgent("1.0.69"),
      lastDiscoveredAt: 500,
      runtimeCapabilities: planningOnlyCapabilities,
    };
    const expectedError = formatGrokUnsupportedVersionError("1.0.69");

    // Direct boundary projections (including Settings refresh: false reads)
    const directSummary = describeInstalledAcpBackend(legacyDurable);
    expect(directSummary.available).toBe(false);
    expect(directSummary.unavailableReason).toBe(expectedError);
    expect(directSummary.acp?.runtime).toBeUndefined();

    const directSettings = installedAcpAgentSettingsEntry(legacyDurable);
    expect(directSettings.unavailableReason).toBe(expectedError);
    expect(directSettings.lastDiscoveryError).toBe(expectedError);
    expect(directSettings.runtime).toBeUndefined();

    // Pre-discovery and post-discovery unmatched durable paths in AcpBackendAdapter
    const store = createAcpAgentStoreMock([legacyDurable]);
    const adapter = new AcpBackendAdapter({
      acpAgentStore: store,
      acpRolloutStore: null,
      acpSessionStore: null,
      captureStores: [],
      checkGrokCliUpdate: null,
      discoverLocalAcpAgents: async () => [],
      emit: async () => undefined,
      handleServerRequest: async () => ({ decision: "accept" }),
    });
    try {
      const [beforeDiscovery] = await adapter.listAvailableAgents();
      expect(beforeDiscovery?.runtimeCapabilities).toBeUndefined();
      const beforeSummary = describeInstalledAcpBackend(beforeDiscovery!);
      expect(beforeSummary.available).toBe(false);
      expect(beforeSummary.unavailableReason).toBe(expectedError);
      expect(beforeSummary.acp?.runtime).toBeUndefined();

      const [afterEmptyDiscovery] = await adapter.discoverAvailableAgents(
        issueProviderDiscoveryPermit("startup"),
      );
      expect(afterEmptyDiscovery?.runtimeCapabilities).toBeUndefined();
      const afterSummary = describeInstalledAcpBackend(afterEmptyDiscovery!);
      expect(afterSummary.available).toBe(false);
      expect(afterSummary.unavailableReason).toBe(expectedError);
      expect(afterSummary.acp?.runtime).toBeUndefined();
    } finally {
      await adapter.close();
    }

    // At-floor durable Grok record with a planning-only catalog keeps availability
    // pending re-probe while suppressing the incompatible planning-only runtime.
    const atFloorPlanningOnly: AcpInstalledAgentRecord = {
      ...buildGrokAgent("1.0.70"),
      lastDiscoveredAt: 500,
      runtimeCapabilities: planningOnlyCapabilities,
    };
    const atFloorSummary = describeInstalledAcpBackend(atFloorPlanningOnly);
    expect(atFloorSummary.available).toBe(true);
    expect(atFloorSummary.acp?.runtime).toBeUndefined();
    expect(installedAcpAgentSettingsEntry(atFloorPlanningOnly).runtime).toBeUndefined();

    // Runtime-only below-floor evidence (top-level version omitted, cached
    // agentInfo.version = 1.0.69) must remain unavailable and launch-blocked
    // even after normalization strips the incompatible runtimeCapabilities.
    const validPermissionOptions = [
      {
        id: "permission_mode",
        label: "Permissions",
        category: "mode",
        type: "select" as const,
        currentValue: "default",
        values: [
          { value: "default", label: "Default" },
          { value: "auto", label: "Auto" },
        ],
      },
    ];
    const runtimeOnlyLegacy: AcpInstalledAgentRecord = {
      ...buildGrokAgent(undefined),
      lastDiscoveredAt: 500,
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        discoveredAt: 500,
        agentInfo: { name: "grok", version: "1.0.69" },
        configOptions: validPermissionOptions,
      },
    };
    expect(describeInstalledAcpBackend(runtimeOnlyLegacy)).toMatchObject({
      available: false,
      unavailableReason: expectedError,
      acp: expect.objectContaining({ runtime: undefined }),
    });
    expect(installedAcpAgentSettingsEntry(runtimeOnlyLegacy)).toMatchObject({
      unavailableReason: expectedError,
      lastDiscoveryError: expectedError,
      runtime: undefined,
    });

    const runtimeOnlyAdapter = new AcpBackendAdapter({
      acpAgentStore: createAcpAgentStoreMock([runtimeOnlyLegacy]),
      acpRolloutStore: null,
      acpSessionStore: null,
      captureStores: [],
      checkGrokCliUpdate: null,
      discoverLocalAcpAgents: async () => [],
      emit: async () => undefined,
      handleServerRequest: async () => ({ decision: "accept" }),
    });
    try {
      const [beforeNormalized] = await runtimeOnlyAdapter.listAvailableAgents();
      expect(beforeNormalized?.runtimeCapabilities).toBeUndefined();
      expect(beforeNormalized?.lastDiscoveryError).toBe(expectedError);
      expect(describeInstalledAcpBackend(beforeNormalized!)).toMatchObject({
        available: false,
        unavailableReason: expectedError,
        acp: expect.objectContaining({ runtime: undefined }),
      });
      await expect(runtimeOnlyAdapter.resolveInstalledAgent("acp:grok")).rejects.toThrow(
        expectedError,
      );

      const [afterNormalized] = await runtimeOnlyAdapter.discoverAvailableAgents(
        issueProviderDiscoveryPermit("startup"),
      );
      expect(afterNormalized?.runtimeCapabilities).toBeUndefined();
      expect(afterNormalized?.lastDiscoveryError).toBe(expectedError);
      expect(describeInstalledAcpBackend(afterNormalized!)).toMatchObject({
        available: false,
        unavailableReason: expectedError,
      });
      await expect(runtimeOnlyAdapter.resolveInstalledAgent("acp:grok")).rejects.toThrow(
        expectedError,
      );
    } finally {
      await runtimeOnlyAdapter.close();
    }

    // Conflicting top-level below-floor version (1.0.69) with a supported
    // cached agentInfo.version (1.0.70) and valid permission_mode must stay
    // unavailable AND suppress the cached catalog consistently across surfaces.
    const conflictingVersions: AcpInstalledAgentRecord = {
      ...buildGrokAgent("1.0.69"),
      lastDiscoveredAt: 500,
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        discoveredAt: 500,
        agentInfo: { name: "grok", version: "1.0.70" },
        configOptions: validPermissionOptions,
      },
    };
    expect(describeInstalledAcpBackend(conflictingVersions)).toMatchObject({
      available: false,
      unavailableReason: expectedError,
      acp: expect.objectContaining({ runtime: undefined }),
    });
    expect(installedAcpAgentSettingsEntry(conflictingVersions)).toMatchObject({
      unavailableReason: expectedError,
      lastDiscoveryError: expectedError,
      runtime: undefined,
    });
    const conflictingAdapter = new AcpBackendAdapter({
      acpAgentStore: createAcpAgentStoreMock([conflictingVersions]),
      acpRolloutStore: null,
      acpSessionStore: null,
      captureStores: [],
      checkGrokCliUpdate: null,
      discoverLocalAcpAgents: async () => [],
      emit: async () => undefined,
      handleServerRequest: async () => ({ decision: "accept" }),
    });
    try {
      const [listed] = await conflictingAdapter.listAvailableAgents();
      expect(listed?.runtimeCapabilities).toBeUndefined();
      await expect(conflictingAdapter.resolveInstalledAgent("acp:grok")).rejects.toThrow(
        expectedError,
      );
    } finally {
      await conflictingAdapter.close();
    }
  });

  it("reports malformed above-floor-looking runtime versions as unverifiable instead of older", async () => {
    const close = vi.fn(async () => undefined);
    const transport: AcpJsonRpcTransport = {
      request: async (method) => {
        if (method === "initialize") {
          return {
            protocolVersion: 1,
            agentInfo: { name: "grok", version: "1.0.99foo" },
          };
        }
        return {};
      },
      close,
      onNotification: () => () => undefined,
    };

    const expected = formatGrokUnsupportedVersionError("1.0.99foo");
    expect(expected).toContain("Grok CLI v1.0.99foo did not report a supported version");
    expect(expected).not.toContain("is older than");
    expect(acpDiscoveryActionRequiredMessage("grok", expected)).toBe(expected);

    await expect(
      discoverAcpRuntimeCapabilities(buildGrokAgent("1.0.70"), {
        cwd: "/repo",
        now: () => 1_000,
        transportFactory: () => transport,
      }),
    ).rejects.toThrow(expected);
    expect(close).toHaveBeenCalledOnce();
  });

  it("rejects fresh versionless Grok catalogs even when permission_mode has valid choices", () => {
    const versionlessWithPermissionMode: AcpInstalledAgentRecord = {
      ...buildGrokAgent(undefined),
      lastDiscoveredAt: 1_000,
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        discoveredAt: 1_000,
        configOptions: [
          {
            id: "permission_mode",
            label: "Permissions",
            category: "mode",
            type: "select",
            currentValue: "default",
            values: [
              { value: "default", label: "Default" },
              { value: "auto", label: "Auto" },
            ],
          },
        ],
      },
    };

    expect(hasSupportedCachedGrokCapabilities(versionlessWithPermissionMode)).toBe(false);
    expect(shouldReprobeAcpCapabilities(versionlessWithPermissionMode, undefined, 1_000)).toBe(
      true,
    );
    expect(describeInstalledAcpBackend(versionlessWithPermissionMode).acp?.runtime).toBeUndefined();
    expect(installedAcpAgentSettingsEntry(versionlessWithPermissionMode).runtime).toBeUndefined();
  });

  it("preserves explicit below-floor runtime version restrictions across same-runtime startup eviction", async () => {
    const expectedError = formatGrokUnsupportedVersionError("1.0.69");
    const cached: AcpInstalledAgentRecord = {
      ...buildGrokAgent("1.0.70"),
      lastDiscoveredAt: 500,
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        discoveredAt: 500,
        agentInfo: { name: "grok", version: "1.0.69" },
        configOptions: [
          {
            id: "permission_mode",
            label: "Permissions",
            category: "mode",
            type: "select",
            currentValue: "default",
            values: [
              { value: "default", label: "Default" },
              { value: "auto", label: "Auto" },
            ],
          },
        ],
      },
    };
    const store = createAcpAgentStoreMock([cached]);
    const startupProbe = vi.fn();
    const adapter = new AcpBackendAdapter({
      acpAgentStore: store,
      acpRolloutStore: null,
      acpSessionStore: null,
      captureStores: [],
      checkGrokCliUpdate: null,
      discoverLocalAcpAgents: async () => [buildGrokAgent("1.0.70")],
      probeAcpRuntimeCapabilities: startupProbe,
      emit: async () => undefined,
      handleServerRequest: async () => ({ decision: "accept" }),
    });
    try {
      const [discovered] = await adapter.discoverAvailableAgents(
        issueProviderDiscoveryPermit("startup"),
      );
      expect(discovered?.runtimeCapabilities).toBeUndefined();
      expect(discovered?.lastDiscoveryError).toBe(expectedError);
      expect(store.getInstalledAgent("acp:grok")?.runtimeCapabilities).toBeUndefined();
      expect(store.getInstalledAgent("acp:grok")?.lastDiscoveryError).toBe(expectedError);
      expect(startupProbe).not.toHaveBeenCalled();
      expect(describeInstalledAcpBackend(discovered!)).toMatchObject({
        available: false,
        unavailableReason: expectedError,
      });
      await expect(adapter.resolveInstalledAgent("acp:grok")).rejects.toThrow(expectedError);
    } finally {
      await adapter.close();
    }
  });

  it("lets a deferred definitive startup Grok rejection supersede a concurrent Settings timeout", async () => {
    const staleCached: AcpInstalledAgentRecord = {
      ...buildGrokAgent("1.0.70"),
      lastDiscoveredAt: 500,
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        discoveredAt: 500,
        modes: {
          currentModeId: "build",
          availableModes: [
            { id: "build", label: "Build" },
            { id: "plan", label: "Plan" },
          ],
        },
      },
    };
    const store = createAcpAgentStoreMock([staleCached]);
    const rejection = formatGrokMissingPermissionModeError("1.0.70");
    const startupProbeStarted = Promise.withResolvers<void>();
    const releaseStartupRejection = Promise.withResolvers<void>();
    const startupProbeSettled = Promise.withResolvers<void>();
    const adapter = new AcpBackendAdapter({
      acpAgentStore: store,
      acpRolloutStore: null,
      acpSessionStore: null,
      captureStores: [],
      checkGrokCliUpdate: null,
      discoverLocalAcpAgents: async () => [buildGrokAgent("1.0.70")],
      probeAcpRuntimeCapabilities: async (agent) => {
        startupProbeStarted.resolve();
        await releaseStartupRejection.promise;
        queueMicrotask(() => startupProbeSettled.resolve());
        return {
          ...agent,
          runtimeCapabilities: undefined,
          lastDiscoveryError: rejection,
          updatedAt: agent.updatedAt + 50,
        };
      },
      emit: async () => undefined,
      handleServerRequest: async () => ({ decision: "accept" }),
    });
    try {
      await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("startup"));
      await startupProbeStarted.promise;

      // Simulate Settings persisting a transient timeout before startup settles.
      store.upsertInstalledAgent({
        ...store.getInstalledAgent("acp:grok")!,
        lastDiscoveryError: "ACP request timed out",
        updatedAt: 1_500,
      });

      releaseStartupRejection.resolve();
      await startupProbeSettled.promise;
      await vi.waitFor(() => {
        expect(store.getInstalledAgent("acp:grok")?.lastDiscoveryError).toBe(rejection);
      });

      const persisted = store.getInstalledAgent("acp:grok")!;
      expect(persisted.runtimeCapabilities).toBeUndefined();
      expect(describeInstalledAcpBackend(persisted)).toMatchObject({
        available: false,
        unavailableReason: rejection,
      });
      await expect(adapter.resolveInstalledAgent("acp:grok")).rejects.toThrow(rejection);
    } finally {
      await adapter.close();
    }
  });

  it("clears obsolete permission_mode rejections on startup discovery so official Grok 1.0.122 auto-recovers", async () => {
    const obsoleteError =
      "Grok CLI v1.0.122 did not advertise the ACP permission_mode config option. Update Grok CLI to 1.0.70 or later with ACP permission_mode support, then click Check again in Setup.";
    // Real pre-fix failed probes wiped runtimeCapabilities without clearing
    // lastDiscoveredAt or providerEnvRevision. Both shapes (with and without
    // stale timestamps/revisions) must auto-recover on startup.
    for (const staleStamp of [
      { lastDiscoveredAt: undefined, providerEnvRevision: undefined },
      { lastDiscoveredAt: 1_000, providerEnvRevision: "rev-stale" },
    ]) {
      const staleRecord: AcpInstalledAgentRecord = {
        ...buildGrokAgent("1.0.122"),
        lastDiscoveryError: obsoleteError,
        runtimeCapabilities: undefined,
        ...staleStamp,
      };
      // Cold Settings read (refresh: false) must not flash the obsolete error.
      const coldEntry = installedAcpAgentSettingsEntry(staleRecord);
      expect(coldEntry.lastDiscoveryError).toBeUndefined();
      expect(coldEntry.unavailableReason).toBeUndefined();

      const store = createAcpAgentStoreMock([staleRecord]);
      const probed: AcpInstalledAgentRecord[] = [];
      const probeDone = Promise.withResolvers<void>();
      const adapter = new AcpBackendAdapter({
        acpAgentStore: store,
        acpRolloutStore: null,
        acpSessionStore: null,
        captureStores: [],
        checkGrokCliUpdate: null,
        discoverLocalAcpAgents: async () => [buildGrokAgent("1.0.122")],
        probeAcpRuntimeCapabilities: async (agent) => {
          probed.push(agent);
          probeDone.resolve();
          return {
            ...agent,
            lastDiscoveredAt: 2_000,
            lastDiscoveryError: undefined,
            runtimeCapabilities: {
              schemaVersion: 1,
              status: "discovered",
              discoveredAt: 2_000,
              models: {
                currentModelId: "grok-4.20",
                availableModels: [{ id: "grok-4.20", label: "Grok 4.20" }],
              },
            },
          };
        },
        emit: async () => undefined,
        handleServerRequest: async () => ({ decision: "accept" }),
      });
      try {
        const [discovered] = await adapter.discoverAvailableAgents(
          issueProviderDiscoveryPermit("startup"),
        );
        expect(discovered?.lastDiscoveryError).toBeUndefined();
        expect(discovered?.lastDiscoveredAt).toBeUndefined();
        expect(discovered?.providerEnvRevision).toBeUndefined();
        await probeDone.promise;
        expect(probed).toHaveLength(1);
      } finally {
        await adapter.close();
      }
    }
  });

  it("extracts raw Grok version tokens across ANSI escapes, multi-word prefixes, uppercase V, and leading warning lines", () => {
    expect(compareGrokCliVersionToMinimum("V1.0.70")).toBe(0);
    expect(compareGrokCliVersionToMinimum("V1.0.69")).toBe(-1);
    expect(compareGrokCliVersionToMinimum("V1.0.122")).toBe(1);

    fc.assert(
      fc.property(
        fc.constantFrom("", "v", "V"),
        fc.constantFrom(
          "",
          "grok ",
          "grok-cli ",
          "grok-build version ",
          "Grok Build CLI ",
          "xAI Grok ",
          "xAI Grok Build CLI ",
        ),
        fc.constantFrom("", "\u001b[32m"),
        fc.constantFrom("", "Warning: config migration pending\n", "(node:123) ExperimentalWarning: test\n"),
        fc.integer({ min: 65, max: 130 }),
        (vPrefix, productPrefix, ansiOpen, warningPrefix, patch) => {
          const ansiClose = ansiOpen ? "\u001b[0m" : "";
          const rawOutput = `${warningPrefix}${ansiOpen}${productPrefix}${vPrefix}1.0.${patch} (abc1234)${ansiClose}\n`;
          const token = extractRawGrokCliVersionToken(rawOutput);
          expect(token).toBe(`${vPrefix}1.0.${patch}`);
          expect(isSupportedGrokCliVersion(token)).toBe(patch >= 70);
        },
      ),
    );

    // Malformed version after a warning line must still extract the malformed token and fail validation.
    const malformedAfterWarning = extractRawGrokCliVersionToken(
      "Warning: check config\ngrok 1.0.70foo\n",
    );
    expect(malformedAfterWarning).toBe("1.0.70foo");
    expect(isSupportedGrokCliVersion(malformedAfterWarning)).toBe(false);
  });

  it("never clobbers a concurrent successful discovery when a probe carrying a prior restriction times out or is cancelled", () => {
    const priorRestriction = formatGrokMissingPermissionModeError("1.0.70");
    const freshCatalog = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      discoveredAt: 2_500,
      agentInfo: { name: "grok", version: "1.0.70" },
    };
    const started: AcpInstalledAgentRecord = {
      ...buildGrokAgent("1.0.70"),
      runtimeCapabilities: undefined,
      lastDiscoveredAt: undefined,
      lastDiscoveryError: priorRestriction,
    };
    const concurrentSuccess: AcpInstalledAgentRecord = {
      ...buildGrokAgent("1.0.70"),
      runtimeCapabilities: freshCatalog,
      lastDiscoveredAt: 2_500,
      lastDiscoveryError: undefined,
      updatedAt: 2_500,
    };
    const store = createAcpAgentStoreMock([concurrentSuccess]);

    // Cancelled probe still carrying the stale prior restriction in record.lastDiscoveryError.
    const afterCancel = keepConcurrentAcpDiscovery(
      store,
      { record: started, update: { status: "cancelled" } },
      started,
    );
    expect(afterCancel).toEqual(concurrentSuccess);

    // Timed-out probe still carrying the stale prior restriction in record.lastDiscoveryError.
    const afterTimeout = keepConcurrentAcpDiscovery(
      store,
      {
        record: { ...started, updatedAt: 2_600 },
        update: { status: "failed", error: "ACP request timed out" },
      },
      started,
    );
    expect(afterTimeout).toEqual(concurrentSuccess);

    // Fresh action-required failure from this probe itself still wins.
    const freshFailureRecord: AcpInstalledAgentRecord = {
      ...started,
      updatedAt: 2_700,
    };
    const afterFreshRestriction = keepConcurrentAcpDiscovery(
      store,
      {
        record: freshFailureRecord,
        update: { status: "failed", error: priorRestriction },
      },
      started,
    );
    expect(afterFreshRestriction).toEqual(freshFailureRecord);
  });

  it("lets a fresh successful startup probe supersede a concurrent transient Settings timeout while skipping probes after an actionable restriction", async () => {
    const staleRecord: AcpInstalledAgentRecord = {
      ...buildGrokAgent("1.0.122"),
      installStatus: "unavailable",
      launchDescriptor: undefined,
    };
    const store = createAcpAgentStoreMock([staleRecord]);
    const probeEntered = Promise.withResolvers<void>();
    const releaseProbe = Promise.withResolvers<void>();
    const freshCapabilities = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      discoveredAt: 3_000,
      models: {
        currentModelId: "grok-4.20",
        availableModels: [{ id: "grok-4.20", label: "Grok 4.20" }],
      },
    };
    const published = Promise.withResolvers<void>();
    const adapter = new AcpBackendAdapter({
      acpAgentStore: store,
      acpRolloutStore: null,
      acpSessionStore: null,
      captureStores: [],
      checkGrokCliUpdate: null,
      discoverLocalAcpAgents: async () => [buildGrokAgent("1.0.122")],
      probeAcpRuntimeCapabilities: async (agent) => {
        probeEntered.resolve();
        await releaseProbe.promise;
        return {
          ...agent,
          runtimeCapabilities: freshCapabilities,
          lastDiscoveredAt: 3_000,
          lastDiscoveryError: undefined,
          updatedAt: 3_000,
        };
      },
      emit: async ({ notification }) => {
        if (notification.method === "backend/acpRuntimeCapabilities/updated") {
          published.resolve();
        }
      },
      handleServerRequest: async () => ({ decision: "accept" }),
    });
    try {
      await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("startup"));
      await probeEntered.promise;
      // Concurrent Settings probe times out transiently while startup probe is in flight.
      const current = store.getInstalledAgent("acp:grok")!;
      store.upsertInstalledAgent({
        ...current,
        lastDiscoveryError: "ACP request timed out",
        updatedAt: 2_500,
      });
      releaseProbe.resolve();
      await published.promise;
      expect(store.getInstalledAgent("acp:grok")).toMatchObject({
        runtimeCapabilities: freshCapabilities,
        lastDiscoveredAt: 3_000,
        lastDiscoveryError: undefined,
      });
    } finally {
      await adapter.close();
    }

    // canPersist must return false if an actionable restriction is already stored,
    // avoiding a wasted child-process spawn.
    const restrictionStore = createAcpAgentStoreMock([staleRecord]);
    let canPersistResult: boolean | undefined;
    const canPersistChecked = Promise.withResolvers<void>();
    const adapter2 = new AcpBackendAdapter({
      acpAgentStore: restrictionStore,
      acpRolloutStore: null,
      acpSessionStore: null,
      captureStores: [],
      checkGrokCliUpdate: null,
      discoverLocalAcpAgents: async () => [buildGrokAgent("1.0.122")],
      probeAcpRuntimeCapabilities: async (agent, canPersist) => {
        const current = restrictionStore.getInstalledAgent("acp:grok")!;
        restrictionStore.upsertInstalledAgent({
          ...current,
          lastDiscoveryError: formatGrokMissingPermissionModeError("1.0.122"),
          runtimeCapabilities: undefined,
          updatedAt: 2_500,
        });
        canPersistResult = canPersist();
        canPersistChecked.resolve();
        return agent;
      },
      emit: async () => undefined,
      handleServerRequest: async () => ({ decision: "accept" }),
    });
    try {
      await adapter2.discoverAvailableAgents(issueProviderDiscoveryPermit("startup"));
      await canPersistChecked.promise;
      expect(canPersistResult).toBe(false);
    } finally {
      await adapter2.close();
    }
  });

  it("merges only the cached permission_mode option into Grok models-update instead of overwriting updated non-mode configOptions", async () => {
    const cachedPermissionModeOption = {
      id: ACP_PERMISSION_MODE_OPTION_ID,
      label: "Permissions",
      category: "mode",
      type: "select" as const,
      currentValue: "default",
      values: [
        { value: "default", label: "Default" },
        { value: "auto", label: "Auto" },
      ],
    };
    const initialModelOption = {
      id: "model",
      label: "Model",
      category: "model",
      type: "select" as const,
      currentValue: "grok-4.1",
      values: [{ value: "grok-4.1", label: "Grok 4.1" }],
    };
    const store = createAcpAgentStoreMock([
      {
        ...buildGrokAgent("1.0.122"),
        lastDiscoveredAt: 1_000,
        runtimeCapabilities: {
          schemaVersion: 1,
          status: "discovered",
          discoveredAt: 1_000,
          configOptions: [initialModelOption, cachedPermissionModeOption],
        },
      },
    ]);
    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentInfo: { name: "grok", version: "1.0.122" },
        agentCapabilities: { loadSession: true },
      },
      "session/new": {
        sessionId: "grok-merge-options",
        configOptions: [
          {
            type: "select",
            id: "model",
            category: "model",
            name: "Model",
            currentValue: "grok-4.20",
            options: [
              { value: "grok-4.1", name: "Grok 4.1" },
              { value: "grok-4.20", name: "Grok 4.20" },
            ],
          },
          {
            type: "select",
            id: "thought_level",
            category: "thought_level",
            name: "Reasoning",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
    });
    const sessions = createAcpSessionStoreMock([]);
    const adapter = new AcpBackendAdapter({
      acpAgentStore: store,
      acpRolloutStore: null,
      acpSessionStore: sessions,
      captureStores: [],
      checkGrokCliUpdate: null,
      discoverLocalAcpAgents: async () => [],
      probeAcpRuntimeCapabilities: null,
      createAcpTransport: () => transport,
      emit: async () => undefined,
      handleServerRequest: async () => ({ decision: "accept" }),
    });
    try {
      const client = await adapter.getClient("acp:grok");
      await client.startSession({
        cwd: "/tmp/grok-merge-options",
        executionMode: "default",
      });
      // Simulate the store holding an earlier discovery's configOptions (with
      // permission_mode and an older model list) when the live client emits
      // `_x.ai/models/update` carrying updated non-mode configOptions.
      store.upsertInstalledAgent({
        ...buildGrokAgent("1.0.122"),
        lastDiscoveredAt: 1_000,
        runtimeCapabilities: {
          schemaVersion: 1,
          status: "discovered",
          discoveredAt: 1_000,
          configOptions: [initialModelOption, cachedPermissionModeOption],
        },
      });
      transport.emitNotification("_x.ai/models/update", {
        currentModelId: "grok-4.20",
        availableModels: [
          { modelId: "grok-4.1", name: "Grok 4.1" },
          { modelId: "grok-4.20", name: "Grok 4.20" },
        ],
      });
      // Wait for async onRuntimeCapabilities callback to persist.
      await vi.waitFor(() => {
        const persisted = store.getInstalledAgent("acp:grok");
        const optionIds = persisted?.runtimeCapabilities?.configOptions?.map((o) => o.id) ?? [];
        expect(optionIds).toContain("thought_level");
        expect(optionIds).toContain(ACP_PERMISSION_MODE_OPTION_ID);
      });
      const persistedOptions = store.getInstalledAgent("acp:grok")?.runtimeCapabilities?.configOptions ?? [];
      expect(persistedOptions.find((o) => o.id === "model")?.currentValue).toBe("grok-4.20");
      expect(persistedOptions.find((o) => o.id === "thought_level")?.currentValue).toBe("high");
      expect(persistedOptions.find((o) => o.id === ACP_PERMISSION_MODE_OPTION_ID)).toEqual(
        cachedPermissionModeOption,
      );
    } finally {
      await adapter.close();
    }
  });

  it("DST: preserves Grok discovery invariants across arbitrary startup vs Settings probe interleavings", async () => {
    type InitialSeed = "obsolete-with-stale-stamp" | "prior-restriction" | "planning-cache" | "unprobed";
    type ProbeOutcome = "succeed" | "timeout" | "restriction";
    type SettingsOutcome = "succeed" | "timeout" | "cancel" | "restriction";

    const obsoleteError =
      "Grok CLI v1.0.122 did not advertise the ACP permission_mode config option. Update Grok CLI to 1.0.70 or later with ACP permission_mode support, then click Check again in Setup.";
    const restrictionError = formatGrokMissingPermissionModeError("1.0.122");
    const validCapabilities = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      discoveredAt: 1_700_000_001_000,
      agentInfo: { name: "grok", version: "1.0.122" },
      models: {
        currentModelId: "grok-4.20",
        availableModels: [{ id: "grok-4.20", label: "Grok 4.20" }],
      },
    };
    const planningCapabilities = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      discoveredAt: 1_700_000_000_500,
      modes: {
        currentModeId: "build",
        availableModes: [
          { id: "build", label: "Build" },
          { id: "plan", label: "Plan" },
        ],
      },
    };

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.constantFrom<InitialSeed>(
          "obsolete-with-stale-stamp",
          "prior-restriction",
          "planning-cache",
          "unprobed",
        ),
        fc.constantFrom<ProbeOutcome>("succeed", "timeout", "restriction"),
        fc.constantFrom<SettingsOutcome>("succeed", "timeout", "cancel", "restriction"),
        fc.integer({ min: 0, max: 50 }),
        async (scheduler, seed, startupOutcome, settingsOutcome, clockDeltaMs) => {
          const clock = createSimulatedClock(1_700_000_000_000);
          const base = buildGrokAgent("1.0.122");
          const initialRecord: AcpInstalledAgentRecord =
            seed === "obsolete-with-stale-stamp"
              ? {
                  ...base,
                  runtimeCapabilities: undefined,
                  lastDiscoveredAt: clock.now(),
                  providerEnvRevision: "rev-old",
                  lastDiscoveryError: obsoleteError,
                }
              : seed === "prior-restriction"
                ? {
                    ...base,
                    runtimeCapabilities: undefined,
                    lastDiscoveredAt: undefined,
                    lastDiscoveryError: restrictionError,
                  }
                : seed === "planning-cache"
                  ? {
                      ...base,
                      runtimeCapabilities: planningCapabilities,
                      lastDiscoveredAt: clock.now(),
                      lastDiscoveryError: undefined,
                    }
                  : {
                      ...base,
                      installStatus: "unavailable",
                      launchDescriptor: undefined,
                    };

          const store = createAcpAgentStoreMock([initialRecord]);
          let startupProbesRun = 0;
          let startupSettled = false;
          let settingsSettled = false;
          const authoritative: {
            lastEvent: "succeed" | "restriction" | undefined;
          } = {
            lastEvent: seed === "prior-restriction" ? "restriction" : undefined,
          };

          const adapter = new AcpBackendAdapter({
            acpAgentStore: store,
            acpRolloutStore: null,
            acpSessionStore: null,
            captureStores: [],
            checkGrokCliUpdate: null,
            discoverLocalAcpAgents: async () => [buildGrokAgent("1.0.122")],
            probeAcpRuntimeCapabilities: async (agent, canPersist) => {
              startupProbesRun += 1;
              return await scheduler.schedule(
                Promise.resolve().then(() => {
                  clock.advance(clockDeltaMs);
                  const now = clock.now();
                  if (!canPersist()) {
                    startupSettled = true;
                    return agent;
                  }
                  if (startupOutcome === "succeed") {
                    if (
                      acpDiscoveryActionRequiredMessage(
                        "grok",
                        store.getInstalledAgent("acp:grok")?.lastDiscoveryError,
                      ) === undefined
                    ) {
                      authoritative.lastEvent = "succeed";
                    }
                    startupSettled = true;
                    return {
                      ...agent,
                      runtimeCapabilities: { ...validCapabilities, discoveredAt: now },
                      lastDiscoveredAt: now,
                      lastDiscoveryError: undefined,
                      updatedAt: now,
                    };
                  }
                  if (startupOutcome === "restriction") {
                    authoritative.lastEvent = "restriction";
                    startupSettled = true;
                    return {
                      ...agent,
                      runtimeCapabilities: undefined,
                      lastDiscoveredAt: undefined,
                      lastDiscoveryError: restrictionError,
                      updatedAt: now,
                    };
                  }
                  startupSettled = true;
                  return {
                    ...agent,
                    lastDiscoveryError: "ACP request timed out",
                    updatedAt: now,
                  };
                }),
                `startup-probe:${startupOutcome}`,
              );
            },
            emit: async () => undefined,
            handleServerRequest: async () => ({ decision: "accept" }),
          });

          try {
            const startedForSettings = store.getInstalledAgent("acp:grok")!;
            const settingsTask = scheduler.schedule(
              Promise.resolve().then(() => {
                clock.advance(clockDeltaMs);
                const now = clock.now();
                const started =
                  startedForSettings.installStatus === "installed"
                    ? startedForSettings
                    : buildGrokAgent("1.0.122");
                if (settingsOutcome === "succeed") {
                  authoritative.lastEvent = "succeed";
                  const next = keepConcurrentAcpDiscovery(
                    store,
                    {
                      record: {
                        ...started,
                        runtimeCapabilities: { ...validCapabilities, discoveredAt: now },
                        lastDiscoveredAt: now,
                        lastDiscoveryError: undefined,
                        updatedAt: now,
                      },
                      update: { status: "succeeded" },
                    },
                    started,
                  );
                  store.upsertInstalledAgent(next);
                } else if (settingsOutcome === "restriction") {
                  authoritative.lastEvent = "restriction";
                  const next = keepConcurrentAcpDiscovery(
                    store,
                    {
                      record: {
                        ...started,
                        runtimeCapabilities: undefined,
                        lastDiscoveredAt: undefined,
                        lastDiscoveryError: restrictionError,
                        updatedAt: now,
                      },
                      update: { status: "failed", error: restrictionError },
                      actionRequired: true,
                    },
                    started,
                  );
                  store.upsertInstalledAgent(next);
                } else if (settingsOutcome === "timeout") {
                  const next = keepConcurrentAcpDiscovery(
                    store,
                    {
                      record: {
                        ...started,
                        lastDiscoveryError:
                          acpDiscoveryActionRequiredMessage("grok", started.lastDiscoveryError) !== undefined
                            ? started.lastDiscoveryError
                            : "ACP request timed out",
                        updatedAt: now,
                      },
                      update: { status: "failed", error: "ACP request timed out" },
                    },
                    started,
                  );
                  store.upsertInstalledAgent(next);
                } else {
                  const next = keepConcurrentAcpDiscovery(
                    store,
                    {
                      record: started,
                      update: { status: "cancelled" },
                    },
                    started,
                  );
                  store.upsertInstalledAgent(next);
                }
                settingsSettled = true;
              }),
              `settings-probe:${settingsOutcome}`,
            );

            await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("startup"));
            await drainSchedulerUntil(
              scheduler,
              () =>
                settingsSettled
                && scheduler.count() === 0
                && (startupProbesRun === 0 || startupSettled),
            );
            await settingsTask;

            // Scaling bound: startup discovery spawns at most one probe per run.
            expect(startupProbesRun).toBeLessThanOrEqual(1);
            if (
              seed === "obsolete-with-stale-stamp"
              && settingsOutcome !== "succeed"
              && settingsOutcome !== "restriction"
              && settingsOutcome !== "timeout"
            ) {
              expect(startupProbesRun).toBe(1);
            }

            const finalRecord = store.getInstalledAgent("acp:grok")!;
            const described = describeInstalledAcpBackend(finalRecord);
            const settingsEntry = installedAcpAgentSettingsEntry(finalRecord);

            // Invariant 1: never expose an unsupported cached catalog or obsolete error.
            expect(hasSupportedCachedGrokCapabilities(finalRecord)).toBe(true);
            expect(described.unavailableReason ?? "").not.toMatch(/did not advertise the ACP permission_mode/);
            expect(settingsEntry.lastDiscoveryError ?? "").not.toMatch(/did not advertise the ACP permission_mode/);

            // Invariant 2: a concurrent success is never clobbered by a late timeout or cancellation.
            if (authoritative.lastEvent === "succeed") {
              expect(finalRecord.runtimeCapabilities?.status).toBe("discovered");
              expect(finalRecord.lastDiscoveredAt).toBeDefined();
              expect(finalRecord.lastDiscoveryError).toBeUndefined();
              expect(described.available).toBe(true);
            }

            // Invariant 3: an authoritative restriction without a later success blocks launch and clears capabilities & stamp.
            if (authoritative.lastEvent === "restriction") {
              expect(finalRecord.runtimeCapabilities).toBeUndefined();
              expect(finalRecord.lastDiscoveredAt).toBeUndefined();
              expect(acpDiscoveryActionRequiredMessage("grok", finalRecord.lastDiscoveryError)).toBeDefined();
              expect(described.available).toBe(false);
            }
          } finally {
            await adapter.close();
            clock.restore();
          }
        },
      ),
      { numRuns: dstRunCount(25) },
    );
  });

  it("scales linearly without quadratic backtracking or double-spawning across candidates and long inputs", async () => {
    // 1. Scaling probe: `compareGrokCliVersionToMinimum` stays linear on long invalid prerelease identifiers.
    const longInvalid = `1.0.70-${"a".repeat(25_000)}!`;
    expect(compareGrokCliVersionToMinimum(longInvalid)).toBeUndefined();

    // 2. Scaling probe: multi-candidate Grok discovery invokes `--version` once per candidate (1*n, never 2*n).
    for (const candidateCount of [1, 2, 4]) {
      const candidates = Array.from({ length: candidateCount }, (_, index) => `/fixture/grok-${index}`);
      const candidateSet = new Set(candidates);
      let versionProbeCalls = 0;
      const [record] = await discoverLocalAcpAgentRecords({
        enabledRegistryIds: ["grok"],
        fallbackRootDir: "/fixture/empty",
        listExecutables: (command) => (command === "grok" ? candidates : []),
        probe: async (command, args) => {
          if (!candidateSet.has(command)) {
            throw new Error("ENOENT");
          }
          if (args.includes("--version")) {
            versionProbeCalls += 1;
            return { stdout: "Grok Build CLI 1.0.122\n" };
          }
          return { stdout: "Run the agent over stdio\n" };
        },
      });
      expect(record?.installStatus).toBe("installed");
      expect(record?.instances).toHaveLength(candidateCount);
      expect(versionProbeCalls).toBe(candidateCount);
    }
  });

  it("persists a startup Grok rejection or completion even if a live session writes initialize capabilities mid-probe", async () => {
    const staleRecord: AcpInstalledAgentRecord = {
      ...buildGrokAgent("1.0.122"),
      installStatus: "unavailable",
      launchDescriptor: undefined,
    };
    const restrictionError = formatGrokMissingPermissionModeError("1.0.122");
    const discoveredCatalog = {
      schemaVersion: 1 as const,
      status: "discovered" as const,
      discoveredAt: 3_000,
      agentInfo: { name: "grok", version: "1.0.122" },
      models: {
        currentModelId: "grok-4.20",
        availableModels: [{ id: "grok-4.20", label: "Grok 4.20" }],
      },
    };

    for (const outcome of ["rejection", "success"] as const) {
      const store = createAcpAgentStoreMock([staleRecord]);
      const probeEntered = Promise.withResolvers<void>();
      const releaseProbe = Promise.withResolvers<void>();
      const published = Promise.withResolvers<void>();
      const adapter = new AcpBackendAdapter({
        acpAgentStore: store,
        acpRolloutStore: null,
        acpSessionStore: null,
        captureStores: [],
        checkGrokCliUpdate: null,
        discoverLocalAcpAgents: async () => [buildGrokAgent("1.0.122")],
        probeAcpRuntimeCapabilities: async (agent) => {
          probeEntered.resolve();
          await releaseProbe.promise;
          return outcome === "rejection"
            ? {
                ...agent,
                runtimeCapabilities: undefined,
                lastDiscoveredAt: undefined,
                lastDiscoveryError: restrictionError,
                updatedAt: 3_000,
              }
            : {
                ...agent,
                runtimeCapabilities: discoveredCatalog,
                lastDiscoveredAt: 3_000,
                lastDiscoveryError: undefined,
                updatedAt: 3_000,
              };
        },
        emit: async ({ notification }) => {
          if (notification.method === "backend/acpRuntimeCapabilities/updated") {
            published.resolve();
          }
        },
        handleServerRequest: async () => ({ decision: "accept" }),
      });
      try {
        await adapter.discoverAvailableAgents(issueProviderDiscoveryPermit("startup"));
        await probeEntered.promise;
        // Simulate a live Grok session's `initialize` event writing
        // runtimeCapabilities without setting lastDiscoveredAt or lastDiscoveryError.
        const current = store.getInstalledAgent("acp:grok")!;
        store.upsertInstalledAgent({
          ...current,
          runtimeCapabilities: {
            schemaVersion: 1,
            status: "discovered",
            source: "initialize",
            discoveredAt: 2_500,
            agentInfo: { name: "grok", version: "1.0.122" },
          },
          updatedAt: 2_500,
        });
        releaseProbe.resolve();
        await published.promise;

        const persisted = store.getInstalledAgent("acp:grok");
        if (outcome === "rejection") {
          expect(persisted?.runtimeCapabilities).toBeUndefined();
          expect(persisted?.lastDiscoveryError).toBe(restrictionError);
          expect(describeInstalledAcpBackend(persisted!).available).toBe(false);
        } else {
          expect(persisted?.runtimeCapabilities).toEqual(discoveredCatalog);
          expect(persisted?.lastDiscoveredAt).toBe(3_000);
          expect(persisted?.lastDiscoveryError).toBeUndefined();
        }
      } finally {
        await adapter.close();
      }
    }
  });
});
