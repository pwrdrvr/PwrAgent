import { createRoot } from "react-dom/client";
import type {
  TaskActor,
  TaskLineage,
  TaskLineageNode,
  TaskLineageRun,
  TaskLineageTurn,
  TaskPhase,
} from "@pwragent/shared/assigned-agents";
import type { ReadThreadFamilyPricingRequest } from "@pwragent/shared/thread-family-pricing";
import "../src/renderer/src/styles/fonts.css";
import "../src/renderer/src/styles/app.css";
import { ThreadFamilyPricingCard } from "../src/renderer/src/features/thread-detail/context-panels/ThreadFamilyPricingCard";
import { ThreadLinkProvider } from "../src/renderer/src/lib/thread-links";
import {
  checkInteractiveHitTests,
  checkNoHorizontalOverflow,
  checkNoTextOverlap,
  checkNoUnmarkedTextClipping,
} from "./ui-invariants";

const root = document.getElementById("root")!;
const params = new URLSearchParams(location.search);
document.documentElement.dataset.theme = params.get("theme") ?? "dark";

/**
 * A Lead turn that dispatched a 120-shard isolated review run. One shard
 * failed on its time limit, one is still running, one is queued, and two
 * tasks have no price yet. The owner lists 100 tasks per read, so the first
 * read leaves part of the fan-out unloaded until Load more.
 */
const NOW = Date.UTC(2026, 11, 15, 16, 40);
const MINUTE = 60_000;
const RUN: TaskLineageRun = {
  runId: "wr_7f3c2a91e4d84b0f",
  slug: "pr-review-fanout",
  title: "PR review fan-out",
  status: "failed",
  startedAt: NOW - 42 * MINUTE,
  callerNodeId: "lead:turn-3",
  tasks: 120,
  failed: 1,
  live: 1,
  costMicros: 0,
  partial: false,
};
const FAILED_SHARD = 19;
const LIVE_SHARD = 52;
const QUEUED_SHARD = 118;
const UNPRICED_SHARD = 33;

type Spec = Omit<Partial<TaskLineageNode>, "children"> & { nodeId: string; title: string; children?: Spec[] };

function status(phase: TaskPhase) {
  return { live: "running", queued: "queued", done: "completed", failed: "failed", stopped: "interrupted" }[phase];
}

function reviewer(index: number): Spec {
  const shard = index + 1;
  const phase: TaskPhase = shard === FAILED_SHARD
    ? "failed"
    : shard === LIVE_SHARD ? "live" : shard === QUEUED_SHARD ? "queued" : "done";
  const area = ["billing export", "CSV encoder", "currency rounding", "date boundaries", "pagination", "access checks"][index % 6];
  return {
    nodeId: `reviewer-${shard}`,
    threadRef: { backend: "codex", threadId: `reviewer-${shard}` },
    roleSlug: "reviewer",
    roleName: "Reviewer",
    agentMode: "isolated",
    title: `Review shard ${shard}: ${area}`,
    model: "GPT-5.4 mini",
    phase,
    startedByLabel: "Lead",
    workflow: {
      runId: RUN.runId,
      slug: RUN.slug,
      nodeId: `review-${shard}`,
      ...(phase === "failed" ? { status: "failed", exit: "timeout" } : {}),
    },
    ...(phase === "failed"
      ? { error: "The step reached its 15 minute limit before it returned a review." }
      : {}),
    ...(shard === UNPRICED_SHARD ? { partial: true, costMicros: 0 } : { costMicros: 18_000 + (index % 7) * 2_500 }),
    startedAt: RUN.startedAt + (index % 12) * MINUTE,
    durationMs: phase === "live" || phase === "queued" ? 0 : (6 + (index % 9)) * MINUTE,
  };
}

