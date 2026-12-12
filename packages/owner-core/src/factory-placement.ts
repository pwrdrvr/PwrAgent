import type { FederationConnectionState, FederationPeerRole } from "@pwragent/shared/contracts/federation";
import { normalizeCanonicalRepositoryKey } from "@pwragent/shared/factory-federation";
import {
  FACTORY_EXECUTION_TARGET_ISOLATION_RANK,
  TRUSTED_AUTHOR_ASSOCIATIONS,
  type FactoryDeliveryLoopIssueInput,
  type FactoryExecutionTarget,
  type FactoryGitHubAuthorAssociation,
  type FactoryItemPlacementOverride,
  type FactoryPlacementBlockReason,
  type FactoryPlacementPolicy,
} from "@pwragent/shared/factory-delivery-loop";

export interface FactoryPlacementCandidateHost {
  instanceId: string;
  instanceLabel: string;
  isLocal: boolean;
  status: FederationConnectionState;
  /** Physical machine identity used to deduplicate CPU checkouts across co-hosted profiles. */
  machineId?: string;
  /** Canonical repositoryKey matched on this host (`github.com/owner/repo`). */
  repositoryKey: string;
  /** Executing host's local project key (`directory:...`). */
  ownerProjectKey: string;
  /** True when this host has a confirmed local checkout for `repositoryKey`. */
  hasCheckout: boolean;
  /** True when this host supports thread dispatch (`turn_control` + automation allowed). */
  canDispatchThreads: boolean;
  /** Optional list of available backends/harnesses on this host. */
  availableBackends?: readonly string[];
  /** True when `hostInfo.outpost?.kind === "outpost"`. */
  isOutpost: boolean;
  /** Effective containment role (`"full"` | `"contained"`). */
  effectiveRole: FederationPeerRole;
  /** True strictly when `isOutpost === true && effectiveRole === "contained"`. */
  isContainedOutpost: boolean;
  /** Always-on compute (headless Outpost / server) vs interactive desktop. */
  isAlwaysOn: boolean;
  /** True when this host is an interactive desktop (deprioritized when an always-on/idle peer has capacity). */
  isInteractive?: boolean;
  /** Freshness-verified CPU checkout capacity for this host's physical machine. */
  cpuCapacity: {
    status: "available" | "busy" | "unavailable";
    freeSlots?: number;
    totalSlots?: number;
    sampledAt?: number;
  };
  /** Active Factory leases currently running on this instance. */
  activeLeaseCount: number;
  /** Active Factory leases across all instances sharing `machineId`. */
  machineActiveLeaseCount?: number;
  /** True when this host already owns a live thread/worktree for the work item. */
  ownsExistingThread?: boolean;
}

export interface ResolvedPlacementRequirement {
  executionTarget: FactoryExecutionTarget;
  pinnedInstanceId?: string;
  requiredContainedOutpost: boolean;
  externalContributorTriggered: boolean;
  reason: string;
}

export type FactoryPlacementSelectionResult =
  | {
    ok: true;
    host: FactoryPlacementCandidateHost;
    requirement: ResolvedPlacementRequirement;
    reusingExistingHost: boolean;
    reason: string;
  }
  | {
    ok: false;
    blockReason: FactoryPlacementBlockReason;
    requirement: ResolvedPlacementRequirement;
    detail: string;
  };

function normalizeLogin(login: string | undefined): string {
  return (login ?? "").trim().replace(/^@/, "").toLowerCase();
}

function isTrustedAuthor(
  authorLogin: string | undefined,
  authorAssociation: FactoryGitHubAuthorAssociation | undefined,
  ownerLogins: readonly string[],
): boolean {
  const normalized = normalizeLogin(authorLogin);
  if (ownerLogins.length > 0) {
    if (!normalized) return false;
    for (const allowed of ownerLogins) {
      if (normalizeLogin(allowed) === normalized) return true;
    }
    return false;
  }
  if (!authorAssociation) return false;
  return TRUSTED_AUTHOR_ASSOCIATIONS.has(authorAssociation);
}

/**
 * Determines whether a work item or its attached pull request originates from
 * an untrusted 3rd-party external contributor (fail-closed when external PR
 * metadata is present and the author is not trusted).
 */
