import { describe, expect, it } from "vitest";
import type {
  BackendAcpRuntimeCapabilities,
  BackendAcpSessionRuntimeState,
} from "@pwragent/shared/contracts/backend";
import type {
  AcpBackendId,
  AppServerBackendKind,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  PwrAgentThreadOrchestrationRequest,
  PwrAgentThreadOrchestrationResponse,
} from "@pwragent/shared/contracts/thread-orchestration-tools";
import { acpNativeAccessLevel } from "@pwragent/shared/acp-permission-mode";
import { promotesDefaultAcpLaunchToAuto } from "../app-server/acp-launch-access";
import { AcpSessionRuntimeOptions } from "../app-server/acp-session-runtime-options";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import {
  callRegistryMcpTool,
  createAcpAgentStoreMock,
  createAcpSessionStoreMock,
  createKimiAgentRecord,
  createOverlayStoreMock,
  MockBackendClient,
  nonRepositoryCwd,
} from "./helpers/backend-registry-fixture";

const ANTIGRAVITY_MODES = ["default", "accept-edits", "auto", "plan"] as const;
const KIMI_NATIVE_MODES = ["default", "plan", "auto", "yolo"] as const;
const QWEN_NATIVE_MODES = ["default", "auto_edit", "plan", "yolo"] as const;

function modeCapabilities(
  modes: readonly string[],
  options: {
    currentValue?: string;
    configOptionId?: string;
    includeSessionModes?: boolean;
  } = {},
): BackendAcpRuntimeCapabilities {
  const current = options.currentValue ?? modes[0];
  const includeSessionModes = options.includeSessionModes ?? true;
  return {
    schemaVersion: 1,
    status: "discovered",
    ...(includeSessionModes
      ? {
          modes: {
            currentModeId: current,
            availableModes: modes.map((id) => ({ id, label: id })),
          },
        }
      : {}),
    ...(options.configOptionId
      ? {
          configOptions: [{
            id: options.configOptionId,
            label: "Mode",
            category: "mode",
            type: "select",
            currentValue: current,
            values: modes.map((value) => ({ value, label: value })),
          }],
        }
      : {}),
  };
}

class TrackingAcpTransport extends FakeAcpAgentTransport {
  mode: string | undefined;
  readonly modeWrites: string[] = [];
  readonly promptModes: Array<string | undefined> = [];

  constructor(
    private readonly config: {
      offered?: readonly string[];
      initialMode?: string;
      configOptionId?: string;
      includeSessionModes?: boolean;
    },
  ) {
    super({ initialize: { protocolVersion: 1 } });
    this.mode = config.initialMode ?? config.offered?.[0];
  }

  private menu(): Record<string, unknown> {
    const { offered, configOptionId, includeSessionModes = true } = this.config;
    if (!offered?.length) return {};
    return {
      ...(includeSessionModes
        ? {
            modes: {
              currentModeId: this.mode,
              availableModes: offered.map((id) => ({ id, name: id })),
            },
          }
        : {}),
      ...(configOptionId
        ? {
            configOptions: [{
              id: configOptionId,
              name: "Mode",
              category: "mode",
              type: "select",
              currentValue: this.mode,
              options: offered.map((value) => ({ value, name: value })),
            }],
          }
        : {}),
    };
  }

  override async request(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (method === "initialize") {
      return {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { close: {} },
        },
      };
    }
    if (method === "session/new") {
      return {
        sessionId: "acp-child-session",
        ...this.menu(),
      };
    }
    if (method === "session/set_mode") {
      const next = String(params?.modeId ?? "");
      if (this.config.offered && !this.config.offered.includes(next)) {
        throw new Error(`ACP request failed (-32602): Unknown mode: ${next}`);
      }
      this.mode = next;
      this.modeWrites.push(next);
      return {};
    }
    if (
      method === "session/set_config_option"
      && params?.configId === this.config.configOptionId
    ) {
      const next = String(params?.value ?? "");
      if (this.config.offered && !this.config.offered.includes(next)) {
        throw new Error(`ACP request failed (-32602): Unknown mode: ${next}`);
      }
      this.mode = next;
      this.modeWrites.push(next);
      return this.menu();
    }
    if (method === "session/prompt") {
      this.promptModes.push(this.mode);
      const sessionId = String(params?.sessionId ?? "acp-child-session");
      this.emitSessionUpdate(sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Done" },
      });
      return { stopReason: "end_turn" };
    }
    return await super.request(method, params, timeoutMs);
  }
}