function leadTurn(): Spec {
  return {
    nodeId: "lead:turn-3",
    threadRef: { backend: "codex", threadId: "lead" },
    turnId: "turn-3",
    roleSlug: "lead",
    roleName: "Lead",
    agentMode: "singleton",
    title: "Review PR #5457 and ship the billing export",
    model: "GPT-5.5",
    phase: "live",
    startedByLabel: "Planner",
    costMicros: 1_240_000,
    startedAt: NOW - 48 * MINUTE,
    durationMs: 48 * MINUTE,
    children: [
      {
        nodeId: "builder",
        roleSlug: "builder",
        roleName: "Builder",
        agentMode: "singleton",
        title: "Build the CSV encoder and wire the export button",
        model: "GPT-5.5",
        phase: "live",
        startedByLabel: "Lead",
        costMicros: 860_000,
        durationMs: 31 * MINUTE,
        children: [
          { nodeId: "tester", roleName: "Tester", title: "Run the export suite against fixtures", phase: "live", costMicros: 92_000 },
          { nodeId: "linter", roleName: "Linter", title: "Type and lint the encoder", phase: "done", costMicros: 14_000 },
          {
            nodeId: "doc-writer",
            roleName: "Writer",
            title: "Draft the export help page",
            phase: "done",
            partial: true,
            costMicros: 0,
            model: "Local model",
          },
        ],
      },
      {
        nodeId: "inline-writer",
        roleName: "Writer",
        title: "Summarize the reviews for the PR body",
        phase: "queued",
        navigable: false,
        costMicros: 0,
      },
      ...Array.from({ length: 120 }, (_, index) => reviewer(index)),
    ],
  };
}

function earlierTurn(turnId: string, title: string, children: Spec[]): Spec {
  return {
    nodeId: `lead:${turnId}`,
    threadRef: { backend: "codex", threadId: "lead" },
    turnId,
    roleName: "Lead",
    title,
    model: "GPT-5.5",
    phase: "done",
    startedByLabel: "Planner",
    costMicros: 210_000,
    durationMs: 12 * MINUTE,
    children,
  };
}

const TURN_1 = earlierTurn("turn-1", "Set up the release checklist", [
  { nodeId: "scout", roleName: "Scout", title: "List open billing issues", phase: "done", costMicros: 41_000 },
]);
const TURN_2 = earlierTurn("turn-2", "Nightly triage of export failures", [
  { nodeId: "triager-a", roleName: "Triager", title: "Group failures by stack", phase: "done", costMicros: 63_000 },
  { nodeId: "triager-b", roleName: "Triager", title: "Check flaky date tests", phase: "stopped", costMicros: 22_000 },
]);

const TURNS: TaskLineageTurn[] = [
  { turnId: "turn-1", title: "Set up the release checklist", startedAt: NOW - 26 * 60 * MINUTE, status: "completed" },
  { turnId: "turn-2", title: "Nightly triage of export failures", startedAt: NOW - 7 * 60 * MINUTE, status: "completed" },
  { turnId: "turn-3", title: "Review PR #5457 and ship the billing export", startedAt: NOW - 48 * MINUTE, status: "running", failed: 1 },
];

const PLANNER: TaskLineageNode = {
  nodeId: "planner",
  threadRef: { backend: "codex", threadId: "planner" },
  backend: "codex",
  roleName: "Planner",
  title: "Plan the Q4 billing release",
  phase: "live",
  status: "running",
  durationMs: 0,
  costUsd: 0,
  children: [],
};

/** A spec tree with ids, parents, defaults, and the owner's subtree totals. */
function materialize(spec: Spec, parentNodeId?: string): TaskLineageNode {
  const { children = [], ...fields } = spec;
  const node: TaskLineageNode = {
    threadRef: { backend: "codex", threadId: spec.nodeId },
    backend: "codex",
    durationMs: 4 * MINUTE,
    costUsd: 0,
    ...fields,
    ...(parentNodeId ? { parentNodeId } : {}),
    status: status(spec.phase ?? "done"),
    children: [],
  };
  node.children = children.map((child) => materialize(child, spec.nodeId));
  node.childCount = node.children.length;
  node.subtreeTasks = node.children.reduce((sum, child) => sum + 1 + (child.subtreeTasks ?? 0), 0);
  node.subtreeCostMicros = node.children.reduce((sum, child) => sum + (child.subtreeCostMicros ?? 0), node.costMicros ?? 0);
  node.subtreeFailed = node.children.reduce((sum, child) => sum + (child.phase === "failed" ? 1 : 0) + (child.subtreeFailed ?? 0), 0);
  node.subtreeLive = node.children.reduce((sum, child) => sum + (child.phase === "live" ? 1 : 0) + (child.subtreeLive ?? 0), 0);
  node.subtreePartial = node.children.some((child) => child.partial || child.subtreePartial);
  return node;
}

