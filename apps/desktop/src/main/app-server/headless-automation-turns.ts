import { codexProviderIdOfModel } from "@pwragent/shared/codex-model-providers";
import { extractFirstMeaningfulTextInput } from "@pwragent/owner-core/thread-title-lifecycle";
import type { ThreadTurnStartLifecycle } from "@pwragent/owner-core/thread-turn-start-lifecycle";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerBackendKind,
  AppServerNotification,
  AppServerPendingRequestNotification,
  AppServerTurnInputItem,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import { AgentToolRouter } from "../agent-tools/agent-tool-router";
import { buildMcpGatewayToolDefinitions } from "../agent-tools/pwragent-mcp-gateway-tools";
import { getMainLogger } from "../log";
import type { McpConnectionBridgeRegistration } from "../mcp-connections/mcp-connection-gateway-service";
import type { McpGatewayToolService } from "../mcp-connections/mcp-gateway-tool-service";
import { getOwnerHostServices } from "../owner-host";
import { assertOwnerExecutionPolicy } from "../owner-runtime-policy";
import {
  ProviderAutomationRestrictedError,
  evaluateDesktopProviderAutomationPolicy,
} from "../settings/provider-automation-policy-service";
import {
  errorMessageFromTerminalNotification,
  finalTextFromTerminalNotification,
  prependAutomationRuntimeContext,
  readTurnStatus,
  turnIdFromTerminalNotification,
} from "./backend-registry-notifications";
import { assertFactoryTurnPin, factoryReasoningEffort, type FactoryTurnPin } from "./factory-turn-pin";
import type { BackendClient } from "./backend-registry-types";
import { executionModeSettings } from "./execution-mode-settings";
import type { RegistryContext, RegistryHost } from "./registry-context";
import type { RegistryHostPorts } from "./registry-host-ports";
import type { ThreadMcpConnections } from "./thread-mcp-connections";
import { buildHeadlessAutomationTurnKey } from "./thread-turn-keys";

const backendRegistryLog = getMainLogger("pwragent:backend-registry");

export interface HeadlessAutomationTurnsHost extends Pick<RegistryHostPorts,
  "admitNewThreadModelSettings" | "assertNotBootstrap" | "assertThreadOwnership" | "getCachedThreadSummary" | "getClient"
  | "resolveThreadEnvironmentCwd" | "withArchiveWorkspaceWrite"
> {
  /** Admits automation turns against a Git action holding their checkout. */
  readonly threadStarts: Pick<ThreadTurnStartLifecycle, "admit">;
}

type HeadlessAutomationTurn = {
  agentBackend: AppServerBackendKind;
  agentThreadId: string;
  backend: AppServerBackendKind;
  automationName?: string;
  automationRunId: string;
  executionMode: ThreadExecutionMode;
  executionThreadId: string;
  queueEntryId: string;
  startedAt: number;
  suppressBindingBroadcast?: boolean;
  persistWorkflowTurn?: true;
  mcpConnectionIds?: string[];
  /** Connections the automation's own allowlist granted, not the Agent's selection. */
  mcpGrantedConnectionIds?: string[];
  mcpServerAliases?: Record<string, string[]>;
  mcpAllowedServerNames?: string[];
  toolAllowlist?: string[];
  mcpRegistrations?: McpConnectionBridgeRegistration[];
  pendingTerminalNotification?: AppServerNotification;
};

/** Owns headless automation turn admission, lifecycle and per-run MCP grants. */
export class HeadlessAutomationTurns {
  private readonly headlessAutomationTurns = new Map<string, HeadlessAutomationTurn>();

  constructor(
    private readonly context: Pick<RegistryContext, "emit"> & {
      readonly stores: { readonly threads: Pick<RegistryContext["stores"]["threads"], "getThreadOverlayState"> };
    },
    private readonly threadMcpConnections: Pick<ThreadMcpConnections, "prepareAutomationMcp">,
    private readonly mcpGatewayTools: McpGatewayToolService | undefined,
    private readonly host: RegistryHost<HeadlessAutomationTurnsHost>,
    private readonly routing?: import("../turn-routing").TurnRoutingService,
    private readonly claude?: import("../claude/claude-backend").ClaudeBackend,
  ) {}