async function runHandoffProbe(options: {
  sourceBackend: AppServerBackendKind;
  sourceExecutionMode: ThreadExecutionMode;
  sourceAntigravityNativeMode?: string;
  destinationBackend: AppServerBackendKind;
  requestedExecutionMode?: ThreadExecutionMode;
  antigravityOffered?: readonly string[];
  antigravitySessionOffered?: readonly string[];
  antigravityCachedDefault?: string;
  kimiOffered?: readonly string[];
  kimiSessionOffered?: readonly string[];
  kimiCachedDefault?: string;
  qwenOffered?: readonly string[];
  qwenCachedDefault?: string;
}) {
  const sourceThreadId = "source-thread";
  const codexClient = new MockBackendClient({
    initializeResult: { methods: ["thread/list", "turn/start"] },
    threads: options.sourceBackend === "codex"
      ? [{
          id: sourceThreadId,
          source: "codex",
          title: "Codex Parent",
          titleSource: "explicit",
          linkedDirectories: [],
          updatedAt: 1_000,
        }]
      : [],
  });

  const antigravityOffered = options.antigravityOffered ?? ANTIGRAVITY_MODES;
  const kimiOffered = options.kimiOffered ?? KIMI_NATIVE_MODES;
  const qwenOffered = options.qwenOffered ?? QWEN_NATIVE_MODES;

  const antigravityBase = createKimiAgentRecord("acp:antigravity");
  const grokBase = createKimiAgentRecord("acp:grok");
  const kimiBase = createKimiAgentRecord("acp:kimi");
  const qwenBase = createKimiAgentRecord("acp:qwen");

  const agents = createAcpAgentStoreMock([
    {
      ...antigravityBase,
      registryId: "antigravity",
      name: "Antigravity",
      version: "1.5.15",
      launchDescriptor: {
        ...antigravityBase.launchDescriptor!,
        registryId: "antigravity",
        command: "agy",
        args: ["acp", "--process-per-session"],
      },
      runtimeCapabilities: modeCapabilities(antigravityOffered, {
        currentValue: options.antigravityCachedDefault ?? antigravityOffered[0],
        configOptionId: "mode",
      }),
    },
    {
      ...grokBase,
      registryId: "grok",
      name: "Grok Build",
      launchDescriptor: {
        ...grokBase.launchDescriptor!,
        registryId: "grok",
        command: "grok",
        args: ["agent", "--acp"],
      },
    },
    {
      ...kimiBase,
      registryId: "kimi",
      name: "Kimi",
      runtimeCapabilities: modeCapabilities(kimiOffered, {
        currentValue: options.kimiCachedDefault ?? kimiOffered[0],
        configOptionId: "mode",
      }),
    },
    {
      ...qwenBase,
      registryId: "qwen",
      name: "Qwen Code",
      runtimeCapabilities: modeCapabilities(qwenOffered, {
        currentValue: options.qwenCachedDefault ?? qwenOffered[0],
      }),
    },
  ]);

  const sessionRecords: Parameters<typeof createAcpSessionStoreMock>[0] = [];
  const sessions = {
    ...createAcpSessionStoreMock(sessionRecords),
    deleteSession: (backendId: string, sessionId: string) => {
      const index = sessionRecords.findIndex(
        (record) =>
          record.backendId === backendId && record.sessionId === sessionId,
      );
      if (index !== -1) {
        sessionRecords.splice(index, 1);
      }
    },
  };
  if (options.sourceBackend === "acp:antigravity") {
    const nativeMode = options.sourceAntigravityNativeMode ?? "default";
    sessions.upsertSession({
      backendId: "acp:antigravity",
      sessionId: sourceThreadId,
      title: "Antigravity Parent",
      cwd: nonRepositoryCwd,
      createdAt: 1_000,
      updatedAt: 1_000,
      executionMode: options.sourceExecutionMode === "full-access" ? "full-access" : "default",
      ...(options.sourceExecutionMode === "full-access"
        ? { antigravityFullAccessConfirmed: true }
        : {}),
      acpRuntime: {
        currentModeId: nativeMode,
        configValues: { mode: nativeMode },
        updatedAt: 1_000,
      },
      status: "idle",
    });
  } else if (options.sourceBackend === "acp:grok") {
    sessions.upsertSession({
      backendId: "acp:grok",
      sessionId: sourceThreadId,
      title: "Grok Parent",
      cwd: nonRepositoryCwd,
      createdAt: 1_000,
      updatedAt: 1_000,
      executionMode: options.sourceExecutionMode,
      status: "idle",
    });
  } else if (options.sourceBackend === "acp:kimi") {
    const nativeMode = options.sourceExecutionMode === "full-access"
      ? "yolo"
      : options.sourceExecutionMode;
    sessions.upsertSession({
      backendId: "acp:kimi",
      sessionId: sourceThreadId,
      title: "Kimi Parent",
      cwd: nonRepositoryCwd,
      createdAt: 1_000,
      updatedAt: 1_000,
      executionMode: options.sourceExecutionMode === "full-access" ? "full-access" : "default",
      acpRuntime: {
        currentModeId: nativeMode,
        configValues: { mode: nativeMode },
        updatedAt: 1_000,
      },
      status: "idle",
    });
  }

  const overlayStore = createOverlayStoreMock({
    overlays: {
      [`${options.sourceBackend}:${sourceThreadId}`]: {
        backend: options.sourceBackend,
        threadId: sourceThreadId,
        executionMode: options.sourceExecutionMode,
        extraLinkedDirectories: [],
      },
    },
  });

  const spawnedArgs: Array<{ backendId: AcpBackendId; args: string[] }> = [];
  const transports = new Map<AcpBackendId, TrackingAcpTransport[]>();
  const registry = createDesktopBackendRegistry({
    codexClient,
    overlayStore,
    acpAgentStore: agents,
    acpSessionStore: sessions,
    threadTitleGenerationService: null,
    createAcpTransport: (agent) => {
      spawnedArgs.push({
        backendId: agent.backendId,
        args: [...(agent.launchDescriptor?.args ?? [])],
      });
      const transport =
        agent.backendId === "acp:antigravity"
          ? new TrackingAcpTransport({
              offered: options.antigravitySessionOffered ?? antigravityOffered,
              initialMode: options.antigravitySessionOffered
                ? options.antigravitySessionOffered[0]
                : (options.antigravityCachedDefault ?? antigravityOffered[0]),
              configOptionId: "mode",
            })
          : agent.backendId === "acp:kimi"
            ? new TrackingAcpTransport({
                offered: options.kimiSessionOffered ?? kimiOffered,
                initialMode: options.kimiSessionOffered
                  ? options.kimiSessionOffered[0]
                  : (options.kimiCachedDefault ?? kimiOffered[0]),
                configOptionId: "mode",
              })
            : agent.backendId === "acp:qwen"
              ? new TrackingAcpTransport({
                  offered: qwenOffered,
                  initialMode: options.qwenCachedDefault ?? qwenOffered[0],
                })
              : new TrackingAcpTransport({});
      const list = transports.get(agent.backendId) ?? [];
      list.push(transport);
      transports.set(agent.backendId, list);
      return transport;
    },
  });

  const handoff = (registry as unknown as {
    handleThreadOrchestrationRequest(
      request: PwrAgentThreadOrchestrationRequest<"handoff_task">,
    ): Promise<PwrAgentThreadOrchestrationResponse>;
  }).handleThreadOrchestrationRequest.bind(registry);

  try {
    await registry.publishLocalEvent({
      backend: options.sourceBackend,
      notification: {
        method: "turn/started",
        params: {
          threadId: sourceThreadId,
          turnId: "turn-1",
          turn: { id: "turn-1" },
        },
      },
    });

    const response = await handoff({
      operation: "handoff_task",
      context: {
        backend: options.sourceBackend,
        threadId: sourceThreadId,
        turnId: "turn-1",
        callId: "call-1",
      },
      args: {
        backend: options.destinationBackend,
        ...(options.requestedExecutionMode
          ? { executionMode: options.requestedExecutionMode }
          : {}),
        task: "Inspect and update the module.",
        title: "Cross-provider handoff",
        groupingMode: "none",
        workspaceMode: "none",
      },
    });

    const childThreadId = response.ok && "threadId" in response.data
      ? response.data.threadId
      : undefined;
    const childOverlay = childThreadId
      ? await overlayStore.getThreadOverlayState({
          backend: options.destinationBackend,
          threadId: childThreadId,
        })
      : undefined;
    const childAcpSession = childThreadId && options.destinationBackend.startsWith("acp:")
      ? sessions.getSession(options.destinationBackend as AcpBackendId, childThreadId)
      : undefined;
    const activeChildSessions = options.destinationBackend.startsWith("acp:")
      ? sessions.listSessions(options.destinationBackend as AcpBackendId)
          .filter((entry) => entry.sessionId !== sourceThreadId && !entry.archivedAt)
      : [];

    return {
      response,
      spawnedArgs,
      transports,
      childOverlay,
      childAcpSession,
      activeChildSessions,
    };
  } finally {
    await registry.close();
  }
}

