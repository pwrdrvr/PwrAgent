import { createContext } from "react";
import type { WorkflowDesktopRequest } from "@pwragent/shared/workflow-setup";

export type WorkflowSetupTarget = {
  actor: NonNullable<WorkflowDesktopRequest["actor"]>;
  slug: string;
};

export const WorkflowNavigation = createContext<(
  (project?: string, prKey?: string, setup?: WorkflowSetupTarget) => void
) | undefined>(undefined);
