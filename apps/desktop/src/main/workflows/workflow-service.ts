import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  WorkflowEngine, workflowSummary, type WorkflowActor, type WorkflowPorts, type WorkflowRun,
} from "@pwragent/owner-core/workflow-graph-engine";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import {
  validateWorkflowGraph, workflowCheck, workflowKey, workflowNumber, workflowObject, type WorkflowData,
} from "@pwragent/shared/workflow-graph";
import { checkAgentAccessRequest } from "../agent-tools/agent-access-ceiling";
import type { WorkflowHandler } from "../agent-tools/pwragent-workflow-graph-agent-tools";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { isProcessAlive } from "../profile";
import { ScriptService } from "../scripts/script-service";
import { workflowGraphStorage } from "../storage/desktop-workflow-graph-storage";
import { builtinWorkflows, workflowPrompts } from "./builtin-workflows";

type Gate = Parameters<WorkflowPorts["gate"]>[0];
type Wait = Extract<Gate, { type: "wait" }>;
type Observe = (actor: WorkflowActor, node: Wait) => Promise<"waiting" | "satisfied" | "failed">;

export class WorkflowService {
  private readonly active = new Map<string, WorkflowEngine>();

  constructor(
    private readonly host: DesktopBackendRegistry,
    private readonly observe: Observe,
    private readonly factoryAllowed: (actor: WorkflowActor) => boolean,
    private readonly store = workflowGraphStorage(builtinWorkflows),
    private readonly scripts = new ScriptService(host),
  ) {}

  start() {
    this.host.workflowHandler = this.handle;
    for (const run of this.store.recover(isProcessAlive)) this.launch(run, this.engine(run.actor));
  }

  stop() {
    this.host.workflowHandler = undefined;
    for (const engine of this.active.values()) engine.suspend();
  }

  private async authorize(actor: WorkflowActor, args: WorkflowData = {}) {
    const mode = await this.host.resolveAgentCallerExecutionMode(actor);
    if (checkAgentAccessRequest(mode, { executionMode: "full-access" }) || mode !== "full-access"
      || checkAgentAccessRequest(mode, args) || !await this.host.getThreadAgentMetadata(actor)) {
      throw new Error("Workflow requires a full-access Agent");
    }
  }

  readonly handle: WorkflowHandler = async (operation, args, caller) => {
    const actor = { backend: caller.backend, threadId: caller.threadId, turnId: caller.turnId ?? randomUUID() };
    const version = args.version === undefined ? undefined : workflowNumber(args.version);
    const id = args.runId as string;
    switch (operation) {
      case "workflow_list": return this.store.list();
      case "workflow_get": return this.store.get(workflowKey(args.slug), version);
      case "workflow_runs": return this.store.runs(actor, id);
      case "workflow_validate":
        validateWorkflowGraph(args.graph);
        return { valid: true };
    }
    await this.authorize(actor, args);
    caller.signal?.throwIfAborted();
    switch (operation) {
      case "workflow_upsert": return this.store.publish(validateWorkflowGraph(args.graph));
      case "workflow_patch_node": {
        const graph = this.store.get(workflowKey(args.slug), workflowNumber(version));
        const node = workflowObject(args.node);
        const index = graph.nodes.findIndex((n) => n.id === node.id);
        workflowCheck(index >= 0, "patch target");
        const nodes: unknown[] = [...graph.nodes];
        nodes[index] = node;
        return this.store.publish(validateWorkflowGraph({ ...graph, version: graph.version + 1, nodes }));
      }
      case "workflow_cancel": {
        const run = this.store.load(actor, id);
        const active = this.active.get(run.id);
        workflowCheck(active, "inactive or foreign run");
        active.cancel();
        return { cancelling: id };
      }
      case "workflow_retry": {
        const run = this.store.load(actor, id);
        workflowCheck(run.status === "failed" || run.status === "cancelled", "retry status");
        const root = run.frames[0]!;
        return this.trigger(actor, root.slug, root.version, workflowObject(this.store.read(root.input)));
      }
      case "workflow_trigger":
        return this.trigger(actor, workflowKey(args.slug), version, workflowObject(args.input ?? {}));
    }
  };

