import {
  taskKey, type AssignedAgent, type TaskActor, type TaskEdge, type TaskLineage, type TaskLineageNode, type TaskThread,
} from "@pwragent/shared/assigned-agents";

export interface AssignedAgentRegistry {
  get(slug: string, projectKey?: string): AssignedAgent | undefined;
  enqueue(id: string): number;
  first(id: string, ticket: number): boolean;
  release(ticket: number): void;
  bind(agent: AssignedAgent, ref: TaskThread): void;
}

export interface AgentLifecycle {
  wait(signal: AbortSignal): Promise<void>;
  active(ref: TaskThread): Promise<boolean>;
  busy(ref: TaskThread): boolean;
  prepare(agent: AssignedAgent): Promise<void>;
  create(agent: AssignedAgent): Promise<TaskThread>;
  run(agent: AssignedAgent, thread: TaskThread): Promise<TaskActor & { text: string }>;
}

/** Allocate before the first await. Keep the ticket through the terminal
 * event, including when another process owns the next dispatch. */
export class AssignedAgentService {
  constructor(private readonly registry: AssignedAgentRegistry) {}

  async dispatch(slug: string, projectKey: string | undefined, host: AgentLifecycle, signal: AbortSignal) {
    signal.throwIfAborted();
    const initial = this.registry.get(slug, projectKey);
    if (!initial) throw new Error("Unknown assigned agent");
    const ticket = initial.mode === "singleton" ? this.registry.enqueue(initial.id) : undefined;
    try {
      if (ticket !== undefined) {
        while (!this.registry.first(initial.id, ticket)) await host.wait(signal);
      }
      const agent = this.registry.get(slug, projectKey);
      if (!agent || agent.id !== initial.id || initial.updatedAt !== agent.updatedAt) {
        throw new Error("Assigned agent changed while queued");
      }
      await host.prepare(agent);
      signal.throwIfAborted();
      let thread = agent.activeSingletonThreadRef;
      if (thread) {
        while (host.busy(thread)) await host.wait(signal);
        if (!await host.active(thread)) thread = undefined;
      }
      signal.throwIfAborted();
      if (!thread) {
        thread = await host.create(agent);
        if (ticket !== undefined) this.registry.bind(agent, thread);
      }
      signal.throwIfAborted();
      return await host.run(agent, thread);
    } finally {
      if (ticket !== undefined) this.registry.release(ticket);
    }
  }
}

export type TaskPrice = { micros: number; partial?: boolean; model?: string; durationMs?: number };

/** A handoff owns its thread. An assigned dispatch owns just its turn.
 * Descendants of a singleton belong to the dispatch that started them. */
export function taskLineage(
  root: TaskThread, title: string, edges: TaskEdge[], now: number,
  prices: (tasks: TaskActor[]) => ReadonlyMap<string, TaskPrice>,
): TaskLineage {
  const byParent = new Map<string, TaskEdge[]>();
  const whole = new Set([taskKey(root)]);
  for (const edge of edges) if (!edge.child.turnId) whole.add(taskKey(edge.child));
  for (const edge of edges) {
    const parent = taskKey({ backend: edge.parent.backend, threadId: edge.parent.threadId });
    const key = whole.has(parent) ? parent : taskKey(edge.parent);
    const children = byParent.get(key) ?? [];
    children.push(edge);
    byParent.set(key, children);
  }
  const nodes = new Map<string, TaskLineageNode>();
  const threads = new Set<string>();
  const actors: TaskActor[] = [];
  function append(edge: TaskEdge, parent?: TaskLineageNode) {
    const { child, roleSlug, roleName, agentMode, model, status, startedByLabel } = edge;
    const { backend, threadId } = child;
    const nodeId = taskKey(child);
    if (nodes.has(nodeId) || (child.turnId && whole.has(taskKey({ backend, threadId })))) return;
    const node: TaskLineageNode = {
      nodeId, parentNodeId: parent?.nodeId, threadRef: { backend, threadId }, backend,
      roleSlug, roleName, agentMode, model, status, title: edge.title, startedByLabel,
      durationMs: Math.max(0, (edge.finishedAt ?? now) - edge.startedAt), costUsd: 0, children: [],
    };
    nodes.set(nodeId, node);
    actors.push(child);
    threads.add(taskKey(node.threadRef));
    parent?.children.push(node);
  }
  append({ child: root, parent: root, title, startedAt: now, status: "root" });
  // Map iteration visits newly appended nodes, without recursive stack growth.
  for (const node of nodes.values()) {
    for (const edge of byParent.get(node.nodeId) ?? []) append(edge, node);
  }
  const costs = prices(actors);
  let totalCostMicros = 0;
  let partial = false;
  for (const node of nodes.values()) {
    const price = costs.get(node.nodeId);
    partial ||= !price || !!price.partial;
    if (!price) continue;
    node.costUsd = price.micros / 1e6;
    totalCostMicros += price.micros;
    node.model = price.model ?? node.model;
    node.durationMs = price.durationMs ?? node.durationMs;
  }
  return { root: nodes.get(taskKey(root))!, tasks: nodes.size, agents: threads.size, totalCostMicros, partial };
}
