import type { WorkflowDesktopRequest } from "@pwragent/shared/workflow-setup";

export type WorkflowSetupTarget = {
  actor: NonNullable<WorkflowDesktopRequest["actor"]>;
  slug: string;
  version?: number;
};

export type WorkflowDestination = {
  project?: string;
  prKey?: string;
  headSha?: string;
  setup?: WorkflowSetupTarget;
};

export type AutomationsDestination = WorkflowDestination & {
  section: "agents" | "automations" | "workflows" | "scripts";
};

export type AutomationsLink = "messaging" | "saved-prompts-stock" | "model-selectors" | { prKey: string };