  private trigger(actor: WorkflowActor, slug: string, version: number | undefined, input: WorkflowData) {
    const engine = this.engine(actor);
    const run = engine.create(this.store.get(slug, version), input, actor);
    return this.launch(run, engine);
  }

  private launch(run: WorkflowRun, engine: WorkflowEngine) {
    this.active.set(run.id, engine);
    void engine.drive(run).catch(() => {
      // Losing a checkpoint race leaves the winner responsible for the run.
    }).finally(() => this.active.delete(run.id));
    return workflowSummary(run);
  }

  private engine(actor: WorkflowActor) {
    return new WorkflowEngine(this.store, {
      now: Date.now,
      sleep: (ms, signal) => sleep(ms, undefined, { signal }),
      gate: async (node, signal) => {
        await this.authorize(actor);
        signal.throwIfAborted();
        if (node.type === "approval") {
          // Always ask. A graph cannot declare standing Factory authority.
          const allowed = () => node.authority !== "factory" || this.factoryAllowed(actor);
          workflowCheck(allowed(), "Factory authority");
          const answer = await this.host.workflowApproval(actor, node.message, signal);
          if (answer === "approved") workflowCheck(allowed(), "Factory authority");
          return answer;
        }
        return this.wait(actor, node, signal);
      },
      action: async (node, args, signal) => {
        await this.authorize(actor, args);
        signal.throwIfAborted();
        switch (node.type) {
          case "script": {
            const input = node.slug === "workflow-preflight"
              ? workflowObject(await this.host.workflowGitState(actor.backend, actor.threadId)) : args;
            return this.scripts.workflow(actor, node.slug, input, signal);
          }
          case "decision": return this.host.callScriptTool(actor, "decisions_invoke", args, signal);
          case "tool":
            if (node.name === "start_review") return this.review(actor, args, signal);
            return this.host.callScriptTool(actor, node.name, args, signal);
          case "agent_turn": {
            const { service } = await this.host.promptTemplateOwner({ ...actor, transport: "mcp" }, true);
            const vars = Object.fromEntries(Object.entries(args).map(([key, value]) =>
              [key, typeof value === "string" ? value : JSON.stringify(value)]));
            const prompt = Object.hasOwn(workflowPrompts, node.template)
              ? service.renderBuiltin(workflowPrompts[node.template]!, vars)
              : await service.render(node.template, { vars });
            const cwd = await this.host.resolveThreadWorkspaceCwd(actor.backend, actor.threadId);
            workflowCheck(cwd, "workspace");
            signal.throwIfAborted();
            const automationRunId = randomUUID();
            return this.terminal(signal, async () => {
              const turn = await this.host.startAutomationHeadlessTurn({
                backend: node.backend, agentThreadId: actor.threadId, cwd,
                input: [{ type: "text", text: prompt }], model: node.model, reasoningEffort: node.reasoningEffort,
                automationRunId, automationName: "Workflow " + node.role, suppressBindingBroadcast: true,
                routing: { callerKind: "workflow", role: node.role, stepKind: node.role },
              });
              return { backend: node.backend, threadId: turn.headlessThreadId, turnId: turn.turnId };
            }, ({ backend, notification }) => {
              if (backend !== node.backend || notification.method !== "thread/turnQueue/updated") return;
              const p = notification.params;
              if (p.automationRunId !== automationRunId || p.status !== "terminal") return;
              workflowCheck(p.terminalStatus === "turn/completed" && !p.errorMessage, "turn outcome");
              return { text: p.finalText ?? "", turnId: p.turnId };
            });
          }
        }
      },
    });
  }

