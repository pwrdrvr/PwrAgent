import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { FactoryDispatchOwnerPorts } from "@pwragent/owner-core/factory-dispatch-owner";
import type { FactoryAvailabilitySnapshot } from "@pwragent/shared/factory-availability";
import { resolveFactoryAvailability } from "@pwragent/shared/factory-availability";
import { factoryDispatchItemKey, type FactoryPeerDispatchStartRequest } from "@pwragent/shared/factory-dispatch";
import type { FactoryRefineryAssignment, FactoryRefineryAuthorityDecision } from "@pwragent/shared/factory-refinery";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { hasFederationErrorCode } from "../federation/federation-rpc";
import type { FactoryDispatchRemote } from "../federation/owner-access";
import { isMissingOrArchivedThreadError } from "./factory-delivery-loop-wiring";
import { FactoryDispatchRefusedError, type FactoryFederationPlacementDeps } from "./factory-federation-placement";
import { checkedPeerInventory } from "./factory-setup-inventory";

type DispatchRemote = FactoryFederationPlacementDeps["dispatchRemote"];

export interface FactoryRemoteDispatchDeps {
  remote(instanceId: string): FactoryDispatchRemote;
  directoryFromKey(projectKey: string): string | undefined;
  resolveNewBackend(projectKey: string): Promise<AppServerBackendKind>;
  /** Throws once this instance no longer holds the Factory lease. */
  requireLease(): void;
  now?: () => number;
}

/** The coordinator's half of a dispatch to another machine. */
export function createFactoryRemoteDispatch(deps: FactoryRemoteDispatchDeps): DispatchRemote {
  const now = deps.now ?? Date.now;
  return async (input) => {
    const {
      localProjectKey, instanceId, hostLabel, ownerProjectKey, workMode, prompt, issue,
      existingThreadId, existingWorktreePath, repositoryKey, keyed,
    } = input;
    const remote = deps.remote(instanceId);
    const label = hostLabel ?? instanceId;
    const parsed = existingThreadId ? parseThreadUrl(existingThreadId) : undefined;
    let existing = workMode === "worktree" && existingThreadId
      ? { backend: parsed?.backend ?? "codex" as const, threadId: parsed?.threadId ?? existingThreadId }
      : undefined;
    const adopted = workMode === "worktree" && issue.adoptedThread === true;
    const reused = () => ({
      threadId: existingThreadId!,
      ...(existingWorktreePath ? { worktreePath: existingWorktreePath } : {}),
      hostLabel,
      reusedOwningThread: true,
    });

    let assertReplacementCurrent: (() => void) | undefined;
    if (existing) {
      // Only an explicit owner answer can permit replacement. A failed native
      // read (even one whose diagnostic mentions a missing thread) is terminal.
      const read = await remote.readThreadMetadata({ ...existing, instanceId });
      if (!read.thread || read.archived) {
        assertReplacementCurrent = read.assertCurrent;
        existing = undefined;
      } else try {
        if (read.thread.threadStatus === "active" || read.pending) {
          throw new Error(
            `Owning remote thread '${existingThreadId}' already has an active turn; skipping duplicate dispatch and worktree creation.`,
          );
        }
        if (read.thread.threadStatus !== "idle") throw new Error("Cannot verify that the owning remote thread is idle.");
        if (adopted) {
          const inventory = await remote.readFactoryPeerLocalItems?.(
            { repositoryKeys: [repositoryKey], deliveryOwnership: true }, { deadlineAt: now() + 8_000 },
          );
          const expectedPath = existingWorktreePath ?? deps.directoryFromKey(ownerProjectKey);
          const verified = checkedPeerInventory(inventory, repositoryKey, label).some((row) => {
            const candidate = parseThreadUrl(row.threadRef);
            return candidate?.threadId === existing!.threadId && candidate.backend === existing!.backend
              && row.adoptionAllowed && row.status === "idle" && row.worktreePath === expectedPath;
          });
          if (!verified) throw new Error("Cannot verify the adopted thread's remote Factory checkout.");
        }
        read.assertCurrent();
        if (!keyed) {
          deps.requireLease();
          // An older owner cannot answer about a key. A repeat lands in this same thread and
          // checkout, and the read above refuses it while the first turn runs.
          await remote.startTurn({
            ...existing,
            input: [{ type: "text", text: prompt }],
            messageOrigin: { kind: "automation" },
          });
          return reused();
        }
      } catch (error) {
        if (!isMissingOrArchivedThreadError(error)) throw error;
        existing = undefined;
      }
    }
    if (adopted && !existing) {
      throw new Error("The adopted Factory thread's remote workspace is unavailable.");
    }

    const backend = existing?.backend ?? await deps.resolveNewBackend(localProjectKey);
    assertReplacementCurrent?.();
    if (keyed) {
      deps.requireLease();
      input.beforeEffect();
      const answer = await remote.dispatchFactoryPeerThread({
        operation: "start",
        dispatchKey: input.dispatchKey,
        repositoryKey,
        workItemKey: factoryDispatchItemKey(issue),
        action: input.action.action,
        refineryEpoch: input.refineryEpoch,
        backend,
        workMode,
        ...(issue.branchName ? { branchName: issue.branchName } : {}),
        prompt,
        ...(existing ? { existingThread: existing } : {}),
        ...(adopted ? { requireExistingThread: true } : {}),
        ...(input.requiresContainment ? { requiresContainment: true } : {}),
        ...(input.ignoreSoftAvailability ? { ignoreSoftAvailability: true } : {}),
      });
      if (answer.status === "refused") throw new FactoryDispatchRefusedError(answer.reason, answer.detail);
      if (answer.status !== "started") throw new Error(`${label} has not finished starting the item.`);
      if (existing && answer.threadId === existing.threadId && answer.backend === existing.backend) return reused();
      return {
        threadId: buildThreadUrl({ backend: answer.backend, threadId: answer.threadId, instanceId }),
        ...(answer.worktreePath ? { worktreePath: answer.worktreePath } : {}),
        hostLabel,
        reusedOwningThread: false,
      };
    }

    const cwd = deps.directoryFromKey(ownerProjectKey);
    if (!cwd) throw new Error(`Remote peer '${hostLabel}' returned an invalid ownerProjectKey '${ownerProjectKey}'.`);
    deps.requireLease();
    input.beforeEffect();
    const started = await remote.startThread({
      backend,
      cwd,
      directoryKey: ownerProjectKey,
      workMode,
      ...(workMode === "worktree"
        ? {
          requiredWorkMode: "worktree" as const,
          ...(issue.branchName ? { branchName: issue.branchName } : {}),
        }
        : {}),
    }).catch((error: unknown) => {
      // The owner answered that creation failed, so there is no thread to look for.
      if (hasFederationErrorCode(error, "handler_failed")) {
        throw new FactoryDispatchRefusedError("start_failed", error instanceof Error ? error.message : String(error));
      }
      throw error;
    });
    const placed = {
      threadId: buildThreadUrl({ backend, threadId: started.threadId, instanceId }),
      hostLabel,
      reusedOwningThread: false,
    };
    try {
      deps.requireLease();
      await remote.startTurn({
        backend,
        threadId: started.threadId,
        input: [{ type: "text", text: prompt }],
        messageOrigin: { kind: "automation" },
      });
    } catch {
      // The thread exists and holds the checkout. Losing its id here would start a second one.
      // An idle thread without a reply reads as a failed step, which is retried in that thread.
    }
    return placed;
  };
}