  runningTurns(): Iterable<Readonly<Pick<HeadlessAutomationTurn,
    "agentThreadId" | "automationName" | "automationRunId" | "backend" | "executionThreadId" | "startedAt"
  >>> {
    return this.headlessAutomationTurns.values();
  }

  revokeRegistrations(): void {
    for (const run of this.headlessAutomationTurns.values()) {
      for (const registration of run.mcpRegistrations ?? []) registration.revoke();
    }
  }

  async startAutomationHeadlessTurn(params: {
    routing?: import("@pwragent/shared/turn-routing").TurnRouteTags;
    backend: AppServerBackendKind;
    /** Owning Agent, when routing selects a different worker backend. */
    agentBackend?: AppServerBackendKind;
    agentThreadId: string;
    automationName?: string;
    automationRunId: string;
    cwd?: string;
    executionMode?: ThreadExecutionMode;
    fastMode?: boolean;
    input: AppServerTurnInputItem[];
    model?: string;
    reasoningEffort?: string;
    serviceTier?: string;
    mcpAllowlist?: string[];
    toolAllowlist?: string[];
    suppressBindingBroadcast?: boolean;
    /** The workflow journal must be able to read this exact turn after a restart. */
    persistWorkflowTurn?: true;
    factoryPin?: FactoryTurnPin;
    bindProviderSlot?: (threadId: string) => void;
    workflowAdmission?: { signal: AbortSignal; authorize: () => Promise<void>; submitting?: (pending: boolean) => void };
  }): Promise<{
    backend: AppServerBackendKind;
    headlessThreadId: string;
    queueEntryId: string;
    threadId: string;
    turnId: string;
    effectiveModel?: { backend: AppServerBackendKind; model: string; reasoningEffort?: string };
  }> {
    assertOwnerExecutionPolicy(getOwnerHostServices().runtimePolicy, params);
    const providerPolicy = evaluateDesktopProviderAutomationPolicy({
      provider: params.backend,
      callerOrigin: "automation",
    });
    if (providerPolicy.decision === "require_human_dispatch") {
      backendRegistryLog.warn("blocked headless automation turn targeting restricted provider", {
        agentThreadId: params.agentThreadId,
        automationName: params.automationName,
        automationRunId: params.automationRunId,
        backend: params.backend,
        reason: providerPolicy.reason,
      });
      throw new ProviderAutomationRestrictedError(providerPolicy);
    }
    this.host().assertNotBootstrap("startAutomationHeadlessTurn");
    this.host().assertThreadOwnership();
    const agentBackend = params.agentBackend ?? params.backend;
    const overlay = await this.context.stores.threads.getThreadOverlayState({
      backend: agentBackend,
      threadId: params.agentThreadId,
    });
    const executionMode = params.executionMode ?? overlay?.executionMode ?? "default";
    const modeSettings = executionModeSettings(executionMode);
    // An automation turn has nobody watching it, so only Auto asks, and only
    // while the operator lets anything ask.
    const approvalPolicy = getOwnerHostServices().runtimePolicy?.approvals === "never" || executionMode !== "auto"
      ? "never"
      : "on-request";
    const sandbox = modeSettings.sandbox;
    // Execution policy belongs to the Agent. Its model defaults only apply
    // to workers on the same provider.
    const pin = params.factoryPin;
    const defaults = !pin && agentBackend === params.backend ? overlay : undefined;
    const pinnedEffort = pin && (pin.reasoningEffort ?? factoryReasoningEffort(pin.model));
    if (pin && (params.model !== pin.model || params.cwd !== pin.worktreePath || params.workflowAdmission)) {
      throw new Error("Recovery worker model or checkout changed.");
    }
    // An ordered selection is still provisional here. Admit the freshly
    // resolved member below, never the choice from before the slot wait.
    const selected = this.routing?.hasSelection?.(params.routing);
    const baseSettings = selected ? {} : await this.host().admitNewThreadModelSettings(params.backend, {
      model: params.model ?? defaults?.model,
      serviceTier: params.serviceTier ?? defaults?.serviceTier,
      reasoningEffort: pinnedEffort ?? params.reasoningEffort ?? defaults?.reasoningEffort,
      fastMode:
        params.backend === "codex"
          ? params.fastMode ?? defaults?.fastMode
          : undefined,
    });
    const cwd =
      params.cwd ??
      (params.backend === "codex" || params.backend === "claude"
        ? await this.host().resolveThreadEnvironmentCwd(
            agentBackend,
            params.agentThreadId,
            overlay,
          )
        : undefined);
    const request = {
      backend: params.backend, threadId: params.agentThreadId, origin: "automation", routing: params.routing,
    };
    const routed = await this.routing?.route(request, baseSettings, cwd ? `directory:${cwd}` : undefined) ?? baseSettings;
    let modelSettings = selected ? {
      ...routed, ...await this.host().admitNewThreadModelSettings(params.backend, routed),
    } : routed;
    const checkTarget = () => {
      if (!pin) return;
      if (modelSettings.model !== pin.model || ("routedApiKeyId" in modelSettings && modelSettings.routedApiKeyId !== undefined)) {
        throw new Error("Recovery worker model or account changed during routing.");
      }
      if (pinnedEffort && modelSettings.reasoningEffort !== pinnedEffort) {
        throw new Error("Recovery worker reasoning effort changed during routing.");
      }
    };
    checkTarget();
    const input = prependAutomationRuntimeContext({
      approvalPolicy,
      executionMode,
      input: params.input,
      label: modeSettings.label,
      sandbox,
    });
    const client = params.backend === "claude" ? undefined : this.host().getClient(params.backend, executionMode);
    const mcp = client && params.backend === "codex"
      ? await this.threadMcpConnections.prepareAutomationMcp({ client, agentBackend, agentThreadId: params.agentThreadId, cwd, overlay, mcpAllowlist: params.mcpAllowlist, toolAllowlist: params.toolAllowlist })
      : undefined;
    if (params.backend !== "codex" && (params.mcpAllowlist?.length || params.toolAllowlist?.length)) {
      throw new Error("Automation MCP allowlists currently require the Codex backend.");
    }
    const submittedPrompt = extractFirstMeaningfulTextInput(params.input);
    backendRegistryLog.info("starting automation headless thread", {
      agentThreadId: params.agentThreadId,
      automationName: params.automationName,
      automationRunId: params.automationRunId,
      approvalPolicy,
      backend: params.backend,
      cwd,
      executionMode,
      ephemeral: !params.persistWorkflowTurn && (params.backend === "codex" || params.backend === "claude"),
      inputItemCount: input.length,
      promptLength: submittedPrompt?.length ?? 0,
      sandbox,
    });
    let headlessThread: { threadId: string };
    try {
      if (!client && (!this.claude || !cwd)) throw new Error("Claude automation requires a workspace.");
      headlessThread = await this.host().withArchiveWorkspaceWrite(cwd ? [cwd] : [], async () => !client
        ? await this.claude!.startThread({ cwd: cwd!, executionMode, model: modelSettings.model,
          ephemeral: params.persistWorkflowTurn ? undefined : { title: "Automation" } })
        : await client.startThread({
        ...(cwd ? { cwd } : {}),
        ...modelSettings,
        approvalPolicy,
        approvalsReviewer: modeSettings.approvalsReviewer,
        ephemeral: params.backend === "codex" && !params.persistWorkflowTurn ? true : undefined,
        sandbox,
        ...(mcp?.config ? { config: mcp.config } : {}),
        ...(mcp?.connectionIds.length ? { dynamicTools: new AgentToolRouter(buildMcpGatewayToolDefinitions(this.mcpGatewayTools)).buildDynamicToolSpecs() } : {}),
      }));
    } catch (error) {
      for (const registration of mcp?.registrations ?? []) registration.revoke();
      throw error;
    }
    backendRegistryLog.info("automation headless thread created", {
      agentThreadId: params.agentThreadId,
      automationName: params.automationName,
      automationRunId: params.automationRunId,
      backend: params.backend,
      executionMode,
      headlessThreadId: headlessThread.threadId,
    });
    const queueEntryId = `headless:${params.automationRunId}`;
    const pendingKey = buildHeadlessAutomationTurnKey(params.backend, headlessThread.threadId, "");
    const record = {
      agentBackend, agentThreadId: params.agentThreadId,
      backend: params.backend,
      automationName: params.automationName,
      automationRunId: params.automationRunId,
      executionMode,
      executionThreadId: headlessThread.threadId,
      queueEntryId,
      startedAt: Date.now(),
      suppressBindingBroadcast: params.suppressBindingBroadcast,
      persistWorkflowTurn: params.persistWorkflowTurn,
      mcpConnectionIds: mcp?.connectionIds,
      mcpGrantedConnectionIds: mcp?.grantedConnectionIds,
      mcpServerAliases: mcp?.serverAliases,
      mcpAllowedServerNames: mcp?.allowedServerNames,
      toolAllowlist: params.toolAllowlist,
      mcpRegistrations: mcp?.registrations,
      pendingTerminalNotification: undefined as AppServerNotification | undefined,
    };
    // Tool calls can arrive before turn/start returns. Install the scoped
    // authorization before allowing the runtime to execute any tools.
    this.headlessAutomationTurns.set(pendingKey, record);
    if (mcp) {
      const granted = new Set(mcp.grantedConnectionIds);
      for (const registration of mcp.registrations) {
        registration.bindThread(headlessThread.threadId, {
          backend: agentBackend,
          threadId: params.agentThreadId,
          granted: granted.has(registration.server.name),
        });
      }
    }
    let turn: Awaited<ReturnType<BackendClient["startTurn"]>>;
    try {
      const start = async (retry: boolean) => {
        const admission = params.workflowAdmission;
        if (retry && admission && params.routing && this.routing) {
          admission.submitting?.(false);
          // Keep the same thread, checkout, registrations and provider. A
          // terminal observed during start contradicts an ingress refusal.
          if (record.pendingTerminalNotification) throw Error("Unconfirmed workflow turn");
          this.host().assertThreadOwnership();
          assertOwnerExecutionPolicy(getOwnerHostServices().runtimePolicy, params);
          await admission.authorize();
          await this.routing.refreshSelection(params.routing, params.backend, params.agentThreadId, {
            providerId: codexProviderIdOfModel(modelSettings.model),
          });
          const next = await this.routing.route(request, {}, cwd ? `directory:${cwd}` : undefined);
          modelSettings = { ...next, ...await this.host().admitNewThreadModelSettings(params.backend, next) };
        }
        admission?.signal.throwIfAborted();
        return this.host().threadStarts.admit({ backend: params.backend, threadId: headlessThread.threadId }, async () => {
          admission?.signal.throwIfAborted();
          if (retry && record.pendingTerminalNotification) throw Error("Unconfirmed workflow turn");
          if (pin) {
            if (retry) throw new Error("Recovery workers cannot retry with a new selection.");
            checkTarget();
            await assertFactoryTurnPin(pin, modelSettings, cwd);
          }
          params.bindProviderSlot?.(headlessThread.threadId);
          admission?.submitting?.(true);
          return !client
            ? await this.claude!.startTurn({ threadId: headlessThread.threadId, input, executionMode, ...modelSettings, strictMcpConfig: true })
            : await client.startTurn({
              threadId: headlessThread.threadId, input,
              ...(cwd ? { cwd } : {}),
              ...modelSettings, approvalPolicy, approvalsReviewer: modeSettings.approvalsReviewer, sandbox,
            });
        }, cwd);
      };
      turn = params.workflowAdmission && params.routing && this.routing && selected
        ? await this.routing.startSelected(params.routing, params.agentThreadId, params.workflowAdmission.signal, start)
        : await start(false);
    } catch (error) {
      this.headlessAutomationTurns.delete(pendingKey);
      if (!client && !params.persistWorkflowTurn) this.claude?.releaseEphemeralThread(headlessThread.threadId);
      for (const registration of mcp?.registrations ?? []) registration.revoke();
      throw error;
    }
    this.routing?.accepted(request, { backend: params.backend, threadId: turn.threadId, turnId: turn.turnId });
    backendRegistryLog.info("automation headless turn started", {
      agentThreadId: params.agentThreadId,
      automationName: params.automationName,
      automationRunId: params.automationRunId,
      approvalPolicy,
      backend: params.backend,
      executionMode,
      headlessThreadId: turn.threadId,
      queueEntryId,
      sandbox,
      turnId: turn.turnId,
    });
    if (this.headlessAutomationTurns.delete(pendingKey)) {
      this.headlessAutomationTurns.set(buildHeadlessAutomationTurnKey(params.backend, turn.threadId, turn.turnId), record);
    }
    await this.context.emit({
      backend: params.backend,
      notification: {
        method: "thread/turnQueue/updated",
        params: {
          threadId: params.agentThreadId,
          queueEntryId,
          origin: "automation",
          automationRunId: params.automationRunId,
          automationName: params.automationName,
          status: "started",
          backendThreadId: turn.threadId,
          turnId: turn.turnId,
          suppressBindingBroadcast: params.suppressBindingBroadcast,
        },
      },
    });
    if (record.pendingTerminalNotification) {
      await this.emitHeadlessAutomationLifecycle(params.backend, record.pendingTerminalNotification);
    }
    return {
      backend: params.backend,
      headlessThreadId: turn.threadId,
      // Use the final dispatch selection, including same-provider substitutions.
      // Do not expose routed credentials or the rest of the launch settings.
      ...(params.routing?.callerKind === "workflow" && modelSettings.model ? {
        effectiveModel: { backend: params.backend, model: modelSettings.model, reasoningEffort: modelSettings.reasoningEffort },
      } : {}),
      queueEntryId,
      threadId: params.agentThreadId,
      turnId: turn.turnId,
    };
  }

