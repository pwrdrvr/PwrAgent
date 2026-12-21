import type { AgentDefinition, AssignedAgent, TaskPhase, TaskThread } from "./assigned-agents";
import type { ThreadExecutionMode } from "./contracts/normalized-app-server";

export type PersonaWorker = TaskThread & {
  name: string;
  status: string;
  projectKey?: string;
  fullAccess: boolean;
  agentName?: string;
  roleId?: string;
  grants: string[];
  blockedReason?: string;
};

export type PersonaRelationship = {
  roleId?: string;
  worker?: TaskThread;
  target?: TaskThread;
  kind: "delegates" | "workflow" | "automation" | "route";
  label: string;
};

export type PersonaDeliveryState = "none" | "pending" | "submitting" | "delivered" | "failed" | "uncertain";

export type PersonaInstructionSummary = {
  templateId?: string;
  /** Raw template source text. */
  body?: string;
  /** Rendered instructions text sent to the worker before each task (when renderable). */
  rendered?: string;
  /** True when rendered text differs from the raw template source (fragments/tokens expanded). */
  renderedDiffers?: boolean;
  /** True when rendering depends on the project chosen at dispatch time (profile-scoped role). */
  dependsOnProject?: boolean;
  /** Render/preview error if the template cannot currently be filled in. */
  renderError?: string;
  /** True when instructions are turned off by an override. */
  skipped?: boolean;
  version?: string;
  scope?: string;
  missing?: boolean;
};

export type PersonaPromptOption = {
  name: string;
  description?: string;
  scope: string;
  version: string;
  body: string;
};

export type PersonaToolOption = {
  name: string;
  label: string;
  description: string;
  category: "delegation" | "threads" | "memory" | "prompts" | "factory";
  requiresFullAccess?: boolean;
};

export type PersonaTaskSummary = {
  id: string;
  requestId?: string;
  roleId?: string;
  roleSlug?: string;
  roleName?: string;
  agentMode?: AssignedAgent["mode"];
  projectKey?: string;
  title: string;
  status: string;
  phase?: TaskPhase;
  error?: string;
  startedAt: number;
  finishedAt?: number;
  parent?: TaskThread & { turnId?: string };
  child?: TaskThread & { turnId?: string };
  startedByLabel?: string;
  /** Session-only live result excerpt (never persisted to SQLite). */
  resultExcerpt?: string;
  resultDelivered?: boolean;
  deliveryState?: PersonaDeliveryState;
  deliveryError?: string;
  children?: PersonaTaskSummary[];
};

export type PersonaDispatchRequest = {
  requestId: string;
  roleId: string;
  updatedAt: number;
  task: string;
  title?: string;
  projectKey?: string;
  origin?: TaskThread;
  executionMode?: ThreadExecutionMode;
};

export type PersonaDispatchResult = {
  requestId: string;
  roleId: string;
  roleSlug: string;
  roleName: string;
  projectKey?: string;
  status: "queued" | "running" | "completed" | "failed" | "interrupted" | "uncertain";
  worker?: TaskThread & { turnId?: string };
  origin?: TaskThread;
  resultExcerpt?: string;
  deliveryState?: PersonaDeliveryState;
  deliveryError?: string;
  error?: string;
  duplicate?: boolean;
};

/** Read model only. The role store and the owner remain authoritative. */
export type PersonaDirectory = {
  instanceId: string;
  machine: string;
  defaults: Pick<AssignedAgent, "defaultBackend" | "defaultModel" | "defaultReasoningEffort">;
  backends: import("./contracts/backend").BackendSummary[];
  queueDepth: Record<string, number>;
  presets: { id: string; name: string; instructions?: string }[];
  roles: AssignedAgent[];
  workers: PersonaWorker[];
  projects: string[];
  projectLabels?: Record<string, string>;
  relationships: PersonaRelationship[];
  prompts?: PersonaPromptOption[];
  roleInstructions?: Record<string, PersonaInstructionSummary>;
  availableTools?: PersonaToolOption[];
  tasks?: PersonaTaskSummary[];
};

export type PersonaMutation =
  | { action: "create"; definition: AgentDefinition; instructions?: string }
  | {
    action: "edit";
    id: string;
    updatedAt: number;
    name?: string;
    description?: string;
    instructionsTemplateId?: string | null;
    instructions?: string;
  }
  | {
    action: "grant";
    id: string;
    updatedAt: number;
    tools: string[];
  }
  | {
    action: "pause" | "resume" | "remove" | "revoke";
    id: string;
    updatedAt: number;
    name?: string;
    description?: string;
    grant?: string;
  };
