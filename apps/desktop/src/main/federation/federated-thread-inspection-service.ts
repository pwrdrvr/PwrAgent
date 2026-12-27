import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { detailReadKey } from "../app-server/detail-admission";
import { randomUUID } from "node:crypto";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { getDesktopNavigationQueryPool } from "../app-server/navigation-query-pool";
import {
  PwrAgentFederatedThreadInspectionError,
  type PwrAgentFederatedThreadInspectionHandler,
} from "../agent-tools/pwragent-thread-agent-tools";
import type { RemoteThreadTargetStore } from "../storage/remote-thread-target-store";
import {
  FederatedThreadTargetError,
  resolveFederatedThreadTarget,
  type ResolvedFederatedThreadTarget,
} from "./federated-thread-target-service";
import {
  getThreadToolsOwner,
  type ThreadToolsOwner,
} from "./owner-access";

export function createFederatedThreadInspectionHandler(
  options: {
    runtime?: () => ThreadToolsOwner;
    targetStore?: RemoteThreadTargetStore;
  } = {},
): PwrAgentFederatedThreadInspectionHandler {
  const runtime = options.runtime ?? getThreadToolsOwner;
  return async (request) => {
    const activeRuntime = runtime();
    let match: ResolvedFederatedThreadTarget | undefined;
    try {
      match = await resolveFederatedThreadTarget({
        runtime: activeRuntime,
        targetStore: options.targetStore,
        request,
        inspect: request.kind === "metadata" ? async (peer, options) => {
          for (const capability of ["thread_navigation", "thread_detail"] as const) {
            if (!peer.capabilities.includes(capability)) {
              throw new PwrAgentFederatedThreadInspectionError("forbidden",
                `Federation instance ${peer.label} does not grant ${capability}.`);
            }
          }
          const backend = activeRuntime.remoteBackend(peer.target);
          const instanceId = peer.target.instanceId;
          const result = await backend.readThreadMetadata({ backend: request.backend, threadId: request.threadId, instanceId }, options);
          return {
            assertCurrent: result.assertCurrent,
            match: result.thread ? { backend, peer, thread: result.thread, archived: result.archived, inspection: result } : undefined,
          };
        } : undefined,
      });
      if (request.kind === "metadata") {
        if (!match) return undefined;
        const instanceId = match.peer.target.instanceId;
        const result = match.inspection!;
        result.assertCurrent();
        return {
          instanceId, instanceLabel: match.peer.label, thread: result.thread, summary: result.thread,
          archived: result.archived, metadata: { threadStatus: result.thread.threadStatus, lastError: result.lastError },
        };
      }
    } catch (error) {
      if (error instanceof FederatedThreadTargetError) {
        throw new PwrAgentFederatedThreadInspectionError(
          error.code,
          error.message,
        );
      }
      if (request.kind === "metadata" && error instanceof Error && "code" in error && typeof error.code === "number") {
        switch (error.code) {
          case E.ERR_SCOPE_DENIED: case E.ERR_AUTH_FAILED: case E.ERR_PEER_REVOKED: case E.ERR_LINK_ORIGIN_FENCED:
            throw new PwrAgentFederatedThreadInspectionError("forbidden", error.message);
          case E.ERR_PROFILE_UNSUPPORTED: case E.ERR_UPGRADE_REQUIRED:
            throw new PwrAgentFederatedThreadInspectionError("unsupported_operation", error.message);
          case E.ERR_RESOURCE_NOT_FOUND:
            throw new PwrAgentFederatedThreadInspectionError("not_found", error.message);
          case E.ERR_PEER_OFFLINE: case E.ERR_PEER_DISCONNECTED: case E.ERR_BACKEND_UNAVAILABLE: case E.ERR_DEADLINE_EXCEEDED:
            throw new PwrAgentFederatedThreadInspectionError("peer_unavailable", error.message);
          default:
            throw new PwrAgentFederatedThreadInspectionError("internal_error", error.message);
        }
      }
      throw error;
    }
    if (!match) {
      return undefined;
    }
    if (!match.peer.capabilities.includes("thread_detail")) {
      throw new Error(
        `Federation instance ${match.peer.label} owns thread ${request.threadId} but does not grant thread_detail.`,
      );
    }
    const ref = { backend: request.backend, threadId: request.threadId, ownerInstanceId: match.peer.target.instanceId };
    const pool = getDesktopNavigationQueryPool();
    const consumerId = `inspect-thread:${randomUUID()}`;
    let summary: NavigationThreadSummary | undefined;
    try {
      const query = { protocol: 2, ref, federationTarget: match.peer.target } as const;
      const detail = await pool.readExact({
        kind: "detail", consumerId, owner: match.peer.target, ...detailReadKey(query),
        load: (options) => activeRuntime.remoteNavigationSelectedDetail(match.peer.target, query, options),
      });
      if (detail.protocol !== 2 || detail.ref.backend !== ref.backend || detail.ref.threadId !== ref.threadId
        || detail.ref.ownerInstanceId !== ref.ownerInstanceId
        || (detail.thread && (detail.thread.source !== ref.backend || detail.thread.id !== ref.threadId
          || (detail.thread.federation?.ref.target.scope === "remote" && detail.thread.federation.ref.target.instanceId !== ref.ownerInstanceId)))) {
        throw new Error("Selected detail does not match the requested thread owner.");
      }
      summary = detail.readiness === "ready" && (detail.identity === "present" || detail.identity === "archived") ? detail.thread : undefined;
    } finally {
      pool.release(consumerId);
    }
    const { evaluation, ...read } = await match.backend.readThread({
      backend: request.backend,
      threadId: request.threadId,
      includeTurns: request.includeTurns,
      ...(request.includeAccounting !== undefined ? { includeAccounting: request.includeAccounting } : {}),
      ...(request.includeAccounting === true ? { includeEvaluation: true } : {}),
      ...(request.before ? { before: request.before } : {}),
      limit: request.limit,
      viewOnly: true,
    });
    return {
      instanceId: match.peer.target.instanceId,
      instanceLabel: match.peer.label,
      thread: match.thread,
      archived: match.archived,
      ...(summary ? { summary } : {}),
      ...(evaluation ? { evaluation } : {}),
      read,
    };
  };
}
