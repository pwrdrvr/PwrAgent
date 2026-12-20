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

export type AutomationsLink = "messaging" | "saved-prompts-stock" | "model-selectors" | { prKey: string };
