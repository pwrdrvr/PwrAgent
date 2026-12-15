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
  createdAt: number;
  updatedAt: number;
};

export type AgentDefinition = Omit<AssignedAgent, "id" | "createdAt" | "updatedAt" | "activeSingletonThreadRef">;

export type TaskEdge = {
  navigable?: boolean;
  parent: TaskActor;
  child: TaskActor;
  roleSlug?: string;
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
  threadRef: TaskThread;
  backend: AppServerBackendKind;
  parentNodeId?: string;
  durationMs: number;
  costUsd: number;
  children: TaskLineageNode[];
};

export type TaskLineage = {
  root: TaskLineageNode;
  tasks: number;
  agents: number;
  totalCostMicros: number;
  partial: boolean;
};

export function taskKey({ backend, threadId, turnId }: TaskActor) {
  return JSON.stringify([backend, threadId, turnId ?? null]);
}
