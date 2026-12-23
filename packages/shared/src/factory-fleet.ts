import type { FederationCapability } from "./contracts/federation";
import type { FactoryAvailabilityPlan, FactoryAvailabilitySnapshot } from "./factory-availability";
import type { FactoryPeerReachState } from "./factory-delivery-loop";
import type { FactoryWorkHolder } from "./factory-dispatch";
import type { FactoryProjectModelRole } from "./factory-workflow";
import type { FactorySetupGrant } from "./setup-proposal";

export const FACTORY_FEDERATION_V3_CAPABILITY = "factory_federation_v3" satisfies FederationCapability;

export const MAX_FACTORY_FLEET_REPOSITORIES = 50;
export const MAX_FACTORY_FLEET_MANAGERS = 16;
export const MAX_FACTORY_FLEET_MEMBERS = 32;
export const MAX_FACTORY_FLEET_BUDGET_USD = 10_000;

/**
 * The settings a project can share across machines. The daily limit and decision
 * calls come from each enrolment and budget share, and merging without the operator
 * is allowed only on the machine that does it.
 */
export const factoryFleetGrants = [
  "track_project", "pr_late", "route_jev", "observe_merge", "open_ready_pr", "repair_push", "semi_auto",
] as const satisfies readonly FactorySetupGrant[];

export type FactoryFleetGrant = typeof factoryFleetGrants[number];

/** A wanted setting that is not in force on one machine. */
export interface FactoryFleetBlocker {
  grant: FactoryFleetGrant;
  reason: string;
}

/**
 * What one repository should run on every enrolled machine.
 *
 * Any authorized instance can write the next revision. It is a request: each
 * owner applies only what its own enrollment allows.
 */
export interface FactoryFleetWorkflow {
  repositoryKey: string;
  revision: number;
  updatedAt: number;
  updatedByInstanceId: string;
  /** Instances that run the project. The others only keep a copy of the request. */
  members: string[];
  /** Authorities the project wants. Leaving one out withdraws it where that is safe. */
  grants: FactoryFleetGrant[];
  /** Daily ceiling for the whole project, across machines. Zero forbids spending. */
  dailyBudgetUsd: number;
}

/** Names one exact version, also when two instances wrote the same revision. */
export function factoryFleetWorkflowKey(workflow: FactoryFleetWorkflow): string {
  return `${workflow.revision}:${workflow.updatedAt}:${workflow.updatedByInstanceId}`;
}

/** One machine's part of a project's daily ceiling, given by the coordinator. */
export interface FactoryBudgetShare {
  repositoryKey: string;
  usd: number;
  /** All shares together stay within this. The next coordinator uses it while a machine is offline. */
  ceilingUsd: number;
  /** The coordinator's term. A newer term replaces an older one. */
  refineryEpoch: number;
  sequence: number;
  coordinatorId: string;
}

/**
 * What the operator of one machine allows other instances to manage. Only that
 * machine writes it, and no Federation request can change it.
 */
export interface FactoryFleetEnrollment {
  managers: string[];
  grants: FactoryFleetGrant[];
  /** Largest daily ceiling a manager can set for one project here. */
  dailySpendUsd: number;
  /** The operator's cost confirmation. It holds only while the model plan digest still matches. */
  costs?: {
    planDigest: string;
    models: Partial<Record<FactoryProjectModelRole, string>>;
    turnMaxUsd: number;
    jevMaxUsd?: number;
  };
}

/** What one machine has stored for a managed repository. */
export interface FactoryFleetRecord {
  workflow: FactoryFleetWorkflow;
  /** The one checkout here that carries out the workflow. Its siblings get no share. */
  ownerProjectKey?: string;
  share?: FactoryBudgetShare;
  /** Authorities already put in force for this request. A later local change stands. */
  settled?: FactoryFleetGrant[];
}

export interface FactoryFleetProjectStatus {
  repositoryKey: string;
  /** Absent when this machine has no checkout of the project. */
  ownerProjectKey?: string;
  label?: string;
  desired?: FactoryFleetWorkflow;
  share?: FactoryBudgetShare;
  /** Wanted authorities, when the caller asked for them. `remaining` says what is missing and why. */
  settings?: { applied: FactoryFleetGrant[]; remaining: FactoryFleetBlocker[] };
  spend: { day: string; usedUsd: number; limitUsd: number };
  /** Set when the machine could not read this project's own state. */
  error?: string;
}

export interface FactoryPeerStatusRequest {
  repositoryKeys: string[];
  /** Also compares each project's settings with the request. This reads Git and every backend. */
  includeSettings?: boolean;
}

export interface FactoryPeerStatusResponse {
  instanceId: string;
  instanceLabel: string;
  sampledAt: number;
  availability: FactoryAvailabilitySnapshot;
  /** What this owner allows the instance that asked. Absent when it is not a manager. */
  enrollment?: Pick<FactoryFleetEnrollment, "grants" | "dailySpendUsd"> & { costsConfirmed: boolean };
  projects: FactoryFleetProjectStatus[];
}

