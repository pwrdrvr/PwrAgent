import type { AutomationAgentAssignment } from "./contracts/automations";
import type { ScriptCapabilities, ScriptData, ScriptManifest, ScriptPin, ScriptRunRecord, ScriptScope } from "./scripts";
import type { ScriptServiceRequest, ScriptServiceResponse, ScriptServices } from "./script-services";

export type ScriptOwner = AutomationAgentAssignment;
export type ScriptSummary = ScriptManifest & { scope: ScriptScope; revision: string };
export type ScriptTarget = ScriptPin & { slug: string };
export type ScriptPublication = Required<ScriptTarget>;
export type WritableScope = "agent" | "profile";
export type ScriptDraft = {
  slug: string;
  name: string;
  description: string;
  source: string;
  capabilities: ScriptCapabilities;
  timeoutMs: number;
  inputSchema: ScriptData;
  services?: ScriptServices;
};
export type ScriptFixtures = { mockTools?: ScriptData; mockDecisions?: ScriptData; mockPrompt?: string };

export type ScriptWorkbenchRequest = { actor: ScriptOwner } & (
  | { op: "list"; scope?: ScriptScope; after?: string }
  | { op: "get"; target: ScriptTarget }
  | { op: "history"; slug: string; scope: WritableScope; beforeVersion?: number }
  | { op: "runs"; target: ScriptPublication }
  | { op: "connector"; connectionId: string }
  | { op: "access" }
  | { op: "sdk"; tool?: string }
  | { op: "validate"; draft: ScriptDraft }
  | { op: "test"; draft: ScriptDraft; input: ScriptData; fixtures: ScriptFixtures }
  | { op: "run"; target: ScriptPublication; input: ScriptData }
  | { op: "publish"; scope: WritableScope; draft: ScriptDraft; expectedVersion: number }
  | { op: "copy"; target: ScriptPublication; targetSlug: string; targetScope: WritableScope }
  | { op: "restore"; target: ScriptPublication; expectedVersion: number }
  | { op: "delete"; target: ScriptPublication }
  | { op: "services"; workspace?: never; request: Extract<ScriptServiceRequest, { op: "list" }> }
  | { op: "services"; workspace: string; request: Exclude<ScriptServiceRequest, { op: "list" }> }
);

export type ScriptOperationAccess = {
  mode: string;
  canShare: boolean;
  operations: string[];
};

export type ScriptAccessReport = ScriptOperationAccess & {
  tools: string[];
  connectors: { connectionId: string; name: string; grants?: string[] }[];
};

export type ScriptWorkbenchResponse =
  | { op: "access"; access: ScriptOperationAccess }
  | { op: "list"; items: ScriptSummary[]; next?: string }
  | { op: "get"; item: ScriptSummary; source: string; quarantined: boolean; head: number }
  | { op: "history"; items: (ScriptSummary & { active: boolean })[]; next?: number }
  | { op: "runs"; items: (ScriptRunRecord & { savedMicros?: number })[] }
  | { op: "connector"; grants: import("./scripts").ScriptConnectorGrant[] }
  | {
    op: "sdk"; access: ScriptAccessReport; definitions: string;
    tool?: { usage: string; description: string; inputSchema: ScriptData; outputDescription: string };
  }
  | { op: "validate"; sourceHash: string }
  | { op: "run" | "test"; record: ScriptRunRecord }
  | { op: "publish" | "copy" | "restore"; item: ScriptSummary }
  | { op: "delete" }
  | { op: "services"; workspace: string; result: ScriptServiceResponse }
  | { op: "error"; message: string; code: "denied" | "stale" | "invalid" | "unavailable" };

export type ScriptWorkbenchApi = (request: ScriptWorkbenchRequest) => Promise<ScriptWorkbenchResponse>;
