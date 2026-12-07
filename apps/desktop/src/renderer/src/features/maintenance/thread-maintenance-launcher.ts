import { createContext } from "react";
import type { ThreadMaintenanceLaunchRequest } from "./thread-maintenance-session";

/** Opens the Thread maintenance dialog. App provides it; a surface with no
 * provider (another window, a test) hides its entry point. `settled` opens
 * Archive Settled for one project in the dialog's compact form. */
export type OpenThreadMaintenance = (request?: ThreadMaintenanceLaunchRequest) => void;

export const ThreadMaintenanceLauncherContext = createContext<OpenThreadMaintenance | undefined>(undefined);