  private wait(actor: WorkflowActor, node: Wait, signal: AbortSignal): Promise<"ok"> {
    return new Promise((resolve, reject) => {
      // Subscribe before taking the snapshot, including during restart catch-up.
      let reading = false;
      let dirty = false;
      const refresh = async () => {
        if (reading) {
          dirty = true;
          return;
        }
        reading = true;
        do {
          dirty = false;
          const state = await this.observe(actor, node);
          if (dirty) continue;
          if (state === "satisfied") resolve("ok");
          if (state === "failed") reject(new Error("Prerequisite failed"));
        } while (dirty && !signal.aborted);
        reading = false;
      };
      const unsubscribe = this.host.onEvent(({ backend, notification, federationTarget }) => {
        if (federationTarget?.scope === "remote") return;
        if (node.when === "turn_completed") {
          if (backend !== actor.backend || (notification.method !== "turn/completed"
            && notification.method !== "turn/failed" && notification.method !== "turn/cancelled")
            || notification.params.threadId !== actor.threadId || notification.params.turnId !== node.turnId) return;
        } else if (notification.method === "pullRequest/status/updated") {
          const pr = notification.params.pr;
          if (node.prUrl && pr && typeof pr === "object" && "url" in pr && pr.url !== node.prUrl) return;
        } else if (notification.method !== "thread/pullRequests/updated"
          || backend !== actor.backend || notification.params.threadId !== actor.threadId) return;
        void refresh().catch(reject);
      });
      signal.addEventListener("abort", unsubscribe, { once: true });
      void refresh().catch(reject);
    });
  }

  private async review(actor: WorkflowActor, args: WorkflowData, signal: AbortSignal) {
    const { base } = workflowObject(args, ["base"]);
    workflowCheck(typeof base === "string" && base.length, "review base");
    return this.terminal(signal, async () => {
      const review = await this.host.workflowReview(actor, base, signal);
      return { backend: review.backend, threadId: review.reviewThreadId, turnId: review.turnId };
    }, ({ backend, notification }, turnId) => {
      if (backend !== actor.backend || (notification.method !== "item/completed"
        && notification.method !== "turn/failed" && notification.method !== "turn/cancelled")
        || notification.params.threadId !== actor.threadId || notification.params.turnId !== turnId) return;
      workflowCheck(notification.method === "item/completed", "review outcome");
      const item = workflowObject(notification.params.item);
      if (item.type !== "exitedReviewMode") return;
      const data = workflowObject(item.data);
      workflowCheck(!data.couldNotRun, "review unavailable");
      const { findings } = workflowObject(data.reviewOutput);
      workflowCheck(Array.isArray(findings), "review findings");
      return { openFindings: findings.length, findings };
    });
  }

  private async terminal(
    signal: AbortSignal, start: () => Promise<WorkflowActor>,
    result: (event: AgentEvent, turnId: string) => WorkflowData | undefined,
  ) {
    const early: AgentEvent[] = [];
    const pending: { target?: WorkflowActor } = {};
    let settled = false;
    const terminal = Promise.withResolvers<WorkflowData>();
    const observe = (event: AgentEvent) => {
      if (event.federationTarget?.scope === "remote" || settled) return;
      const { notification } = event;
      if (notification.method !== "item/completed" && notification.method !== "thread/turnQueue/updated"
        && notification.method !== "turn/failed" && notification.method !== "turn/cancelled") return;
      if (!pending.target) {
        const item = "item" in notification.params ? notification.params.item : undefined;
        if (notification.method !== "item/completed"
          || (item && typeof item === "object" && "type" in item && item.type === "exitedReviewMode")) {
          if (early.length === 64) early.shift();
          early.push(event);
        }
        return;
      }
      try {
        const value = result(event, pending.target.turnId);
        if (value) {
          settled = true;
          terminal.resolve(value);
        }
      } catch (error) {
        settled = true;
        terminal.reject(error);
      }
    };
    const unsubscribe = this.host.onEvent(observe);
    const stop = () => {
      unsubscribe();
      if (pending.target && !settled) void this.host.interruptTurn(pending.target).catch(() => undefined);
    };
    signal.addEventListener("abort", stop, { once: true });
    pending.target = await start();
    if (signal.aborted) {
      stop();
      signal.throwIfAborted();
    }
    for (const event of early) observe(event);
    early.length = 0;
    return terminal.promise;
  }
}
