import { encodeCbor, revision } from "@pwragent/federation/pwf3/cbor";
import { navigationQueryKey } from "@pwragent/owner-core/navigation-query-projection";
import { isAppServerBackendKind, type NavigationQueryPage, type NavigationQueryRequest,
  type NavigationQueueProjection, type NavigationQueueProjectionRequest, type NavigationRow,
  type NavigationSelectedDetailRequest, type NavigationSelectedDetailResponse } from "@pwragent/shared/contracts/navigation";
import { Pwf3CollectionId as Id, WireErrorCode as E, type CollectionRead,
  type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { threadListAnchor } from "@pwragent/shared/contracts/pwf3-domain";
import { lensMetadata, queueMetadata } from "@pwragent/shared/contracts/pwf3-navigation-fields";
import { collections, detail, fullRow } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { orderWorkspaceDirectories, selectPrimaryWorkspaceDirectories } from "../app-server/navigation-detail-service";
import type { Pwf3NavigationBridge } from "./pwf3-navigation-bridge";
import type { FederationRpcRequestOptions } from "./federation-rpc";

type Reader = Pick<Pwf3NavigationBridge, "read" | "describe">;

function reject(code: E = E.ERR_INVALID_REQUEST): never {
  throw Object.assign(new Error("Invalid PWF3 navigation read"), { code });
}

function unwrap<T>(result: Pwf3IpcResult<T>) {
  if (!result.ok) throw Object.assign(new Error("PWF3 navigation read failed"), result.error);
  return result.value;
}

function token(value: Uint8Array) {
  return Buffer.from(value).toString("base64url");
}

function binary(value: string) {
  if (!value || value.length > 86) return reject();
  const bytes = Buffer.from(value, "base64url");
  if (token(bytes) !== value) return reject();
  return bytes;
}

function paging(cursor?: string, known?: string) {
  if (cursor !== undefined) return { cursor: binary(cursor) };
  if (known && /^[A-Za-z0-9_-]{43}$/.test(known)) return { known_rev: binary(known) };
  return {};
}

// One deadline and one authenticated route per desktop operation. A peer
// error always propagates to the window, including after a route change.
export class Pwf3DesktopNavigation {
  private readonly deadline: number;
  private readonly signal: AbortSignal;

  constructor(private readonly reader: Reader, private readonly peer: string, options?: FederationRpcRequestOptions) {
    this.deadline = options?.deadlineAt ?? Date.now() + 5000;
    this.signal = options?.signal ?? AbortSignal.timeout(Math.max(0, this.deadline - Date.now()));
  }

  private remaining() {
    const ms = this.deadline - Date.now();
    if (ms <= 0) return reject(E.ERR_DEADLINE_EXCEEDED);
    return ms;
  }

  private async read(request: CollectionRead) {
    const result = unwrap(await this.reader.read(request, this.remaining(), this.signal));
    if (result.kind !== "Page" && result.kind !== "Unchanged") return reject(E.ERR_PROTOCOL_VIOLATION);
    if (result.kind === "Unchanged" && (!request.known_rev || token(result.collection_rev) !== token(request.known_rev))) {
      return reject(E.ERR_PROTOCOL_VIOLATION);
    }
    return result;
  }

  async page(request: NavigationQueryRequest): Promise<NavigationQueryPage> {
    const { query, anchor } = request;
    if (query.kind !== "lens" || request.inventory === "viewer" || anchor && anchor.kind !== "thread") return reject();
    const { lens, filter, roots, attention, reactions } = query;
    const scope = encodeValue(collections[Id.THREAD_LIST].scope, {
      kind: "lens", projection: "full", selector: {
        lensId: lens, ...(filter && { filter }), ...(roots && { roots }), ...(attention && { attention }),
        ...(reactions && { reactions }), ...(request.backend && request.backend !== "all" && { backend: request.backend }),
      },
    });
    const result = await this.read({
      collection_id: Id.THREAD_LIST, scope_params: scope, page_limit: request.pageSize,
      anchor_id: anchor && threadListAnchor(anchor.ref.backend, anchor.ref.threadId),
      ...paging(request.cursor, request.completeBaselineRevision),
    });
    const generation = token(result.collection_rev);
    const page = result.kind === "Page" ? result : undefined;
    const meta = decodeValue(lensMetadata, result.metadata);
    const entries = (page?.items ?? []).map(item => {
      const { backend, threadId, title, navigation } = decodeValue(fullRow, item);
      if (!navigation || !isAppServerBackendKind(backend)) return reject(E.ERR_PROTOCOL_VIOLATION);
      const { fields, orderKey, siblingOrder, attentionRank, parent, directoryAncestors } = navigation;
      const row: NavigationRow = { ...fields, ref: { backend, threadId }, id: threadId, source: backend, title };
      return {
        row, orderKey, siblingOrder, attentionRank,
        placement: parent ? { kind: "child" as const, parent } : { kind: "root" as const, directoryAncestors },
      };
    });
    return {
      protocol: 2, queryKey: navigationQueryKey(request), generation, ownerEpoch: this.peer + "/" + result.resume_epoch,
      countsRevision: generation, ...meta, entries, directories: [],
      complete: !page?.next_cursor, nextCursor: page?.next_cursor && token(page.next_cursor),
      ...(!page && { unchanged: true }),
    };
  }

  async selected(request: NavigationSelectedDetailRequest): Promise<NavigationSelectedDetailResponse> {
    if (request.collection || request.probeWorkingStates) return reject();
    const thread = { backend: request.ref.backend, threadId: request.ref.threadId };
    const description = unwrap(await this.reader.describe({ thread, viewOnly: request.lookup === "thread-link" },
      this.remaining(), this.signal));
    const { selected } = description.header;
    if (!selected) return reject(E.ERR_PROTOCOL_VIOLATION);
    const digest = revision(encodeCbor([
      request.lookup ?? null, !!request.includeWorkspaceConfiguration, request.workspaceDirectoryScope ?? null,
      encodeValue(detail, { ...description, snapshot: { ...description.snapshot, seq: 0n } }),
    ]));
    const current = token(digest);
    const links = request.workspaceDirectoryScope === "primary"
      ? selectPrimaryWorkspaceDirectories(selected) : orderWorkspaceDirectories(selected);
    const summaries = new Map(description.header.inline.map(workspace => [workspace.dirId, workspace]));
    return {
      protocol: 2, ref: thread, revision: current, identity: "present", readiness: "ready", lookup: request.lookup,
      ...(request.knownRevision === current ? { unchanged: true } : {
        thread: { id: thread.threadId, source: thread.backend, ...selected },
        ...(request.includeWorkspaceConfiguration && {
          workspaceDirectories: links.map(({ id, path, label }) => {
            const workspace = summaries.get(id);
            if (workspace && workspace.path !== path) return reject(E.ERR_PROTOCOL_VIOLATION);
            return { key: id, path, label, ...(workspace && { gitStatus: {
              currentBranch: workspace.headBranch, originRepository: workspace.repoKey,
              ahead: workspace.ahead, behind: workspace.behind,
            } }) };
          }),
          ...(description.header.workspaceCount > selected.linkedDirectories.length && { workspaceDirectoriesIncomplete: true as const }),
        }),
      }),
    };
  }

  async queue(request: NavigationQueueProjectionRequest): Promise<NavigationQueueProjection> {
    const thread = { backend: request.ref.backend, threadId: request.ref.threadId };
    const result = await this.read({
      collection_id: Id.THREAD_QUEUE, page_limit: 100, ...paging(request.cursor, request.knownRevision),
      scope_params: encodeValue(collections[Id.THREAD_QUEUE].scope, { kind: "summary", thread }),
    });
    const page = result.kind === "Page" ? result : undefined;
    return {
      ...(page && decodeValue(queueMetadata, result.metadata)),
      protocol: 2, ref: thread, revision: token(result.collection_rev), readiness: "ready",
      complete: !page?.next_cursor, nextCursor: page?.next_cursor && token(page.next_cursor),
      ...(!page && { unchanged: true }),
      entries: (page?.items ?? []).map(item => {
        const value = decodeValue(collections[Id.THREAD_QUEUE].item, item);
        const { queueEntryId, origin, displayText, createdAtMs, position, paused } = value;
        if ("input" in value || createdAtMs > Number.MAX_SAFE_INTEGER
          || origin !== "manual" && origin !== "automation" && origin !== "messaging" && origin !== "scheduled") {
          return reject(E.ERR_PROTOCOL_VIOLATION);
        }
        const { explicitPause, ...options } = value.options ?? {};
        return { queueEntryId, origin, displayText, createdAt: Number(createdAtMs), position,
          ...options, ...((paused || explicitPause) && { paused }) };
      }),
    };
  }
}
