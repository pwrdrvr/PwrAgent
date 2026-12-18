import { threadSeenWatermark } from "@pwragent/shared/inbox";
import { type FederationCapability } from "@pwragent/shared/contracts/federation";
import type { WorktreeLockedKept } from "@pwragent/shared/contracts/normalized-app-server";
import { threadArchiveRefusalText } from "@pwragent/shared/contracts/thread-settle";
import {
  PwrAgentFederatedThreadInspectionError,
  type PwrAgentFederatedThreadMutationHandler,
  type PwrAgentFederatedThreadMutationRequestV2,
} from "../agent-tools/pwragent-thread-agent-tools";
import type { RemoteThreadTargetStore } from "../storage/remote-thread-target-store";
import {
  FederatedThreadTargetError,
  resolveFederatedThreadTarget,
  type ResolvedFederatedThreadTarget,
} from "./federated-thread-target-service";
import { hasFederationErrorCode } from "./federation-rpc";
import { lookupFederationArchivedThreads } from "./federation-collection-client";
import {
  getDesktopFederationRuntime,
  type DesktopFederationRuntime,
} from "./federation-runtime";

/**
 * The grant each change needs on the owning peer: the same capability the
 * peer checks on the backend method the change calls. Pin and read state
 * are browse-level navigation calls, and asking for turn control to mark a
 * thread read would refuse a peer that allows exactly that.
 */
function capabilitiesForMutation(
  request: PwrAgentFederatedThreadMutationRequestV2,
): FederationCapability[] {
  const required: FederationCapability[] = [];
  if (
    request.title !== undefined
    || request.modelSettings !== undefined
    || request.executionMode !== undefined
    || request.projectPath !== undefined
    || request.archive !== undefined
    || request.locked !== undefined
    || request.lockNote !== undefined
  ) {
    required.push("turn_control");
  }
  if (request.pinned !== undefined || request.unread !== undefined || request.settled !== undefined) {
    required.push("thread_navigation");
  }
  if (request.parentThreadId !== undefined || request.detachFromParent) {
    required.push("thread_grouping");
  }
  return required;
}

