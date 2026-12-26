import path from "node:path";
import type { FactoryAdmissionRow, FactoryOwner } from "@pwragent/owner-core/factory-admission";
import type { FactoryLocalProjectPolicy } from "@pwragent/shared/factory-autopilot";
import {
  BUILTIN_PR_LATE_WORKFLOW_ID, type FactoryProjectWorkflowAssignment, type FactoryWorkflowLibrarySnapshot,
} from "@pwragent/shared/factory-workflow";
import { parseFactoryWorkItem } from "@pwragent/shared/factory-work-item";
import type { FactoryOwnerPort } from "../federation/owner-access";
import { getExistingDesktopConfigStore } from "../settings/desktop-settings-singleton";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";

export interface FactoryTrackingConfigSlice {
  tracking?: Readonly<Record<string, boolean>>;
  projectPolicies?: Readonly<Record<string, FactoryLocalProjectPolicy>>;
}

export function localFactoryOwner(federation: Pick<FactoryOwnerPort, "factoryLocalIdentity">, leaseHeld: () => boolean): FactoryOwner | undefined {
  if (!leaseHeld()) return undefined;
  const { instanceId, machineId } = federation.factoryLocalIdentity();
  return machineId ? { instanceId, machineId } : undefined;
}

/**
 * Returns true when a project has an explicit non-default Factory policy saved in
 * `config.toml` (e.g., Autopilot observe/semi-auto, Linear tracker, standing merge
 * authority, or review/risk overrides). Used to preserve backwards-compatible
 * tracking for projects configured before explicit `tracked = true` was written.
 */
export function hasExplicitFactoryPolicy(policy: FactoryLocalProjectPolicy | undefined): boolean {
  if (!policy) return false;
  return (
    (policy.autopilotMode !== undefined && policy.autopilotMode !== "off")
    || (policy.prImport !== undefined && policy.prImport !== "linked")
    || policy.preferredBackend !== undefined
    || policy.linearTeam !== undefined
    || policy.dailySpendUsd !== undefined
    || policy.maxConcurrentRuns !== undefined
    || (policy.enabledTrackers !== undefined && policy.enabledTrackers.length > 0)
    || policy.standingMergeAuthority === true
    || policy.riskRouting !== undefined
    || policy.reviewPolicy !== undefined
  );
}

/**
 * Explicit Factory project opt-in predicate.
 *
 * A local directory is tracked in Factory only when explicitly enabled
 * (`tracking[key] === true`) or when it already has an explicit non-default
 * Factory policy in `config.toml` (and has not been explicitly untracked with
 * `tracking[key] === false`). Merely being registered in the PwrAgent sidebar
 * (`launchpad.registeredAt`) does NOT auto-track a repository in Factory.
 */
export function isFactoryProjectTracked(
  projectKey: string,
  factoryConfig?: FactoryTrackingConfigSlice,
): boolean {
  const explicit = factoryConfig?.tracking?.[projectKey];
  if (explicit !== undefined) return explicit;
  return hasExplicitFactoryPolicy(factoryConfig?.projectPolicies?.[projectKey]);
}

export function hasFactoryAutomaticWorkflowGrant(projectKey: string, config?: FactoryTrackingConfigSlice): boolean {
  return isFactoryProjectTracked(projectKey, config) && config?.projectPolicies?.[projectKey]?.autopilotMode === "semi_auto";
}

/** The same saved opt-in governs desktop wakes, startup discovery and final dispatch. */
export function hasFactoryLaunchGrant(
  projectKey: string,
  config?: FactoryTrackingConfigSlice & { workflowLibrary?: FactoryWorkflowLibrarySnapshot },
  threadRef?: string,
  exclusions?: Map<string, ReadonlySet<string>>,
): boolean {
  const assignment = config?.workflowLibrary?.assignments[projectKey];
  const automation = assignment?.automation;
  if (!projectKey.startsWith("directory:") || assignment?.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID
    || !hasFactoryAutomaticWorkflowGrant(projectKey, config) || automation?.mode !== "live" || automation.paused) return false;
  if (threadRef === undefined || !automation.excludedThreadRefs.length) return true;
  // Batch callers index a single configuration snapshot. A final dispatch
  // always reads the latest exclusions directly.
  if (!exclusions) return !automation.excludedThreadRefs.includes(threadRef);
  let refs = exclusions.get(projectKey);
  if (!refs) {
    refs = new Set(automation.excludedThreadRefs);
    exclusions.set(projectKey, refs);
  }
  return !refs.has(threadRef);
}

type FactoryRecoveryConfig = FactoryTrackingConfigSlice & { workflowLibrary?: FactoryWorkflowLibrarySnapshot };

/**
 * The assignment that takes a project's CI failures and merge conflicts away
 * from ordinary Auto-fix.
 *
 * A saved automation policy is the operator's explicit decision, so it applies
 * whether or not the project is tracked. The PR Late workflow alone is a
 * preference that stays in `config.toml` after tracking is turned off, so it
 * applies only while the project is tracked.
 */
export function factoryRecoveryAssignment(
  projectKey: string, config?: FactoryRecoveryConfig,
): FactoryProjectWorkflowAssignment | undefined {
  const assignment = config?.workflowLibrary?.assignments[projectKey];
  if (!assignment) return undefined;
  if (assignment.automation) return assignment;
  return assignment.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID && isFactoryProjectTracked(projectKey, config)
    ? assignment : undefined;
}

/**
 * Why Factory keeps a new failure in this project from starting any repair, or
 * undefined when ordinary Auto-fix or PR Late recovery may take it. It only
 * explains a refusal and never grants repair authority.
 *
 * This reads saved settings alone. The app server service's `recoveryHold` adds
 * what only the owner's live setup knows, such as an unconfirmed model plan.
 * Scheduling, PR activity and thread status read that one, so none can promise
 * what another refuses.
 */
export function factoryRecoveryHold(
  projectKey: string, config: FactoryRecoveryConfig | undefined, threadRef: string,
): string | undefined {
  const assignment = factoryRecoveryAssignment(projectKey, config);
  if (!assignment) return undefined;
  const { automation } = assignment;
  if (!automation) {
    return "PR Late recovery held in observe mode, the default for a tracked PR Late project with no saved automation.";
  }
  if (automation.mode !== "live") return "PR Late recovery held in observe mode.";
  if (automation.paused) return "PR Late recovery held while automation is paused.";
  if (automation.excludedThreadRefs.includes(threadRef)) return "PR Late recovery held for an excluded thread.";
  // Recovery admits neither of these, and retrying would never change that.
  if (!isFactoryProjectTracked(projectKey, config)) return "PR Late recovery held because Factory does not track this project.";
  if (!hasFactoryAutomaticWorkflowGrant(projectKey, config)) return "PR Late recovery held until Factory Semi-auto is on for this project.";
  return undefined;
}

/**
 * Resolves a local directory path only when the project is explicitly opted
 * into Factory tracking (never auto-including sidebar-only registered folders).
 */
export function explicitlyTrackedFactoryPath(
  projectKey: string,
  factoryConfig?: FactoryTrackingConfigSlice,
  launchpad?: { directoryPath?: string; directoryKind?: string; registeredAt?: number; federationTarget?: { scope: string } } | null,
): string | undefined {
  if (!isFactoryProjectTracked(projectKey, factoryConfig)) return undefined;
  return trackedFactoryPath(projectKey, true, launchpad);
}

/** A legacy launchpad registration or an explicit Factory-only opt-in authorizes
 * this local directory for targeted commands. Neither pins nor the presence of
 * a sidebar row grants it. */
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
