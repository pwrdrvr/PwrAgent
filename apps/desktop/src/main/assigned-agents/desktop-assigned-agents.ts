import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  factoryAgent, parseFactorySelection, type FactorySelection, type TurnRouteDecision, type TurnRouteTarget,
} from "@pwragent/shared/turn-routing";
import { PromptSkipped, PromptTemplateService, promptReceipt } from "../saved-prompts/prompt-template-service";
import { setTimeout as sleep } from "node:timers/promises";
import { ModelWorkerBusy } from "@pwragent/owner-core/ordered-model-dispatch";
import { AssignedAgentService } from "@pwragent/owner-core/assigned-agent-service";
import type { WorkflowActor } from "@pwragent/owner-core/workflow-graph-engine";
import {
  taskKey, taskPhase, type AgentDefinition, type AssignedAgent, type TaskActor, type TaskEdge, type TaskThread,
} from "@pwragent/shared/assigned-agents";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { canonicalizeNavigationPath, navigationPathIdentity } from "@pwragent/shared/directory-navigation";
import type { PersonaDispatchRequest, PersonaDispatchResult } from "@pwragent/shared/persona-directory";
import type { PromptReceipt, PromptValues } from "@pwragent/shared/prompt-template";
import type { ReadThreadFamilyPricingRequest } from "@pwragent/shared/thread-family-pricing";
import { isThreadExecutionMode } from "@pwragent/shared/thread-execution-mode";
import type { AssignedDispatchRecord } from "@pwragent/sqlite-storage/assigned-agent-store";
import { checkAgentAccessRequest } from "../agent-tools/agent-access-ceiling";
import type { AssignedAgentHandler } from "../agent-tools/pwragent-assigned-agent-tools";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import {
  finalTextFromTerminalNotification, readTurnStatus, turnIdFromTerminalNotification,
} from "../app-server/backend-registry-notifications";
import { resolvePwragentRoot } from "../profile";
import { assignedAgentStorage } from "../storage/desktop-assigned-agent-storage";
import { redactSecretStringValue } from "../util/redact-mcp-tool-args";

type Outcome = { status: string; text: string; failure?: TaskEdge["failure"] };
type Receive = (id: string, outcome: Outcome | string) => void;
type WorkflowDispatch = {
  origin: NonNullable<TaskEdge["workflow"]>;
  accepted: (turn: WorkflowActor) => void;
  // Only the owner can supply the project selected by a Forge binding.
  forgeProject?: string;
  recheck?: () => void;
  submitting?: (pending: boolean) => void;
  prompt?: PromptReceipt;
};

// Persist an allowlisted reason only. Backends can echo task content in
// error messages, even when the failure is a simple rate limit.
function canonicalProjectKey(raw: string): string {
  const trimmed = raw.trim();
  const inner = trimmed.startsWith("directory:") ? trimmed.slice("directory:".length) : trimmed;
  const canonical = canonicalizeNavigationPath(inner);
  return canonical ? "directory:" + canonical : "";
}

function projectKeyIdentity(raw: string, ignoreCase = process.platform === "win32"): string {
  const trimmed = raw.trim();
  const inner = trimmed.startsWith("directory:") ? trimmed.slice("directory:".length) : trimmed;
  const identity = navigationPathIdentity(inner, ignoreCase);
  return identity ? "directory:" + identity : "";
}

function selectedRoleTemplate(receipt: PromptReceipt, projectKey?: string): TaskEdge["roleTemplate"] {
  // The first selection is the rendered template. Subsequent entries are fragments.
  const selected = receipt.selections[0];
  if (receipt.skipped || selected?.scope !== "repository" || !selected.project || !projectKey
    || projectKeyIdentity(selected.project) !== projectKeyIdentity(projectKey)) return;
  return { key: selected.key, version: selected.version };
}

function sameWorkspacePath(left: string, right: string): boolean {
  const ignoreCase = process.platform === "win32";
  if (navigationPathIdentity(left, ignoreCase) === navigationPathIdentity(right, ignoreCase)) return true;
  return navigationPathIdentity(path.resolve(left), ignoreCase)
    === navigationPathIdentity(path.resolve(right), ignoreCase);
}

function failureCategory(turn: unknown): TaskEdge["failure"] {
  if (!turn || typeof turn !== "object" || !("error" in turn) || !turn.error || typeof turn.error !== "object") return;
  const error = turn.error;
  const http = "httpStatusCode" in error ? error.httpStatusCode : undefined;
  const info = "codexErrorInfo" in error ? error.codexErrorInfo : undefined;
  const code = info && typeof info === "object" && "type" in info ? info.type : info;
  if ("block" in error && error.block) return "blocked";
  if (http === 429 || code === "usageLimitExceeded" || "quotaHeldUntil" in error || "rateLimitResetAt" in error) return "rateLimit";
  if (code === "contextWindowExceeded") return "context";
  if (http === 408 || http === 504) return "timeout";
  if (typeof http === "number" && http >= 500) return "provider";
}

const MAX_LIVE_EXCERPTS = 200;
const MAX_EXCERPT_CHARS = 1200;
const ROLE_DELEGATION_OPERATIONS = new Set([
  "assigned_agent_list",
  "assigned_agent_get",
  "assigned_agent_dispatch",
  "task_lineage_get",
]);

function trimExcerpt(text: string): string | undefined {
  const cleaned = redactSecretStringValue(text).trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_EXCERPT_CHARS ? cleaned.slice(0, MAX_EXCERPT_CHARS - 1).trimEnd() + "…" : cleaned;
}

function firstLineTitle(task: string, fallback: string): string {
  const first = task.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  if (!first) return fallback;
  return first.length > 120 ? first.slice(0, 119).trimEnd() + "…" : first;
}

function formatThreadLink(label: string, ref: TaskThread): string {
  return `[${label}](pwragent://thread/${encodeURIComponent(ref.threadId)}?backend=${encodeURIComponent(ref.backend)})`;
}

export class DesktopAssignedAgents {
  private readonly listeners = new Map<string, Receive>();
  private readonly liveExcerpts = new Map<string, string>();
  private readonly liveTurnExcerpts = new Map<string, string>();
  private readonly activeOperatorDispatches = new Map<string, Promise<PersonaDispatchResult>>();
  private readonly activeDeliveries = new Map<string, Promise<void>>();
  private activeRecovery?: Promise<void>;
  private readonly deliveryClaimPrefix = randomUUID();
  private readonly changeListeners = new Set<() => void>();

