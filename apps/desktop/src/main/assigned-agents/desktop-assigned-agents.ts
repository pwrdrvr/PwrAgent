import {
  factoryAgent, parseFactorySelection, type FactorySelection, type TurnRouteDecision, type TurnRouteTarget,
} from "@pwragent/shared/turn-routing";
import { promptReceipt } from "../saved-prompts/prompt-template-service";
import { setTimeout as sleep } from "node:timers/promises";
import { ModelWorkerBusy } from "@pwragent/owner-core/ordered-model-dispatch";
import { AssignedAgentService } from "@pwragent/owner-core/assigned-agent-service";
import type { WorkflowActor } from "@pwragent/owner-core/workflow-graph-engine";
import { taskPhase, type AgentDefinition, type TaskActor, type TaskEdge, type TaskThread } from "@pwragent/shared/assigned-agents";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { PromptReceipt, PromptValues } from "@pwragent/shared/prompt-template";
import type { ReadThreadFamilyPricingRequest } from "@pwragent/shared/thread-family-pricing";
import { checkAgentAccessRequest } from "../agent-tools/agent-access-ceiling";
import type { AssignedAgentHandler } from "../agent-tools/pwragent-assigned-agent-tools";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import {
  finalTextFromTerminalNotification, readTurnStatus, turnIdFromTerminalNotification,
} from "../app-server/backend-registry-notifications";
import { AssignedMemory } from "./assigned-memory";
import { assignedAgentStorage } from "../storage/desktop-assigned-agent-storage";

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

export class DesktopAssignedAgents {
  private readonly listeners = new Map<string, Receive>();
  private unsubscribe?: () => void;
  private readonly lifecycle: AssignedAgentService;
  private readonly shutdown = new AbortController();

