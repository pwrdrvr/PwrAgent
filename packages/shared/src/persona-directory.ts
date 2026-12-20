import type { AgentDefinition, AssignedAgent, TaskThread } from "./assigned-agents";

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

/** Read model only. The role store and the owner remain authoritative. */
export type PersonaDirectory = {
  instanceId: string;
  machine: string;
  defaults: Pick<AssignedAgent, "defaultBackend" | "defaultModel" | "defaultReasoningEffort">;
  backends: import("./contracts/backend").BackendSummary[];
  queueDepth: Record<string, number>;
  presets: { id: string; name: string }[];
  roles: AssignedAgent[];
  workers: PersonaWorker[];
  projects: string[];
  projectLabels?: Record<string, string>;
  relationships: PersonaRelationship[];
};

export type PersonaMutation =
  | { action: "create"; definition: AgentDefinition }
  | {
    action: "edit" | "pause" | "resume" | "remove" | "revoke";
    id: string;
    updatedAt: number;
    name?: string;
    description?: string;
    grant?: string;
  };
