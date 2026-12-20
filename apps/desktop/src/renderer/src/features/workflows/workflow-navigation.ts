import { createContext } from "react";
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

export const WorkflowNavigation = createContext<(
  (project?: string, prKey?: string, setup?: WorkflowSetupTarget, headSha?: string) => void
) | undefined>(undefined);
