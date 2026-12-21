import { createContext } from "react";
import type { WorkflowSetupTarget } from "../../../../shared/automations-window";
export type { WorkflowDestination, WorkflowSetupTarget } from "../../../../shared/automations-window";

export const WorkflowNavigation = createContext<(
  (project?: string, prKey?: string, setup?: WorkflowSetupTarget, headSha?: string) => void
) | undefined>(undefined);