export interface FactoryCoordinatorCheckDeps {
  localInstanceId(): string;
  readAssignment(repositoryKey: string): FactoryRefineryAssignment | undefined;
  evaluateAuthority(repositoryKey: string): Promise<FactoryRefineryAuthorityDecision>;
}

/** Why this machine does not accept the caller as the project's coordinator. Undefined when it does. */
export async function factoryCoordinatorRefusal(
  deps: FactoryCoordinatorCheckDeps,
  repositoryKey: string,
  coordinatorId: string,
  refineryEpoch: number,
): Promise<string | undefined> {
  const assignment = deps.readAssignment(repositoryKey);
  const epoch = assignment?.epoch ?? 0;
  if (epoch > refineryEpoch) return "This project was handed to a newer coordinator.";
  // The caller knows a newer handoff that has not reached this machine yet.
  if (epoch < refineryEpoch) return undefined;
  if (assignment?.mode === "disabled") return "Coordination is turned off for this project.";
  const decision = await deps.evaluateAuthority(repositoryKey);
  const active = assignment?.mode === "pinned" ? assignment.hostInstanceId : decision.activeHostInstanceId;
  if (!active || active === coordinatorId) return undefined;
  return `This machine recognizes ${
    active === deps.localInstanceId() ? "itself" : decision.activeHostLabel ?? active
  } as the project's coordinator.`;
}

export interface FactoryDispatchAuthorityDeps extends FactoryCoordinatorCheckDeps {
  isContained(): boolean;
  /** This owner's own checkout for the repository. A caller never names a path. */
  resolveCheckout(repositoryKey: string): Promise<string | undefined>;
  readAvailability(): FactoryAvailabilitySnapshot;
  /** False when this machine's operator enrolled it for other managers only. */
  admitsCoordinator(instanceId: string): boolean;
  now(): number;
}

/** The owner's own rules for work another instance asks it to run. */
export function createFactoryDispatchAuthority(
  deps: FactoryDispatchAuthorityDeps,
): FactoryDispatchOwnerPorts["authorize"] {
  return async (coordinatorId, request: FactoryPeerDispatchStartRequest) => {
    if (request.requiresContainment && !deps.isContained()) {
      return { reason: "isolation_unavailable", detail: "This machine is not a contained Outpost." };
    }
    const refused = await factoryCoordinatorRefusal(
      deps, request.repositoryKey, coordinatorId, request.refineryEpoch,
    );
    if (refused) return { reason: "not_coordinator", detail: refused };
    if (!deps.admitsCoordinator(coordinatorId)) {
      return { reason: "not_enrolled", detail: "This machine's operator has not allowed this instance to manage Factory projects." };
    }
    if (!await deps.resolveCheckout(request.repositoryKey)) {
      return { reason: "no_checkout", detail: `This machine has no checkout for ${request.repositoryKey}.` };
    }
    const availability = resolveFactoryAvailability(deps.readAvailability(), deps.now());
    if (
      availability.state !== "accepting"
      // Draining finishes what is already here. It only declines new items.
      && !(availability.state === "draining" && request.existingThread)
      && !(availability.overridable && request.ignoreSoftAvailability)
    ) {
      return { reason: "not_accepting_work", detail: availability.detail };
    }
    return undefined;
  };
}
