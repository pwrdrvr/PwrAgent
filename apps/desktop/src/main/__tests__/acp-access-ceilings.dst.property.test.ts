import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  ACP_PERMISSION_MODE_OPTION_ID,
  acpNativeAccessLevel,
  acpRecordedNativeModes,
  acpRecordedNativeRequiredExecutionMode,
} from "@pwragent/shared/acp-permission-mode";
import type {
  BackendAcpRuntimeCapabilities,
  BackendAcpSessionRuntimeState,
} from "@pwragent/shared/contracts/backend";
import type {
  AcpBackendId,
  AppServerBackendKind,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationSnapshot } from "@pwragent/shared/contracts/navigation";
import {
  lowerThreadExecutionMode,
  threadExecutionModeRank,
} from "@pwragent/shared/thread-execution-mode";
import type { AcpSessionMetadata } from "../app-server/acp-backend-adapter";
import { promotesDefaultAcpLaunchToAuto } from "../app-server/acp-launch-access";
import { AcpSessionRuntimeOptions } from "../app-server/acp-session-runtime-options";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { createFederationAgentToolsHandler } from "../federation/federation-agent-tools-service";
import {
  createAcpAgentStoreMock,
  createAcpSessionStoreMock,
  createOverlayStoreMock,
  MockBackendClient,
  nonRepositoryCwd,
} from "./helpers/backend-registry-fixture";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({
    readFederationConfig: () => ({
      instanceLabel: "Local Mac",
      instanceNotes: "Primary dev machine",
    }),
  }),
}));

const MODES = ["default", "auto", "full-access"] as const;