  subscribe(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyChanged(extra?: () => void) {
    if (extra) {
      try { extra(); } catch { /* A closed or faulty viewer listener must never break dispatch state. */ }
    }
    for (const listener of [...this.changeListeners]) {
      try { listener(); } catch { /* A closed or faulty viewer listener must never break dispatch state. */ }
    }
  }

  /**
   * Provider-boundary fence for role-dispatch origin notifications, matching SetupProposal
   * report delivery: claim durably before calling the provider, settle on acceptance or
   * uncertain failure, and cancel only while unclaimed before provider dispatch.
   */
  readonly deliveryFence = {
    claim: (entry: TaskThread & { id: string }): ((result: "accepted" | "uncertain") => void) | undefined => {
      if (!entry.id.startsWith("role-dispatch:")) return undefined;
      const requestId = entry.id.slice("role-dispatch:".length);
      if (!requestId) return undefined;
      const claimToken = `${this.deliveryClaimPrefix}:${requestId}`;
      const claimed = this.store.claimDispatchDelivery(requestId, entry, claimToken);
      if (!claimed) return undefined;
      return (result: "accepted" | "uncertain") => {
        const settled = this.store.settleDispatchDelivery(
          requestId,
          result === "accepted" ? "delivered" : "uncertain",
          {
            claimToken,
            error: result === "uncertain"
              ? "Result delivery to the conversation could not be confirmed. Check the conversation or worker thread."
              : null,
          },
        );
        if (settled) this.notifyChanged();
      };
    },
    cancel: (entry: TaskThread & { id: string }, reason?: string): void => {
      if (!entry.id.startsWith("role-dispatch:")) return;
      const requestId = entry.id.slice("role-dispatch:".length);
      if (!requestId) return;
      const safeReason = reason?.trim()
        ? redactSecretStringValue(reason.trim()).slice(0, 512)
        : "Result could not be posted to the conversation.";
      if (this.store.settleDispatchDelivery(requestId, "failed", { error: safeReason })) {
        this.notifyChanged();
      }
    },
  };
  private unsubscribe?: () => void;
  private readonly lifecycle: AssignedAgentService;
  private readonly shutdown = new AbortController();

  constructor(
    private readonly host: DesktopBackendRegistry,
    readonly store = assignedAgentStorage(),
    private readonly pwragentRoot?: string,
  ) {
    this.lifecycle = new AssignedAgentService(store);
    if (host.turnRouting) host.turnRouting.workerDefaults = (slug, projectKey) => {
      const model = (agent?: AgentDefinition) => agent && !agent.paused ? ({
        backend: agent.defaultBackend, model: agent.defaultModel, reasoningEffort: agent.defaultReasoningEffort,
      }) : undefined;
      const role = store.get(slug, undefined, true);
      const repository = projectKey ? store.get(slug, projectKey, true) : undefined;
      const agent = repository ?? role;
      const ref = agent?.activeSingletonThreadRef;
      return {
        role: model(role), repository: model(repository),
        binding: agent?.mode === "singleton" ? {
          backend: ref?.backend ?? agent.defaultBackend,
          providerId: ref?.backend === "codex" ? host.codexThreadProvider(ref.threadId) ?? null : undefined,
        } : undefined,
      };
    };
  }

  stop() {
    this.shutdown.abort();
  }

  private rememberExcerpt(store: Map<string, string>, key: string, rawText: string) {
    const excerpt = trimExcerpt(rawText);
    if (!excerpt) return undefined;
    if (store.has(key)) store.delete(key);
    store.set(key, excerpt);
    if (store.size > MAX_LIVE_EXCERPTS) {
      const oldest = store.keys().next().value;
      if (oldest !== undefined) store.delete(oldest);
    }
    return excerpt;
  }

  getLiveResultExcerpt(requestId: string): string | undefined {
    return this.liveExcerpts.get(requestId);
  }

  getLiveResultExcerptForTurn(child: TaskActor): string | undefined {
    return this.liveTurnExcerpts.get(taskKey(child));
  }

  private toDispatchResult(record: AssignedDispatchRecord, duplicate = false): PersonaDispatchResult {
    return {
      requestId: record.requestId,
      roleId: record.roleId,
      roleSlug: record.roleSlug,
      roleName: record.roleName,
      ...(record.projectKey ? { projectKey: record.projectKey } : {}),
      status: record.status === "submitting" ? "running" : record.status,
      ...(record.worker ? { worker: record.worker } : {}),
      ...(record.origin ? { origin: record.origin } : {}),
      ...(this.liveExcerpts.get(record.requestId) ? { resultExcerpt: this.liveExcerpts.get(record.requestId) } : {}),
      ...(record.deliveryState !== "none" ? { deliveryState: record.deliveryState } : {}),
      ...(record.deliveryError ? { deliveryError: record.deliveryError } : {}),
      ...(record.error ? { error: record.error } : {}),
      ...(duplicate ? { duplicate: true } : {}),
    };
  }

  async waitForDispatch(requestId: string): Promise<PersonaDispatchResult | undefined> {
    const inflight = this.activeOperatorDispatches.get(requestId);
    if (inflight) return await inflight;
    const saved = this.store.getDispatch(requestId);
    return saved ? this.toDispatchResult(saved) : undefined;
  }

  private project(ref: TaskThread) {
    const summary = this.host.getCachedThreadSummary(ref);
    const key = summary?.projectKey ?? summary?.linkedDirectories[0]?.path;
    return key ? canonicalProjectKey(key) || undefined : undefined;
  }

  /** Project election for a manual run. Never create or claim a singleton here. */
  previewWorker(actor: TaskThread, slug: string, allowed?: ReadonlySet<string>) {
    const projectKey = this.project(actor);
    const agent = this.store.get(slug, projectKey);
    if (!agent || agent.paused || (allowed && (!agent.toolAllowlist || agent.toolAllowlist.some(name => !allowed.has(name))))
      || (agent.activeSingletonThreadRef?.threadId === actor.threadId && agent.defaultBackend === actor.backend)) return;
    return {
      projectKey, backend: agent.defaultBackend, model: agent.defaultModel,
      reasoningEffort: agent.defaultReasoningEffort, pinned: agent.mode === "singleton",
    };
  }

  private async authorize(actor: TaskActor, project?: string, operation?: string) {
    const mode = await this.host.resolveAgentCallerExecutionMode(actor);
    const agentMeta = await this.host.getThreadAgentMetadata(actor);
    const liveTools = this.store.tools(actor, { liveAssignment: true });
    const roleDelegationAllowed = Boolean(
      agentMeta
      && operation
      && ROLE_DELEGATION_OPERATIONS.has(operation)
      && liveTools?.includes(operation),
    );
    if (!roleDelegationAllowed
      && (mode !== "full-access" || checkAgentAccessRequest(mode, { executionMode: "full-access" }) || !agentMeta)) {
      throw new Error("Assigned roles require a full-access Agent");
    }
    if (project !== undefined && (!project || !(await this.host.resolveThreadFileAccessRoots(actor.backend, actor.threadId)).includes(project))) {
      throw new Error("Forge project outside assigned Agent scope");
    }
    return mode;
  }

  lineage(thread: TaskThread, view?: Pick<ReadThreadFamilyPricingRequest, "lineageFocus" | "lineageLimit">) {
    const root = view?.lineageFocus ?? { backend: thread.backend, threadId: thread.threadId };
    return this.readLineage(root, view?.lineageLimit ?? 100, !!view, !!view && !view.lineageFocus);
  }

  private readLineage(root: TaskActor, limit: number, includeContext = false, latest = false) {
    const { threadId } = root;
    return this.store.lineage(root, this.host.getCachedThreadSummary(root)?.title ?? threadId, (ref) => {
      const summary = this.host.getCachedThreadSummary(ref);
      return { title: summary?.title, model: summary?.model, createdAt: summary?.createdAt, updatedAt: summary?.updatedAt,
        status: summary?.archivedAt ? "archived" : summary?.threadStatus ?? "unknown" };
    }, { limit, includeContext, latest });
  }

  readonly handle: AssignedAgentHandler = async (operation, args, caller) => {
    const { backend, threadId, turnId } = caller;
    const actor = { backend, threadId, turnId };
    const project = this.project(actor);
    if ((args.projectKey !== undefined && args.projectKey !== project) || (args.scope === "project" && !project)
      || (args.scope === "profile" && args.projectKey !== undefined)) throw new Error("Invalid role project");
    const projectKey = args.scope === "profile" ? undefined : project;
    const slug = args.slug as string;
    if (operation === "assigned_agent_dispatch") {
      const selection = args.selection === undefined ? undefined : parseFactorySelection(args.selection);
      if (selection && (selection.worker || args.scope)) throw Error("Conflicting assigned worker or scope");
      return this.dispatch(actor, slug, args.task as string, args.vars as PromptValues ?? {}, "assigned_agent",
        caller.signal, args.title as string | undefined, args.scope as AgentDefinition["scope"] | undefined, undefined,
        selection && { ...selection, worker: { kind: "role", role: slug } }, caller.scriptRouting?.report, caller.scriptRouting);
    }
    await this.authorize(actor, undefined, operation);
    switch (operation) {
      case "task_lineage_get":
        // An Agent can narrow its own work. Caller paths and other
        // threads' turn pickers are for the local desktop only.
        return this.readLineage({ backend, threadId, turnId: args.turnId as string | undefined },
          (args.limit as number | undefined) ?? 100);
      case "assigned_agent_list": return this.store.list(project);
      case "assigned_agent_upsert":
        if (this.store.tools(actor)) throw new Error("Restricted agents cannot configure roles");
        return this.store.upsert({ ...args as AgentDefinition, projectKey });
      case "assigned_agent_get":
      case "assigned_agent_delete": {
        const agent = this.store.get(slug, projectKey, args.scope !== undefined);
        if (!agent) throw new Error("Unknown assigned agent");
        if (operation === "assigned_agent_get") return agent;
        if (this.store.tools(actor)) throw new Error("Restricted agents cannot configure roles");
        const deleted = this.store.delete(agent);
        if (deleted) await this.host.purgeRoleKnowledge(agent.id);
        return { deleted };
      }
    }
  };

  dispatch(actor: TaskActor, slug: string, task: string, vars: PromptValues, callerKind: "assigned_agent" | "workflow",
    cancellation?: AbortSignal, title?: string, scope?: AgentDefinition["scope"], workflow?: WorkflowDispatch,
    selection?: FactorySelection, report?: (decision: TurnRouteDecision) => void,
    routeOwner?: import("../agent-tools/agent-tool-definition").AgentToolCallContext["scriptRouting"],
    admitted?: WorkflowDispatch["accepted"]) {
    const signal = cancellation ? AbortSignal.any([this.shutdown.signal, cancellation]) : this.shutdown.signal;
    if (selection && factoryAgent(selection.worker) !== slug) throw Error("Conflicting assigned worker.");
    const script = routeOwner?.taskOnly ? undefined : routeOwner;
    const forgeProject = workflow?.forgeProject;
    const project = forgeProject !== undefined ? "directory:" + forgeProject : script?.projectKey ?? this.project(actor);
    const projectKey = scope === "profile" ? undefined : project;
    const initial = this.store.get(slug, projectKey, scope !== undefined);
    if (!initial || (scope && initial.scope !== scope)) throw new Error("Unknown assigned agent");
    if (initial.paused) throw new Error("Assigned agent is paused");
    if (initial.activeSingletonThreadRef?.threadId === actor.threadId && initial.defaultBackend === actor.backend) {
      throw new Error("A singleton cannot wait on itself");
    }
    const authorizeRole = async (agent: AgentDefinition) => {
      const mode = await this.authorize(actor, forgeProject, callerKind === "assigned_agent" ? "assigned_agent_dispatch" : undefined);
      const allowed = this.store.tools(actor, { liveAssignment: true });
      if (allowed && (!agent.toolAllowlist || agent.toolAllowlist.some(name => !allowed.includes(name)))) {
        throw new Error("Role exceeds caller tool permissions");
      }
      return mode;
    };
    let prompt = task;
    let roleTemplate: TaskEdge["roleTemplate"];
    const routing = {
      callerKind: script ? "script" : admitted ? "handoff" : callerKind,
      ...(selection?.worker?.kind === "role" ? { role: slug } : {}),
      stepKind: script ? "handoff" : admitted ? "subagent" : selection?.worker?.kind === "worker" ? "agent_turn" : slug,
      projectKey: project,
      provenance: workflow?.forgeProject ? "forge" : script?.provenance ?? this.host.currentTurnInputSource?.(actor) ?? "unknown",
    };
    let selected: TurnRouteTarget | undefined;
    let effective: TurnRouteTarget | undefined;
    const choose = async (agent: AgentDefinition, pinned?: TaskThread["backend"]) => {
      if (!selection) return;
      if (!this.host.turnRouting) throw Error("Turn routing unavailable");
      const { projectKey, ...tags } = routing;
      selected = await this.host.turnRouting.prepareSelection(routing, {
        ...tags, ...(projectKey ? { projectKey } : {}), backend: agent.defaultBackend,
      }, selection, decision => {
        effective = decision.effective;
        report?.(decision);
      }, pinned);
    };
    const selections = workflow?.prompt?.selections ?? [];
    return this.lifecycle.dispatch(slug, projectKey, {
      caller: actor,
      wait: async (signal) => { await sleep(200, undefined, { signal }); },
      active: async (ref) => {
        if (this.host.getThreadInfo(ref)?.archived) return false;
        if (ref.backend !== "claude") return this.host.isThreadActiveForService(ref, "assigned");
        const current = await this.host.resolveThread(ref);
        return !!current && current.archivedAt === undefined;
      },
      busy: (ref) => !!this.host.getActiveTurnForThread(ref),
      prepare: async (agent) => {
        if (agent.id !== initial.id || agent.updatedAt !== initial.updatedAt) {
          throw new Error("Assigned agent changed during dispatch");
        }
        await authorizeRole(agent);
        if (!this.host.turnRouting) throw new Error("Turn routing unavailable");
        const allowed = this.store.tools(actor, { liveAssignment: true });
        prompt = task;
        roleTemplate = undefined;
        if (agent.instructionsTemplateId) {
          let service: PromptTemplateService;
          if (!allowed || allowed.includes("prompt_template_render")) {
            service = (await this.host.promptTemplateOwner({
              ...actor, transport: "mcp", scriptProject: workflow?.forgeProject,
            }, true)).service;
          } else {
            // Render the target role's operator-bound template in target-project scope only,
            // never exposing the caller's private agent-scoped prompt templates.
            const targetProject = (agent.projectKey ?? project)?.replace(/^directory:/, "");
            service = new PromptTemplateService(
              this.pwragentRoot ?? resolvePwragentRoot(),
              targetProject
                ? { projectPath: targetProject, repo: { name: path.basename(targetProject), path: targetProject } }
                : {},
            );
          }
          let role: PromptReceipt | undefined;
          prompt = (await service.render(agent.instructionsTemplateId, { vars, record(receipt) {
            role = receipt;
            roleTemplate = selectedRoleTemplate(receipt, project);
            if (receipt.skipped && workflow?.prompt) {
              Object.assign(workflow.prompt, promptReceipt("", [...selections, ...receipt.selections], true));
            }
          } })) + "\n\n" + task;
          if (workflow?.prompt && role) {
            Object.assign(workflow.prompt, promptReceipt(prompt, [...selections, ...role.selections]));
          }
        }
      },
      create: async (agent, recheck) => {
        const cwd = workflow?.forgeProject ?? await this.host.resolveThreadWorkspaceCwd(actor.backend, actor.threadId);
        await choose(agent, agent.mode === "singleton" ? agent.defaultBackend : undefined);
        const executionMode = await authorizeRole(agent);
        recheck();
        let restricted = false;
        const { backend, threadId } = await this.host.startThread({
          backend: selected?.backend ?? agent.defaultBackend, model: selected?.model ?? agent.defaultModel,
          reasoningEffort: selected ? selected.reasoningEffort : agent.defaultReasoningEffort,
          executionMode, rejectExecutionModePromotion: true, cwd,
          ...(project?.startsWith("directory:") ? { directoryKey: project, workMode: "local" as const } : {}),
          agent: { name: agent.name },
          // A role shares the caller's checkout. Discovering its PRs must not
          // enroll the worker in Auto-fix. Leave existing singleton choices alone.
          prAutoDispatchEnabled: false,
          mcpConnectionIds: [], mcpProviderServersEnabled: false,
          ...(agent.toolAllowlist ? {
            restrictWorker: (child: TaskThread) => {
              this.store.restrict(child, agent.toolAllowlist!);
              restricted = true;
            },
          } : {}),
          ...(agent.mode === "isolated" ? { parentThreadBackend: actor.backend, parentThreadId: actor.threadId } : {}),
        });
        const ref = { backend, threadId };
        if (!restricted && agent.toolAllowlist) this.store.restrict(ref, agent.toolAllowlist);
        return ref;
      },
      run: async (agent, ref, recheck) => {
        const messageOrigin = await this.host.buildAgentMessageOrigin(actor);
        const executionMode = await this.host.resolveAgentCallerExecutionMode(ref);
        // A singleton can predate the binding or have been moved while queued.
        // Never silently move it, fork a replacement or reuse another repo's context.
        if (forgeProject !== undefined && await this.host.resolveThreadWorkspaceCwd(ref.backend, ref.threadId) !== forgeProject) {
          throw new Error("Assigned worker is outside the Forge project");
        }
        await choose(agent, ref.backend);
        const callerMode = await authorizeRole(agent);
        const accessRefusal = checkAgentAccessRequest(callerMode, { executionMode });
        if (accessRefusal) throw new Error(accessRefusal.message);
        recheck();
        const startedAt = Date.now();
        return this.observe(ref, signal, agent.mode === "isolated" ? actor : undefined, async () => {
          const start = () => {
            recheck();
            return this.host.startAssignedTurn({
              ...ref, executionMode, messageOrigin, input: [{ type: "text", text: prompt }],
              model: selected?.model ?? agent.defaultModel, reasoningEffort: selected ? selected.reasoningEffort : agent.defaultReasoningEffort,
              serviceTier: selected?.serviceTier, routing: selection ? routing : { callerKind, role: slug, stepKind: slug, projectKey: project,
                ...(forgeProject !== undefined ? { provenance: "forge" } : {}) },
            }, callerKind === "workflow" ? "automation" : "agent");
          };
          const turn = selection && this.host.turnRouting
            ? await this.host.turnRouting.startSelected(routing, ref.threadId, signal, async retry => {
              if (retry) {
                workflow?.submitting?.(false);
                await routeOwner?.recheck?.();
                workflow?.recheck?.();
                const retryCallerMode = await authorizeRole(agent);
                const retryWorkerMode = await this.host.resolveAgentCallerExecutionMode(ref);
                const retryRefusal = checkAgentAccessRequest(retryCallerMode, { executionMode: retryWorkerMode });
                if (retryRefusal) throw new Error(retryRefusal.message);
                if ((forgeProject !== undefined && await this.host.resolveThreadWorkspaceCwd(ref.backend, ref.threadId) !== forgeProject)
                  || executionMode !== retryWorkerMode) {
                  throw Error("Assigned worker changed during dispatch.");
                }
                signal.throwIfAborted();
              }
              workflow?.submitting?.(true);
              const result = await start();
              if (result === "busy") {
                workflow?.submitting?.(false);
                // Ordinary busy handling can replace the worker and plan.
                // After a refusal that would repeat an attempted model.
                if (retry) throw new ModelWorkerBusy("Assigned worker became busy during fallback.");
              }
              return result;
            })
            : await start();
          if (turn === "busy") return turn;
          return {
            parent: actor, child: { ...ref, turnId: turn.turnId }, projectKey: project, workflow: workflow?.origin,
            roleName: agent.name, roleSlug: slug, roleId: agent.id, agentMode: agent.mode, roleTemplate,
            model: effective?.model ?? selected?.model ?? agent.defaultModel, startedAt, status: "running", title: title ?? agent.name,
            startedByLabel: this.host.getCachedThreadSummary(actor)?.title,
          };
        }, workflow?.accepted ?? admitted);
      },
    }, signal);
  }

  // Fan-outs share one subscription. Streamed deltas never walk the set of tasks.
  private listen(ref: TaskThread, receive: Receive) {
    const key = buildThreadIdentityKey(ref.backend, ref.threadId);
    if (this.listeners.has(key)) throw new Error("Duplicate assigned thread admission");
    this.unsubscribe ??= this.host.onEvent(({ backend, notification, federationTarget }) => {
      if (federationTarget?.scope === "remote") return;
      if (backend === "codex" && notification.method === "item/completed") {
        const { item, turnId, threadId } = notification.params;
        if (turnId && item && typeof item === "object" && "type" in item && item.type === "agentMessage"
          && "text" in item && typeof item.text === "string" && item.text.trim()
          && (!("phase" in item) || item.phase !== "commentary")) {
          this.listeners.get(buildThreadIdentityKey(backend, threadId))?.(turnId, item.text);
        }
        return;
      }
      if (notification.method !== "turn/completed" && notification.method !== "turn/failed"
        && notification.method !== "turn/cancelled") return;
      const listener = this.listeners.get(buildThreadIdentityKey(backend, notification.params.threadId));
      if (!listener) return;
      const id = turnIdFromTerminalNotification(notification);
      if (!id) return;
      const status = notification.method === "turn/completed"
        ? readTurnStatus(notification.params.turn) ?? "completed" : notification.method.slice(5);
      listener(id, {
        status, text: finalTextFromTerminalNotification(notification) ?? "",
        failure: status === "failed" && "turn" in notification.params ? failureCategory(notification.params.turn) : undefined,
      });
    });
    this.listeners.set(key, receive);
    return () => {
      this.listeners.delete(key);
      if (!this.listeners.size) {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
      }
    };
  }

  private async observe(ref: TaskThread, signal: AbortSignal, isolatedParent: TaskThread | undefined,
    start: () => Promise<TaskEdge | "busy">, accepted?: WorkflowDispatch["accepted"]) {
    // Codex emits its answer separately, sometimes before start resolves.
    // Keep only the last completed message for each pending turn, in memory.
    const answers = new Map<string, string>();
    const early = new Map<string, Outcome>();
    const done = Promise.withResolvers<Outcome>();
    let target: TaskActor | undefined;
    const unsubscribe = this.listen(ref, (id, event) => {
      if ((target && target.turnId !== id) || early.has(id)) return;
      if (typeof event === "string") {
        answers.set(id, event);
        return;
      }
      const outcome = { ...event, text: event.text || answers.get(id) || "" };
      if (target) done.resolve(outcome);
      else early.set(id, outcome);
    });
    const abort = () => {
      // Interrupt is a request. Only a matching terminal releases admission.
      if (target?.turnId) void this.host.interruptTurn({ ...target, turnId: target.turnId }).catch(() => undefined);
    };
    let clearPending: (() => void) | undefined;
    try {
      if (isolatedParent) clearPending = this.store.beginIsolated(isolatedParent, ref);
      const edge = await start();
      if (edge === "busy") return "busy" as const;
      target = edge.child;
      // The provider already owns the turn. Even a failed lineage commit
      // must leave the observer and admission in place until its terminal.
      let recordingError: Error | undefined;
      try {
        // Record the workflow receipt with the accepted turn, before
        // waiting for its terminal or granting another singleton ticket.
        this.store.start(edge, accepted ? () => {
          accepted({ ...ref, turnId: edge.child.turnId! });
          clearPending?.();
        } : clearPending);
        clearPending = undefined;
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : "storage unavailable";
        recordingError = new Error("Assigned turn " + target.turnId + " was accepted but lineage could not be recorded: " + detail, { cause });
      }
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted && !early.has(target.turnId!)) abort();
      const result = early.get(target.turnId!) ?? await done.promise;
      if (recordingError) throw recordingError;
      // A deadline requests interruption, but admission stays held until
      // the backend confirms it. Preserve a completed or failed outcome.
      const expired = signal.reason === "timeout" && taskPhase(result.status) === "stopped";
      this.store.finish(target, expired ? "timeout" : result.status, result.failure);
      if (result.text) this.rememberExcerpt(this.liveTurnExcerpts, taskKey(target), result.text);
      signal.throwIfAborted();
      if (result.status !== "completed") throw new Error("Assigned turn " + result.status);
      return { ...target, text: result.text };
    } finally {
      signal.removeEventListener("abort", abort);
      unsubscribe();
      clearPending?.();
    }
  }

