import { setImmediate } from "node:timers/promises";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type {
  FederationOperatorQueueRead,
  ListOperatorRequestsRequest,
  ListOperatorRequestsResponse,
  MarkOperatorItemsSeenRequest,
  OperatorRequestThread,
} from "@pwragent/shared/contracts/operator-requests";
import {
  OPERATOR_REQUEST_BATCH_SIZE,
  parseRemoteOperatorItemKey,
  projectOperatorItemKey,
} from "@pwragent/shared/contracts/operator-requests";
import type { OperatorQuestionOperation, OperatorQuestionOperationRequest, OperatorQuestionOperationResponse } from "./federation-operator-questions";

/** Queue projections never copy remote requests or seen state into the viewer database. */
export class FederatedOperatorRequestService {
  private readonly scheduledLists = new Map<string | undefined, Promise<ListOperatorRequestsResponse>>();

  constructor(private readonly options: {
    localList: () => ListOperatorRequestsResponse;
    localMarkSeen: (keys: string[]) => void;
    remote: <K extends OperatorQuestionOperation>(target: FederationRemoteTarget, operation: K,
      request: OperatorQuestionOperationRequest<K>) => Promise<OperatorQuestionOperationResponse<K>>;
    peerLabel?: (instanceId: string) => string;
    supportsOperatorRequestBatch?: (target: FederationRemoteTarget) => boolean;
    mountedThreads: () => Promise<Array<{ target: FederationRemoteTarget; backend: AppServerBackendKind; threadId: string }>>;
    onUnavailable?: (error: unknown) => void;
  }) {}

  private async readOwner(target: FederationRemoteTarget, filter: FederationOperatorQueueRead): Promise<ListOperatorRequestsResponse> {
    const [response, serverRequests] = await Promise.all([
      this.options.remote(target, "list", filter),
      this.options.remote(target, "listPending", filter),
    ]);
    return {
      ...response,
      serverRequests: serverRequests.map((entry) => ({ ...entry, federationTarget: target })),
      questions: response.questions.map((entry) => ({ ...entry, federationTarget: target })),
      seenKeys: response.seenKeys.map((key) => projectOperatorItemKey(key, target)),
    };
  }

  async list(request: ListOperatorRequestsRequest = {}, windowTarget?: FederationRemoteTarget): Promise<ListOperatorRequestsResponse> {
    if (Object.keys(request).length) return this.readList(request, windowTarget);
    // Windows reacting to the same broadcast can share the next snapshot.
    // Stop sharing before capture so a change during an RPC gets a fresh read.
    const key = windowTarget?.instanceId;
    const scheduled = this.scheduledLists.get(key);
    if (scheduled) return scheduled;
    const next = setImmediate().then(() => {
      this.scheduledLists.delete(key);
      return this.readList({}, windowTarget);
    });
    this.scheduledLists.set(key, next);
    return next;
  }

  private async readList(request: ListOperatorRequestsRequest, windowTarget?: FederationRemoteTarget): Promise<ListOperatorRequestsResponse> {
    const { federationTarget, ...filter } = request;
    const target = federationTarget ?? windowTarget;
    if (target) return this.readOwner(target, filter);
    const local = this.options.localList();
    const response: ListOperatorRequestsResponse = {
      ...local,
      seenKeys: [...local.seenKeys],
      questions: local.questions.filter((entry) => (!filter.backend || entry.backend === filter.backend)
        && (!filter.threadId || entry.threadId === filter.threadId)),
      serverRequests: local.serverRequests.filter((entry) => (!filter.backend || entry.backend === filter.backend)
        && (!filter.threadId || entry.notification.params.threadId === filter.threadId)),
    };
    const owners = new Map<string, { target: FederationRemoteTarget; threads: Map<string, OperatorRequestThread> }>();
    for (const { target, backend, threadId } of await this.options.mountedThreads()) {
      if ((filter.backend && filter.backend !== backend) || (filter.threadId && filter.threadId !== threadId)) continue;
      let owner = owners.get(target.instanceId);
      if (!owner) {
        owner = { target, threads: new Map() };
        owners.set(target.instanceId, owner);
      }
      owner.threads.set(JSON.stringify([backend, threadId]), { backend, threadId });
    }
    const reads: Array<{ target: FederationRemoteTarget; query: FederationOperatorQueueRead }> = [];
    for (const { target, threads } of owners.values()) {
      const size = threads.size > 1 && this.options.supportsOperatorRequestBatch?.(target) ? OPERATOR_REQUEST_BATCH_SIZE : 1;
      const rows = [...threads.values()];
      for (let i = 0; i < rows.length; i += size) {
        const additionalThreads = rows.slice(i + 1, i + size);
        reads.push({ target, query: additionalThreads.length ? { ...rows[i]!, additionalThreads } : rows[i]! });
      }
    }
    const remote = await Promise.all(reads.map(async ({ target, query }) => {
      try {
        return await this.readOwner(target, query);
      } catch (error) {
        this.options.onUnavailable?.(error);
        (response.errors ??= []).push(`${this.options.peerLabel?.(target.instanceId) ?? "Unknown peer"}: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    }));
    for (const listed of remote) {
      if (!listed) continue;
      response.questions.push(...listed.questions);
      response.serverRequests.push(...listed.serverRequests);
      response.seenKeys.push(...listed.seenKeys);
      if (listed.errors?.length) (response.errors ??= []).push(...listed.errors);
      if (listed.unavailableInstances?.length) (response.unavailableInstances ??= []).push(...listed.unavailableInstances);
    }
    if (response.unavailableInstances) response.unavailableInstances = [...new Map(
      response.unavailableInstances.map((instance) => [instance.instanceId, instance]),
    ).values()];
    response.seenKeys = [...new Set(response.seenKeys)];
    return response;
  }

  async markSeen(request: MarkOperatorItemsSeenRequest, windowTarget?: FederationRemoteTarget): Promise<void> {
    const groups = new Map<string, { target?: FederationRemoteTarget; keys: string[] }>();
    for (const key of (Array.isArray(request?.keys) ? request.keys : []).slice(0, 500)) {
      if (typeof key !== "string") continue;
      const projected = parseRemoteOperatorItemKey(key);
      const explicit = request.federationTarget ?? windowTarget;
      if (projected && explicit && projected.target.instanceId !== explicit.instanceId) {
        throw new Error("Operator item owner does not match its target.");
      }
      const target = projected?.target ?? explicit;
      const group = groups.get(target?.instanceId ?? "") ?? { target, keys: [] };
      group.keys.push(projected?.key ?? key);
      groups.set(target?.instanceId ?? "", group);
    }
    await Promise.all([...groups.values()].map(async ({ target, keys }) => {
      if (target) await this.options.remote(target, "markSeen", { keys });
      else this.options.localMarkSeen(keys);
    }));
  }
}