describe("ACP access ceilings DST, MBT, and scaling audit", () => {
  it("DST: preserves queued permission downgrades across in-flight flushes and unrelated option queues", async () => {
    type Action =
      | { kind: "queue_permission"; value: "default" | "auto" | "yolo" | "plan" }
      | { kind: "queue_model"; value: "model-a" | "model-b" }
      | { kind: "queue_grok_plan"; value: "plan" | "build" }
      | { kind: "flush" };

    const actionArb: fc.Arbitrary<Action> = fc.oneof(
      fc.record({
        kind: fc.constant("queue_permission" as const),
        value: fc.constantFrom("default" as const, "auto" as const, "yolo" as const, "plan" as const),
      }),
      fc.record({
        kind: fc.constant("queue_model" as const),
        value: fc.constantFrom("model-a" as const, "model-b" as const),
      }),
      fc.record({
        kind: fc.constant("queue_grok_plan" as const),
        value: fc.constantFrom("plan" as const, "build" as const),
      }),
      fc.constant({ kind: "flush" as const }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<AcpBackendId>("acp:antigravity", "acp:grok", "acp:kimi"),
        fc.array(actionArb, { minLength: 2, maxLength: 10, size: "max" }),
        fc.scheduler(),
        async (backend, actions, scheduler) => {
          const isGrok = backend === "acp:grok";
          const permOptionId = isGrok ? ACP_PERMISSION_MODE_OPTION_ID : "mode";
          const threadId = "dst-session";
          let session: AcpSessionMetadata = {
            backendId: backend,
            sessionId: threadId,
            title: "DST Session",
            createdAt: 1,
            updatedAt: 1,
            status: "active",
            executionMode: "default",
            acpRuntime: isGrok
              ? { currentModeId: "build", configValues: { permission_mode: "auto" }, currentModelId: "model-a", updatedAt: 1 }
              : { currentModeId: "auto", configValues: { mode: "auto" }, currentModelId: "model-a", updatedAt: 1 },
          };

          const capabilities: BackendAcpRuntimeCapabilities = isGrok
            ? {
                schemaVersion: 1,
                status: "discovered",
                modes: {
                  currentModeId: "build",
                  availableModes: [{ id: "build", label: "Build" }, { id: "plan", label: "Plan" }],
                },
                configOptions: [{
                  id: ACP_PERMISSION_MODE_OPTION_ID,
                  label: "Permissions",
                  type: "select",
                  category: "mode",
                  currentValue: "auto",
                  values: [{ value: "default" }, { value: "auto" }, { value: "yolo" }],
                }],
              }
            : {
                schemaVersion: 1,
                status: "discovered",
                configOptions: [{
                  id: "mode",
                  label: "Mode",
                  type: "select",
                  category: "mode",
                  currentValue: "auto",
                  values: [{ value: "default" }, { value: "auto" }, { value: "plan" }, { value: "yolo" }],
                }],
              };

          const activeTurn = true;
          const setRuntimeOption = scheduler.scheduleFunction(
            async (params: { source: string; optionId: string; value: string }) => {
              if (params.source === "model") {
                return { currentModelId: params.value, updatedAt: Date.now() };
              }
              if (params.source === "mode") {
                return { currentModeId: params.value, updatedAt: Date.now() };
              }
              return { configValues: { [params.optionId]: params.value }, updatedAt: Date.now() };
            },
          );

          const owner = new AcpSessionRuntimeOptions(
            {
              getSession: () => session,
              getInstalledAgent: () => ({
                registryId: isGrok ? "grok" : backend.slice(4),
                runtimeCapabilities: capabilities,
              } as never),
              upsertSession: (next) => {
                session = next;
              },
              acquireClientForSession: async () => ({
                client: {
                  ensureSession: async () => {},
                  setRuntimeOption: async (params) => await setRuntimeOption(params),
                },
                [Symbol.dispose]() {},
              }),
            },
            {
              setThreadExecutionMode: async () => ({
                backend,
                threadId,
                executionMode: "default",
                extraLinkedDirectories: [],
              }),
            },
            async () => {},
            () => ({
              threadHasActiveTurn: () => activeTurn,
              appendPermissionTransition: async () => {},
            }),
          );

          // Reference invariant: across arbitrary interleavings of permission
          // changes, unrelated model/Grok-planning queues, and overlapping
          // in-flight flushes, the effective ceiling (lower of applied session
          // mode and queued/in-flight mode) must NEVER exceed the latest
          // permission target requested by the user.
          let lastRequestedPermission: string = "auto";
          const activeFlushes: Promise<void>[] = [];

          const checkCeiling = () => {
            const sessionRecorded = isGrok
              ? session.acpRuntime?.configValues?.permission_mode
              : session.acpRuntime?.currentModeId ?? session.acpRuntime?.configValues?.mode;
            const sessionLevel = sessionRecorded
              ? (acpNativeAccessLevel(sessionRecorded) ?? "default")
              : "default";
            const queuedOrInflight = owner.getQueuedModeOptionValue(backend, threadId);
            const effectiveCeiling = queuedOrInflight !== undefined
              ? lowerThreadExecutionMode(sessionLevel, acpNativeAccessLevel(queuedOrInflight) ?? "default")
              : sessionLevel;
            const targetLevel = acpNativeAccessLevel(lastRequestedPermission) ?? "default";
            expect(threadExecutionModeRank(effectiveCeiling)).toBeLessThanOrEqual(
              threadExecutionModeRank(targetLevel),
            );
          };

          for (const action of actions) {
            if (action.kind === "queue_permission") {
              await owner.setAcpSessionRuntimeOption({
                backend,
                threadId,
                source: "configOption",
                optionId: permOptionId,
                value: action.value,
              });
              lastRequestedPermission = action.value;
              checkCeiling();
            } else if (action.kind === "queue_model") {
              await owner.setAcpSessionRuntimeOption({
                backend,
                threadId,
                source: "model",
                optionId: "model",
                value: action.value,
              });
              // Unrelated model change must NEVER erase or shadow a queued permission mode!
              checkCeiling();
            } else if (action.kind === "queue_grok_plan" && isGrok) {
              await owner.setAcpSessionRuntimeOption({
                backend,
                threadId,
                source: "mode",
                optionId: "mode",
                value: action.value,
              });
              // Grok planning mode must NEVER erase or shadow queued permission_mode!
              checkCeiling();
            } else if (action.kind === "flush") {
              const flushPromise = owner.flushQueuedAcpRuntimeOptionIfPresent(backend, threadId);
              activeFlushes.push(flushPromise);
              // Mid-flush: BEFORE the scheduled provider call resolves, ceiling must STILL hold!
              checkCeiling();
            }
          }

          let allDone = false;
          void Promise.all(activeFlushes).then(() => {
            allDone = true;
          });
          await drainSchedulerUntil(scheduler, () => allDone);
          checkCeiling();
        },
      ),
      { numRuns: dstRunCount(25) },
    );
  });

  it("regression: preserves a queued permission downgrade when an unrelated model change is queued mid-turn", async () => {
    const backend: AcpBackendId = "acp:antigravity";
    const threadId = "ag-model-overwrite";
    let session: AcpSessionMetadata = {
      backendId: backend,
      sessionId: threadId,
      title: "Antigravity",
      createdAt: 1,
      updatedAt: 1,
      status: "active",
      executionMode: "default",
      acpRuntime: { currentModeId: "auto", configValues: { mode: "auto" }, currentModelId: "model-a", updatedAt: 1 },
    };
    const appliedCalls: Array<{ source: string; optionId: string; value: string }> = [];
    const owner = new AcpSessionRuntimeOptions(
      {
        getSession: () => session,
        getInstalledAgent: () => ({
          registryId: "antigravity",
          runtimeCapabilities: {
            schemaVersion: 1,
            status: "discovered",
            configOptions: [{
              id: "mode",
              label: "Mode",
              type: "select",
              category: "mode",
              currentValue: "auto",
              values: [{ value: "default" }, { value: "auto" }],
            }],
          },
        } as never),
        upsertSession: (next) => {
          session = next;
        },
        acquireClientForSession: async () => ({
          client: {
            ensureSession: async () => {},
            setRuntimeOption: async (params) => {
              appliedCalls.push({ source: params.source, optionId: params.optionId, value: params.value });
              return params.source === "model"
                ? { currentModelId: params.value, updatedAt: 2 }
                : { currentModeId: params.value, configValues: { mode: params.value }, updatedAt: 2 };
            },
          },
          [Symbol.dispose]() {},
        }),
      },
      {
        setThreadExecutionMode: async () => ({
          backend,
          threadId,
          executionMode: "default",
          extraLinkedDirectories: [],
        }),
      },
      async () => {},
      () => ({
        threadHasActiveTurn: () => true,
        appendPermissionTransition: async () => {},
      }),
    );

    await owner.setAcpSessionRuntimeOption({
      backend,
      threadId,
      source: "configOption",
      optionId: "mode",
      value: "default",
    });
    expect(owner.getQueuedModeOptionValue(backend, threadId)).toBe("default");

    // Queuing an unrelated model change mid-turn must NOT erase the queued downgrade.
    await owner.setAcpSessionRuntimeOption({
      backend,
      threadId,
      source: "model",
      optionId: "model",
      value: "model-b",
    });
    expect(owner.getQueuedModeOptionValue(backend, threadId)).toBe("default");

    await owner.flushQueuedAcpRuntimeOptionIfPresent(backend, threadId);
    expect(appliedCalls).toEqual(
      expect.arrayContaining([
        { source: "configOption", optionId: "mode", value: "default" },
        { source: "model", optionId: "model", value: "model-b" },
      ]),
    );
  });

  it("regression: retains downgrade ceiling while queued ACP permission flush is in flight", async () => {
    const backend: AcpBackendId = "acp:antigravity";
    const threadId = "ag-inflight-flush";
    let session: AcpSessionMetadata = {
      backendId: backend,
      sessionId: threadId,
      title: "Antigravity",
      createdAt: 1,
      updatedAt: 1,
      status: "active",
      executionMode: "default",
      acpRuntime: { currentModeId: "auto", configValues: { mode: "auto" }, updatedAt: 1 },
    };
    const gate = Promise.withResolvers<BackendAcpSessionRuntimeState | undefined>();
    const owner = new AcpSessionRuntimeOptions(
      {
        getSession: () => session,
        getInstalledAgent: () => ({
          registryId: "antigravity",
          runtimeCapabilities: {
            schemaVersion: 1,
            status: "discovered",
            configOptions: [{
              id: "mode",
              label: "Mode",
              type: "select",
              category: "mode",
              currentValue: "auto",
              values: [{ value: "default" }, { value: "auto" }],
            }],
          },
        } as never),
        upsertSession: (next) => {
          session = next;
        },
        acquireClientForSession: async () => ({
          client: {
            ensureSession: async () => {},
            setRuntimeOption: async () => await gate.promise,
          },
          [Symbol.dispose]() {},
        }),
      },
      {
        setThreadExecutionMode: async () => ({
          backend,
          threadId,
          executionMode: "default",
          extraLinkedDirectories: [],
        }),
      },
      async () => {},
      () => ({
        threadHasActiveTurn: () => true,
        appendPermissionTransition: async () => {},
      }),
    );

    await owner.setAcpSessionRuntimeOption({
      backend,
      threadId,
      source: "configOption",
      optionId: "mode",
      value: "default",
    });
    const flushPromise = owner.flushQueuedAcpRuntimeOptionIfPresent(backend, threadId);
    // Flush has claimed the queue entry and is awaiting provider confirmation:
    // the downgrade ceiling must STILL be visible until upsertSession lands.
    expect(owner.getQueuedModeOptionValue(backend, threadId)).toBe("default");

    gate.resolve({ currentModeId: "default", configValues: { mode: "default" }, updatedAt: 2 });
    await flushPromise;
    expect(owner.getQueuedModeOptionValue(backend, threadId)).toBeUndefined();
    expect(session.acpRuntime?.currentModeId).toBe("default");
  });

  it("regression: drains ACP runtime options queued mid-flush when the thread is idle", async () => {
    const backend: AcpBackendId = "acp:antigravity";
    const threadId = "ag-idle-drain";
    let session: AcpSessionMetadata = {
      backendId: backend,
      sessionId: threadId,
      title: "Antigravity",
      createdAt: 1,
      updatedAt: 1,
      status: "active",
      executionMode: "default",
      acpRuntime: { currentModeId: "auto", configValues: { mode: "auto" }, updatedAt: 1 },
    };
    let activeTurn = true;
    const firstGate = Promise.withResolvers<BackendAcpSessionRuntimeState | undefined>();
    const appliedValues: string[] = [];
    const owner = new AcpSessionRuntimeOptions(
      {
        getSession: () => session,
        getInstalledAgent: () => ({
          registryId: "antigravity",
          runtimeCapabilities: {
            schemaVersion: 1,
            status: "discovered",
            configOptions: [{
              id: "mode",
              label: "Mode",
              type: "select",
              category: "mode",
              currentValue: "auto",
              values: [{ value: "default" }, { value: "auto" }, { value: "plan" }],
            }],
          },
        } as never),
        upsertSession: (next) => {
          session = next;
        },
        acquireClientForSession: async () => ({
          client: {
            ensureSession: async () => {},
            setRuntimeOption: async (params) => {
              appliedValues.push(params.value);
              if (appliedValues.length === 1) {
                return await firstGate.promise;
              }
              return { currentModeId: params.value, configValues: { mode: params.value }, updatedAt: 3 };
            },
          },
          [Symbol.dispose]() {},
        }),
      },
      {
        setThreadExecutionMode: async () => ({
          backend,
          threadId,
          executionMode: "default",
          extraLinkedDirectories: [],
        }),
      },
      async () => {},
      () => ({
        threadHasActiveTurn: () => activeTurn,
        appendPermissionTransition: async () => {},
      }),
    );

    // Queue a downgrade while a turn is active, then the turn ends and flush begins.
    await owner.setAcpSessionRuntimeOption({
      backend,
      threadId,
      source: "configOption",
      optionId: "mode",
      value: "default",
    });
    activeTurn = false;
    const flushPromise = owner.flushQueuedAcpRuntimeOptionIfPresent(backend, threadId);
    // While the first flush is in flight on an idle thread, user selects "plan".
    await owner.setAcpSessionRuntimeOption({
      backend,
      threadId,
      source: "configOption",
      optionId: "mode",
      value: "plan",
    });

    firstGate.resolve({ currentModeId: "default", configValues: { mode: "default" }, updatedAt: 2 });
    await flushPromise;

    // The mid-flush selection must have been drained rather than stranded on an idle thread.
    expect(appliedValues).toEqual(["default", "plan"]);
    expect(owner.getQueuedModeOptionValue(backend, threadId)).toBeUndefined();
    expect(session.acpRuntime?.currentModeId).toBe("plan");
  });

  it("regression: retains queued executionMode downgrade ceiling while flush is in flight on DesktopBackendRegistry", async () => {
    const gate = Promise.withResolvers<void>();
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "thread/resume"] },
      threads: [{
        id: "codex-inflight",
        source: "codex",
        title: "Codex",
        titleSource: "explicit",
        linkedDirectories: [],
        updatedAt: 1_000,
      }],
    });
    const overlayStore = createOverlayStoreMock({
      overlays: {
        "codex:codex-inflight": {
          backend: "codex",
          threadId: "codex-inflight",
          executionMode: "full-access",
          extraLinkedDirectories: [],
        },
      },
    });
    const origSetMode = overlayStore.setThreadExecutionMode.bind(overlayStore);
    overlayStore.setThreadExecutionMode = vi.fn(async (params) => {
      await gate.promise;
      return await origSetMode(params);
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      acpAgentStore: createAcpAgentStoreMock([]),
      acpSessionStore: createAcpSessionStoreMock([]),
      threadTitleGenerationService: null,
    });
    try {
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: { threadId: "codex-inflight", turnId: "turn-1", turn: { id: "turn-1" } },
        },
      });
      await registry.setThreadExecutionMode({
        backend: "codex",
        threadId: "codex-inflight",
        executionMode: "default",
      });
      expect(await registry.resolveAgentCallerExecutionMode({
        backend: "codex",
        threadId: "codex-inflight",
        turnId: "turn-1",
      })).toBe("default");

      // Complete turn so flush claims the queued downgrade and awaits overlayStore.setThreadExecutionMode
      const turnDone = registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: { threadId: "codex-inflight", turnId: "turn-1", turn: { id: "turn-1", status: "completed", output: [] } },
        },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      // During the in-flight flush window, caller ceiling MUST stay at "default", never reverting to "full-access"!
      expect(await registry.resolveAgentCallerExecutionMode({
        backend: "codex",
        threadId: "codex-inflight",
      })).toBe("default");

      gate.resolve();
      await turnDone;
      await registry.whenQueuedExecutionModeFlushesSettledForTests();
      expect(await registry.resolveAgentCallerExecutionMode({
        backend: "codex",
        threadId: "codex-inflight",
      })).toBe("default");
    } finally {
      gate.resolve();
      await registry.close();
    }
  });

  it("MBT: create_instance_thread never escalates a cached accept-edits default up to native auto when executionMode is omitted", async () => {
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "acp:antigravity" as const,
      threadId: "child",
      workMode: "worktree" as const,
      executionMode: "default" as const,
    }));
    const snapshot = {
      backend: "all",
      fetchedAt: 100,
      unchanged: false,
      threads: [],
      inboxThreadKeys: [],
      directories: [{
        key: "dir:/repo",
        kind: "directory",
        label: "Repo",
        path: nonRepositoryCwd,
        threadKeys: [],
        needsAttentionCount: 0,
        launchpad: {
          backend: "acp:antigravity",
          executionMode: "default",
          workMode: "worktree",
          directoryKey: "dir:/repo",
          directoryKind: "directory",
          directoryLabel: "Repo",
          prompt: "",
          createdAt: 1,
          updatedAt: 2,
        },
      }],
      launchpadDefaults: {
        backend: "acp:antigravity",
        executionMode: "default",
        workMode: "worktree",
      },
    } as unknown as NavigationSnapshot;
    const listBackends = vi.fn(async () => ({
      backends: [{
        kind: "acp:antigravity",
        label: "Antigravity",
        available: true,
        executionModes: [
          { mode: "default", label: "Default", available: true },
          { mode: "full-access", label: "Full Access", available: true },
        ],
        acp: {
          runtime: {
            schemaVersion: 1,
            status: "discovered",
            configOptions: [{
              id: "mode",
              label: "Mode",
              type: "select",
              category: "mode",
              currentValue: "accept-edits",
              values: [
                { value: "default", label: "Default" },
                { value: "accept-edits", label: "Accept Edits" },
                { value: "auto", label: "Auto" },
                { value: "plan", label: "Plan" },
              ],
            }],
          },
        },
      }],
    }));
    const handler = createFederationAgentToolsHandler({
      collectHostInfo: async () => ({
        platform: "darwin",
        osVersion: "25.5.0",
        hostname: "local-mac",
        arch: "arm64",
        cpuCount: 16,
        memoryBytes: 68_719_476_736,
        diskFreeBytes: 512_000_000_000,
        machineId: "mach_local",
      }),
      resolveCallerExecutionMode: async () => "auto" as const,
      runtime: (() => ({
        health: async () => ({
          enabled: true,
          role: "gateway",
          status: "listening",
          instanceId: "pwr_local",
          peers: [],
        }),
        mountCreatedThreadOnTurnViewers: async () => [],
        localBackend: () => ({
          readPopulation: async () => snapshot,
          getNavigationQueryPage: async () => ({
            protocol: 2,
            ownerEpoch: "owner",
            generation: "fixture",
            countsRevision: "rev",
            entries: [],
            directories: snapshot.directories,
            complete: true,
          }),
          getNavigationLaunchpadConfig: async (request: { directoryKey: string }) => ({
            protocol: 2,
            revision: "config",
            directoryKey: request.directoryKey,
            defaults: snapshot.launchpadDefaults,
            launchpad: snapshot.directories[0]?.launchpad,
          }),
          listBackends,
          materializeDirectoryLaunchpad,
        }),
      })) as never,
    });

    const response = await handler({
      operation: "create_instance_thread",
      context: { backend: "codex", threadId: "parent-1", turnId: "turn-1", callId: "call-1" },
      args: { instanceId: "pwr_local", projectKey: "dir:/repo", input: "Run with project default" },
    });
    expect(response).toEqual(expect.objectContaining({ ok: true }));
    // Must preserve the project's cached "accept-edits" default without escalating to "auto"!
    const sentRuntime = (materializeDirectoryLaunchpad.mock.calls[0] as unknown as Array<{ launchpad?: { acpRuntime?: BackendAcpSessionRuntimeState } }>)?.[0]?.launchpad?.acpRuntime;
    expect(sentRuntime?.configValues?.mode).toBe("accept-edits");
    expect(sentRuntime?.currentModeId).not.toBe("auto");
    // Scaling check: exactly one listBackends call for the create_instance_thread request.
    expect(listBackends).toHaveBeenCalledTimes(1);
  });

  it("MBT: promotesDefaultAcpLaunchToAuto agrees with the independent ceiling oracle across arbitrary runtime states", () => {
    const modePool = [
      "default", "Default", "plan", "Plan", "auto", "Auto", "AUTO",
      "accept-edits", "auto_edit", "yolo", "YOLO", "custom_mode",
    ] as const;
    const runtimeArb = fc.option(
      fc.record({
        currentModeId: fc.option(fc.constantFrom(...modePool), { nil: undefined }),
        mode: fc.option(fc.constantFrom(...modePool), { nil: undefined }),
        approvalMode: fc.option(fc.constantFrom(...modePool), { nil: undefined }),
        permissionMode: fc.option(fc.constantFrom(...modePool), { nil: undefined }),
      }).map(({ currentModeId, mode, approvalMode, permissionMode }): BackendAcpSessionRuntimeState => {
        const configValues: Record<string, string> = {};
        if (mode !== undefined) configValues.mode = mode;
        if (approvalMode !== undefined) configValues["approval-mode"] = approvalMode;
        if (permissionMode !== undefined) configValues.permission_mode = permissionMode;
        return {
          ...(currentModeId !== undefined ? { currentModeId } : {}),
          ...(Object.keys(configValues).length > 0 ? { configValues } : {}),
          updatedAt: 1,
        };
      }),
      { nil: undefined },
    );

    fc.assert(
      fc.property(
        fc.constantFrom<AppServerBackendKind>("acp:antigravity", "acp:kimi", "acp:qwen", "acp:grok"),
        runtimeArb,
        runtimeArb,
        fc.option(fc.constantFrom<ThreadExecutionMode>(...MODES), { nil: undefined }),
        (backend, requestedRuntime, effectiveRuntime, maxExecutionMode) => {
          const promoted = promotesDefaultAcpLaunchToAuto({
            backend,
            requestedRuntime,
            effectiveRuntime,
            runtimeCapabilities: undefined,
            maxExecutionMode,
          });
          const effectiveReq = acpRecordedNativeRequiredExecutionMode({
            backend,
            acpRuntime: effectiveRuntime,
            runtimeCapabilities: undefined,
          });
          // Universal safety invariant: under maxExecutionMode="default", ANY effective
          // native mode requiring > "default" MUST be rejected regardless of requestedRuntime.
          if (maxExecutionMode === "default" && effectiveReq && effectiveReq !== "default") {
            expect(promoted).toBe(true);
          }
          // Under any ceiling, plan/default/unrecorded NEVER triggers promotion refusal.
          if (!effectiveReq || effectiveReq === "default") {
            expect(promoted).toBe(false);
          }
          // Monotonicity in maxExecutionMode: a higher ceiling must never reject
          // a launch that a lower ceiling accepts.
          if (maxExecutionMode === "auto" && !promoted) {
            expect(promotesDefaultAcpLaunchToAuto({
              backend,
              requestedRuntime,
              effectiveRuntime,
              runtimeCapabilities: undefined,
              maxExecutionMode: "full-access",
            })).toBe(false);
          }
        },
      ),
      { numRuns: dstRunCount(100) },
    );

    // Deterministic monotonicity regression: full-access caller with omitted
    // requestedRuntime launching an ACP backend defaulting to accept-edits/auto.
    for (const effectiveMode of ["auto", "accept-edits"]) {
      expect(promotesDefaultAcpLaunchToAuto({
        backend: "acp:qwen",
        requestedRuntime: undefined,
        effectiveRuntime: { currentModeId: effectiveMode, updatedAt: 1 },
        runtimeCapabilities: undefined,
        maxExecutionMode: "auto",
      })).toBe(false);
      expect(promotesDefaultAcpLaunchToAuto({
        backend: "acp:qwen",
        requestedRuntime: undefined,
        effectiveRuntime: { currentModeId: effectiveMode, updatedAt: 1 },
        runtimeCapabilities: undefined,
        maxExecutionMode: "full-access",
      })).toBe(false);
      // Full-access native mode on a Default launch is still blocked.
      expect(promotesDefaultAcpLaunchToAuto({
        backend: "acp:qwen",
        requestedRuntime: undefined,
        effectiveRuntime: { currentModeId: "yolo", updatedAt: 1 },
        runtimeCapabilities: undefined,
        maxExecutionMode: "full-access",
      })).toBe(true);
    }
  });

  it("scaling: acpRecordedNativeRequiredExecutionMode stays linear with large configOptions catalogs (O(n))", () => {
    const measureCatalog = (n: number) => {
      let optionReads = 0;
      let valueReads = 0;
      const rawOptions = Array.from({ length: n }, (_, index) => ({
        id: `mode_opt_${index}`,
        label: `Mode ${index}`,
        type: "select" as const,
        category: "mode" as const,
        currentValue: "default",
        values: [{ value: "default" }, { value: "auto" }],
      }));
      const configOptions = new Proxy(rawOptions, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) {
            optionReads += 1;
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const rawConfigValues = Object.fromEntries(
        rawOptions.map((option, index) => [
          option.id,
          index === n - 1 ? "auto" : index % 2 === 0 ? `mode_val_${index}` : "default",
        ]),
      );
      const configValues = new Proxy(rawConfigValues, {
        get(target, prop, receiver) {
          if (typeof prop === "string") {
            valueReads += 1;
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const runtime: BackendAcpSessionRuntimeState = { configValues, updatedAt: 1 };
      const caps: BackendAcpRuntimeCapabilities = {
        schemaVersion: 1,
        status: "discovered",
        configOptions,
      };
      const modes = acpRecordedNativeModes({
        backend: "acp:kimi",
        acpRuntime: runtime,
        runtimeCapabilities: caps,
      });
      const required = acpRecordedNativeRequiredExecutionMode({
        backend: "acp:kimi",
        acpRuntime: runtime,
        runtimeCapabilities: caps,
      });
      return { modes, required, optionReads, valueReads };
    };

    const measurements = [10, 40, 160, 640].map((size) => ({
      size,
      ...measureCatalog(size),
    }));
    for (const entry of measurements) {
      expect(entry.required).toBe("auto");
      // Distinct values: n/2 distinct mode_val_*, plus "default", plus "auto".
      expect(entry.modes.length).toBe(entry.size / 2 + 2);
      // Two calls (acpRecordedNativeModes + acpRecordedNativeRequiredExecutionMode):
      // each scans configOptions twice (permission-mode lookup + mode-id collection)
      // and reads each mode key at most once.
      expect(entry.optionReads).toBeLessThanOrEqual(entry.size * 4 + 8);
      expect(entry.valueReads).toBeLessThanOrEqual(entry.size * 2 + 16);
    }
    for (let i = 1; i < measurements.length; i += 1) {
      const prev = measurements[i - 1]!;
      const curr = measurements[i]!;
      // Size quadruples (4x) at each step; linear work grows <= 4.5x (O(n^2) would be ~16x).
      expect(curr.optionReads / prev.optionReads).toBeLessThanOrEqual(4.5);
      expect(curr.valueReads / prev.valueReads).toBeLessThanOrEqual(4.5);
    }
  });
});
