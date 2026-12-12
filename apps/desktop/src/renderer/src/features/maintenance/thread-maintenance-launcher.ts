import { createContext } from "react";
import type { ArchiveSettledAgeOption } from "../navigation/archive-settled";
import type { ArchiveSettledDirectory } from "../navigation/ArchiveSettledDialog";
import type { ThreadMaintenanceLaunchRequest } from "./thread-maintenance-session";

/** Opens the Thread maintenance dialog. App provides it; a surface with no
 * provider (another window, a test) hides its entry point. `settled` opens
 * Archive Settled for one project in the dialog's compact form. */
export type OpenThreadMaintenance = (request?: ThreadMaintenanceLaunchRequest) => void;

export const ThreadMaintenanceLauncherContext = createContext<OpenThreadMaintenance | undefined>(undefined);

/** Opens the sidebar's Archive Settled for one project in the compact
 * session, which can be minimized to a notice while it archives. App
 * provides it in every window it can archive from, a window fronting a peer
 * included, where Thread maintenance itself is not offered. */
export type OpenArchiveSettled = (directory: ArchiveSettledDirectory, option: ArchiveSettledAgeOption) => void;

export const ArchiveSettledLauncherContext = createContext<OpenArchiveSettled | undefined>(undefined);