  /**
   * Direct operator delegation from Automations -> Agents or from an ordinary conversation.
   * Preserves idempotency across retries/restarts, strict project isolation, no automatic
   * Full Access escalation, instructions rendered once per dispatch, and exactly-once result
   * delivery back to the originating conversation.
   */
  async dispatchOperator(
    request: PersonaDispatchRequest,
    options: {
      registeredProjects: readonly string[];
      onChanged?: () => void;
      pwragentRoot?: string;
    },
  ): Promise<PersonaDispatchResult> {
    const requestId = typeof request.requestId === "string" ? request.requestId.trim() : "";
    const task = typeof request.task === "string" ? request.task.trim() : "";
    if (!requestId || requestId.length > 128 || requestId.includes("\0")) {
      throw new Error("Invalid dispatch request id.");
    }
    if (!task || task.length > 100_000 || task.includes("\0")) {
      throw new Error("Enter a task to send.");
    }

    // Idempotency fence: retries and restart replays never duplicate a task or worker.
    const existing = this.store.getDispatch(requestId);
    if (existing) {
      return this.toDispatchResult(existing, true);
    }

    const role = this.store.getById(request.roleId);
    if (!role || role.updatedAt !== request.updatedAt) {
      throw new Error("Role changed. Refresh the directory.");
    }
    if (role.paused) {
      throw new Error("Paused. Resume to send tasks.");
    }

    const origin = request.origin;
    const originNavSummary = origin ? this.host.getCachedNavigationThread?.(origin) : undefined;
    const originRawSummary = origin ? this.host.getCachedThreadSummary(origin) : undefined;
    const originSummary = originNavSummary ?? originRawSummary;
    if (origin && !originSummary) {
      throw new Error("Originating conversation is unavailable.");
    }
    const registeredByIdentity = new Map<string, string>();
    for (const registered of options.registeredProjects) {
      const id = projectKeyIdentity(registered);
      if (id && !registeredByIdentity.has(id)) registeredByIdentity.set(id, registered);
    }
    const originProjectIdentities = new Set<string>();
    const addOriginProject = (raw?: string) => {
      if (!raw) return;
      const id = projectKeyIdentity(raw);
      if (id) originProjectIdentities.add(id);
    };
    addOriginProject(originNavSummary?.projectKey);
    addOriginProject(originRawSummary?.projectKey);
    for (const dir of originNavSummary?.linkedDirectories ?? []) {
      addOriginProject(dir.path);
    }
    for (const dir of originRawSummary?.linkedDirectories ?? []) {
      addOriginProject(dir.path);
    }
    if (origin) {
      const originCwd = await this.host.resolveThreadWorkspaceCwd(origin.backend, origin.threadId).catch(() => undefined);
      addOriginProject(originCwd);
    }

    let effectiveProjectKey: string | undefined;
    if (role.scope === "project") {
      const roleIdentity = role.projectKey ? projectKeyIdentity(role.projectKey) : "";
      const registeredRoleKey = roleIdentity ? registeredByIdentity.get(roleIdentity) : undefined;
      if (!role.projectKey || !registeredRoleKey) {
        throw new Error("Role project is no longer registered.");
      }
      if (request.projectKey && projectKeyIdentity(request.projectKey) !== roleIdentity) {
        throw new Error("Project does not match this role’s project scope.");
      }
      if (origin && !originProjectIdentities.has(roleIdentity)) {
        throw new Error("This conversation is outside the role’s project scope.");
      }
      effectiveProjectKey = registeredRoleKey;
    } else {
      const requested = request.projectKey?.trim() || undefined;
      if (requested) {
        const registeredRequested = registeredByIdentity.get(projectKeyIdentity(requested));
        if (!registeredRequested) {
          throw new Error("Choose a registered project.");
        }
        effectiveProjectKey = registeredRequested;
      } else if (originProjectIdentities.size === 1) {
        const only = originProjectIdentities.values().next().value;
        const registeredOnly = only ? registeredByIdentity.get(only) : undefined;
        if (registeredOnly) effectiveProjectKey = registeredOnly;
      }
      if (!effectiveProjectKey) {
        throw new Error("Choose a project before sending a task.");
      }
    }

    const executionMode = request.executionMode ?? "default";
    if (!isThreadExecutionMode(executionMode)) {
      throw new Error("Invalid execution mode.");
    }

    const title = request.title?.trim()
      ? request.title.trim().slice(0, 256)
      : firstLineTitle(task, role.name);
    const projectPath = effectiveProjectKey.slice("directory:".length);

    const claim = this.store.beginDispatch({
      requestId,
      roleId: role.id,
      roleSlug: role.slug,
      roleName: role.name,
      projectKey: effectiveProjectKey,
      origin,
      title,
      status: "queued",
    });
    if (claim.duplicate) {
      return this.toDispatchResult(claim.dispatch, true);
    }
    options.onChanged?.();

    const admitted = Promise.withResolvers<PersonaDispatchResult>();
    let resolvedAdmitted = false;
    const resolveAdmittedOnce = (value: PersonaDispatchResult) => {
      if (resolvedAdmitted) return;
      resolvedAdmitted = true;
      admitted.resolve(value);
    };
    const rejectAdmittedOnce = (error: unknown) => {
      if (resolvedAdmitted) return;
      resolvedAdmitted = true;
      admitted.reject(error);
    };

    const parentActor: TaskActor = origin ?? { backend: role.defaultBackend, threadId: `operator:${role.id}` };
    const signal = this.shutdown.signal;
    let prompt = task;
    let roleTemplate: TaskEdge["roleTemplate"];

    const verifyLiveRole = (): AssignedAgent => {
      const live = this.store.getById(role.id);
      if (live?.paused) throw new Error("Paused. Resume to send tasks.");
      if (!live || live.updatedAt !== role.updatedAt) {
        throw new Error("Role changed during dispatch.");
      }
      return live;
    };

    const runPromise = (async (): Promise<PersonaDispatchResult> => {
      let terminalRecord: AssignedDispatchRecord | undefined;
      let terminalExcerpt: string | undefined;
      let terminalResult: PersonaDispatchResult;

      try {
        try {
          const outcome = await this.lifecycle.dispatch(
            role.slug,
            role.scope === "project" ? role.projectKey : undefined,
            {
              caller: origin,
              onQueued: () => {
                const queued = this.store.getDispatch(requestId);
                this.notifyChanged(options.onChanged);
                if (queued) resolveAdmittedOnce(this.toDispatchResult(queued));
              },
              wait: async (waitSignal) => { await sleep(200, undefined, { signal: waitSignal }); },
              active: async (ref) => {
                if (this.host.getThreadInfo(ref)?.archived) return false;
                if (ref.backend !== "claude") return this.host.isThreadActiveForService(ref, "assigned");
                const current = await this.host.resolveThread(ref);
                return !!current && current.archivedAt === undefined;
              },
              busy: (ref) => !!this.host.getActiveTurnForThread(ref),
              prepare: async (agent) => {
                const live = verifyLiveRole();
                if (live.id !== agent.id) throw new Error("Role changed during dispatch.");
                prompt = task;
                roleTemplate = undefined;
                if (live.instructionsTemplateId) {
                  const templateService = new PromptTemplateService(
                    options.pwragentRoot ?? this.pwragentRoot ?? resolvePwragentRoot(),
                    { projectPath, repo: { name: path.basename(projectPath), path: projectPath } },
                  );
                  try {
                    const rendered = await templateService.render(live.instructionsTemplateId, {
                      record(receipt) { roleTemplate = selectedRoleTemplate(receipt, effectiveProjectKey); },
                    });
                    prompt = rendered + "\n\n" + task;
                  } catch (error) {
                    if (!(error instanceof PromptSkipped)) throw error;
                    prompt = task;
                  }
                }
              },
              create: async (agent, recheck) => {
                verifyLiveRole();
                recheck();
                let restricted = false;
                const { backend, threadId } = await this.host.startThread({
                  backend: agent.defaultBackend,
                  model: agent.defaultModel,
                  reasoningEffort: agent.defaultReasoningEffort,
                  executionMode,
                  rejectExecutionModePromotion: true,
                  cwd: projectPath,
                  directoryKey: effectiveProjectKey,
                  workMode: "local",
                  agent: { name: agent.name },
                  prAutoDispatchEnabled: false,
                  mcpConnectionIds: [],
                  mcpProviderServersEnabled: false,
                  ...(agent.toolAllowlist ? {
                    restrictWorker: (child: TaskThread) => {
                      this.store.restrict(child, agent.toolAllowlist!);
                      restricted = true;
                    },
                  } : {}),
                  ...(agent.mode === "isolated" && origin
                    ? { parentThreadBackend: origin.backend, parentThreadId: origin.threadId }
                    : {}),
                });
                const ref = { backend, threadId };
                if (!restricted && agent.toolAllowlist) this.store.restrict(ref, agent.toolAllowlist);
                this.store.updateDispatch(requestId, { worker: ref });
                this.notifyChanged(options.onChanged);
                return ref;
              },
              run: async (agent, ref, recheck) => {
                verifyLiveRole();
                recheck();
                if (role.scope === "project") {
                  const workerCwd = await this.host.resolveThreadWorkspaceCwd(ref.backend, ref.threadId).catch(() => undefined);
                  if (workerCwd && !sameWorkspacePath(workerCwd, projectPath)) {
                    throw new Error("Assigned worker is outside the role’s project scope.");
                  }
                }
                const messageOrigin = origin
                  ? await this.host.buildAgentMessageOrigin(origin)
                  : { kind: "pwragent" as const };
                const workerMode = await this.host.resolveAgentCallerExecutionMode(ref);
                const operatorAccessRefusal = checkAgentAccessRequest(executionMode, { executionMode: workerMode });
                if (operatorAccessRefusal) throw new Error(operatorAccessRefusal.message);
                verifyLiveRole();
                recheck();
                const startedAt = Date.now();
                return this.observe(ref, signal, agent.mode === "isolated" ? origin : undefined, async () => {
                  verifyLiveRole();
                  recheck();
                  this.store.updateDispatch(requestId, { status: "submitting", worker: ref });
                  const turn = await this.host.startAssignedTurn({
                    ...ref,
                    executionMode: workerMode,
                    messageOrigin,
                    input: [{ type: "text", text: prompt }],
                    model: agent.defaultModel,
                    reasoningEffort: agent.defaultReasoningEffort,
                    routing: {
                      callerKind: "assigned_agent",
                      role: agent.slug,
                      stepKind: agent.slug,
                      projectKey: effectiveProjectKey,
                    },
                  }, "agent");
                  if (turn === "busy") {
                    const queued = this.store.updateDispatch(requestId, { status: "queued", worker: ref });
                    this.notifyChanged(options.onChanged);
                    if (queued) resolveAdmittedOnce(this.toDispatchResult(queued));
                    return turn;
                  }
                  return {
                    parent: parentActor, projectKey: effectiveProjectKey, roleTemplate,
                    child: { ...ref, turnId: turn.turnId },
                    roleName: agent.name,
                    roleSlug: agent.slug,
                    roleId: agent.id,
                    agentMode: agent.mode,
                    model: agent.defaultModel,
                    startedAt,
                    status: "running",
                    title,
                    startedByLabel: origin ? (originSummary?.title?.trim() || "conversation") : "Agents",
                  };
                }, (acceptedWorker) => {
                  const updated = this.store.updateDispatch(requestId, {
                    status: "running",
                    worker: acceptedWorker,
                  });
                  this.notifyChanged(options.onChanged);
                  if (updated) resolveAdmittedOnce(this.toDispatchResult(updated));
                });
              },
            },
            signal,
          );
          terminalExcerpt = outcome.text ? this.rememberExcerpt(this.liveExcerpts, requestId, outcome.text) : undefined;
          terminalRecord = this.store.updateDispatch(requestId, {
            status: "completed",
            worker: { backend: outcome.backend, threadId: outcome.threadId, turnId: outcome.turnId },
            error: null,
            deliveryState: origin ? "pending" : "none",
            deliveryError: null,
          });
          this.notifyChanged(options.onChanged);
          terminalResult = terminalRecord
            ? this.toDispatchResult(terminalRecord)
            : {
                requestId,
                roleId: role.id,
                roleSlug: role.slug,
                roleName: role.name,
                projectKey: effectiveProjectKey,
                status: "completed" as const,
                worker: { backend: outcome.backend, threadId: outcome.threadId, turnId: outcome.turnId },
                origin,
                ...(origin ? { deliveryState: "pending" as const } : {}),
                resultExcerpt: terminalExcerpt,
              };
          resolveAdmittedOnce(terminalResult);
        } catch (error) {
          const message = error instanceof Error
            ? redactSecretStringValue(error.message).slice(0, 512)
            : "Task dispatch failed.";
          const current = this.store.getDispatch(requestId);
          const failedStatus = current?.status === "submitting" ? "uncertain" : "failed";
          const shouldNotifyOrigin = Boolean(origin && resolvedAdmitted && failedStatus === "failed");
          terminalRecord = this.store.updateDispatch(requestId, {
            status: failedStatus,
            error: message,
            deliveryState: shouldNotifyOrigin ? "pending" : "none",
            deliveryError: null,
          });
          this.notifyChanged(options.onChanged);
          if (!resolvedAdmitted) {
            rejectAdmittedOnce(error instanceof Error ? error : new Error(message));
          }
          terminalResult = terminalRecord
            ? this.toDispatchResult(terminalRecord)
            : {
                requestId,
                roleId: role.id,
                roleSlug: role.slug,
                roleName: role.name,
                projectKey: effectiveProjectKey,
                status: failedStatus,
                origin,
                error: message,
              };
        }

        // Origin delivery runs strictly outside worker execution try/catch so a wake
        // error can NEVER rewrite a completed or failed worker task's own status.
        if (origin && terminalRecord && terminalRecord.deliveryState === "pending") {
          await this.deliverResultForRecord(terminalRecord, {
            excerpt: terminalExcerpt,
            onChanged: options.onChanged,
          });
          const refreshed = this.store.getDispatch(requestId);
          return refreshed ? this.toDispatchResult(refreshed) : terminalResult;
        }
        return terminalResult;
      } finally {
        this.activeOperatorDispatches.delete(requestId);
      }
    })();

    this.activeOperatorDispatches.set(requestId, runPromise);
    // Avoid unhandled rejection if caller already received an earlier error.
    void runPromise.catch(() => undefined);
    return await admitted.promise;
  }