  constructor(private readonly host: DesktopBackendRegistry, readonly store = assignedAgentStorage(),
    private readonly memory = new AssignedMemory()) {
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

  private async project(ref: TaskThread) {
    // A committed move outranks both cold and enriched provider summaries.
    // Without a move, keep the project key across worktree discovery.
    const handoff = await this.host.committedHandoffDirectory(ref.backend, ref.threadId);
    const summary = handoff ? undefined : this.host.getCachedNavigationThread(ref) ?? await this.host.readMemoryThreadSummary(ref);
    const primary = handoff ?? summary?.linkedDirectories[0];
    const key = summary?.projectKey ?? primary?.worktreePath ?? primary?.path;
    return key && !key.startsWith("directory:") ? "directory:" + key : key;
  }

  async memoryScopes(ref: TaskThread) {
    const project = await this.project(ref);
    return this.memory.scopes(ref, project, (slug, key) => this.store.get(slug, key, true));
  }

  purgeMemoryAssignment(ref: TaskThread, assertOwner: () => void) {
    return this.memory.purge(ref, assertOwner);
  }

  /** Project election for a manual run. Never create or claim a singleton here. */
  async previewWorker(actor: TaskThread, slug: string, allowed?: ReadonlySet<string>) {
    const projectKey = await this.project(actor);
    const agent = this.store.get(slug, projectKey);
    if (!agent || agent.paused || (allowed && (!agent.toolAllowlist || agent.toolAllowlist.some(name => !allowed.has(name))))
      || (agent.activeSingletonThreadRef?.threadId === actor.threadId && agent.defaultBackend === actor.backend)) return;
    return {
      projectKey, backend: agent.defaultBackend, model: agent.defaultModel,
      reasoningEffort: agent.defaultReasoningEffort, pinned: agent.mode === "singleton",
    };
  }

  private async authorize(actor: TaskActor, project?: string) {
    const mode = await this.host.resolveAgentCallerExecutionMode(actor);
    if (mode !== "full-access" || checkAgentAccessRequest(mode, { executionMode: "full-access" })
      || !await this.host.getThreadAgentMetadata(actor)) throw new Error("Assigned roles require a full-access Agent");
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
    const project = await this.project(actor);
    if ((args.projectKey !== undefined && args.projectKey !== project) || (args.scope === "project" && !project)
      || (args.scope === "profile" && args.projectKey !== undefined)) throw new Error("Invalid role project");
    const projectKey = args.scope === "profile" ? undefined : project;
    const slug = args.slug as string;
    if (operation === "assigned_agent_dispatch") {
      const selection = args.selection === undefined ? undefined : parseFactorySelection(args.selection);
      if (selection && (selection.worker || args.scope)) throw Error("Conflicting assigned worker or scope");
      const script = caller.scriptRouting?.taskOnly ? undefined : caller.scriptRouting;
      return this.dispatchInProject(script?.projectKey ?? project, actor, slug, args.task as string,
        args.vars as PromptValues ?? {}, "assigned_agent",
        caller.signal, args.title as string | undefined, args.scope as AgentDefinition["scope"] | undefined, undefined,
        selection && { ...selection, worker: { kind: "role", role: slug } }, caller.scriptRouting?.report, caller.scriptRouting);
    }
    await this.authorize(actor);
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
        return { deleted: this.store.delete(agent) };
      }
    }
  };

  async dispatch(actor: TaskActor, slug: string, task: string, vars: PromptValues, callerKind: "assigned_agent" | "workflow",
    cancellation?: AbortSignal, title?: string, scope?: AgentDefinition["scope"], workflow?: WorkflowDispatch,
    selection?: FactorySelection, report?: (decision: TurnRouteDecision) => void,
    routeOwner?: import("../agent-tools/agent-tool-definition").AgentToolCallContext["scriptRouting"],
    admitted?: WorkflowDispatch["accepted"]) {
    const script = routeOwner?.taskOnly ? undefined : routeOwner;
    const project = workflow?.forgeProject !== undefined
      ? "directory:" + workflow.forgeProject : script?.projectKey ?? await this.project(actor);
    return this.dispatchInProject(project, actor, slug, task, vars, callerKind, cancellation, title, scope, workflow,
      selection, report, routeOwner, admitted);
  }

  private dispatchInProject(project: string | undefined, actor: TaskActor, slug: string, task: string,
    vars: PromptValues, callerKind: "assigned_agent" | "workflow",
    cancellation?: AbortSignal, title?: string, scope?: AgentDefinition["scope"], workflow?: WorkflowDispatch,
    selection?: FactorySelection, report?: (decision: TurnRouteDecision) => void,
    routeOwner?: import("../agent-tools/agent-tool-definition").AgentToolCallContext["scriptRouting"],
    admitted?: WorkflowDispatch["accepted"]) {
    const signal = cancellation ? AbortSignal.any([this.shutdown.signal, cancellation]) : this.shutdown.signal;
    if (selection && factoryAgent(selection.worker) !== slug) throw Error("Conflicting assigned worker.");
    const script = routeOwner?.taskOnly ? undefined : routeOwner;
    const forgeProject = workflow?.forgeProject;
    const projectKey = scope === "profile" ? undefined : project;
    const initial = this.store.get(slug, projectKey, scope !== undefined);
    if (!initial || (scope && initial.scope !== scope)) throw new Error("Unknown assigned agent");
    if (initial.paused) throw new Error("Assigned agent is paused");
    if (initial.activeSingletonThreadRef?.threadId === actor.threadId && initial.defaultBackend === actor.backend) {
      throw new Error("A singleton cannot wait on itself");
    }
    const authorizeRole = async (agent: AgentDefinition) => {
      const mode = await this.authorize(actor, forgeProject);
      const allowed = this.store.tools(actor);
      if (allowed && (!agent.toolAllowlist || agent.toolAllowlist.some(name => !allowed.includes(name)))) {
        throw new Error("Role exceeds caller tool permissions");
      }
      return mode;
    };
    let prompt = task;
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
        const allowed = this.store.tools(actor);
        prompt = task;
        if (agent.instructionsTemplateId) {
          if (allowed && !allowed.includes("prompt_template_render")) throw new Error("Role lacks prompt access");
          const { service } = await this.host.promptTemplateOwner({
            ...actor, transport: "mcp", scriptProject: workflow?.forgeProject,
          }, true);
          let role: PromptReceipt | undefined;
          prompt = (await service.render(agent.instructionsTemplateId, { vars, record(receipt) {
            role = receipt;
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
        const { backend, threadId } = await this.host.startThread({
          backend: selected?.backend ?? agent.defaultBackend, model: selected?.model ?? agent.defaultModel,
          reasoningEffort: selected ? selected.reasoningEffort : agent.defaultReasoningEffort,
          executionMode, rejectExecutionModePromotion: true, cwd, agent: { name: agent.name },
          // A role shares the caller's checkout. Discovering its PRs must not
          // enroll the worker in Auto-fix. Leave existing singleton choices alone.
          prAutoDispatchEnabled: false,
          mcpConnectionIds: [], mcpProviderServersEnabled: false,
          ...(agent.mode === "isolated" ? { parentThreadBackend: actor.backend, parentThreadId: actor.threadId } : {}),
        });
        const ref = { backend, threadId };
        if (agent.toolAllowlist) this.store.restrict(ref, agent.toolAllowlist);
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
        await authorizeRole(agent);
        recheck();
        await this.memory.bind(ref, agent);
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
                await authorizeRole(agent);
                if ((forgeProject !== undefined && await this.host.resolveThreadWorkspaceCwd(ref.backend, ref.threadId) !== forgeProject)
                  || executionMode !== await this.host.resolveAgentCallerExecutionMode(ref)) {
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
            parent: actor, child: { ...ref, turnId: turn.turnId }, workflow: workflow?.origin,
            roleName: agent.name, roleSlug: slug, roleId: agent.id, agentMode: agent.mode,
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
      signal.throwIfAborted();
      if (result.status !== "completed") throw new Error("Assigned turn " + result.status);
      return { ...target, text: result.text };
    } finally {
      signal.removeEventListener("abort", abort);
      unsubscribe();
      clearPending?.();
    }
  }
}
