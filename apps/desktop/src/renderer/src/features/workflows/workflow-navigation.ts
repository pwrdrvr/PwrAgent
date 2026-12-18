import { createContext } from "react";

export const WorkflowNavigation = createContext<((project?: string, prKey?: string) => void) | undefined>(undefined);
