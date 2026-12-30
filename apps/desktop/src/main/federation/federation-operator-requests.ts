import { setImmediate } from "node:timers/promises";
import { recorder } from "@pwragent/shared/app-observability";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type {
  OperatorServerRequest,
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
import type { OperatorQuestionOperation, OperatorQuestionOperationRequest, OperatorQuestionOperationResponse, QueueRead, QueueReply } from "./federation-operator-questions";

/** Queue projections never copy remote requests or seen state into the viewer database. */
export class FederatedOperatorRequestService {
  private readonly scheduledLists = new Map<string, Promise<ListOperatorRequestsResponse>>();

  constructor(private readonly options: {
    localList: () => ListOperatorRequestsResponse;
    localMarkSeen: (keys: string[]) => void;
    remote: <K extends OperatorQuestionOperation>(target: FederationRemoteTarget, operation: K,
      request: OperatorQuestionOperationRequest<K>) => Promise<OperatorQuestionOperationResponse<K>>;
    peerLabel?: (instanceId: string) => string;
    mountedThreads: () => Promise<Array<{ target: FederationRemoteTarget; backend: AppServerBackendKind; threadId: string }>>;
    onUnavailable?: (error: unknown) => void;
  }) {}

  private async readOwner(target: FederationRemoteTarget, filter: QueueRead,
    onFailure?: (error: unknown) => void): Promise<ListOperatorRequestsResponse> {
    const [lists, approvals] = await Promise.all([
      readParts<ListOperatorRequestsResponse>(filter, query => this.options.remote(target, "list", query), onFailure),
      readParts<OperatorServerRequest[]>(filter, query => this.options.remote(target, "listPending", query), onFailure),
    ]);
    const result: ListOperatorRequestsResponse = { questions: [], serverRequests: [], seenKeys: [] };
    for (const list of lists) {
      for (const entry of list.questions) result.questions.push({ ...entry, federationTarget: target });
      for (const key of list.seenKeys) result.seenKeys.push(projectOperatorItemKey(key, target));
      for (const error of list.errors ?? []) (result.errors ??= []).push(error);
      for (const peer of list.unavailableInstances ?? []) (result.unavailableInstances ??= []).push(peer);
    }
    for (const part of approvals) {
      for (const entry of part) result.serverRequests.push({ ...entry, federationTarget: target });
    }
    return result;
  }

  async list(request: ListOperatorRequestsRequest = {}, windowTarget?: FederationRemoteTarget): Promise<ListOperatorRequestsResponse> {
    if (Object.keys(request).some(key => key !== "refreshOwners")) return this.readList(request, windowTarget);
    // Windows reacting to the same broadcast can share the next snapshot.
    // Stop sharing before capture so a change during an RPC gets a fresh read.
    const refreshOwners = windowTarget ? undefined : request.refreshOwners;
    const key = JSON.stringify([windowTarget?.instanceId, refreshOwners]);
    const scheduled = this.scheduledLists.get(key);
    if (scheduled) return scheduled;
    const next = setImmediate().then(() => {
      this.scheduledLists.delete(key);
      return this.readList({ refreshOwners }, windowTarget);
    });
    this.scheduledLists.set(key, next);
    return next;
  }

  private async readList(request: ListOperatorRequestsRequest, windowTarget?: FederationRemoteTarget): Promise<ListOperatorRequestsResponse> {
    const { federationTarget, refreshOwners, ...filter } = request;
    const target = federationTarget ?? windowTarget;
    if (target) {
      recorder?.operatorQueue?.(target.instanceId, "refresh", "window", filter.threadId ? 1 : 0);
      return this.readOwner(target, filter);
    }
    const local = this.options.localList();
    const changed = refreshOwners && new Set(refreshOwners);
    const response: ListOperatorRequestsResponse = {
      ...local,
      ...(changed ? { refreshedOwners: [...changed] } : {}),
      seenKeys: [...local.seenKeys],
      questions: local.questions.filter((entry) => (!filter.backend || entry.backend === filter.backend)
        && (!filter.threadId || entry.threadId === filter.threadId)),
      serverRequests: local.serverRequests.filter((entry) => (!filter.backend || entry.backend === filter.backend)
        && (!filter.threadId || entry.notification.params.threadId === filter.threadId)),
    };
    const owners = new Map<string, { target: FederationRemoteTarget; threads: Map<string, OperatorRequestThread> }>();
    for (const { target, backend, threadId } of changed?.size === 0 ? [] : await this.options.mountedThreads()) {
      if (changed && !changed.has(target.instanceId)) continue;
      if ((filter.backend && filter.backend !== backend) || (filter.threadId && filter.threadId !== threadId)) continue;
      let owner = owners.get(target.instanceId);
      if (!owner) {
        owner = { target, threads: new Map() };
        owners.set(target.instanceId, owner);
      }
      owner.threads.set(JSON.stringify([backend, threadId]), { backend, threadId });
    }
    const reads: Array<{ target: FederationRemoteTarget; query: QueueRead }> = [];
    if (!owners.size) recorder?.operatorQueue?.(undefined, "refresh", "local", 0);
    for (const { target, threads } of owners.values()) {
      recorder?.operatorQueue?.(target.instanceId, "refresh", changed ? "scoped" : "mounted", threads.size);
      const size = OPERATOR_REQUEST_BATCH_SIZE;
      const rows = [...threads.values()];
      for (let i = 0; i < rows.length; i += size) {
        const batchThreads = rows.slice(i + 1, i + size);
        reads.push({ target, query: batchThreads.length ? { ...rows[i]!, batchThreads } : rows[i]! });
      }
    }
    const remote = await Promise.all(reads.map(async ({ target, query }) => {
      // A disconnected owner can fail every fallback with the same message.
      const reported = new Set<string>();
      const report = (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (reported.has(message)) return;
        reported.add(message);
        this.options.onUnavailable?.(error);
        (response.errors ??= []).push(`${this.options.peerLabel?.(target.instanceId) ?? "Unknown peer"}: ${message}`);
      };
      try {
        return await this.readOwner(target, query, report);
      } catch (error) {
        report(error);
        return undefined;
      }
    }));
    for (const listed of remote) {
      if (!listed) continue;
      for (const question of listed.questions) response.questions.push(question);
      for (const request of listed.serverRequests) response.serverRequests.push(request);
      for (const key of listed.seenKeys) response.seenKeys.push(key);
      for (const error of listed.errors ?? []) (response.errors ??= []).push(error);
      for (const peer of listed.unavailableInstances ?? []) (response.unavailableInstances ??= []).push(peer);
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

// Never infer support from a saved migration or a routed directory entry.
// Questions and approvals are independently authorized and independently split.
/** Reads every named thread, in as many requests as the owner needs to answer. */
export async function readParts<T extends object>(query: QueueRead, read: (request: QueueRead) => Promise<QueueReply<T>>,
  onFailure?: (error: unknown) => void): Promise<T[]> {
  const rest = query.batchThreads;
  try {
    const reply = await read(query);
    if (!("batch" in reply)) {
      if (!rest?.length) return [reply];
      // An older owner returned just the first thread. Reuse it and issue
      // ordinary single-thread reads for the remaining exact pairs.
      const remaining = await Promise.all(rest.map(thread => readParts(thread, read, onFailure)));
      return [reply, ...remaining.flat()];
    }
    if (reply.batch === "complete") return [reply.value];
    if (reply.batch !== "split" || !rest?.length || !query.backend || !query.threadId) {
      throw new Error("Invalid operator queue batch response.");
    }
  } catch (error) {
    // Mounted reads contribute independently. Explicit owner windows still reject.
    if (!onFailure) throw error;
    onFailure(error);
    return [];
  }
  const rows = [{ backend: query.backend, threadId: query.threadId }, ...rest];
  const middle = Math.ceil(rows.length / 2);
  const parts = await Promise.all([rows.slice(0, middle), rows.slice(middle)].map(([first, ...tail]) =>
    readParts(tail.length ? { ...first!, batchThreads: tail } : first!, read, onFailure)));
  return parts.flat();
}