  /**
   * Recover unclaimed pending origin deliveries and reconcile stale in-flight claims after restart.
   * Zero writes when idle; never blindly retries claimed/uncertain deliveries; never re-invokes workers.
   */
  async recoverPendingDeliveries(onChanged?: () => void): Promise<void> {
    if (this.activeRecovery) return this.activeRecovery;
    const recovery = (async () => {
      const reconciled = this.store.reconcileDispatches(this.deliveryClaimPrefix);
      if (reconciled > 0) this.notifyChanged(onChanged);
      const pending = this.store.pendingDeliveries(this.deliveryClaimPrefix);
      for (const record of pending) {
        await this.deliverResultForRecord(record, {
          excerpt: this.liveExcerpts.get(record.requestId),
          onChanged,
        });
      }
    })().finally(() => {
      if (this.activeRecovery === recovery) this.activeRecovery = undefined;
    });
    this.activeRecovery = recovery;
    return recovery;
  }

  private buildOriginWakeupText(record: AssignedDispatchRecord, excerpt?: string): { text: string; title: string } {
    if (record.status === "failed") {
      const reason = record.error?.trim() || "Task dispatch failed.";
      const lines = [
        `${record.roleName} could not finish "${record.title}": ${reason}`,
        ...(record.worker ? [`Worker: ${formatThreadLink(record.roleName, record.worker)}`] : []),
      ];
      return { text: lines.join("\n"), title: `${record.roleName} task failed` };
    }
    const childLinks = record.worker
      ? this.lineage(record.worker, { lineageFocus: record.worker, lineageLimit: 16 }).root.children.map((child) =>
          `- ${child.roleName ?? child.title} (${child.agentMode === "isolated" ? "Per task" : "Standing"} · ${child.status}): ${formatThreadLink(child.title, child.threadRef)}`,
        )
      : [];
    const lines = [
      `${record.roleName} finished "${record.title}".`,
      ...(record.worker ? [`Worker: ${formatThreadLink(record.roleName, record.worker)}`] : []),
      ...(childLinks.length ? ["Delegated work:", ...childLinks] : []),
      ...(excerpt ? ["", excerpt] : []),
    ];
    return { text: lines.join("\n"), title: `${record.roleName} finished` };
  }

