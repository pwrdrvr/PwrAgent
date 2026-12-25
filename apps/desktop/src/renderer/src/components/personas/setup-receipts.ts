import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import { setupProposalMatchesOwner, type SetupProposal } from "@pwragent/shared/setup-proposal";
import type { TaskThread } from "@pwragent/shared/assigned-agents";
import { receiptKey, useDismissedReceipts } from "./dismissed-receipts";

/** Completed results may collapse and be dismissed. Everything else still needs the operator. */
export function setupSettled({ status, closedAt }: Pick<SetupProposal, "status" | "closedAt">) {
  return status === "denied" || status === "applied" || status === "expired"
    || status === "partial" && closedAt !== undefined;
}

/**
 * Names one displayed result. A new version, another closure or a warning that
 * arrives later is a different receipt, so an earlier dismissal cannot hide it.
 */
export function setupReceiptKey(p: SetupProposal) {
  const subject = p.federationTarget ? `${p.federationTarget.instanceId}:${p.id}` : p.id;
  return receiptKey(subject, p.version, p.status, p.closedAt ?? null,
    Boolean(p.deliveryFailed), Boolean(p.deliveryUncertain), Boolean(p.bootstrapUncertain));
}

/** Every request this thread made on its owning instance, newest first. */
export function threadSetupHistory(
  proposals: SetupProposal[],
  origin: TaskThread,
  ownerTarget?: FederationRemoteTarget,
) {
  return proposals.filter((p) =>
    p.origin.backend === origin.backend
    && p.origin.threadId === origin.threadId
    && setupProposalMatchesOwner(p, ownerTarget))
    .sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * What a thread keeps beside its composer, newest first. Asking again for the
 * same project replaces an earlier refusal or expiry that changed nothing. An
 * approved attempt may have saved something, whatever it ended as. Details
 * still lists what is not shown here.
 */
export function threadSetupRows(
  proposals: SetupProposal[],
  origin: TaskThread,
  dismissed: ReadonlySet<string>,
  ownerTarget?: FederationRemoteTarget,
) {
  const requested = new Set<string>();
  return threadSetupHistory(proposals, origin, ownerTarget).filter((p) => {
    const { projectKey } = p.plan;
    const replaced = requested.has(projectKey);
    requested.add(projectKey);
    if (!setupSettled(p)) return true;
    if (replaced && (p.status === "denied" || p.status === "expired") && !p.applied
      && !p.approvedGrants.length && !p.outcome
      && !p.deliveryFailed && !p.deliveryUncertain && !p.bootstrapUncertain) return false;
    return !dismissed.has(setupReceiptKey(p));
  });
}

export function setupProjectName({ plan }: Pick<SetupProposal, "plan">) {
  const path = plan.projectKey.replace(/^directory:/, "");
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

/** Reasons the owner fills in when the operator gives none. The status already says this. */
const DEFAULT_REASONS = new Set(["Denied by operator.", "Closed by operator."]);

export function setupOperatorReason({ reason }: Pick<SetupProposal, "reason">) {
  return reason && !DEFAULT_REASONS.has(reason) ? reason : undefined;
}

/** Refusing what was left never undoes what the operator approved before. */
export function setupKeptSummary({ applied }: Pick<SetupProposal, "applied">) {
  if (!applied) return undefined;
  const count = applied.grants.length;
  return count === 1 ? "The change you approved earlier was kept."
    : count ? `The ${count} changes you approved earlier were kept.`
      : "Changes you approved earlier were kept.";
}

export function useDismissedSetupReceipts() {
  return useDismissedReceipts("pwragent.setup.dismissedReceipts");
}
