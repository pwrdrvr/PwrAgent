import type { FactoryAutopilotMode, FactoryAutopilotProjectSnapshot } from "@pwragent/shared/factory-autopilot";
import type { FactoryHostRef } from "@pwragent/shared/factory-guided-setup";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import type { FactoryFederationHostPolicyEntry, FactoryFederationRepositoryPolicySummary } from "@pwragent/shared/factory-refinery";

export const modeLabels = {
  off: "Off", observe: "Observe", semi_auto: "Semi-auto", enforce: "Enforce",
} satisfies Record<FactoryAutopilotMode, string>;

const localModes = ["off", "observe", "semi_auto"] as const;

export function localModeControls(snapshot: FactoryAutopilotProjectSnapshot) {
  const { policy, localMode } = snapshot;
  const { mode, repoMode } = policy.autopilot;
  const repo = snapshot.repoPolicyFound || policy.source.found || snapshot.policySource === "repo" || policy.policySource === "repo";
  // An older owner's effective value can establish a safe downgrade, never a new grant.
  const unknown = /^0+$/.test(policy.source.commitOid)
    || (repo && (localMode === undefined || policy.source.rawMarkdown === undefined
      || (!repoMode && snapshot.policyWarnings.length > 0)));
  const ceiling = unknown ? mode : repoMode;
  const saved = localMode === undefined && !repo ? mode : localMode;
  const allowed = localModes.filter((value) => {
    if (value === "off") return true;
    if (ceiling === "off") return false;
    if (value === "observe") return !unknown || saved !== "off";
    return !unknown && ceiling !== "observe";
  });
  return { saved, allowed, unknown };
}

export function canEditPeerMode(host: FactoryFederationHostPolicyEntry) {
  return !host.isLocal && host.status === "connected" && host.hasCheckout && host.supportsRemotePolicy
    && host.canTogglePolicy && Boolean(host.ownerProjectKey) && !host.error && !host.repoPolicyFound && host.policySource !== "repo";
}

/** A viewer may have a repository on multiple machines. Inventory order is never a choice of owner. */
export function remoteModeOwner(
  project?: FactoryProjectOption, summary?: FactoryFederationRepositoryPolicySummary,
): { ref: FactoryHostRef; host?: FactoryFederationHostPolicyEntry } | undefined {
  if (!project?.remoteOnly) return undefined;
  const hosts = summary?.hosts.filter((host) => !host.isLocal && host.hasCheckout) ?? [];
  const candidates = new Map(project.peers?.map((peer) => [peer.instanceId, peer]));
  for (const host of hosts) candidates.set(host.instanceId, host);
  const [peer] = candidates.values();
  if (!peer || candidates.size !== 1) {
    return {
      ref: {
        hostId: "remote",
        label: candidates.size ? "Multiple peers" : "Remote peer",
        local: false,
        online: hosts.some((host) => host.status === "connected"),
      },
    };
  }
  return {
    ref: { hostId: peer.instanceId, label: peer.instanceLabel, local: false, online: peer.status === "connected" },
    host: hosts[0],
  };
}
