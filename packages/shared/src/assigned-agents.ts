import type { AppServerBackendKind } from "./contracts/normalized-app-server";

export type TaskThread = { backend: AppServerBackendKind; threadId: string };
export type TaskActor = TaskThread & { turnId?: string };
export type AssignedAgent = {
  id: string;
  slug: string;
  name: string;
  description: string;
  mode: "singleton" | "isolated";
  scope: "profile" | "project";
  projectKey?: string;
  defaultBackend: AppServerBackendKind;
  defaultModel: string;
  defaultReasoningEffort: string;
  instructionsTemplateId?: string;
  /** PwrAgent owner tools. An empty list grants none. */
  toolAllowlist?: string[];
  activeSingletonThreadRef?: TaskThread;
  paused?: boolean;
  createdAt: number;
  updatedAt: number;
};

export type AgentDefinition = Omit<AssignedAgent, "id" | "createdAt" | "updatedAt" | "activeSingletonThreadRef">;

export type TaskPhase = "queued" | "live" | "done" | "failed" | "stopped";

export function taskPhase(status?: string): TaskPhase | undefined {
  switch (status) {
    case "running": case "active": case "inProgress": return "live";
    case "queued": case "pending": case "waiting": case "approval": return "queued";
    case "cancelled": case "canceled": case "interrupted": case "stopped": return "stopped";
    case "failed": case "error": case "timeout": return "failed";
    case "completed": case "done": case "idle": case "succeeded": return "done";
    default: return undefined;
  }
}

export type TaskWorkflow = {
  runId: string;
  slug: string;
  nodeId: string;
  version?: number;
  iteration?: number;
  itemIndex?: number;
  taskId?: string;
  status?: string;
  exit?: string;
};

export type TaskEdge = {
  /** Project elected at admission. A singleton's current workspace can change. */
  projectKey?: string;
  /** Actual project prompt selection, independent of later role edits. */
  roleTemplate?: { key: string; version: string };
  failure?: "rateLimit" | "context" | "provider" | "blocked" | "timeout";
  workflow?: TaskWorkflow;
  navigable?: boolean;
  parent: TaskActor;
  child: TaskActor;
  roleSlug?: string;
  roleId?: string;
  roleName?: string;
  agentMode?: AssignedAgent["mode"];
  title: string;
  model?: string;
  startedAt: number;
  finishedAt?: number;
  status: string;
  startedByLabel?: string;
};

export type TaskLineageNode = Pick<TaskEdge, "navigable" | "roleSlug" | "roleName" | "agentMode" | "title" | "model" | "status" | "startedByLabel"> & {
  nodeId: string;
  turnId?: string;
  phase?: TaskPhase;
  workflow?: TaskWorkflow;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
  childCount?: number;
  costMicros?: number;
  partial?: boolean;
  subtreeTasks?: number;
  subtreeCostMicros?: number;
  subtreeFailed?: number;
  subtreeLive?: number;
  subtreePartial?: boolean;
  threadRef: TaskThread;
  backend: AppServerBackendKind;
  parentNodeId?: string;
  durationMs: number;
  costUsd: number;
  children: TaskLineageNode[];
};

export type TaskLineageRun = {
  runId: string;
  slug: string;
  title?: string;
  status: string;
  startedAt: number;
  finishedAt?: number;
  callerNodeId?: string;
  tasks: number;
  failed: number;
  live: number;
  costMicros: number;
  partial: boolean;
};

export type TaskLineageTurn = {
  turnId: string;
  title: string;
  startedAt: number;
  finishedAt?: number;
  status: string;
  startedByLabel?: string;
  costMicros?: number;
  tasks?: number;
  failed?: number;
};

export type TaskLineage = {
  root: TaskLineageNode;
  focusNodeId?: string;
  /** Caller breadcrumbs, oldest first. Excluded from every count and price. */
  ancestors?: TaskLineageNode[];
  turns?: TaskLineageTurn[];
  runs?: TaskLineageRun[];
  truncated?: boolean;
  missingPrices?: number;
  live?: number;
  failed?: number;
  tasks: number;
  agents: number;
  totalCostMicros: number;
  partial: boolean;
};

export function taskKey({ backend, threadId, turnId }: TaskActor) {
  return JSON.stringify([backend, threadId, turnId ?? null]);
}
