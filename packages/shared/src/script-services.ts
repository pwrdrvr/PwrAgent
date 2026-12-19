import type { ScriptData } from "./script-data";

export type ScriptAction = {
  name: string;
  description?: string;
  inputSchema: ScriptData;
  outputSchema: ScriptData;
  /** The owner can always invoke a declared action. Other surfaces require opt-in. */
  expose?: ("mcp" | "workflow" | "api")[];
};

export type ScriptServices = {
  actions: ScriptAction[];
  /** When present all actions are methods of the same durable object type. */
  objectVersion?: number;
};

export type ScriptServiceTarget = {
  slug: string;
  scope: "agent" | "profile";
  revision: string;
};

export type ScriptObjectSummary = {
  key: string;
  version: number;
  updatedAt: number;
  bytes: number;
};

export type ScriptApi = {
  id: string;
  url: string;
  action: string;
  revision: string;
  key?: string;
  enabled: boolean;
  createdAt: number;
};

export type ScriptActionCall = { action: string; key?: string; args: ScriptData };

/** Owner-only management. The trusted caller supplies the Agent separately. */
export type ScriptServiceRequest = ScriptServiceTarget & (
  | { op: "list"; after?: string }
  | { op: "create"; action: string; key?: string }
  | { op: "rotate" | "disable" | "delete"; id: string }
  | { op: "inspect" | "destroy"; key: string }
  | ({ op: "call" } & ScriptActionCall)
);

export type ScriptServiceResponse =
  | { op: "list"; apis: ScriptApi[]; objects: ScriptObjectSummary[]; next?: string }
  | { op: "create" | "rotate"; api: ScriptApi; token: string }
  | { op: "inspect"; object?: ScriptObjectSummary & { state: ScriptData } }
  | { op: "call"; value: unknown }
  | { op: "disable" | "delete" | "destroy" };
