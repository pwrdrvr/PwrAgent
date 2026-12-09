import type {
  FederationCapability,
  FederationConnectionState,
  FederationPeerRole,
} from "./contracts/federation";
import type { FactoryAutopilotMode } from "./factory-autopilot";

export const FACTORY_FEDERATION_V2_CAPABILITY = "factory_federation_v2" satisfies FederationCapability;

export type FactoryPeerConfigurableAutopilotMode = "off" | "observe" | "semi_auto";

export type FactoryRefineryMode = "auto" | "pinned" | "disabled";

export type FactoryRefineryRole = "primary" | "standby" | "disabled";

export type FactoryRefineryAuthorityReason =
  | "standalone_local"
  | "pinned_local"
  | "pinned_remote"
  | "elected_auto"
  | "elected_remote"
  | "peer_offline_in_auto"
  | "local_ineligible"
  | "refinery_disabled";

/**
 * Fenced, per-repository Singleton Refinery assignment.
 * Synchronized across connected Federation peers using monotonic `epoch`
 * fencing so autonomous merges and unowned-PR triage never run multi-master.
 */
export interface FactoryRefineryAssignment {
  /** Normalized canonical `host/owner/repo` key (lowercase). */
  repositoryKey: string;
  /**
   * - `"pinned"`: explicitly assigned to `hostInstanceId`.
   * - `"auto"`: deterministic election among all eligible known hosts when all are connected.
   * - `"disabled"`: no host holds Refinery authority for this repository.
   */
  mode: FactoryRefineryMode;
  /** Designated host `instanceId` when `mode === "pinned"` (or elected host hint). */
  hostInstanceId?: string;
  /** Human-readable host label for display even when the designated host is offline. */
  hostLabel?: string;
  /** Monotonically increasing fencing epoch; strictly higher epoch always wins. */
  epoch: number;
  /** Epoch ms when this assignment revision was authored. */
  updatedAt: number;
  /** Instance ID that authored this epoch (tie-breaker for concurrent equal epochs). */
  updatedByInstanceId?: string;
}

export interface FactoryRefineryAuthorityDecision {
  repositoryKey: string;
  /** True strictly when THIS instance is authorized to run repo-level Refinery actions. */
  authorized: boolean;
  role: FactoryRefineryRole;
  reason: FactoryRefineryAuthorityReason;
  mode: FactoryRefineryMode;
  epoch: number;
  /** Instance ID currently holding (or assigned) Refinery authority, if any. */
  activeHostInstanceId?: string;
  /** Human-readable label for the active/assigned Refinery host, if known. */
  activeHostLabel?: string;
  /** Human-readable status explanation suitable for Factory UI and logs. */
  detail: string;
}

export interface FactoryRefineryPeerStatus {
  mode: FactoryRefineryMode;
  role: FactoryRefineryRole;
  authorized: boolean;
  reason: FactoryRefineryAuthorityReason;
  epoch: number;
  activeHostInstanceId?: string;
  activeHostLabel?: string;
  assignment?: FactoryRefineryAssignment;
}

export interface FactoryPeerProjectPolicyStatus {
  repositoryKey: string;
  ownerProjectKey: string;
  projectLabel: string;
  effectiveMode: FactoryAutopilotMode;
  localMode: FactoryPeerConfigurableAutopilotMode;
  policySource: "local" | "repo" | "default";
  repoPolicyFound: boolean;
  tracked: boolean;
  refinery?: FactoryRefineryPeerStatus;
}

export interface FactoryPeerPoliciesRequest {
  repositoryKeys: string[];
}

export interface FactoryPeerPoliciesResponse {
  instanceId: string;
  instanceLabel: string;
  refineryEligible: boolean;
  isAlwaysOn?: boolean;
  machineId?: string;
  isOutpost?: boolean;
  effectiveRole?: FederationPeerRole;
  isContainedOutpost?: boolean;
  policies: FactoryPeerProjectPolicyStatus[];
}

export interface FactorySetPeerAutopilotModeRequest {
  repositoryKey: string;
  mode: FactoryPeerConfigurableAutopilotMode;
  ownerProjectKey?: string;
}

export interface FactorySetPeerAutopilotModeResponse {
  ok: true;
  policy: FactoryPeerProjectPolicyStatus;
}

export interface FactorySyncRefineryAssignmentRequest {
  assignment: FactoryRefineryAssignment;
}

export interface FactorySyncRefineryAssignmentResponse {
  ok: true;
  accepted: boolean;
  effectiveAssignment: FactoryRefineryAssignment;
  authority: FactoryRefineryAuthorityDecision;
}

/** Viewer-aggregated per-host policy & Refinery view for one tracked repository. */
export interface FactoryFederationHostPolicyEntry {
  instanceId: string;
  instanceLabel: string;
  isLocal: boolean;
  status: FederationConnectionState;
  supportsRemotePolicy: boolean;
  canTogglePolicy: boolean;
  refineryEligible: boolean;
  isAlwaysOn?: boolean;
  machineId?: string;
  isOutpost?: boolean;
  effectiveRole?: FederationPeerRole;
  isContainedOutpost?: boolean;
  hasCheckout: boolean;
  ownerProjectKey?: string;
  effectiveMode?: FactoryAutopilotMode;
  localMode?: FactoryPeerConfigurableAutopilotMode;
  policySource?: "local" | "repo" | "default";
  repoPolicyFound?: boolean;
  tracked?: boolean;
  refineryRole?: FactoryRefineryRole;
  refineryAuthorized?: boolean;
  refineryReason?: FactoryRefineryAuthorityReason;
  error?: string;
}

export interface FactoryFederationRepositoryPolicySummary {
  repositoryKey: string;
  hosts: FactoryFederationHostPolicyEntry[];
  assignment?: FactoryRefineryAssignment;
  authority: FactoryRefineryAuthorityDecision;
}

export interface FactoryReadFederationPoliciesRequest {
  repositoryKeys: string[];
}

export interface FactoryReadFederationPoliciesResponse {
  repositories: Record<string, FactoryFederationRepositoryPolicySummary>;
}

export interface FactoryViewerSetPeerAutopilotModeRequest {
  instanceId: string;
  repositoryKey: string;
  mode: FactoryPeerConfigurableAutopilotMode;
  ownerProjectKey?: string;
}

export interface FactoryViewerSetRefineryHostRequest {
  repositoryKey: string;
  mode: FactoryRefineryMode;
  hostInstanceId?: string;
  hostLabel?: string;
}

export interface FactoryViewerSetRefineryHostResponse {
  ok: true;
  assignment: FactoryRefineryAssignment;
  authority: FactoryRefineryAuthorityDecision;
  syncedPeerIds: string[];
  failedPeers: Array<{ instanceId: string; instanceLabel: string; error: string }>;
}