export function createFederatedThreadMutationHandler(
  options: {
    runtime?: () => DesktopFederationRuntime;
    targetStore?: RemoteThreadTargetStore;
  } = {},
): PwrAgentFederatedThreadMutationHandler {
  const runtime = options.runtime ?? getDesktopFederationRuntime;
  return async (request) => {
    let match: ResolvedFederatedThreadTarget | undefined;
    try {
      match = await resolveFederatedThreadTarget({
        runtime: runtime(),
        targetStore: options.targetStore,
        request,
      });
    } catch (error) {
      if (error instanceof FederatedThreadTargetError) {
        throw new PwrAgentFederatedThreadInspectionError(
          error.code,
          error.message,
        );
      }
      throw error;
    }
    if (!match) {
      return undefined;
    }
    for (const capability of capabilitiesForMutation(request)) {
      if (!match.peer.capabilities.includes(capability)) {
        throw new Error(
          `Federation instance ${match.peer.label} owns thread ${request.threadId} but does not grant ${capability}.`,
        );
      }
    }
    // Exact resolution establishes ownership, not archive membership: its
    // summary can be stale, and Codex can omit archivedAt even in an archived
    // listing. Ask the owner for membership unless resolution already used its
    // exact archive lookup. This also validates previews without waiting for
    // the viewer's archive event or storing optimistic state on the viewer.
    let archived = match.archived;
    if (request.archive !== undefined && !archived) {
      archived = (await lookupFederationArchivedThreads(match.backend, request.backend, [request.threadId]))
        .some((thread) => thread.source === request.backend && thread.id === request.threadId);
    }
    const threadLabel =
      `Thread ${request.backend}:${request.threadId} on ${match.peer.label}`;
    if (request.archive === true && archived) {
      throw new PwrAgentFederatedThreadInspectionError(
        "invalid_arguments",
        `${threadLabel} is already archived.`,
      );
    }
    if (request.archive === false && !archived) {
      throw new PwrAgentFederatedThreadInspectionError(
        "invalid_arguments",
        `${threadLabel} is not archived.`,
      );
    }
    // Archiving mid-turn leaves the provider running work nothing shows.
    if (request.archive === true && match.thread.threadStatus === "active") {
      throw new PwrAgentFederatedThreadInspectionError(
        "forbidden",
        `${threadLabel} has a turn running. Stop it with stop_thread before archiving it.`,
      );
    }
    if (request.unread === true && match.thread.updatedAt === undefined) {
      throw new PwrAgentFederatedThreadInspectionError(
        "invalid_arguments",
        `${threadLabel} has no update time to mark unread against.`,
      );
    }
    if (request.settled !== undefined) {
      if (!match.backend.setThreadSettledV1) {
        throw new PwrAgentFederatedThreadInspectionError(
          "invalid_arguments",
          `${match.peer.label} runs a PwrAgent too old to settle a thread for another instance.`,
        );
      }
      if (request.settled === true && match.thread.threadStatus === "active") {
        throw new PwrAgentFederatedThreadInspectionError(
          "invalid_arguments",
          `Could not settle thread ${request.backend}:${request.threadId} on ${match.peer.label} (running).`,
        );
      }
    }
    // A pin sent as `pinned` rather than a rank needs the owner to append it
    // after its own order, which only the current navigation protocol does.
    if (request.pinned !== undefined) {
      runtime().assertRemoteNavigationQueryProtocol(match.peer.target);
    }
    if (request.parentThreadId !== undefined || request.detachFromParent) {
      if (!match.peer.capabilities.includes("thread_parent_mutation_v1")) {
        throw new PwrAgentFederatedThreadInspectionError(
          "invalid_arguments",
          `Upgrade ${match.peer.label}: owner-validated parent mutations require thread_parent_mutation_v1.`,
        );
      }
      // Validation, including dry runs, runs on the owner. The owner's store
      // repeats the loop check inside the write before any other field changes.
      const response = await match.backend.mutateThreadParentV1({
        backend: request.backend,
        threadId: request.threadId,
        ...(request.parentThreadId !== undefined ? {
          parentThreadId: request.parentThreadId,
          parentBackend: request.parentBackend ?? request.backend,
        } : { detachFromParent: true }),
        dryRun: request.dryRun,
      });
      if (!response.ok) {
        throw new PwrAgentFederatedThreadInspectionError(response.error.code, response.error.message);
      }
    }
    let cleanupPending = false;
    let keptWorktrees: WorktreeLockedKept[] = [];
    if (request.archive === true && !request.dryRun) {
      const archived = await match.backend.archiveThread({
        backend: request.backend,
        threadId: request.threadId,
        acceptsRefusal: true,
        ...(request.backgroundCleanup ? { backgroundCleanup: true } : {}),
      });
      if (archived?.refusal) {
        throw new PwrAgentFederatedThreadInspectionError(
          "forbidden",
          `${threadLabel} was not archived: ${threadArchiveRefusalText(archived.refusal)}.`,
        );
      }
      cleanupPending = archived?.cleanupPending === true;
      keptWorktrees = (archived?.cleanup ?? []).flatMap((item) => item.kept ? [item.kept] : []);
    }
    if (request.archive === false && !request.dryRun) {
      try {
        await match.backend.restoreThread({
          backend: request.backend,
          threadId: request.threadId,
        });
      } catch (error) {
        if (!hasFederationErrorCode(error, "method_not_found")) throw error;
        throw new PwrAgentFederatedThreadInspectionError(
          "invalid_arguments",
          `${match.peer.label} runs a PwrAgent too old to restore a thread for another instance. Restore it from Settings → Archived Threads on that instance.`,
        );
      }
    }
    const setLock = async (locked: boolean, note = request.lockNote) => {
      try {
        return await match!.backend.setThreadLock({
          backend: request.backend,
          threadId: request.threadId,
          locked,
          ...(locked && note !== undefined ? { note } : {}),
        });
      } catch (error) {
        if (!hasFederationErrorCode(error, "method_not_found")) throw error;
        throw new PwrAgentFederatedThreadInspectionError(
          "invalid_arguments",
          `${match!.peer.label} runs a PwrAgent too old to lock a thread for another instance.`,
        );
      }
    };
    // As locally: an unlock lands before the move a lock refuses.
    const unlockedLock = request.locked === false && !request.dryRun
      ? (await setLock(false)).previousLock
      : undefined;
    // First, as locally: the peer checks the destination on its own disk,
    // and a refused move should not leave the other changes half applied.
    if (request.projectPath !== undefined && !request.dryRun) {
      try {
        await match.backend.handoffThreadWorkspace({
          backend: request.backend,
          threadId: request.threadId,
          direction: "to-project",
          targetPath: request.projectPath,
        });
      } catch (error) {
        // The peer stamps the restored lock with this request's time and
        // source; its note is what the operator reads, and that survives.
        if (unlockedLock) await setLock(true, unlockedLock.note ?? "");
        throw error;
      }
    }
    if (!request.dryRun) {
      if (request.settled !== undefined) {
        try {
          const settleResult = await match.backend.setThreadSettledV1!({
            backend: request.backend,
            threadId: request.threadId,
            settled: request.settled,
          });
          if (settleResult.refusal) {
            throw new PwrAgentFederatedThreadInspectionError(
              "invalid_arguments",
              `Could not settle thread ${request.backend}:${request.threadId} on ${match.peer.label} (${settleResult.refusal}).`,
            );
          }
        } catch (error) {
          if (!hasFederationErrorCode(error, "method_not_found")) throw error;
          throw new PwrAgentFederatedThreadInspectionError(
            "invalid_arguments",
            `${match.peer.label} runs a PwrAgent too old to settle a thread for another instance.`,
          );
        }
      }
      if (request.title !== undefined) {
        await match.backend.renameThread({
          backend: request.backend,
          threadId: request.threadId,
          name: request.title,
        });
      }
      if (request.modelSettings) {
        await match.backend.setThreadModelSettings({
          backend: request.backend,
          threadId: request.threadId,
          ...request.modelSettings,
        });
      }
      if (request.executionMode !== undefined) {
        await match.backend.setThreadExecutionMode({
          backend: request.backend,
          threadId: request.threadId,
          executionMode: request.executionMode,
        });
      }
      if (request.pinned !== undefined) {
        await match.backend.setThreadPin({
          backend: request.backend,
          threadId: request.threadId,
          pinned: request.pinned,
        });
      }
      if (request.unread !== undefined) {
        await match.backend.markThreadSeen({
          backend: request.backend,
          threadId: request.threadId,
          ...threadSeenWatermark(match.thread.updatedAt, request.unread),
        });
      }
      if (request.locked === true) {
        await setLock(true);
      }
    }
    return {
      instanceId: match.peer.target.instanceId,
      instanceLabel: match.peer.label,
      ...(cleanupPending ? { cleanupPending: true } : {}),
      ...(keptWorktrees.length ? { keptWorktrees } : {}),
    };
  };
}
