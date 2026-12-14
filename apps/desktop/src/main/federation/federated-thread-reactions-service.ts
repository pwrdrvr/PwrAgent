import { randomUUID } from "node:crypto";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  applyThreadReactionMutation,
  diffThreadReactionsForRemoteSync,
  MAX_THREAD_REACTIONS,
} from "@pwragent/shared/thread-reactions";
import { getDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";
import {
  PwrAgentFederatedThreadInspectionError,
  type PwrAgentFederatedThreadReactionsHandler,
} from "../agent-tools/pwragent-thread-agent-tools";
import type { RemoteThreadTargetStore } from "../storage/remote-thread-target-store";
import {
  FederatedThreadTargetError,
  resolveFederatedThreadTarget,
  type ResolvedFederatedThreadTarget,
} from "./federated-thread-target-service";
import {
  getDesktopFederationRuntime,
  type DesktopFederationRuntime,
} from "./federation-runtime";

export function createFederatedThreadReactionsHandler(
  options: {
    runtime?: () => DesktopFederationRuntime;
    targetStore?: RemoteThreadTargetStore;
  } = {},
): PwrAgentFederatedThreadReactionsHandler {
  const runtime = options.runtime ?? getDesktopFederationRuntime;
  return async (request) => {
    const activeRuntime = runtime();
    let match: ResolvedFederatedThreadTarget | undefined;
    try {
      match = await resolveFederatedThreadTarget({
        runtime: activeRuntime,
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
    if (!match.peer.capabilities.includes("thread_detail")) {
      throw new PwrAgentFederatedThreadInspectionError(
        "forbidden",
        `Federation instance ${match.peer.label} owns thread ${request.threadId} but does not grant thread_detail.`,
      );
    }
    if (request.mutation && !match.peer.capabilities.includes("thread_navigation")) {
      throw new PwrAgentFederatedThreadInspectionError(
        "forbidden",
        `Federation instance ${match.peer.label} owns thread ${request.threadId} but does not grant thread_navigation.`,
      );
    }

    const ref = {
      backend: request.backend,
      threadId: request.threadId,
      ownerInstanceId: match.peer.target.instanceId,
    };
    const pool = getDesktopNavigationQueryPool();
    const consumerId = `thread-reactions:${randomUUID()}`;
    let summary: NavigationThreadSummary | undefined;
    try {
      const detail = await pool.readExact({
        kind: "detail",
        consumerId,
        owner: match.peer.target,
        ref,
        identity: JSON.stringify([ref.backend, ref.threadId]),
        operation: JSON.stringify([null, false, false]),
        load: async (rpcOptions) =>
          activeRuntime.remoteNavigationSelectedDetail(
            match.peer.target,
            { protocol: 2, ref, federationTarget: match.peer.target },
            rpcOptions,
          ),
      });
      if (
        detail.protocol !== 2
        || detail.ref.backend !== ref.backend
        || detail.ref.threadId !== ref.threadId
        || detail.ref.ownerInstanceId !== ref.ownerInstanceId
        || (detail.thread && (
          detail.thread.source !== ref.backend
          || detail.thread.id !== ref.threadId
          || (detail.thread.federation?.ref.target.scope === "remote"
            && detail.thread.federation.ref.target.instanceId !== ref.ownerInstanceId)
        ))
      ) {
        throw new Error("Selected detail does not match the requested thread owner.");
      }
      if (detail.readiness !== "ready") {
        throw new PwrAgentFederatedThreadInspectionError(
          "peer_unavailable",
          `Federation instance ${match.peer.label} could not load reactions for thread ${request.threadId}.`,
        );
      }
      if (detail.identity === "denied") {
        throw new PwrAgentFederatedThreadInspectionError(
          "forbidden",
          `Federation instance ${match.peer.label} denied detail access for thread ${request.threadId}.`,
        );
      }
      if (detail.identity === "deleted") {
        return undefined;
      }
      if ((detail.identity !== "present" && detail.identity !== "archived") || !detail.thread) {
        throw new PwrAgentFederatedThreadInspectionError(
          "peer_unavailable",
          `Federation instance ${match.peer.label} did not return reaction state for thread ${request.threadId}.`,
        );
      }
      summary = detail.thread;
    } finally {
      pool.release(consumerId);
    }

    const currentReactions = [...(summary.reactions ?? [])];
    if (!request.mutation) {
      return {
        instanceId: match.peer.target.instanceId,
        instanceLabel: match.peer.label,
        reactions: currentReactions,
        changed: false,
      };
    }

    const applied = applyThreadReactionMutation(currentReactions, request.mutation, {
      maxReactions: MAX_THREAD_REACTIONS,
    });
    if (!applied.ok) {
      throw new PwrAgentFederatedThreadInspectionError("invalid_arguments", applied.message);
    }

    let finalReactions = applied.reactions;
    if (!request.dryRun && applied.changed) {
      const steps = diffThreadReactionsForRemoteSync(currentReactions, applied.reactions);
      const deadlineAt = Date.now() + 10_000;
      let wroteRemote = false;
      try {
        for (const step of steps) {
          if (Date.now() >= deadlineAt) {
            throw new PwrAgentFederatedThreadInspectionError(
              "peer_unavailable",
              `Federation reaction update timed out on ${match.peer.label}.`,
            );
          }
          wroteRemote = true;
          const response = await match.backend.setThreadReaction(
            {
              backend: request.backend,
              threadId: request.threadId,
              emoji: step.emoji,
              present: step.present,
            },
            { deadlineAt },
          );
          finalReactions = [...response.reactions];
        }
      } finally {
        if (wroteRemote) {
          pool.invalidateExactOwner(match.peer.target, ref, "detail");
        }
      }
    }

    return {
      instanceId: match.peer.target.instanceId,
      instanceLabel: match.peer.label,
      previousReactions: applied.previousReactions,
      reactions: finalReactions,
      changed: applied.changed,
      ...(applied.added.length ? { added: applied.added } : {}),
      ...(applied.removed.length ? { removed: applied.removed } : {}),
    };
  };
}