  private deliverResultForRecord(
    record: AssignedDispatchRecord,
    options?: { excerpt?: string; onChanged?: () => void },
  ): Promise<void> {
    const { requestId } = record;
    const inflight = this.activeDeliveries.get(requestId);
    if (inflight) return inflight;
    const run = (async () => {
      const live = this.store.getDispatch(requestId);
      if (!live || !live.origin || live.deliveryState !== "pending" || live.deliveryClaim) return;
      const queueEntryId = "role-dispatch:" + requestId;
      if (this.host.hasQueuedTurn?.({ ...live.origin, queueEntryId })) return;

      const { text, title } = this.buildOriginWakeupText(live, options?.excerpt ?? this.liveExcerpts.get(requestId));
      const usesHostFence = Boolean(this.host.usesDurableRoleDeliveryFence);

      if (usesHostFence) {
        const beforeState = live.deliveryState;
        const beforeError = live.deliveryError;
        try {
          await this.host.deliverOwnerWakeup({ ...live.origin, text }, queueEntryId, title, requestId);
        } catch (error) {
          const safeError = error instanceof Error
            ? redactSecretStringValue(error.message).slice(0, 512)
            : "Result could not be posted to the conversation.";
          const after = this.store.getDispatch(requestId);
          if (after?.deliveryState === "pending" && !after.deliveryClaim) {
            this.store.settleDispatchDelivery(requestId, "failed", { error: safeError });
          } else if (after?.deliveryState === "submitting") {
            this.store.settleDispatchDelivery(requestId, "uncertain", {
              claimToken: after.deliveryClaim,
              error: safeError,
            });
          }
        } finally {
          const latest = this.store.getDispatch(requestId);
          if (!latest || latest.deliveryState !== beforeState || latest.deliveryError !== beforeError) {
            this.notifyChanged(options?.onChanged);
          }
        }
        return;
      }

      // Direct/mock host without a turn-queue provider-boundary fence:
      // claim durably before calling deliverOwnerWakeup, then settle delivered or uncertain.
      const claimToken = `${this.deliveryClaimPrefix}:${requestId}`;
      const claimed = this.store.claimDispatchDelivery(requestId, live.origin, claimToken);
      if (!claimed) return;
      try {
        await this.host.deliverOwnerWakeup({ ...live.origin, text }, queueEntryId, title, requestId);
        this.store.settleDispatchDelivery(requestId, "delivered", { claimToken, error: null });
      } catch (error) {
        const safeError = error instanceof Error
          ? redactSecretStringValue(error.message).slice(0, 512)
          : "Result delivery to the conversation could not be confirmed.";
        this.store.settleDispatchDelivery(requestId, "uncertain", { claimToken, error: safeError });
      } finally {
        this.notifyChanged(options?.onChanged);
      }
    })().finally(() => {
      this.activeDeliveries.delete(requestId);
    });
    this.activeDeliveries.set(requestId, run);
    return run;
  }
}
