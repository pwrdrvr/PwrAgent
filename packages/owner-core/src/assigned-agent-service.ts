import {
  taskKey, taskPhase, type AssignedAgent, type TaskActor, type TaskEdge, type TaskLineage,
  type TaskLineageNode, type TaskLineageRun, type TaskThread,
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
  onQueued?: () => void;
  wait(signal: AbortSignal): Promise<void>;
  active(ref: TaskThread): Promise<boolean>;
  busy(ref: TaskThread): boolean;
  prepare(agent: AssignedAgent): Promise<void>;
  /** Recheck after host-side awaits, immediately before each provider call. */
  create(agent: AssignedAgent, recheck: () => void): Promise<TaskThread>;
  run(agent: AssignedAgent, thread: TaskThread, recheck: () => void): Promise<"busy" | (TaskActor & { text: string })>;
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
    if (initial.paused) throw new Error("Assigned agent is paused");
    // Isolated workers have no ticket to prevent a concurrent edit or pause.
    const { id, updatedAt } = initial;
    const current = () => {
      signal.throwIfAborted();
      const live = this.registry.get(slug, projectKey);
      if (live?.paused) throw new Error("Assigned agent is paused");
      if (!live || live.id !== id || live.updatedAt !== updatedAt) {
        throw new Error("Assigned agent changed during dispatch");
      }
      return live;
    };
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
          host.onQueued?.();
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
        while (!this.registry.first(initial.id, ticket)) {
          host.onQueued?.();
          await host.wait(signal);
        }
      }
      const agent = current();
      await host.prepare(agent);
      signal.throwIfAborted();
      let thread = agent.activeSingletonThreadRef;
      for (;;) {
        if (thread) {
          while (host.busy(thread)) {
            host.onQueued?.();
            await host.wait(signal);
          }
          if (!await host.active(thread)) thread = undefined;
        }
        if (!thread) {
          current();
          thread = await host.create(agent, current);
          if (ticket !== undefined) this.registry.bind(agent, thread);
        }
        current();
        const result = await host.run(agent, thread, current);
        if (result !== "busy") return result;
        // A competing turn can now leave context on the refused thread.
        // Only a singleton may reuse it after that work finishes.
        if (agent.mode === "isolated") thread = undefined;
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

const failureLabels = {
  rateLimit: "The provider reached its usage limit.",
  context: "The task exceeded the model's context window.",
  provider: "The provider was unavailable.",
  blocked: "The provider declined the response.",
  timeout: "The step reached its time limit.",
} satisfies Record<NonNullable<TaskEdge["failure"]>, string>;

/** Use the same stable task identity for context, selection and priced rows.
 * No prompt or provider exception is needed to explain these outcomes. */
export function lineageNode(edge: TaskEdge, now: number): TaskLineageNode {
  const { child, roleSlug, roleName, agentMode, model, status, startedByLabel, startedAt, finishedAt } = edge;
  const { backend, threadId, turnId } = child;
  const state = taskPhase(status);
  const error = edge.failure ? failureLabels[edge.failure]
    : status === "interrupted" ? "The task was interrupted before completion."
    : status === "timeout" ? failureLabels.timeout
    : state === "failed" ? "The agent reported a failed turn." : undefined;
  return {
    nodeId: taskKey(child), navigable: edge.navigable, threadRef: { backend, threadId }, backend, turnId,
    workflow: edge.workflow, roleSlug, roleName, agentMode, model, status, phase: state, error,
    title: edge.title, startedByLabel, startedAt, finishedAt,
    durationMs: Math.max(0, (finishedAt ?? now) - startedAt), costUsd: 0, children: [],
  };
}

/** Add each charge to its owning run once. Subtrees can contain several
 * steps of the same run, so summing their subtotals would double count. */
function addToRun(runs: Map<string, TaskLineageRun>, node: TaskLineageNode) {
  const work = node.workflow;
  if (!work) return;
  const run = runs.get(work.runId) ?? {
    runId: work.runId, slug: work.slug, status: work.status ?? node.status,
    callerNodeId: node.parentNodeId, startedAt: node.startedAt!, finishedAt: node.finishedAt,
    tasks: 0, failed: 0, live: 0, costMicros: 0, partial: false,
  };
  run.tasks++;
  run.live += Number(node.phase === "live");
  run.failed += Number(node.phase === "failed");
  run.costMicros += node.costMicros!;
  run.partial ||= !!node.partial;
  run.startedAt = Math.min(run.startedAt, node.startedAt!);
  if (node.finishedAt !== undefined) run.finishedAt = Math.max(run.finishedAt ?? 0, node.finishedAt);
  if (run.live || work.status === "running" || work.status === "waiting" || work.status === "approval") {
    delete run.finishedAt;
  }
  runs.set(work.runId, run);
}

// Limit the rows transported to the caller, never the population priced.
// Keep paths to priority rows intact even if connectors exceed the target.
function trimLineage(nodes: Map<string, TaskLineageNode>, root: TaskLineageNode, limit: number) {
  if (nodes.size <= limit) return false;
  const keep = new Set([root.nodeId]);
  const priority = (node: TaskLineageNode) => node.phase === "failed" ? 2 : node.phase === "live" ? 1 : 0;
  const ordered = [...nodes.values()].sort((a, b) =>
    priority(b) - priority(a) || b.startedAt! - a.startedAt! || a.nodeId.localeCompare(b.nodeId));
  let selected = 1;
  for (const node of ordered) {
    if (node === root) continue;
    if (selected >= limit || (!priority(node) && keep.size >= limit)) break;
    selected++;
    let row: TaskLineageNode | undefined = node;
    while (row && !keep.has(row.nodeId)) {
      keep.add(row.nodeId);
      row = row.parentNodeId ? nodes.get(row.parentNodeId) : undefined;
    }
  }
  for (const id of keep) {
    const node = nodes.get(id)!;
    node.children = node.children.filter((child) => keep.has(child.nodeId));
  }
  return keep.size < nodes.size;
}


/** A handoff owns its thread. An assigned dispatch owns just its turn.
 * Descendants of a singleton belong to the dispatch that started them. */
export function taskLineage(
  root: TaskActor, title: string, edges: TaskEdge[], now: number,
  prices: (tasks: TaskActor[]) => ReadonlyMap<string, TaskPrice>,
  options: { limit?: number; rootEdge?: TaskEdge; dispatches?: TaskEdge[] } = {},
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
  function append(edge: TaskEdge, parent?: TaskLineageNode, splitTurn = false) {
    const { child } = edge;
    const nodeId = taskKey(child);
    const identity = taskKey({ backend: child.backend, threadId: child.threadId });
    if (nodes.has(nodeId) || (!splitTurn && whole.has(identity)) || (!child.turnId && threads.has(identity))) return;
    if (!child.turnId) whole.add(identity);
    const node = lineageNode(edge, now);
    node.parentNodeId = parent?.nodeId;
    nodes.set(nodeId, node);
    actors.push(child);
    threads.add(taskKey(node.threadRef));
    parent?.children.push(node);
  }
  append(options.rootEdge ?? { child: root, parent: root, title, startedAt: now, status: "root" });
  const focus = nodes.get(taskKey(root))!;
  // In the whole-thread view, put work underneath the turn that launched
  // it. Ordinary thread turns without a role stay on the thread itself.
  const split = new Set<string>();
  for (const edge of options.dispatches ?? []) {
    if (root.turnId || !edge.child.turnId || edge.child.backend !== root.backend || edge.child.threadId !== root.threadId) continue;
    split.add(taskKey(edge.child));
    append(edge, focus, true);
  }
  // Map iteration visits newly appended nodes, without recursive stack growth.
  for (const node of nodes.values()) {
    const index = whole.has(node.nodeId) ? byThread : byParent;
    for (const edge of index.get(node.nodeId) ?? []) {
      if (node !== focus || !split.has(taskKey(edge.parent))) append(edge, node);
    }
  }
  const costs = prices(actors);
  let turnMicros = 0;
  for (const id of split) turnMicros += costs.get(id)?.micros ?? 0;
  let missingPrices = 0;
  const runs = new Map<string, TaskLineageRun>();
  for (const node of nodes.values()) {
    const price = costs.get(node.nodeId);
    node.childCount = node.children.length;
    const included = node === focus ? turnMicros : 0;
    node.costMicros = Math.max(0, (price?.micros ?? 0) - included);
    node.partial = !price || !!price.partial || price.micros < included;
    if (node.partial) missingPrices++;
    node.costUsd = node.costMicros / 1e6;
    node.model = price?.model ?? node.model;
    node.durationMs = price?.durationMs ?? node.durationMs;
    node.subtreeTasks = 1;
    node.subtreeCostMicros = node.costMicros;
    node.subtreeFailed = Number(node.phase === "failed");
    node.subtreeLive = Number(node.phase === "live");
    node.subtreePartial = node.partial;
    addToRun(runs, node);
  }
  // Parents are inserted before children. A single reverse pass counts
  // shared descendants only at the canonical parent chosen above.
  for (const node of [...nodes.values()].reverse()) {
    if (!node.parentNodeId) continue;
    const parent = nodes.get(node.parentNodeId)!;
    parent.subtreeTasks! += node.subtreeTasks!;
    parent.subtreeCostMicros! += node.subtreeCostMicros!;
    parent.subtreeFailed! += node.subtreeFailed!;
    parent.subtreeLive! += node.subtreeLive!;
    parent.subtreePartial ||= node.subtreePartial;
  }
  const truncated = trimLineage(nodes, focus, options.limit ?? nodes.size);
  return {
    root: focus, focusNodeId: focus.nodeId, tasks: nodes.size, agents: threads.size, truncated,
    totalCostMicros: focus.subtreeCostMicros!, partial: focus.subtreePartial!,
    failed: focus.subtreeFailed, live: focus.subtreeLive, missingPrices, runs: [...runs.values()],
  };
}