  async emitHeadlessAutomationLifecycle(
    backend: AppServerBackendKind,
    notification: AppServerNotification,
  ): Promise<void> {
    if (
      notification.method !== "turn/completed" &&
      notification.method !== "turn/failed" &&
      notification.method !== "turn/cancelled"
    ) {
      return;
    }

    const turnId = turnIdFromTerminalNotification(notification);
    if (!turnId) {
      return;
    }
    const pendingKey = buildHeadlessAutomationTurnKey(backend, notification.params.threadId, "");
    const run = this.headlessAutomationTurns.get(
      buildHeadlessAutomationTurnKey(
        backend,
        notification.params.threadId,
        turnId,
      ),
    );
    if (!run) {
      const pending = this.headlessAutomationTurns.get(pendingKey);
      if (pending) {
        // The Agent must observe its run starting before it finishes. Keep
        // authorization live during startup and publish this after "started".
        pending.pendingTerminalNotification = notification;
        return;
      }
    }
    if (!run) {
      backendRegistryLog.debug("terminal turn did not match a headless automation", {
        backend,
        method: notification.method,
        threadId: notification.params.threadId,
        turnId,
      });
      return;
    }
    this.headlessAutomationTurns.delete(
      buildHeadlessAutomationTurnKey(
        backend,
        notification.params.threadId,
        turnId,
      ),
    );
    this.headlessAutomationTurns.delete(pendingKey);
    if (backend === "claude" && !run.persistWorkflowTurn) this.claude?.releaseEphemeralThread(run.executionThreadId);
    for (const registration of run.mcpRegistrations ?? []) registration.revoke();
    const status = notification.method === "turn/completed" ? readTurnStatus(notification.params.turn) : undefined;
    const terminalStatus = status === "interrupted" || status === "cancelled" ? "turn/cancelled"
      : status === "failed" ? "turn/failed" : notification.method;
    backendRegistryLog.info("automation headless turn reached terminal status", {
      terminalStatus,
      agentThreadId: run.agentThreadId,
      automationName: run.automationName,
      automationRunId: run.automationRunId,
      backend,
      finalTextLength: finalTextFromTerminalNotification(notification)?.length ?? 0,
      method: notification.method,
      queueEntryId: run.queueEntryId,
      threadId: notification.params.threadId,
      turnId,
    });

    await this.context.emit({
      backend,
      notification: {
        method: "thread/turnQueue/updated",
        params: {
          threadId: run.agentThreadId,
          queueEntryId: run.queueEntryId,
          origin: "automation",
          automationRunId: run.automationRunId,
          automationName: run.automationName,
          status: "terminal",
          turnId,
          errorMessage: errorMessageFromTerminalNotification(notification),
          finalText: finalTextFromTerminalNotification(notification),
          terminalStatus,
          suppressBindingBroadcast: run.suppressBindingBroadcast,
        },
      },
    });
  }