export function isUntrustedExternalWorkItem(
  issue: Pick<
    FactoryDeliveryLoopIssueInput,
    "source" | "authorLogin" | "authorAssociation" | "isExternalContributor" | "pr"
  >,
  config: { ownerLogins?: readonly string[] },
): boolean {
  if (issue.isExternalContributor === true) {
    return true;
  }
  const ownerLogins = config.ownerLogins ?? [];

  if (issue.pr) {
    if (issue.pr.isCrossRepository === true) {
      // Fork PRs are treated as external unless explicitly authored by a trusted maintainer.
      if (!isTrustedAuthor(issue.pr.authorLogin, issue.pr.authorAssociation, ownerLogins)) {
        return true;
      }
    }
    if (issue.pr.authorAssociation !== undefined || issue.pr.authorLogin !== undefined) {
      if (!isTrustedAuthor(issue.pr.authorLogin, issue.pr.authorAssociation, ownerLogins)) {
        return true;
      }
    }
  }

  if (issue.authorAssociation !== undefined || (ownerLogins.length > 0 && issue.authorLogin !== undefined)) {
    if (!isTrustedAuthor(issue.authorLogin, issue.authorAssociation, ownerLogins)) {
      return true;
    }
  }

  return false;
}

/**
 * Merges profile-local and repo `.pwragent/FACTORY.md` placement policies using
 * a strict one-way isolation ratchet:
 * - Repo policy may tighten `executionTarget` toward `"outpost_contained"` or
 *   enable `requireOutpostForExternalPrs: true`.
 * - Repo policy may NEVER weaken a profile-local Contained Outpost requirement
 *   or override a profile-local pinned host.
 */
export function mergePlacementPoliciesWithRatchet(
  local: FactoryPlacementPolicy | undefined,
  repo: FactoryPlacementPolicy | undefined,
): FactoryPlacementPolicy {
  const localTarget = local?.executionTarget;
  const repoTarget = repo?.executionTarget;
  let executionTarget: FactoryExecutionTarget = localTarget ?? repoTarget ?? "any";

  let ratchetedByRepo = false;
  if (localTarget && repoTarget) {
    if (
      FACTORY_EXECUTION_TARGET_ISOLATION_RANK[repoTarget]
      > FACTORY_EXECUTION_TARGET_ISOLATION_RANK[localTarget]
    ) {
      // Repo may tighten toward Contained Outpost.
      executionTarget = repoTarget;
      ratchetedByRepo = true;
    } else {
      executionTarget = localTarget;
    }
  } else if (!localTarget && repoTarget && repoTarget !== "any") {
    ratchetedByRepo = true;
  }

  const requireOutpostForExternalPrs = Boolean(
    local?.requireOutpostForExternalPrs === true
    || repo?.requireOutpostForExternalPrs === true,
  );

  // Host pinning is strictly profile-local (never sourced from repo).
  // Drop any local pin if the repo ratcheted executionTarget to a stricter target
  // (e.g. local pinned peer -> repo outpost_contained), or if effective target is "local".
  const dropLocalPin = ratchetedByRepo || executionTarget === "local";
  const pinnedInstanceId = dropLocalPin ? undefined : (local?.pinnedInstanceId?.trim() || undefined);
  const pinnedHostLabel = dropLocalPin ? undefined : (local?.pinnedHostLabel?.trim() || undefined);

  return {
    executionTarget,
    ...(pinnedInstanceId ? { pinnedInstanceId } : {}),
    ...(pinnedHostLabel ? { pinnedHostLabel } : {}),
    requireOutpostForExternalPrs,
  };
}

/**
 * Resolves the effective placement & Contained Outpost isolation requirement for
 * a single work item.
 *
 * Mandatory fail-closed invariants:
 * 1. If the item is from an untrusted 3rd-party external contributor and
 *    `requireOutpostForExternalPrs` is active (from profile or repo), the item
 *    MUST execute on a Contained Outpost regardless of any weaker project or
 *    per-item target.
 * 2. If the effective project policy requires `"outpost_contained"`, a per-item
 *    override can NEVER downgrade it to `"local"`, `"peer"`, or `"any"`.
 * 3. A per-item override MAY tighten execution to `"outpost_contained"` (e.g.
 *    `"run this item in an outpost"`) or pin a specific eligible host.
 */