export type FactoryPeerConfigureRequest =
  | {
    operation: "availability";
    /** The revision the operator was looking at. */
    expectedRevision: number;
    plan: Omit<FactoryAvailabilityPlan, "revision" | "updatedAt">;
  }
  | {
    operation: "workflow";
    workflow: FactoryFleetWorkflow;
    /** Asks a coordinator to divide the budget again although it has this workflow already. */
    announce?: boolean;
  }
  /** Which machine holds each item, so a later coordinator does not start it again. */
  | { operation: "holders"; repositoryKey: string; holders: FactoryWorkHolder[] }
  | {
    operation: "share";
    share: FactoryBudgetShare;
    /** Sequence of the share this one replaces. Zero means none. A delayed message no longer matches. */
    replacesSequence: number;
    /** The workflow the coordinator divided. An owner with another one refuses. */
    workflowKey: string;
  };

export const FACTORY_CONFIGURE_REFUSALS = [
  "not_enrolled", "not_coordinator", "stale", "no_checkout", "contained",
] as const;
export type FactoryConfigureRefusal = (typeof FACTORY_CONFIGURE_REFUSALS)[number];

export type FactoryPeerConfigureResponse =
  | { ok: true; availability?: FactoryAvailabilityPlan; project?: FactoryFleetProjectStatus }
  | { ok: false; reason: FactoryConfigureRefusal; detail: string };

/** One machine as this instance last saw it. */
export interface FactoryFleetHostView {
  instanceId: string;
  label: string;
  machineId?: string;
  isLocal: boolean;
  isContainedOutpost: boolean;
  reach: FactoryPeerReachState;
  reachDetail?: string;
  /** When `status` was read. Older than this view when the machine did not answer. */
  statusAt?: number;
  status?: FactoryPeerStatusResponse;
}

export interface FactoryFleetProjectView {
  repositoryKey: string;
  desired?: FactoryFleetWorkflow;
  coordinator?: { instanceId: string; label?: string; isLocal: boolean; detail: string };
  budget: {
    dailyBudgetUsd: number;
    usedUsd: number;
    sharedUsd: number;
    /** Machines whose spending is only known from an earlier read. */
    staleHosts: string[];
  };
}

export interface FactoryFleetSnapshot {
  readAt: number;
  hosts: FactoryFleetHostView[];
  projects: FactoryFleetProjectView[];
}

export interface FactoryFleetWorkflowInput {
  repositoryKey: string;
  members: string[];
  grants: FactoryFleetGrant[];
  dailyBudgetUsd: number;
  /** The version the operator was looking at. Absent when there was none. */
  expectedKey?: string;
  /** Machines to drop without their answer. They may still spend their share until they reconnect or the day ends. */
  forget?: string[];
}

export interface FactoryFleetHostAnswer {
  instanceId: string;
  label: string;
  ok: boolean;
  detail?: string;
}

export interface FactoryFleetWorkflowResult {
  ok: boolean;
  detail?: string;
  workflow?: FactoryFleetWorkflow;
  hosts: FactoryFleetHostAnswer[];
}

/** What the operator of this machine allows. No Federation request can send it. */
export interface FactoryFleetEnrollmentInput {
  managers: string[];
  grants: FactoryFleetGrant[];
  dailySpendUsd: number;
  /** Local project whose confirmed costs apply. Without it, the costs confirmed earlier stay. */
  costsFromProjectKey?: string;
}

/** A command from this machine's own operator. */
export type FactoryFleetCommand =
  | { action: "read"; repositoryKeys: string[] }
  | { action: "set_workflow"; workflow: FactoryFleetWorkflowInput }
  | {
    action: "set_availability";
    instanceId: string;
    expectedRevision: number;
    plan: Omit<FactoryAvailabilityPlan, "revision" | "updatedAt">;
  }
  | { action: "enroll"; enrollment: FactoryFleetEnrollmentInput }
  | { action: "end_enrollment" };

export interface FactoryFleetView extends FactoryFleetSnapshot {
  /** This machine's own permission for managers. */
  enrollment?: {
    managers: string[];
    grants: FactoryFleetGrant[];
    dailySpendUsd: number;
    /** Largest cost of one automatic turn. Absent until the operator confirmed the costs. */
    turnMaxUsd?: number;
  };
  /** Local projects whose costs the operator already confirmed. */
  costSources: { projectKey: string; label: string }[];
}

export interface FactoryFleetCommandResult {
  ok: boolean;
  detail?: string;
  /** Set by `set_workflow`. */
  hosts?: FactoryFleetHostAnswer[];
  /** Set by `read`. */
  fleet?: FactoryFleetView;
}