  headlessAutomationErrorNoticeContext(
    backend: AppServerBackendKind,
    executionThreadId: string,
  ): AgentEvent["errorNoticeContext"] | undefined {
    for (const run of this.headlessAutomationTurns.values()) {
      if (run.backend !== backend || run.executionThreadId !== executionThreadId) {
        continue;
      }
      const title = this.host().getCachedThreadSummary({
        backend: run.agentBackend,
        threadId: run.agentThreadId,
      })?.title ?? run.automationName;
      return {
        backend: run.agentBackend,
        threadId: run.agentThreadId,
        ...(title ? { title } : {}),
        ...(run.automationName ? { automationName: run.automationName } : {}),
      };
    }
    return undefined;
  }

  findHeadlessAutomationTurnForRequest(
    backend: AppServerBackendKind,
    request: AppServerPendingRequestNotification,
  ):
    | {
        agentBackend: AppServerBackendKind;
        agentThreadId: string;
        automationName?: string;
        automationRunId: string;
        executionMode: ThreadExecutionMode;
        queueEntryId: string;
        mcpConnectionIds?: string[];
        mcpGrantedConnectionIds?: string[];
        mcpServerAliases?: Record<string, string[]>;
        mcpAllowedServerNames?: string[];
        toolAllowlist?: string[];
      }
    | undefined {
    const turnId = request.params.turnId?.trim();
    if (turnId) {
      return this.headlessAutomationTurns.get(
        buildHeadlessAutomationTurnKey(backend, request.params.threadId, turnId),
      ) ?? this.headlessAutomationTurns.get(buildHeadlessAutomationTurnKey(backend, request.params.threadId, ""));
    }

    const keyPrefix = `${backend}:${request.params.threadId}:`;
    let match:
      | {
          agentBackend: AppServerBackendKind;
          agentThreadId: string;
          automationName?: string;
          automationRunId: string;
          executionMode: ThreadExecutionMode;
          queueEntryId: string;
        }
      | undefined;
    for (const [key, run] of this.headlessAutomationTurns.entries()) {
      if (!key.startsWith(keyPrefix)) {
        continue;
      }
      if (match) {
        return undefined;
      }
      match = run;
    }
    return match;
  }

  findHeadlessAutomationForThread(backend: AppServerBackendKind, threadId: string) {
    const matches = [...this.headlessAutomationTurns.values()].filter((run) => run.backend === backend && run.executionThreadId === threadId);
    return matches.length === 1 ? matches[0] : undefined;
  }
}