export function resolveEffectivePlacementRequirement(input: {
  issue: Pick<
    FactoryDeliveryLoopIssueInput,
    "source" | "authorLogin" | "authorAssociation" | "isExternalContributor" | "pr" | "placementOverride"
  >;
  localPolicy?: FactoryPlacementPolicy;
  repoPolicy?: FactoryPlacementPolicy;
  ownerLogins?: readonly string[];
}): ResolvedPlacementRequirement {
  const projectPolicy = mergePlacementPoliciesWithRatchet(input.localPolicy, input.repoPolicy);
  const externalContributorTriggered = Boolean(
    projectPolicy.requireOutpostForExternalPrs
    && isUntrustedExternalWorkItem(input.issue, { ownerLogins: input.ownerLogins ?? [] }),
  );
  const projectRequiresContained = projectPolicy.executionTarget === "outpost_contained";
  const override: FactoryItemPlacementOverride | undefined = input.issue.placementOverride;

  const trimmedOverridePin = override?.pinnedInstanceId?.trim() || undefined;

  if (externalContributorTriggered) {
    const pinnedInstanceId = override?.executionTarget === "outpost_contained" && trimmedOverridePin
      ? trimmedOverridePin
      : projectPolicy.executionTarget === "outpost_contained"
        ? projectPolicy.pinnedInstanceId
        : undefined;
    return {
      executionTarget: "outpost_contained",
      ...(pinnedInstanceId ? { pinnedInstanceId } : {}),
      requiredContainedOutpost: true,
      externalContributorTriggered: true,
      reason: "Untrusted 3rd-party external PR/issue requires a Contained Outpost.",
    };
  }

  if (projectRequiresContained) {
    const pinnedInstanceId = override?.executionTarget === "outpost_contained" && trimmedOverridePin
      ? trimmedOverridePin
      : projectPolicy.executionTarget === "outpost_contained"
        ? projectPolicy.pinnedInstanceId
        : undefined;
    return {
      executionTarget: "outpost_contained",
      ...(pinnedInstanceId ? { pinnedInstanceId } : {}),
      requiredContainedOutpost: true,
      externalContributorTriggered: false,
      reason: "Project policy requires a Contained Outpost.",
    };
  }

  if (override) {
    const target = override.executionTarget;
    const pinnedInstanceId = target === "local"
      ? undefined
      : trimmedOverridePin;
    return {
      executionTarget: target,
      ...(pinnedInstanceId ? { pinnedInstanceId } : {}),
      requiredContainedOutpost: target === "outpost_contained",
      externalContributorTriggered: false,
      reason: target === "outpost_contained"
        ? "Work item override requires a Contained Outpost."
        : pinnedInstanceId
          ? `Work item pinned to host ${override.pinnedHostLabel ?? pinnedInstanceId}.`
          : `Work item execution target set to '${target}'.`,
    };
  }

  const target = projectPolicy.executionTarget ?? "any";
  const pinnedInstanceId = target === "local" ? undefined : projectPolicy.pinnedInstanceId;
  return {
    executionTarget: target,
    ...(pinnedInstanceId ? { pinnedInstanceId } : {}),
    requiredContainedOutpost: target === "outpost_contained",
    externalContributorTriggered: false,
    reason: pinnedInstanceId
      ? `Project policy pinned to host ${projectPolicy.pinnedHostLabel ?? pinnedInstanceId}.`
      : `Project execution target '${target}'.`,
  };
}

function isVerifiedContainedOutpost(host: FactoryPlacementCandidateHost): boolean {
  return host.isOutpost === true
    && host.effectiveRole === "contained"
    && host.isContainedOutpost === true;
}

function hostMatchesTarget(
  host: FactoryPlacementCandidateHost,
  requirement: ResolvedPlacementRequirement,
): boolean {
  if (requirement.requiredContainedOutpost) {
    if (!isVerifiedContainedOutpost(host)) return false;
    if (requirement.pinnedInstanceId && host.instanceId !== requirement.pinnedInstanceId) {
      return false;
    }
    return true;
  }
  switch (requirement.executionTarget) {
    case "local":
      return host.isLocal;
    case "peer":
      if (host.isLocal) return false;
      if (requirement.pinnedInstanceId && host.instanceId !== requirement.pinnedInstanceId) {
        return false;
      }
      return true;
    case "any":
      if (requirement.pinnedInstanceId && host.instanceId !== requirement.pinnedInstanceId) {
        return false;
      }
      return true;
    case "outpost_contained":
      return isVerifiedContainedOutpost(host)
        && (!requirement.pinnedInstanceId || host.instanceId === requirement.pinnedInstanceId);
  }
}

function isHostConnectedAndReady(
  host: FactoryPlacementCandidateHost,
  normalizedRepoKey: string,
  requiredBackend?: string,
): boolean {
  if (!host.isLocal && host.status !== "connected") return false;
  if (!host.hasCheckout || !host.canDispatchThreads) return false;
  const hostRepo = normalizeCanonicalRepositoryKey(host.repositoryKey) ?? host.repositoryKey.toLowerCase();
  if (hostRepo !== normalizedRepoKey) return false;
  if (requiredBackend && host.availableBackends && host.availableBackends.length > 0) {
    if (!host.availableBackends.includes(requiredBackend)) return false;
  }
  return true;
}

