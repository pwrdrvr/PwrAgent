import { setTimeout as sleep } from "node:timers/promises";
import { AssignedAgentService } from "@pwragent/owner-core/assigned-agent-service";
import type { AgentDefinition, TaskActor, TaskEdge, TaskThread } from "@pwragent/shared/assigned-agents";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { PromptValues } from "@pwragent/shared/prompt-template";
import { checkAgentAccessRequest } from "../agent-tools/agent-access-ceiling";
import type { AssignedAgentHandler } from "../agent-tools/pwragent-assigned-agent-tools";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import {
  finalTextFromTerminalNotification, readTurnStatus, turnIdFromTerminalNotification,
} from "../app-server/backend-registry-notifications";
import { assignedAgentStorage } from "../storage/desktop-assigned-agent-storage";

type Outcome = { status: string; text: string };
type Receive = (id: string, outcome: Outcome | string) => void;

export class DesktopAssignedAgents {
  private readonly listeners = new Map<string, Receive>();
  private unsubscribe?: () => void;
  private readonly lifecycle: AssignedAgentService;
  private readonly shutdown = new AbortController();

  constructor(private readonly host: DesktopBackendRegistry, readonly store = assignedAgentStorage()) {
    this.lifecycle = new AssignedAgentService(store);
  }

  stop() {
    this.shutdown.abort();
  }

  private project(ref: TaskThread) {
    const summary = this.host.getCachedThreadSummary(ref);
    const key = summary?.projectKey ?? summary?.linkedDirectories[0]?.path;
    return key && !key.startsWith("directory:") ? "directory:" + key : key;
  }

  private async authorize(actor: TaskActor) {
    const mode = await this.host.resolveAgentCallerExecutionMode(actor);
    if (mode !== "full-access" || checkAgentAccessRequest(mode, { executionMode: "full-access" })
      || !await this.host.getThreadAgentMetadata(actor)) throw new Error("Assigned roles require a full-access Agent");
    return mode;
  }

  lineage({ backend, threadId }: TaskThread) {
    const root = { backend, threadId };
    return this.store.lineage(root, this.host.getCachedThreadSummary(root)?.title ?? threadId, (ref) => {
      const summary = this.host.getCachedThreadSummary(ref);
      return { title: summary?.title, model: summary?.model, createdAt: summary?.createdAt, updatedAt: summary?.updatedAt,
        status: summary?.archivedAt ? "archived" : summary?.threadStatus ?? "unknown" };
    });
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
      return this.dispatch(actor, slug, args.task as string, args.vars as PromptValues ?? {}, "assigned_agent",
        caller.signal, args.title as string | undefined, args.scope as AgentDefinition["scope"] | undefined);
    }
    await this.authorize(actor);
    switch (operation) {
      case "task_lineage_get": return this.lineage(actor);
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

  dispatch(actor: TaskActor, slug: string, task: string, vars: PromptValues, callerKind: "assigned_agent" | "workflow",
    cancellation?: AbortSignal, title?: string, scope?: AgentDefinition["scope"]) {
    const signal = cancellation ? AbortSignal.any([this.shutdown.signal, cancellation]) : this.shutdown.signal;
    const project = this.project(actor);
    const projectKey = scope === "profile" ? undefined : project;
    const initial = this.store.get(slug, projectKey, scope !== undefined);
    if (!initial || (scope && initial.scope !== scope)) throw new Error("Unknown assigned agent");
    if (initial.activeSingletonThreadRef?.threadId === actor.threadId && initial.defaultBackend === actor.backend) {
      throw new Error("A singleton cannot wait on itself");
    }
    let prompt = task;
    return this.lifecycle.dispatch(slug, projectKey, {
      caller: actor,
      wait: async (signal) => { await sleep(200, undefined, { signal }); },
      active: async (ref) => {
        if (this.host.getThreadInfo(ref)?.archived) return false;
        if (ref.backend !== "claude") return this.host.isThreadActiveForService(ref);
        const current = await this.host.resolveThread(ref);
        return !!current && current.archivedAt === undefined;
      },
      busy: (ref) => !!this.host.getActiveTurnForThread(ref),
      prepare: async (agent) => {
        await this.authorize(actor);
        if (!this.host.turnRouting) throw new Error("Turn routing unavailable");
        const allowed = this.store.tools(actor);
        if (allowed && (!agent.toolAllowlist || agent.toolAllowlist.some((name) => !allowed.includes(name)))) {
          throw new Error("Role exceeds caller tool permissions");
        }
        if (agent.instructionsTemplateId) {
          const { service } = await this.host.promptTemplateOwner({ ...actor, transport: "mcp" }, true);
          prompt = (await service.render(agent.instructionsTemplateId, { vars })) + "\n\n" + task;
        }
      },
      create: async (agent) => {
        const cwd = await this.host.resolveThreadWorkspaceCwd(actor.backend, actor.threadId);
        const executionMode = await this.authorize(actor);
        signal.throwIfAborted();
        const { backend, threadId } = await this.host.startThread({
          backend: agent.defaultBackend, model: agent.defaultModel, reasoningEffort: agent.defaultReasoningEffort,
          executionMode, rejectExecutionModePromotion: true, cwd, agent: { name: agent.name },
          mcpConnectionIds: [], mcpProviderServersEnabled: false,
          ...(agent.mode === "isolated" ? { parentThreadBackend: actor.backend, parentThreadId: actor.threadId } : {}),
        });
        const ref = { backend, threadId };
        if (agent.toolAllowlist) this.store.restrict(ref, agent.toolAllowlist);
        return ref;
      },
      run: async (agent, ref) => {
        await this.authorize(actor);
        const messageOrigin = await this.host.buildAgentMessageOrigin(actor);
        const executionMode = await this.host.resolveAgentCallerExecutionMode(ref);
        signal.throwIfAborted();
        const startedAt = Date.now();
        return this.observe(ref, signal, async () => {
          const turn = await this.host.startAssignedTurn({
            ...ref, executionMode, messageOrigin, input: [{ type: "text", text: prompt }],
            model: agent.defaultModel, reasoningEffort: agent.defaultReasoningEffort,
            routing: { callerKind, role: slug, stepKind: slug, projectKey: project },
          }, callerKind === "workflow" ? "automation" : "agent");
          if (turn === "busy") return turn;
          return {
            parent: actor, child: { ...ref, turnId: turn.turnId }, roleName: agent.name, roleSlug: slug, agentMode: agent.mode,
            model: agent.defaultModel, startedAt, status: "running", title: title ?? agent.name,
            startedByLabel: this.host.getCachedThreadSummary(actor)?.title,
          };
        });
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
      listener(id, { status, text: finalTextFromTerminalNotification(notification) ?? "" });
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

  private async observe(ref: TaskThread, signal: AbortSignal, start: () => Promise<TaskEdge | "busy">) {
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
    try {
      const edge = await start();
      if (edge === "busy") return "busy" as const;
      target = edge.child;
      this.store.start(edge);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted && !early.has(target.turnId!)) abort();
      const result = early.get(target.turnId!) ?? await done.promise;
      this.store.finish(target, result.status);
      signal.throwIfAborted();
      if (result.status !== "completed") throw new Error("Assigned turn " + result.status);
      return { ...target, text: result.text };
    } finally {
      signal.removeEventListener("abort", abort);
      unsubscribe();
    }
  }
}
