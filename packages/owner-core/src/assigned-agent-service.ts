import {
  taskKey, type AssignedAgent, type TaskActor, type TaskEdge, type TaskLineage, type TaskLineageNode, type TaskThread,
} from "@pwragent/shared/assigned-agents";

export interface AssignedAgentRegistry {
  get(slug: string, projectKey?: string): AssignedAgent | undefined;
  enqueue(id: string, caller?: TaskThread): number;
  first(id: string, ticket: number): boolean;
  release(ticket: number): void;
  bind(agent: AssignedAgent, ref: TaskThread): void;
}

export interface AgentLifecycle {
  caller?: TaskThread;
  wait(signal: AbortSignal): Promise<void>;
  active(ref: TaskThread): Promise<boolean>;
  busy(ref: TaskThread): boolean;
  prepare(agent: AssignedAgent): Promise<void>;
  create(agent: AssignedAgent): Promise<TaskThread>;
  run(agent: AssignedAgent, thread: TaskThread): Promise<"busy" | (TaskActor & { text: string })>;
}

/** Allocate before the first await. Keep the ticket through the terminal
 * event, including when another process owns the next dispatch. */
export class AssignedAgentService {
  // Wait on the local predecessor rather than polling SQLite once per
  // queued request. Only a process's first live ticket checks other owners.
  private readonly tails = new Map<string, Promise<void>>();

  constructor(private readonly registry: AssignedAgentRegistry) {}

  async dispatch(slug: string, projectKey: string | undefined, host: AgentLifecycle, signal: AbortSignal) {
    signal.throwIfAborted();
    const initial = this.registry.get(slug, projectKey);
    if (!initial) throw new Error("Unknown assigned agent");
    const ticket = initial.mode === "singleton" ? this.registry.enqueue(initial.id, host.caller) : undefined;
    const previous = this.tails.get(initial.id);
    let wake!: () => void;
    // If a middle ticket is withdrawn, its successors still await the
    // original predecessor, even after this caller has returned.
    const released = new Promise<void>((resolve) => { wake = resolve; });
    const next = previous ? previous.then(() => released) : released;
    if (ticket !== undefined) this.tails.set(initial.id, next);
    try {
      if (ticket !== undefined) {
        if (previous) {
          let abort!: () => void;
          const cancelled = new Promise<never>((_, reject) => { abort = () => reject(signal.reason); });
          signal.addEventListener("abort", abort, { once: true });
          try {
            await Promise.race([previous, cancelled]);
          } finally {
            signal.removeEventListener("abort", abort);
          }
        }
        signal.throwIfAborted();
        while (!this.registry.first(initial.id, ticket)) await host.wait(signal);
      }
      const agent = this.registry.get(slug, projectKey);
      if (!agent || agent.id !== initial.id || initial.updatedAt !== agent.updatedAt) {
        throw new Error("Assigned agent changed while queued");
      }
      await host.prepare(agent);
      signal.throwIfAborted();
      let thread = agent.activeSingletonThreadRef;
      for (;;) {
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
        const result = await host.run(agent, thread);
        if (result !== "busy") return result;
        // Only a proven pre-admission refusal may be retried.
        await host.wait(signal);
      }
    } finally {
      if (ticket !== undefined) void next.then(() => {
        if (this.tails.get(initial.id) === next) this.tails.delete(initial.id);
      });
      wake();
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
  const byThread = new Map<string, TaskEdge[]>();
  const whole = new Set<string>();
  for (const edge of edges) {
    const { backend, threadId } = edge.parent;
    for (const [index, key] of [
      [byParent, taskKey(edge.parent)], [byThread, taskKey({ backend, threadId })],
    ] as const) {
      const children = index.get(key) ?? [];
      children.push(edge);
      index.set(key, children);
    }
  }
  const nodes = new Map<string, TaskLineageNode>();
  const threads = new Set<string>();
  const actors: TaskActor[] = [];
  function append(edge: TaskEdge, parent?: TaskLineageNode) {
    const { child, roleSlug, roleName, agentMode, model, status, startedByLabel } = edge;
    const { backend, threadId } = child;
    const nodeId = taskKey(child);
    const identity = taskKey({ backend, threadId });
    if (nodes.has(nodeId) || whole.has(identity) || (!child.turnId && threads.has(identity))) return;
    if (!child.turnId) whole.add(identity);
    const node: TaskLineageNode = {
      nodeId, navigable: edge.navigable, parentNodeId: parent?.nodeId, threadRef: { backend, threadId }, backend,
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
    const index = whole.has(node.nodeId) ? byThread : byParent;
    for (const edge of index.get(node.nodeId) ?? []) append(edge, node);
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