function hasAvailableCpuCapacity(host: FactoryPlacementCandidateHost): boolean {
  if (host.cpuCapacity.status !== "available") return false;
  if (host.cpuCapacity.freeSlots !== undefined && host.cpuCapacity.freeSlots <= 0) {
    return false;
  }
  return true;
}

/**
 * Deterministic total order over eligible, capacity-available candidate hosts:
 * 1. Host already owning the work item's live thread/worktree (prevents duplicate worktrees)
 * 2. Always-on hosts (Outposts / servers) preferred over interactive desktops
 * 3. Non-interactive hosts preferred over interactive Macs
 * 4. Lower physical-machine active lease count
 * 5. Higher free CPU slots
 * 6. Lexicographically smallest `instanceId`
 */
export function comparePlacementCandidates(
  left: FactoryPlacementCandidateHost,
  right: FactoryPlacementCandidateHost,
): number {
  const leftOwns = left.ownsExistingThread === true;
  const rightOwns = right.ownsExistingThread === true;
  if (leftOwns !== rightOwns) return leftOwns ? -1 : 1;

  if (left.isAlwaysOn !== right.isAlwaysOn) {
    return left.isAlwaysOn ? -1 : 1;
  }

  const leftInteractive = left.isInteractive === true;
  const rightInteractive = right.isInteractive === true;
  if (leftInteractive !== rightInteractive) {
    return leftInteractive ? 1 : -1;
  }

  const leftMachineLoad = left.machineActiveLeaseCount ?? left.activeLeaseCount;
  const rightMachineLoad = right.machineActiveLeaseCount ?? right.activeLeaseCount;
  if (leftMachineLoad !== rightMachineLoad) {
    return leftMachineLoad - rightMachineLoad;
  }

  const leftFree = left.cpuCapacity.freeSlots ?? 1;
  const rightFree = right.cpuCapacity.freeSlots ?? 1;
  if (leftFree !== rightFree) {
    return rightFree - leftFree;
  }

  return left.instanceId < right.instanceId ? -1 : left.instanceId > right.instanceId ? 1 : 0;
}

/**
 * Deduplicates candidate instances sharing a physical `machineId` so co-hosted
 * profiles on the same hardware never double-count CPU capacity.
 */
export function deduplicateCandidatesByMachine(
  candidates: readonly FactoryPlacementCandidateHost[],
): FactoryPlacementCandidateHost[] {
  const sorted = [...candidates].sort(comparePlacementCandidates);
  const seenMachines = new Set<string>();
  const deduped: FactoryPlacementCandidateHost[] = [];
  for (const candidate of sorted) {
    const machineKey = candidate.machineId?.trim();
    if (machineKey) {
      if (seenMachines.has(machineKey)) continue;
      seenMachines.add(machineKey);
    }
    deduped.push(candidate);
  }
  return deduped;
}

export interface SelectFactoryPlacementHostInput {
  repositoryKey: string;
  refineryAuthorized: boolean;
  refineryDetail?: string;
  reconcilingHandoff?: boolean;
  issue: Pick<
    FactoryDeliveryLoopIssueInput,
    "source" | "authorLogin" | "authorAssociation" | "isExternalContributor" | "pr" | "placementOverride"
  >;
  localPolicy?: FactoryPlacementPolicy;
  repoPolicy?: FactoryPlacementPolicy;
  ownerLogins?: readonly string[];
  requiredBackend?: string;
  existingThreadHostInstanceId?: string;
  candidates: readonly FactoryPlacementCandidateHost[];
}

/**
 * Pure, fail-closed, Refinery-gated placement selector for PWR-301.
 *
 * Invariants:
 * - Never admits work when `!refineryAuthorized` or during Refinery handoff reconciliation.
 * - Never falls back to a trusted Mac or uncontained peer when Contained Outpost
 *   isolation is required (by project policy, per-item override, or untrusted 3rd-party PR rule).
 * - Deduplicates co-hosted instances by `machineId` before ranking.
 * - Prefers reusing an existing owning host when it still satisfies isolation & capacity.
 * - Deprioritizes interactive Macs when an always-on/idle eligible peer has capacity.
 */
