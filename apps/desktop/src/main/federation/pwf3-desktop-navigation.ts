import { encodeCbor, revision } from "@pwragent/federation/pwf3/cbor";
import { navigationQueryKey } from "@pwragent/owner-core/navigation-query-projection";
import { isAppServerBackendKind, type NavigationQueryPage, type NavigationQueryRequest,
  type NavigationQueueProjection, type NavigationQueueProjectionRequest, type NavigationRow,
  type NavigationSelectedDetailRequest, type NavigationSelectedDetailResponse } from "@pwragent/shared/contracts/navigation";
import { Pwf3CollectionId as Id, WireErrorCode as E, type CollectionRead,
  type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { threadListAnchor } from "@pwragent/shared/contracts/pwf3-domain";
import { collections, detail, fullRow } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue, type Infer } from "@pwragent/shared/contracts/pwf3-schema";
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

function row(value: Infer<typeof fullRow>): NavigationRow {
  const { backend, threadId, statusFlags } = value;
  if (!isAppServerBackendKind(backend) || value.updatedAtMs > Number.MAX_SAFE_INTEGER) return reject();
  return {
    ref: { backend, threadId }, id: threadId, source: backend, rowRevision: token(value.rowRev),
    title: value.title, titleSource: "derived", updatedAt: Number(value.updatedAtMs),
    threadStatus: statusFlags & 1 ? "active" : "idle",
    ...(statusFlags & 2 && { queueHeld: true }),
    inbox: { inInbox: value.unreadCount > 0 }, needsInput: value.pendingCount > 0,
    linkedDirectories: [], linkedDirectoriesTruncated: value.linkedRepoCount > 0,
    primaryGitRepository: value.primaryRepoKey, parentThreadId: value.parentId,
    ordinaryChildCount: 0, nativeSubAgentGroupPresent: false, prCount: value.prBadgeCount,
    queueCount: value.queueDepth, queueState: "ready",
  };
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
    if (query.kind !== "lens" || query.reactions || query.filter || query.attention || request.inventory === "viewer"
      || request.backend && request.backend !== "all" || anchor && anchor.kind !== "thread") return reject();
    const scope = encodeValue(collections[Id.THREAD_LIST].scope, {
      kind: "lens", projection: "full", selector: { lensId: query.lens, ...(query.roots && { filter: query.roots }) },
    });
    const result = await this.read({
      collection_id: Id.THREAD_LIST, scope_params: scope, page_limit: request.pageSize,
      anchor_id: anchor && threadListAnchor(anchor.ref.backend, anchor.ref.threadId),
      ...paging(request.cursor, request.completeBaselineRevision),
    });
    const generation = token(result.collection_rev);
    const page = result.kind === "Page" ? result : undefined;
    const entries = (page?.items ?? []).map((item, i) => {
      const value = decodeValue(fullRow, item);
      const mapped = row(value);
      return {
        row: mapped, orderKey: String(i).padStart(10, "0"),
        ...(query.lens === "attention" && { attentionRank: Number(value.attentionRank) }),
        placement: value.parentId
          ? { kind: "child" as const, parent: { backend: mapped.source, threadId: value.parentId } }
          : { kind: "root" as const },
      };
    });
    const active = entries.filter(entry => entry.row.threadStatus === "active").length;
    const unread = entries.filter(entry => entry.row.inbox.inInbox).length;
    const review = entries.filter(entry => entry.row.inbox.inInbox && entry.row.threadStatus !== "active").length;
    return {
      protocol: 2, queryKey: navigationQueryKey(request), generation, ownerEpoch: this.peer,
      countsRevision: generation, coverage: { state: "complete" }, collectionSize: page?.total_hint,
      counts: { total: page?.total_hint ?? entries.length, active, unread, review }, entries,
      complete: !page?.next_cursor, nextCursor: page?.next_cursor && token(page.next_cursor),
      ...(!page && { unchanged: true }),
    };
  }

  async selected(request: NavigationSelectedDetailRequest): Promise<NavigationSelectedDetailResponse> {
    if (request.collection || request.probeWorkingStates) return reject();
    const thread = { backend: request.ref.backend, threadId: request.ref.threadId };
    const description = unwrap(await this.reader.describe({ thread, viewOnly: request.lookup === "thread-link" },
      this.remaining(), this.signal));
    // Header fields are disjoint from the title and inbox state. Resolve the
    // exact row on the same authenticated route, never by a bare thread id.
    const result = await this.read({ collection_id: Id.THREAD_LIST, page_limit: 1,
      scope_params: encodeValue(collections[Id.THREAD_LIST].scope, { kind: "exact", projection: "full", selector: thread }) });
    if (result.kind !== "Page" || result.items.length !== 1 || result.next_cursor) return reject(E.ERR_PROTOCOL_VIOLATION);
    const selected = row(decodeValue(fullRow, result.items[0]));
    if (selected.id !== thread.threadId || selected.source !== thread.backend) return reject(E.ERR_PROTOCOL_VIOLATION);
    const { header } = description;
    const { executionMode } = header;
    if (executionMode !== undefined && executionMode !== "default" && executionMode !== "auto" && executionMode !== "full-access") {
      return reject(E.ERR_PROTOCOL_VIOLATION);
    }
    const state = header.providerState;
    if (state !== undefined && state !== "idle" && state !== "active" && state !== "notLoaded" && state !== "unknown") {
      return reject(E.ERR_PROTOCOL_VIOLATION);
    }
    const digest = revision(encodeCbor([result.collection_rev,
      encodeValue(detail, { ...description, snapshot: { ...description.snapshot, seq: 0n } })]));
    const current = token(digest);
    return {
      protocol: 2, ref: thread, revision: current, identity: "present", readiness: "ready", lookup: request.lookup,
      ...(request.knownRevision === current ? { unchanged: true } : {
        thread: { id: selected.id, source: selected.source, title: selected.title, titleSource: selected.titleSource,
          linkedDirectories: [], inbox: selected.inbox, updatedAt: selected.updatedAt, threadStatus: state ?? selected.threadStatus,
          parentThreadId: selected.parentThreadId, executionMode, model: header.model },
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
        return { queueEntryId, origin, displayText, createdAt: Number(createdAtMs), position, ...(paused && { paused }) };
      }),
    };
  }
}
