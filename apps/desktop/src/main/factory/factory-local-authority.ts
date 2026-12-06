import path from "node:path";
import type { FactoryAdmissionRow, FactoryOwner } from "@pwragent/owner-core/factory-admission";
import { parseFactoryWorkItem } from "@pwragent/shared/factory-work-item";
import type { DesktopFederationRuntime } from "../federation/federation-runtime";
import { getExistingDesktopConfigStore } from "../settings/desktop-settings-singleton";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";

export function localFactoryOwner(federation: DesktopFederationRuntime, leaseHeld: () => boolean): FactoryOwner | undefined {
  const instanceId = federation.knownLocalInstanceId();
  const machineId = instanceId && federation.factoryExecutorHost(instanceId)?.machineId;
  return instanceId && machineId && leaseHeld() ? { instanceId, machineId } : undefined;
}

/** A legacy launchpad registration or an explicit Factory-only opt-in authorizes
 * this local directory. Neither pins nor the presence of a sidebar row grants it. */
export function trackedFactoryPath(
  projectKey: string, tracked: boolean | undefined,
  launchpad?: { directoryPath?: string; directoryKind?: string; registeredAt?: number; federationTarget?: { scope: string } } | null,
): string | undefined {
  if (tracked === false || !projectKey.startsWith("directory:") || launchpad?.federationTarget?.scope === "remote"
    || (launchpad && launchpad.directoryKind !== "directory")) return undefined;
  if (tracked !== true && launchpad?.registeredAt === undefined) return undefined;
  const directory = launchpad?.directoryPath ?? projectKey.slice("directory:".length);
  return path.isAbsolute(directory) ? directory : undefined;
}

export async function registeredFactoryProject(projectKey: string): Promise<string | undefined> {
  const tracked = getExistingDesktopConfigStore()?.read("factory").tracking?.[projectKey];
  return trackedFactoryPath(projectKey, tracked, await getDesktopOverlayStore().getDirectoryLaunchpad({ directoryKey: projectKey }));
}

export function approvalWorkItem(row: FactoryAdmissionRow) {
  return "workItem" in row && row.workItem !== undefined
    ? parseFactoryWorkItem({ workItem: row.workItem })
    : parseFactoryWorkItem({ issueId: row.issueId });
}

export function sameFactoryOwner(owner: FactoryOwner | undefined, expected: FactoryOwner): boolean {
  return owner?.instanceId === expected.instanceId && owner.machineId === expected.machineId;
}