export function selectFactoryPlacementHost(
  input: SelectFactoryPlacementHostInput,
): FactoryPlacementSelectionResult {
  const requirement = resolveEffectivePlacementRequirement({
    issue: input.issue,
    localPolicy: input.localPolicy,
    repoPolicy: input.repoPolicy,
    ownerLogins: input.ownerLogins,
  });

  if (!input.refineryAuthorized) {
    return {
      ok: false,
      blockReason: "refinery_not_authorized",
      requirement,
      detail: input.refineryDetail
        ?? "This host is not the authorized Singleton Refinery for this repository; skipping placement.",
    };
  }

  if (input.reconcilingHandoff) {
    return {
      ok: false,
      blockReason: "refinery_handoff_reconciling",
      requirement,
      detail: "Reconciling active remote leases after Singleton Refinery handoff before admitting new work.",
    };
  }

  const normalizedRepoKey = normalizeCanonicalRepositoryKey(input.repositoryKey)
    ?? input.repositoryKey.toLowerCase();

  // Tag any candidate that already owns the item's thread.
  const annotated = input.candidates.map((candidate) => (
    input.existingThreadHostInstanceId && candidate.instanceId === input.existingThreadHostInstanceId
      ? { ...candidate, ownsExistingThread: true }
      : candidate
  ));

  const pinnedHost = requirement.pinnedInstanceId
    ? annotated.find((host) => host.instanceId === requirement.pinnedInstanceId)?.instanceLabel : undefined;
  const pinnedLabel = pinnedHost && pinnedHost !== requirement.pinnedInstanceId
    ? `Pinned execution host '${pinnedHost}'` : "The pinned execution host";
  const readyMatchingTarget = annotated.filter(
    (candidate) =>
      isHostConnectedAndReady(candidate, normalizedRepoKey, input.requiredBackend)
      && hostMatchesTarget(candidate, requirement),
  );

  if (readyMatchingTarget.length === 0) {
    if (requirement.requiredContainedOutpost) {
      return {
        ok: false,
        blockReason: requirement.externalContributorTriggered
          ? "external_pr_requires_contained_outpost"
          : "no_contained_outpost_available",
        requirement,
        detail: requirement.externalContributorTriggered
          ? "Blocked (fail-closed): untrusted external PR/issue requires an online Contained Outpost with this repository; refusing fallback to trusted hosts."
          : "Blocked (fail-closed): no online Contained Outpost with this repository is available; refusing fallback to trusted hosts.",
      };
    }
    if (requirement.pinnedInstanceId) {
      return {
        ok: false,
        blockReason: "pinned_host_unavailable",
        requirement,
        detail: `${pinnedLabel} is offline, lacks this repository, or cannot dispatch threads.`,
      };
    }
    return {
      ok: false,
      blockReason: "no_eligible_host_with_capacity",
      requirement,
      detail: `No eligible host matching '${requirement.executionTarget}' is connected with a checkout of ${normalizedRepoKey}.`,
    };
  }

  const withCapacity = readyMatchingTarget.filter(hasAvailableCpuCapacity);
  const deduped = deduplicateCandidatesByMachine(withCapacity);

  if (deduped.length === 0) {
    if (requirement.requiredContainedOutpost) {
      return {
        ok: false,
        blockReason: requirement.externalContributorTriggered
          ? "external_pr_requires_contained_outpost"
          : "no_contained_outpost_available",
        requirement,
        detail: requirement.externalContributorTriggered
          ? "Blocked (fail-closed): Contained Outpost is online but has no available CPU capacity for untrusted external PR; refusing fallback."
          : "Blocked (fail-closed): Contained Outpost is online but has no available CPU capacity; refusing fallback.",
      };
    }
    if (requirement.pinnedInstanceId) {
      return {
        ok: false,
        blockReason: "pinned_host_unavailable",
        requirement,
        detail: `${pinnedLabel} has no available CPU capacity.`,
      };
    }
    return {
      ok: false,
      blockReason: "no_eligible_host_with_capacity",
      requirement,
      detail: "All eligible hosts are currently at CPU checkout capacity.",
    };
  }

  const winner = deduped[0]!;
  // Final defense-in-depth containment assertion (must never fail).
  if (requirement.requiredContainedOutpost && !isVerifiedContainedOutpost(winner)) {
    return {
      ok: false,
      blockReason: requirement.externalContributorTriggered
        ? "external_pr_requires_contained_outpost"
        : "no_contained_outpost_available",
      requirement,
      detail: "Blocked (fail-closed): selected host failed Contained Outpost verification.",
    };
  }

  const reusingExistingHost = Boolean(
    input.existingThreadHostInstanceId && winner.instanceId === input.existingThreadHostInstanceId,
  );
  return {
    ok: true,
    host: winner,
    requirement,
    reusingExistingHost,
    reason: reusingExistingHost
      ? `Reusing existing owning host ${winner.instanceLabel}.`
      : winner.isContainedOutpost
        ? `Placed on Contained Outpost ${winner.instanceLabel}.`
        : winner.isLocal
          ? `Placed locally on ${winner.instanceLabel}.`
          : `Placed on connected peer ${winner.instanceLabel}.`,
  };
}