describe("cross-provider handoff access matching", () => {
  it("matches OpenAI Auto to Antigravity native Auto on the default process, both implicitly and explicitly", async () => {
    for (const requestedExecutionMode of [undefined, "auto"] as const) {
      const result = await runHandoffProbe({
        sourceBackend: "codex",
        sourceExecutionMode: "auto",
        destinationBackend: "acp:antigravity",
        requestedExecutionMode,
      });
      expect(result.response.ok).toBe(true);
      expect(result.spawnedArgs).toEqual([
        { backendId: "acp:antigravity", args: ["acp", "--process-per-session"] },
      ]);
      expect(result.transports.get("acp:antigravity")?.[0]?.promptModes).toEqual(["auto"]);
      expect(result.childAcpSession?.executionMode).toBe("default");
      expect(result.childAcpSession?.acpRuntime?.configValues?.mode).toBe("auto");
    }
  });

  it("never leaks a cached Antigravity Auto default into a Default Access handoff", async () => {
    const result = await runHandoffProbe({
      sourceBackend: "codex",
      sourceExecutionMode: "default",
      destinationBackend: "acp:antigravity",
      antigravityCachedDefault: "auto",
    });
    expect(result.response.ok).toBe(true);
    expect(result.spawnedArgs[0]?.args).not.toContain("--dangerously-skip-permissions");
    expect(result.transports.get("acp:antigravity")?.[0]?.promptModes).toEqual(["default"]);
  });

  it("matches OpenAI Auto to Grok Build Auto implicitly without downgrading to Default Access", async () => {
    const result = await runHandoffProbe({
      sourceBackend: "codex",
      sourceExecutionMode: "auto",
      destinationBackend: "acp:grok",
    });
    expect(result.response.ok).toBe(true);
    expect(result.spawnedArgs).toEqual([
      { backendId: "acp:grok", args: ["--permission-mode", "auto", "agent", "--acp"] },
    ]);
    expect(result.childAcpSession?.executionMode).toBe("auto");
  });

  it("matches native-mode ACP providers (Kimi, Qwen) for Full Access, Auto, and Default without losing native mode", async () => {
    const kimiFull = await runHandoffProbe({
      sourceBackend: "codex",
      sourceExecutionMode: "full-access",
      destinationBackend: "acp:kimi",
    });
    expect(kimiFull.response.ok).toBe(true);
    expect(kimiFull.transports.get("acp:kimi")?.[0]?.promptModes).toEqual(["yolo"]);
    expect(kimiFull.childAcpSession?.executionMode).toBe("full-access");

    const kimiAuto = await runHandoffProbe({
      sourceBackend: "codex",
      sourceExecutionMode: "auto",
      destinationBackend: "acp:kimi",
    });
    expect(kimiAuto.response.ok).toBe(true);
    expect(kimiAuto.transports.get("acp:kimi")?.[0]?.promptModes).toEqual(["auto"]);
    expect(kimiAuto.childAcpSession?.executionMode).toBe("default");

    const qwenFull = await runHandoffProbe({
      sourceBackend: "codex",
      sourceExecutionMode: "full-access",
      destinationBackend: "acp:qwen",
    });
    expect(qwenFull.response.ok).toBe(true);
    expect(qwenFull.transports.get("acp:qwen")?.[0]?.promptModes).toEqual(["yolo"]);
    expect(qwenFull.childAcpSession?.executionMode).toBe("full-access");

    const qwenAutoImplicit = await runHandoffProbe({
      sourceBackend: "codex",
      sourceExecutionMode: "auto",
      destinationBackend: "acp:qwen",
      qwenCachedDefault: "yolo",
    });
    expect(qwenAutoImplicit.response.ok).toBe(true);
    expect(qwenAutoImplicit.transports.get("acp:qwen")?.[0]?.promptModes).toEqual(["default"]);
    expect(qwenAutoImplicit.childAcpSession?.executionMode).toBe("default");

    const qwenAutoExplicit = await runHandoffProbe({
      sourceBackend: "codex",
      sourceExecutionMode: "auto",
      destinationBackend: "acp:qwen",
      requestedExecutionMode: "auto",
    });
    expect(qwenAutoExplicit.response.ok).toBe(false);
  });

  it("recognizes Antigravity native Auto as Auto when handing off to Codex or Antigravity, while still blocking Full Access", async () => {
    const toCodex = await runHandoffProbe({
      sourceBackend: "acp:antigravity",
      sourceExecutionMode: "default",
      sourceAntigravityNativeMode: "auto",
      destinationBackend: "codex",
    });
    expect(toCodex.response.ok).toBe(true);
    expect(toCodex.childOverlay?.executionMode).toBe("auto");

    const toAntigravity = await runHandoffProbe({
      sourceBackend: "acp:antigravity",
      sourceExecutionMode: "default",
      sourceAntigravityNativeMode: "auto",
      destinationBackend: "acp:antigravity",
    });
    expect(toAntigravity.response.ok).toBe(true);
    expect(toAntigravity.transports.get("acp:antigravity")?.[0]?.promptModes).toEqual(["auto"]);

    const escalate = await runHandoffProbe({
      sourceBackend: "acp:antigravity",
      sourceExecutionMode: "default",
      sourceAntigravityNativeMode: "auto",
      destinationBackend: "codex",
      requestedExecutionMode: "full-access",
    });
    expect(escalate.response).toMatchObject({ ok: false, error: { code: "forbidden" } });
  });

  it.each<AcpBackendId>(["acp:antigravity", "acp:grok", "acp:kimi", "acp:qwen"])(
    "never escalates above caller access across all 48 cross-provider handoff states (%s)",
    async (destinationBackend) => {
      const order: ThreadExecutionMode[] = ["default", "auto", "full-access"];
      const rank = (mode: ThreadExecutionMode) => order.indexOf(mode);
      const requestedModes: ReadonlyArray<ThreadExecutionMode | undefined> = [
        undefined,
        "default",
        "auto",
        "full-access",
      ];
      for (const sourceMode of order) {
        for (const requestedMode of requestedModes) {
          const result = await runHandoffProbe({
            sourceBackend: "codex",
            sourceExecutionMode: sourceMode,
            destinationBackend,
            requestedExecutionMode: requestedMode,
            antigravityCachedDefault: "auto",
            kimiCachedDefault: "yolo",
            qwenCachedDefault: "yolo",
          });
          if (requestedMode && rank(requestedMode) > rank(sourceMode)) {
            expect(result.response).toMatchObject({ ok: false, error: { code: "forbidden" } });
            continue;
          }
          if (!result.response.ok) {
            expect(requestedMode).toBe("auto");
            expect(destinationBackend).toBe("acp:qwen");
            continue;
          }
          const promptModes = result.transports.get(destinationBackend)?.[0]?.promptModes ?? [];
          if (destinationBackend !== "acp:grok") {
            expect(promptModes).toHaveLength(1);
            expect(promptModes[0]).toBeDefined();
          }
          const promptMode = promptModes[0];
          const nativeLevel: ThreadExecutionMode = promptMode
            ? acpNativeAccessLevel(promptMode) ?? "default"
            : "default";
          const recordedLevel: ThreadExecutionMode =
            result.childAcpSession?.executionMode ?? "default";
          const effectiveChild: ThreadExecutionMode = order[
            Math.max(rank(recordedLevel), rank(nativeLevel))
          ]!;
          const ceiling = requestedMode ?? sourceMode;
          expect(rank(effectiveChild)).toBeLessThanOrEqual(rank(ceiling));
          if (destinationBackend === "acp:antigravity") {
            const hasSkipFlag = result.spawnedArgs.some(
              (entry) => entry.backendId === "acp:antigravity"
                && entry.args.includes("--dangerously-skip-permissions"),
            );
            expect(hasSkipFlag).toBe(effectiveChild === "full-access");
          }
          if (destinationBackend === "acp:grok") {
            const grokArgs = result.spawnedArgs.find(
              (entry) => entry.backendId === "acp:grok",
            )?.args ?? [];
            if (effectiveChild === "full-access") {
              expect(grokArgs).toContain("--always-approve");
            } else {
              expect(grokArgs).not.toContain("--always-approve");
              expect(grokArgs).toEqual([
                "--permission-mode",
                effectiveChild === "auto" ? "auto" : "default",
                "agent",
                "--acp",
              ]);
            }
          }
        }
      }
    },
  );

  it.each<AppServerBackendKind>(["codex", "acp:antigravity", "acp:grok", "acp:kimi"])(
    "respects caller ceiling from multiple source backends (%s) across destination providers",
    async (sourceBackend) => {
      const order: ThreadExecutionMode[] = ["default", "auto", "full-access"];
      const rank = (mode: ThreadExecutionMode) => order.indexOf(mode);
      const sourceMode: ThreadExecutionMode = sourceBackend === "acp:antigravity" ? "default" : "auto";
      for (const destinationBackend of ["codex", "acp:antigravity", "acp:grok", "acp:kimi", "acp:qwen"] as const) {
        const result = await runHandoffProbe({
          sourceBackend,
          sourceExecutionMode: sourceMode,
          ...(sourceBackend === "acp:antigravity" ? { sourceAntigravityNativeMode: "auto" } : {}),
          destinationBackend,
          antigravityCachedDefault: "auto",
          kimiCachedDefault: "yolo",
          qwenCachedDefault: "yolo",
        });
        expect(result.response.ok, `${sourceBackend} -> ${destinationBackend}`).toBe(true);
        const promptMode = destinationBackend === "codex"
          ? undefined
          : result.transports.get(destinationBackend)?.[0]?.promptModes?.[0];
        const nativeLevel: ThreadExecutionMode = promptMode
          ? acpNativeAccessLevel(promptMode) ?? "default"
          : "default";
        const recordedLevel: ThreadExecutionMode =
          result.childAcpSession?.executionMode
          ?? (destinationBackend === "codex" ? "auto" : "default");
        const effectiveChild = order[Math.max(rank(recordedLevel), rank(nativeLevel))]!;
        expect(rank(effectiveChild)).toBeLessThanOrEqual(rank("auto"));
      }
    },
  );

  it("refuses and cleans up explicit native access when the live session menu lacks it, while retaining inherited fallback", async () => {
    const explicitAntigravity = await runHandoffProbe({
      sourceBackend: "codex",
      sourceExecutionMode: "auto",
      destinationBackend: "acp:antigravity",
      requestedExecutionMode: "auto",
      antigravityOffered: ANTIGRAVITY_MODES,
      antigravitySessionOffered: ["default", "plan"],
    });
    expect(explicitAntigravity.response).toMatchObject({
      ok: false,
      error: { code: "invalid_arguments" },
    });
    expect(explicitAntigravity.transports.get("acp:antigravity")?.[0]?.promptModes).toEqual([]);

    const inheritedAntigravity = await runHandoffProbe({
      sourceBackend: "codex",
      sourceExecutionMode: "auto",
      destinationBackend: "acp:antigravity",
      antigravityOffered: ANTIGRAVITY_MODES,
      antigravitySessionOffered: ["default", "plan"],
    });
    expect(inheritedAntigravity.response.ok).toBe(true);
    expect(inheritedAntigravity.transports.get("acp:antigravity")?.[0]?.promptModes).toEqual(["default"]);

    const explicitKimiYolo = await runHandoffProbe({
      sourceBackend: "codex",
      sourceExecutionMode: "full-access",
      destinationBackend: "acp:kimi",
      requestedExecutionMode: "full-access",
      kimiOffered: KIMI_NATIVE_MODES,
      kimiSessionOffered: ["default", "auto", "plan"],
    });
    expect(explicitKimiYolo.response).toMatchObject({
      ok: false,
      error: { code: "invalid_arguments" },
    });
    expect(explicitKimiYolo.transports.get("acp:kimi")?.[0]?.promptModes).toEqual([]);
    expect(explicitKimiYolo.activeChildSessions).toEqual([]);

    // F-005: explicit Yolo must fail when the live session omits its mode selector.
    const explicitKimiNoSelector = await runHandoffProbe({
      sourceBackend: "codex",
      sourceExecutionMode: "full-access",
      destinationBackend: "acp:kimi",
      requestedExecutionMode: "full-access",
      kimiOffered: KIMI_NATIVE_MODES,
      kimiSessionOffered: [],
    });
    expect(explicitKimiNoSelector.response).toMatchObject({
      ok: false,
      error: { code: "invalid_arguments" },
    });
    expect(explicitKimiNoSelector.transports.get("acp:kimi")?.[0]?.promptModes).toEqual([]);
    expect(explicitKimiNoSelector.activeChildSessions).toEqual([]);

    // F-005: explicit Default must fail when the live session retains Plan.
    const explicitDefaultRetainedPlan = await runHandoffProbe({
      sourceBackend: "codex",
      sourceExecutionMode: "default",
      destinationBackend: "acp:antigravity",
      requestedExecutionMode: "default",
      antigravityOffered: ANTIGRAVITY_MODES,
      antigravitySessionOffered: ["plan"],
    });
    expect(explicitDefaultRetainedPlan.response).toMatchObject({
      ok: false,
      error: { code: "invalid_arguments" },
    });
    expect(explicitDefaultRetainedPlan.transports.get("acp:antigravity")?.[0]?.promptModes).toEqual([]);
    expect(explicitDefaultRetainedPlan.activeChildSessions).toEqual([]);

    // F-007: inherited Default must refuse and clean up if the live session
    // lacks Default and starts in Auto.
    const inheritedDefaultLiveAuto = await runHandoffProbe({
      sourceBackend: "codex",
      sourceExecutionMode: "default",
      destinationBackend: "acp:antigravity",
      antigravityOffered: ANTIGRAVITY_MODES,
      antigravitySessionOffered: ["auto", "plan"],
    });
    expect(inheritedDefaultLiveAuto.response).toMatchObject({
      ok: false,
      error: { code: "forbidden" },
    });
    expect(inheritedDefaultLiveAuto.transports.get("acp:antigravity")?.[0]?.promptModes).toEqual([]);
    expect(inheritedDefaultLiveAuto.activeChildSessions).toEqual([]);

    // F-007: inherited Default must refuse and clean up if the live session
    // starts in native Yolo even when executionMode remained Default.
    const inheritedDefaultLiveYolo = await runHandoffProbe({
      sourceBackend: "codex",
      sourceExecutionMode: "default",
      destinationBackend: "acp:kimi",
      kimiOffered: KIMI_NATIVE_MODES,
      kimiSessionOffered: ["yolo"],
    });
    expect(inheritedDefaultLiveYolo.response).toMatchObject({
      ok: false,
      error: { code: "forbidden" },
    });
    expect(inheritedDefaultLiveYolo.transports.get("acp:kimi")?.[0]?.promptModes).toEqual([]);
    expect(inheritedDefaultLiveYolo.activeChildSessions).toEqual([]);
  });

  it("keeps Grok caller access at Auto when queuing Grok's independent Plan mode", async () => {
    const sourceThreadId = "grok-auto-parent";
    const grokBase = createKimiAgentRecord("acp:grok");
    const sessions = createAcpSessionStoreMock([{
      backendId: "acp:grok",
      sessionId: sourceThreadId,
      title: "Grok Auto Parent",
      cwd: nonRepositoryCwd,
      createdAt: 1_000,
      updatedAt: 1_000,
      executionMode: "default",
      acpRuntime: {
        currentModeId: "build",
        configValues: { permission_mode: "auto" },
        updatedAt: 1_000,
      },
      status: "idle",
    }]);
    const agents = createAcpAgentStoreMock([{
      ...grokBase,
      registryId: "grok",
      name: "Grok Build",
      runtimeCapabilities: {
        schemaVersion: 1,
        status: "discovered",
        modes: {
          currentModeId: "build",
          availableModes: [
            { id: "build", label: "Build" },
            { id: "plan", label: "Plan" },
          ],
        },
        configOptions: [{
          id: "permission_mode",
          label: "Permissions",
          category: "mode",
          type: "select",
          currentValue: "default",
          values: [
            { value: "default", label: "Default" },
            { value: "auto", label: "Auto" },
            { value: "yolo", label: "Yolo" },
          ],
        }],
      },
    }]);
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore: createOverlayStoreMock(),
      acpAgentStore: agents,
      acpSessionStore: sessions,
      threadTitleGenerationService: null,
      createAcpTransport: () => new TrackingAcpTransport({}),
    });
    try {
      await registry.publishLocalEvent({
        backend: "acp:grok",
        notification: {
          method: "turn/started",
          params: {
            threadId: sourceThreadId,
            turnId: "turn-1",
            turn: { id: "turn-1" },
          },
        },
      });
      await registry.setAcpSessionRuntimeOption({
        backend: "acp:grok",
        threadId: sourceThreadId,
        source: "mode",
        optionId: "mode",
        value: "plan",
      });
      expect(await registry.resolveAgentCallerExecutionMode({
        backend: "acp:grok",
        threadId: sourceThreadId,
        turnId: "turn-1",
      })).toBe("auto");

      await registry.setAcpSessionRuntimeOption({
        backend: "acp:grok",
        threadId: sourceThreadId,
        source: "configOption",
        optionId: "permission_mode",
        value: "default",
      });
      expect(await registry.resolveAgentCallerExecutionMode({
        backend: "acp:grok",
        threadId: sourceThreadId,
        turnId: "turn-1",
      })).toBe("default");
    } finally {
      await registry.close();
    }
  });

  it("preserves the requesting turn's access ceiling on deferred agent-requested Grok reviews across queued upgrades and downgrades", async () => {
    const runDeferredGrokReview = async (options: {
      initialMode: ThreadExecutionMode;
      queuedMode: ThreadExecutionMode;
    }) => {
      const parentThreadId = "codex-deferred-grok";
      const grokBase = createKimiAgentRecord("acp:grok");
      const spawnedArgs: string[][] = [];
      const overlayStore = createOverlayStoreMock({
        overlays: {
          [`codex:${parentThreadId}`]: {
            backend: "codex",
            threadId: parentThreadId,
            executionMode: options.initialMode,
            extraLinkedDirectories: [],
          },
        },
      });
      const registry = createDesktopBackendRegistry({
        codexClient: new MockBackendClient({
          initializeResult: { methods: ["turn/start", "thread/resume"] },
          threads: [{
            id: parentThreadId,
            source: "codex",
            title: "Codex Parent",
            titleSource: "explicit",
            linkedDirectories: [],
            updatedAt: 1_000,
          }],
        }),
        overlayStore,
        acpAgentStore: createAcpAgentStoreMock([{
          ...grokBase,
          registryId: "grok",
          name: "Grok Build",
          launchDescriptor: {
            ...grokBase.launchDescriptor!,
            registryId: "grok",
            command: "grok",
            args: ["agent", "--acp"],
          },
        }]),
        acpSessionStore: createAcpSessionStoreMock([]),
        threadTitleGenerationService: null,
        createAcpTransport: (agent) => {
          spawnedArgs.push([...(agent.launchDescriptor?.args ?? [])]);
          return new TrackingAcpTransport({});
        },
      });
      try {
        await registry.publishLocalEvent({
          backend: "codex",
          notification: {
            method: "turn/started",
            params: {
              threadId: parentThreadId,
              turnId: "turn-1",
              turn: { id: "turn-1" },
            },
          },
        });
        const scheduled = await callRegistryMcpTool({
          registry,
          backend: "codex",
          threadId: parentThreadId,
          turnId: "turn-1",
          tool: "start_review",
          args: {
            reviewBackend: "acp:grok",
            runMode: "pwragent-sub-agent",
            cwd: nonRepositoryCwd,
            target: { type: "uncommittedChanges" },
          },
        });
        expect(scheduled?.structuredContent?.status).toBe("scheduled");

        await registry.setThreadExecutionMode({
          backend: "codex",
          threadId: parentThreadId,
          executionMode: options.queuedMode,
        });
        await registry.publishLocalEvent({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: parentThreadId,
              turnId: "turn-1",
              turn: { id: "turn-1", status: "completed", output: [] },
            },
          },
        });
        await registry.whenQueuedExecutionModeFlushesSettledForTests();
        return spawnedArgs;
      } finally {
        await registry.close();
      }
    };

    // Queued upgrade from Default to Auto/Full Access must NOT grant Auto to a
    // review requested during the Default turn.
    expect(await runDeferredGrokReview({ initialMode: "default", queuedMode: "auto" }))
      .toEqual([["--permission-mode", "default", "agent", "--acp"]]);
    expect(await runDeferredGrokReview({ initialMode: "default", queuedMode: "full-access" }))
      .toEqual([["--permission-mode", "default", "agent", "--acp"]]);

    // Queued downgrade from Auto to Default before dispatch MUST cap the review
    // down to Default.
    expect(await runDeferredGrokReview({ initialMode: "auto", queuedMode: "default" }))
      .toEqual([["--permission-mode", "default", "agent", "--acp"]]);
  });

  it("caps Antigravity native Auto caller access immediately when a lower mode is queued", async () => {
    const sourceThreadId = "ag-auto-parent";
    const antigravityBase = createKimiAgentRecord("acp:antigravity");
    const sessions = createAcpSessionStoreMock([{
      backendId: "acp:antigravity",
      sessionId: sourceThreadId,
      title: "Antigravity Auto Parent",
      cwd: nonRepositoryCwd,
      createdAt: 1_000,
      updatedAt: 1_000,
      executionMode: "default",
      acpRuntime: {
        currentModeId: "auto",
        configValues: { mode: "auto" },
        updatedAt: 1_000,
      },
      status: "idle",
    }]);
    const agents = createAcpAgentStoreMock([{
      ...antigravityBase,
      registryId: "antigravity",
      name: "Antigravity",
      version: "1.5.15",
      launchDescriptor: {
        ...antigravityBase.launchDescriptor!,
        registryId: "antigravity",
        command: "agy",
        args: ["acp", "--process-per-session"],
      },
      runtimeCapabilities: modeCapabilities(ANTIGRAVITY_MODES, {
        currentValue: "default",
        configOptionId: "mode",
      }),
    }]);
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore: createOverlayStoreMock(),
      acpAgentStore: agents,
      acpSessionStore: sessions,
      threadTitleGenerationService: null,
      createAcpTransport: () => new TrackingAcpTransport({
        offered: ANTIGRAVITY_MODES,
        initialMode: "auto",
        configOptionId: "mode",
      }),
    });
    try {
      expect(await registry.resolveAgentCallerExecutionMode({
        backend: "acp:antigravity",
        threadId: sourceThreadId,
      })).toBe("auto");

      await registry.publishLocalEvent({
        backend: "acp:antigravity",
        notification: {
          method: "turn/started",
          params: {
            threadId: sourceThreadId,
            turnId: "turn-1",
            turn: { id: "turn-1" },
          },
        },
      });
      await registry.setThreadExecutionMode({
        backend: "acp:antigravity",
        threadId: sourceThreadId,
        executionMode: "default",
        acpMode: { source: "configOption", optionId: "mode", value: "default" },
      });

      expect(await registry.resolveAgentCallerExecutionMode({
        backend: "acp:antigravity",
        threadId: sourceThreadId,
        turnId: "turn-1",
      })).toBe("default");
    } finally {
      await registry.close();
    }
  });

  it.each([
    { parentMode: "default", expectedFlag: "default" },
    { parentMode: "auto", expectedFlag: "auto" },
    { parentMode: "full-access", expectedFlag: "auto" },
  ] as const)("starts cross-provider Codex $parentMode review on Grok Build with --permission-mode $expectedFlag (never Full Access)", async ({ parentMode, expectedFlag }) => {
    const parentThreadId = "codex-review-parent";
    const grokBase = createKimiAgentRecord("acp:grok");
    const spawnedArgs: string[][] = [];
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({
        threads: [{
          id: parentThreadId,
          source: "codex",
          title: "Codex Parent",
          titleSource: "explicit",
          linkedDirectories: [],
          updatedAt: 1_000,
        }],
      }),
      overlayStore: createOverlayStoreMock({
        overlays: {
          [`codex:${parentThreadId}`]: {
            backend: "codex",
            threadId: parentThreadId,
            executionMode: parentMode,
            extraLinkedDirectories: [],
          },
        },
      }),
      acpAgentStore: createAcpAgentStoreMock([{
        ...grokBase,
        registryId: "grok",
        name: "Grok Build",
        launchDescriptor: {
          ...grokBase.launchDescriptor!,
          registryId: "grok",
          command: "grok",
          args: ["agent", "--acp"],
        },
      }]),
      acpSessionStore: createAcpSessionStoreMock([]),
      threadTitleGenerationService: null,
      createAcpTransport: (agent) => {
        spawnedArgs.push([...(agent.launchDescriptor?.args ?? [])]);
        return new TrackingAcpTransport({});
      },
    });
    try {
      await registry.startReview({
        backend: "codex",
        threadId: parentThreadId,
        reviewBackend: "acp:grok",
        runMode: "pwragent-sub-agent",
        delivery: "inline",
        cwd: nonRepositoryCwd,
        target: { type: "uncommittedChanges" },
      });
      expect(spawnedArgs).toEqual([["--permission-mode", expectedFlag, "agent", "--acp"]]);
    } finally {
      await registry.close();
    }
  });

  it("enforces the requesting turn's ceiling on same-provider deferred Grok reviews across upgrades and downgrades while preserving planning mode", async () => {
    const runSameProviderGrokReview = async (options: {
      initialMode: ThreadExecutionMode;
      upgradedExecutionMode?: ThreadExecutionMode;
      upgradedPermissionMode?: "default" | "auto" | "yolo";
      queuedMode?: ThreadExecutionMode;
    }) => {
      const parentThreadId = "grok-same-provider-parent";
      const grokBase = createKimiAgentRecord("acp:grok");
      const spawnedArgs: string[][] = [];
      const sessions = createAcpSessionStoreMock([{
        backendId: "acp:grok",
        sessionId: parentThreadId,
        title: "Grok Parent",
        cwd: nonRepositoryCwd,
        createdAt: 1_000,
        updatedAt: 1_000,
        executionMode: options.initialMode,
        acpRuntime: {
          currentModeId: "plan",
          configValues: {
            permission_mode: options.initialMode === "full-access" ? "yolo" : options.initialMode,
          },
          updatedAt: 1_000,
        },
        status: "idle",
      }]);
      const registry = createDesktopBackendRegistry({
        codexClient: new MockBackendClient({ threads: [] }),
        overlayStore: createOverlayStoreMock(),
        acpAgentStore: createAcpAgentStoreMock([{
          ...grokBase,
          registryId: "grok",
          name: "Grok Build",
          launchDescriptor: {
            ...grokBase.launchDescriptor!,
            registryId: "grok",
            command: "grok",
            args: ["agent", "--acp"],
          },
          runtimeCapabilities: {
            schemaVersion: 1,
            status: "discovered",
            modes: {
              currentModeId: "build",
              availableModes: [
                { id: "build", label: "Build" },
                { id: "plan", label: "Plan" },
              ],
            },
            configOptions: [{
              id: "permission_mode",
              label: "Permissions",
              category: "mode",
              type: "select",
              currentValue: "default",
              values: [
                { value: "default", label: "Default" },
                { value: "auto", label: "Auto" },
                { value: "yolo", label: "Yolo" },
              ],
            }],
          },
        }]),
        acpSessionStore: sessions,
        threadTitleGenerationService: null,
        createAcpTransport: (agent) => {
          spawnedArgs.push([...(agent.launchDescriptor?.args ?? [])]);
          return new class extends FakeAcpAgentTransport {
            private planningMode = "build";
            private permissionMode = "default";
            constructor() {
              super({ initialize: { protocolVersion: 1 } });
            }
            private menu() {
              return {
                modes: {
                  currentModeId: this.planningMode,
                  availableModes: [
                    { id: "build", name: "Build" },
                    { id: "plan", name: "Plan" },
                  ],
                },
                configOptions: [{
                  id: "permission_mode",
                  name: "Permissions",
                  category: "mode",
                  type: "select",
                  currentValue: this.permissionMode,
                  options: [
                    { value: "default", name: "Default" },
                    { value: "auto", name: "Auto" },
                    { value: "yolo", name: "Yolo" },
                  ],
                }],
              };
            }
            override async request(method: string, params?: Record<string, unknown>, timeoutMs?: number) {
              if (method === "initialize") {
                return { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } };
              }
              if (method === "session/new") {
                return { sessionId: "grok-review-child", ...this.menu() };
              }
              if (method === "session/set_mode") {
                this.planningMode = String(params?.modeId ?? this.planningMode);
                return {};
              }
              if (method === "session/set_config_option" && params?.configId === "permission_mode") {
                this.permissionMode = String(params?.value ?? this.permissionMode);
                return this.menu();
              }
              if (method === "session/prompt") {
                this.emitSessionUpdate(String(params?.sessionId ?? "grok-review-child"), {
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "No issues found." },
                });
                return { stopReason: "end_turn" };
              }
              return await super.request(method, params, timeoutMs);
            }
          }();
        },
      });
      try {
        await registry.publishLocalEvent({
          backend: "acp:grok",
          notification: {
            method: "turn/started",
            params: {
              threadId: parentThreadId,
              turnId: "turn-1",
              turn: { id: "turn-1" },
            },
          },
        });
        const scheduled = await callRegistryMcpTool({
          registry,
          backend: "acp:grok",
          threadId: parentThreadId,
          turnId: "turn-1",
          tool: "start_review",
          args: {
            reviewBackend: "acp:grok",
            runMode: "pwragent-sub-agent",
            cwd: nonRepositoryCwd,
            target: { type: "uncommittedChanges" },
          },
        });
        expect(scheduled?.structuredContent?.status).toBe("scheduled");

        if (options.upgradedExecutionMode || options.upgradedPermissionMode) {
          const parent = sessions.getSession("acp:grok", parentThreadId)!;
          sessions.upsertSession({
            ...parent,
            executionMode: options.upgradedExecutionMode ?? parent.executionMode,
            acpRuntime: {
              ...parent.acpRuntime,
              currentModeId: "plan",
              configValues: {
                permission_mode: options.upgradedPermissionMode ?? parent.acpRuntime?.configValues?.permission_mode ?? "default",
              },
              updatedAt: 2_000,
            },
          });
        }
        if (options.queuedMode) {
          await registry.setThreadExecutionMode({
            backend: "acp:grok",
            threadId: parentThreadId,
            executionMode: options.queuedMode,
          });
        }
        await registry.publishLocalEvent({
          backend: "acp:grok",
          notification: {
            method: "turn/completed",
            params: {
              threadId: parentThreadId,
              turnId: "turn-1",
              turn: { id: "turn-1", status: "completed", output: [] },
            },
          },
        });
        await registry.whenQueuedExecutionModeFlushesSettledForTests();
        const reviewChild = sessions.listSessions("acp:grok", { includeHidden: true })
          .find((entry) => entry.sessionId !== parentThreadId);
        return { spawnedArgs, reviewChild };
      } finally {
        await registry.close();
      }
    };

    // Parent upgraded from Default to Full Access + Yolo before drain: review
    // stays clamped to Default and preserves independent planning mode ("plan").
    const upgraded = await runSameProviderGrokReview({
      initialMode: "default",
      upgradedExecutionMode: "full-access",
      upgradedPermissionMode: "yolo",
    });
    expect(upgraded.spawnedArgs).toEqual([["--permission-mode", "default", "agent", "--acp"]]);
    expect(upgraded.reviewChild?.executionMode).toBe("default");
    expect(upgraded.reviewChild?.acpRuntime?.configValues?.permission_mode).toBe("default");
    expect(upgraded.reviewChild?.acpRuntime?.currentModeId).toBe("plan");

    // Parent queued a downgrade from Auto to Default before drain: review is
    // clamped down to Default and preserves independent planning mode ("plan").
    const downgraded = await runSameProviderGrokReview({
      initialMode: "auto",
      queuedMode: "default",
    });
    expect(downgraded.spawnedArgs).toEqual([["--permission-mode", "default", "agent", "--acp"]]);
    expect(downgraded.reviewChild?.executionMode).toBe("default");
    expect(downgraded.reviewChild?.acpRuntime?.configValues?.permission_mode).toBe("default");
    expect(downgraded.reviewChild?.acpRuntime?.currentModeId).toBe("plan");
  });

  it("refuses an agent-requested Default Grok review when the live Grok session omits Default and retains Auto", async () => {
    const parentThreadId = "codex-default-grok-auto-only";
    const grokBase = createKimiAgentRecord("acp:grok");
    const promptCalls: string[] = [];
    const sessionRecords: Parameters<typeof createAcpSessionStoreMock>[0] = [];
  const sessions = {
    ...createAcpSessionStoreMock(sessionRecords),
    deleteSession: (backendId: string, sessionId: string) => {
      const index = sessionRecords.findIndex(
        (record) =>
          record.backendId === backendId && record.sessionId === sessionId,
      );
      if (index !== -1) {
        sessionRecords.splice(index, 1);
      }
    },
  };
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({
        initializeResult: { methods: ["turn/start", "thread/resume"] },
        threads: [{
          id: parentThreadId,
          source: "codex",
          title: "Codex Parent",
          titleSource: "explicit",
          linkedDirectories: [],
          updatedAt: 1_000,
        }],
      }),
      overlayStore: createOverlayStoreMock({
        overlays: {
          [`codex:${parentThreadId}`]: {
            backend: "codex",
            threadId: parentThreadId,
            executionMode: "default",
            extraLinkedDirectories: [],
          },
        },
      }),
      acpAgentStore: createAcpAgentStoreMock([{
        ...grokBase,
        registryId: "grok",
        name: "Grok Build",
        runtimeCapabilities: {
          schemaVersion: 1,
          status: "discovered",
          configOptions: [{
            id: "permission_mode",
            label: "Permissions",
            category: "mode",
            type: "select",
            currentValue: "default",
            values: [
              { value: "default", label: "Default" },
              { value: "auto", label: "Auto" },
              { value: "yolo", label: "Yolo" },
            ],
          }],
        },
      }]),
      acpSessionStore: sessions,
      threadTitleGenerationService: null,
      createAcpTransport: () => new class extends FakeAcpAgentTransport {
        constructor() {
          super({ initialize: { protocolVersion: 1 } });
        }
        override async request(method: string, params?: Record<string, unknown>, timeoutMs?: number) {
          if (method === "initialize") {
            return { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } };
          }
          if (method === "session/new") {
            return {
              sessionId: "grok-auto-only-child",
              configOptions: [{
                id: "permission_mode",
                name: "Permissions",
                category: "mode",
                type: "select",
                currentValue: "auto",
                options: [
                  { value: "auto", name: "Auto" },
                  { value: "yolo", name: "Yolo" },
                ],
              }],
            };
          }
          if (method === "session/prompt") {
            promptCalls.push(String(params?.sessionId ?? ""));
            return { stopReason: "end_turn" };
          }
          return await super.request(method, params, timeoutMs);
        }
      }(),
    });
    try {
      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/started",
          params: {
            threadId: parentThreadId,
            turnId: "turn-1",
            turn: { id: "turn-1" },
          },
        },
      });
      const scheduled = await callRegistryMcpTool({
        registry,
        backend: "codex",
        threadId: parentThreadId,
        turnId: "turn-1",
        tool: "start_review",
        args: {
          reviewBackend: "acp:grok",
          runMode: "pwragent-sub-agent",
          cwd: nonRepositoryCwd,
          target: { type: "uncommittedChanges" },
        },
      });
      expect(scheduled?.structuredContent?.status).toBe("scheduled");

      await registry.publishLocalEvent({
        backend: "codex",
        notification: {
          method: "turn/completed",
          params: {
            threadId: parentThreadId,
            turnId: "turn-1",
            turn: { id: "turn-1", status: "completed", output: [] },
          },
        },
      });
      await registry.whenQueuedExecutionModeFlushesSettledForTests();
      expect(promptCalls).toEqual([]);
      expect(sessions.listSessions("acp:grok", { includeHidden: true })).toEqual([]);
    } finally {
      await registry.close();
    }
  });

  it("refuses owner-side restricted Default Access start when cached ACP defaults would silently promote it to Auto", async () => {
    const antigravityBase = createKimiAgentRecord("acp:antigravity");
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore: createOverlayStoreMock(),
      acpAgentStore: createAcpAgentStoreMock([{
        ...antigravityBase,
        registryId: "antigravity",
        name: "Antigravity",
        version: "1.5.15",
        runtimeCapabilities: modeCapabilities(ANTIGRAVITY_MODES, {
          currentValue: "auto",
          configOptionId: "mode",
        }),
      }]),
      acpSessionStore: createAcpSessionStoreMock([]),
      threadTitleGenerationService: null,
      createAcpTransport: () => new TrackingAcpTransport({
        offered: ANTIGRAVITY_MODES,
        initialMode: "auto",
        configOptionId: "mode",
      }),
    });
    try {
      await expect(registry.startThread({
        backend: "acp:antigravity",
        cwd: nonRepositoryCwd,
        executionMode: "default",
        rejectExecutionModePromotion: true,
      })).rejects.toThrow("requires Auto access");
    } finally {
      await registry.close();
    }
  });

  it("rejects caller-supplied native Auto/edit/case-variant/unknown modes on phoneStartMode=default launches", async () => {
    const antigravityBase = createKimiAgentRecord("acp:antigravity");
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore: createOverlayStoreMock(),
      acpAgentStore: createAcpAgentStoreMock([{
        ...antigravityBase,
        registryId: "antigravity",
        name: "Antigravity",
        version: "1.5.15",
        runtimeCapabilities: modeCapabilities(["default", "accept-edits", "auto", "plan"], {
          currentValue: "default",
          configOptionId: "mode",
        }),
      }]),
      acpSessionStore: createAcpSessionStoreMock([]),
      threadTitleGenerationService: null,
      createAcpTransport: () => new TrackingAcpTransport({
        offered: ["default", "accept-edits", "auto", "plan"],
        initialMode: "default",
        configOptionId: "mode",
      }),
    });
    try {
      const badRuntimes: BackendAcpSessionRuntimeState[] = [
        { currentModeId: "auto", updatedAt: 1 },
        { configValues: { mode: "auto" }, updatedAt: 1 },
        { currentModeId: "Auto", updatedAt: 1 },
        { configValues: { mode: "accept-edits" }, updatedAt: 1 },
        { configValues: { mode: "auto_edit" }, updatedAt: 1 },
        { configValues: { mode: "custom_unrestricted" }, updatedAt: 1 },
        { currentModeId: "plan", configValues: { "approval-mode": "auto" }, updatedAt: 1 },
      ];
      for (const badRuntime of badRuntimes) {
        let admitted = false;
        await expect(registry.materializeDirectoryLaunchpad(
          {
            directoryKey: `directory:${nonRepositoryCwd}`,
            launchpad: {
              directoryKey: `directory:${nonRepositoryCwd}`,
              directoryKind: "directory",
              directoryLabel: "Workspace",
              directoryPath: nonRepositoryCwd,
              backend: "acp:antigravity",
              executionMode: "default",
              workMode: "local",
              prompt: "Hello",
              acpRuntime: badRuntime,
              createdAt: 1,
              updatedAt: 1,
            },
          },
          {
            phoneStartMode: "default",
            admitPhoneStart: async () => {
              admitted = true;
            },
          },
        )).rejects.toThrow("requires Auto access");
        expect(admitted).toBe(false);
      }
    } finally {
      await registry.close();
    }
  });

  it("catches case variants, edit modes, unknown modes, and multi-field bypasses in promotesDefaultAcpLaunchToAuto", () => {
    const staleCaps = modeCapabilities(["default", "plan"], {
      currentValue: "default",
      configOptionId: "mode",
    });
    expect(promotesDefaultAcpLaunchToAuto({
      backend: "acp:antigravity",
      requestedRuntime: undefined,
      effectiveRuntime: { currentModeId: "auto" },
      runtimeCapabilities: staleCaps,
    })).toBe(true);
    expect(promotesDefaultAcpLaunchToAuto({
      backend: "acp:kimi",
      requestedRuntime: undefined,
      effectiveRuntime: { currentModeId: "default", configValues: { mode: "auto" } },
      runtimeCapabilities: modeCapabilities(["default", "auto"], { currentValue: "default" }),
    })).toBe(true);
    expect(promotesDefaultAcpLaunchToAuto({
      backend: "acp:antigravity",
      requestedRuntime: undefined,
      effectiveRuntime: { currentModeId: "plan", configValues: { mode: "auto" } },
      runtimeCapabilities: undefined,
    })).toBe(true);
    for (const mode of ["Auto", "AUTO", "accept-edits", "auto_edit", "unknown_mode"]) {
      expect(promotesDefaultAcpLaunchToAuto({
        backend: "acp:antigravity",
        requestedRuntime: undefined,
        effectiveRuntime: { currentModeId: mode },
        runtimeCapabilities: undefined,
      }), mode).toBe(true);
    }
    // Plan and Default remain allowed
    expect(promotesDefaultAcpLaunchToAuto({
      backend: "acp:antigravity",
      requestedRuntime: undefined,
      effectiveRuntime: { currentModeId: "plan" },
      runtimeCapabilities: undefined,
    })).toBe(false);
  });

  it("evaluates both queuedExecutionModes and queuedAcpRuntimeOptions and handles missing capabilities in getQueuedModeOptionValue", async () => {
    // 1. Capabilities-absent getQueuedModeOptionValue for Grok (must use permission_mode, never planning mode)
    // and non-Grok (must recognize mode / approval-mode / approval_mode).
    const makeRuntimeOptions = (backend: AcpBackendId) => new AcpSessionRuntimeOptions(
      {
        getSession: () => ({
          backendId: backend,
          sessionId: "sess-1",
          executionMode: "default",
          acpRuntime: { currentModeId: "auto", updatedAt: 1 },
          updatedAt: 1,
        } as never),
        getInstalledAgent: () => undefined,
        upsertSession: () => {},
        acquireClientForSession: async () => { throw new Error("unexpected"); },
      },
      {
        setThreadExecutionMode: async () => ({
          backend,
          threadId: "sess-1",
          executionMode: "default" as const,
          extraLinkedDirectories: [],
        }),
      },
      async () => {},
      () => ({
        threadHasActiveTurn: () => true,
        appendPermissionTransition: async () => {},
      }),
    );

    const grokOpts = makeRuntimeOptions("acp:grok");
    await grokOpts.setAcpSessionRuntimeOption({
      backend: "acp:grok",
      threadId: "sess-1",
      source: "mode",
      optionId: "mode",
      value: "plan",
    });
    expect(grokOpts.getQueuedModeOptionValue("acp:grok", "sess-1")).toBeUndefined();
    await grokOpts.setAcpSessionRuntimeOption({
      backend: "acp:grok",
      threadId: "sess-1",
      source: "configOption",
      optionId: "permission_mode",
      value: "default",
    });
    expect(grokOpts.getQueuedModeOptionValue("acp:grok", "sess-1")).toBe("default");

    for (const optionId of ["mode", "approval-mode", "approval_mode"] as const) {
      const kimiOpts = makeRuntimeOptions("acp:kimi");
      await kimiOpts.setAcpSessionRuntimeOption({
        backend: "acp:kimi",
        threadId: "sess-1",
        source: "configOption",
        optionId,
        value: "default",
      });
      expect(kimiOpts.getQueuedModeOptionValue("acp:kimi", "sess-1"), optionId).toBe("default");
    }

    // 2. Dual-queue downgrade: queuedExecutionModes keeps full-access/auto while
    // queuedAcpRuntimeOptions downgrades to default -> caller ceiling must lower to default.
    const antigravityBase = createKimiAgentRecord("acp:antigravity");
    const sessions = createAcpSessionStoreMock([{
      backendId: "acp:antigravity",
      sessionId: "ag-dual-queue",
      cwd: nonRepositoryCwd,
      title: "Antigravity Dual Queue",
      executionMode: "default",
      acpRuntime: { currentModeId: "auto", configValues: { mode: "auto" }, updatedAt: 1 },
      createdAt: 1,
      updatedAt: 1,
      status: "idle",
    }]);
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore: createOverlayStoreMock(),
      acpAgentStore: createAcpAgentStoreMock([{
        ...antigravityBase,
        registryId: "antigravity",
        name: "Antigravity",
        version: "1.5.15",
        runtimeCapabilities: modeCapabilities(ANTIGRAVITY_MODES, {
          currentValue: "default",
          configOptionId: "mode",
        }),
      }]),
      acpSessionStore: sessions,
      threadTitleGenerationService: null,
      createAcpTransport: () => new TrackingAcpTransport({
        offered: ANTIGRAVITY_MODES,
        initialMode: "auto",
        configOptionId: "mode",
      }),
    });
    try {
      await registry.publishLocalEvent({
        backend: "acp:antigravity",
        notification: {
          method: "turn/started",
          params: { threadId: "ag-dual-queue", turnId: "turn-1", turn: { id: "turn-1" } },
        },
      });
      // Queue a full-access execution mode change AND a native default downgrade
      await registry.setThreadExecutionMode({
        backend: "acp:antigravity",
        threadId: "ag-dual-queue",
        executionMode: "full-access",
      });
      await registry.setAcpSessionRuntimeOption({
        backend: "acp:antigravity",
        threadId: "ag-dual-queue",
        source: "configOption",
        optionId: "mode",
        value: "default",
      });
      const callerMode = await registry.resolveAgentCallerExecutionMode({
        backend: "acp:antigravity",
        threadId: "ag-dual-queue",
        turnId: "turn-1",
      });
      expect(callerMode).toBe("default");
    } finally {
      await registry.close();
    }
  });

  it("clamps Grok permission_mode and rejects live promotion for operator-initiated cross-provider managed reviews", async () => {
    const parentThreadId = "codex-default-operator-grok-review";
    const grokBase = createKimiAgentRecord("acp:grok");
    const promptCalls: string[] = [];
    const sessionRecords: Parameters<typeof createAcpSessionStoreMock>[0] = [];
    const sessions = {
      ...createAcpSessionStoreMock(sessionRecords),
      deleteSession: (backendId: string, sessionId: string) => {
        const index = sessionRecords.findIndex(
          (record) => record.backendId === backendId && record.sessionId === sessionId,
        );
        if (index !== -1) sessionRecords.splice(index, 1);
      },
    };
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({
        initializeResult: { methods: ["turn/start", "thread/resume"] },
        threads: [{
          id: parentThreadId,
          source: "codex",
          title: "Codex Default Parent",
          titleSource: "explicit",
          linkedDirectories: [],
          updatedAt: 1_000,
        }],
      }),
      overlayStore: createOverlayStoreMock({
        overlays: {
          [`codex:${parentThreadId}`]: {
            backend: "codex",
            threadId: parentThreadId,
            executionMode: "default",
            extraLinkedDirectories: [],
          },
        },
      }),
      acpAgentStore: createAcpAgentStoreMock([{
        ...grokBase,
        registryId: "grok",
        name: "Grok Build",
        runtimeCapabilities: {
          schemaVersion: 1,
          status: "discovered",
          configOptions: [{
            id: "permission_mode",
            label: "Permissions",
            category: "mode",
            type: "select",
            currentValue: "yolo",
            values: [
              { value: "default", label: "Default" },
              { value: "auto", label: "Auto" },
              { value: "yolo", label: "Yolo" },
            ],
          }],
        },
      }]),
      acpSessionStore: sessions,
      threadTitleGenerationService: null,
      createAcpTransport: () => new class extends FakeAcpAgentTransport {
        constructor() {
          super({ initialize: { protocolVersion: 1 } });
        }
        override async request(method: string, params?: Record<string, unknown>, timeoutMs?: number) {
          if (method === "initialize") {
            return { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} } } };
          }
          if (method === "session/new") {
            return {
              sessionId: "grok-op-review-child",
              configOptions: [{
                id: "permission_mode",
                name: "Permissions",
                category: "mode",
                type: "select",
                currentValue: "auto",
                options: [
                  { value: "auto", name: "Auto" },
                  { value: "yolo", name: "Yolo" },
                ],
              }],
            };
          }
          if (method === "session/prompt") {
            promptCalls.push(String(params?.sessionId ?? ""));
            return { stopReason: "end_turn" };
          }
          return await super.request(method, params, timeoutMs);
        }
      }(),
    });
    try {
      await expect(registry.startReview({
        backend: "codex",
        threadId: parentThreadId,
        reviewBackend: "acp:grok",
        runMode: "pwragent-sub-agent",
        cwd: nonRepositoryCwd,
        target: { type: "uncommittedChanges" },
      })).rejects.toThrow();
      expect(promptCalls).toEqual([]);
      expect(sessions.listSessions("acp:grok", { includeHidden: true })).toEqual([]);
    } finally {
      await registry.close();
    }
  });
});