/** The owner lists `limit` tasks in reading order and keeps the full-scope totals. */
function prune(root: TaskLineageNode, limit: number): TaskLineageNode {
  let budget = limit;
  const copy = (node: TaskLineageNode): TaskLineageNode => {
    budget -= 1;
    const children: TaskLineageNode[] = [];
    for (const child of node.children) {
      if (budget <= 0) break;
      children.push(copy(child));
    }
    return { ...node, children };
  };
  return copy(root);
}

function every(node: TaskLineageNode): TaskLineageNode[] {
  return [node, ...node.children.flatMap(every)];
}

function lineageFor(spec: Spec, limit: number, ancestors: TaskLineageNode[], runs: TaskLineageRun[] = []): TaskLineage {
  const full = materialize(spec);
  const below = every(full).slice(1);
  const root = prune(full, limit);
  return {
    root,
    ancestors,
    turns: root.threadRef.threadId === "lead" ? TURNS : [],
    runs,
    truncated: every(root).length < below.length + 1,
    missingPrices: below.filter((node) => node.partial).length,
    failed: full.subtreeFailed,
    live: full.subtreeLive,
    tasks: below.length + 1,
    agents: new Set(every(full).map((node) => node.threadRef.threadId)).size,
    totalCostMicros: full.subtreeCostMicros ?? 0,
    partial: Boolean(full.subtreePartial),
  };
}

const reviewers = materialize(leadTurn()).children.filter((node) => node.workflow?.runId === RUN.runId);
RUN.costMicros = reviewers.reduce((sum, node) => sum + (node.costMicros ?? 0), 0);
RUN.partial = reviewers.some((node) => node.partial);

function find(spec: Spec, nodeId: string): Spec | undefined {
  if (spec.nodeId === nodeId) return spec;
  for (const child of spec.children ?? []) {
    const match = find(child, nodeId);
    if (match) return match;
  }
  return undefined;
}

/** The owner's answer for a focus: a turn, the whole thread, or one task. */
function read(focus: TaskActor | undefined, limit: number): TaskLineage {
  const lead = leadTurn();
  const leadNode = materialize({ ...lead, children: [] });
  if (!focus || (focus.threadId === "lead" && focus.turnId === "turn-3")) return lineageFor(lead, limit, [PLANNER], [RUN]);
  if (focus.threadId === "lead" && focus.turnId) {
    return lineageFor(focus.turnId === "turn-1" ? TURN_1 : TURN_2, limit, [PLANNER]);
  }
  if (focus.threadId === "lead") {
    return lineageFor({
      nodeId: "lead",
      threadRef: { backend: "codex", threadId: "lead" },
      roleName: "Lead",
      title: "Lead for the billing release",
      phase: "live",
      startedByLabel: "Planner",
      costMicros: 0,
      children: [TURN_1, TURN_2, lead],
    }, limit, [PLANNER], [RUN]);
  }
  const target = find(lead, focus.threadId) ?? lead;
  const parent = target.nodeId === "tester" || target.nodeId === "linter" || target.nodeId === "doc-writer"
    ? [materialize({ ...find(lead, "builder")!, children: [] })]
    : [];
  return lineageFor(target, limit, [PLANNER, leadNode, ...parent], target.workflow ? [RUN] : []);
}

const reads: ReadThreadFamilyPricingRequest[] = [];

Object.assign(window, {
  lineageReads: reads,
  checkLineage: () => [
    ...checkNoHorizontalOverflow(root, { surface: "Pricing" }).violations,
    ...checkInteractiveHitTests(root, { surface: "Pricing" }).violations,
    ...checkNoTextOverlap(root, { surface: "Pricing" }).violations,
    ...checkNoUnmarkedTextClipping(root, { surface: "Pricing" }).violations,
  ],
});

createRoot(root).render(
  <ThreadLinkProvider threads={[]} onShowThread={({ threadId }) => { root.dataset.open = threadId; }}>
    <ThreadFamilyPricingCard
      backend="codex"
      threadId="lead"
      subThreadCount={0}
      includeLineage
      desktopApi={{
        readThreadFamilyPricing: async (request) => {
          reads.push(request);
          return {
            readAt: NOW,
            members: [],
            lineage: read(request.lineageFocus, request.lineageLimit ?? 100),
          };
        },
      }}
    />
  </ThreadLinkProvider>,
);
