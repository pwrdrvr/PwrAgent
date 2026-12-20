import type { WorkflowForgeBinding, WorkflowForgeEvent, WorkflowForgeMatch } from "./workflow-setup";

export type MigrationEvidence =
  | { status: "passed"; candidate: string }
  | { status: "missing" | "failed" | "stale" | "changed" | "cleanup" };

export type ForgeRoute = {
  event: WorkflowForgeEvent;
  action: "workflow" | "thread" | "none" | "unavailable";
  reason?: string;
  workflow?: Pick<WorkflowForgeMatch, "actor" | "slug" | "revision" | "version" | "since"> & {
    name: string;
    scope: WorkflowForgeBinding["scope"];
  };
  thread?: WorkflowForgeMatch["actor"] & { title?: string };
  excluded?: boolean;
  overridesDefault?: boolean;
  migration?: { installed: boolean; previous?: MigrationEvidence };
};

export type ForgeRoutingSummary = {
  project: string;
  prKey?: string;
  pullRequests: string[];
  polling: boolean;
  autoFix: boolean;
  budgetPaused: boolean;
  eventsEnabled: boolean;
  paused: boolean;
  legacy?: string;
  routes: ForgeRoute[];
};
