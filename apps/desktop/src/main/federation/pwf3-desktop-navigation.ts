import { admittedDescriptions, admittedDetails, admittedQueues } from "../app-server/detail-admission";
import { admittedCollectionPage } from "@pwragent/federation/pwf3-navigation/rpc";
import { recordSidebarAdmission } from "./sidebar-admission";
import { navigationQueryKey } from "@pwragent/owner-core/navigation-query-projection";
import { isAppServerBackendKind, type NavigationQueryPage, type NavigationQueryRequest,
  type NavigationQueueProjection, type NavigationQueueProjectionRequest, type NavigationRow,
  type NavigationSelectedDetailRequest, type NavigationSelectedDetailResponse } from "@pwragent/shared/contracts/navigation";
import { Pwf3CollectionId as Id, WireErrorCode as E, type CollectionRead,
  type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { threadListAnchor } from "@pwragent/shared/contracts/pwf3-domain";
import { lensMetadata, queueMetadata } from "@pwragent/shared/contracts/pwf3-navigation-fields";
import { archiveMetadata, archivedThread, collections, fullRow, pickerMetadata, pickerProject } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue, type Infer, type Schema } from "@pwragent/shared/contracts/pwf3-schema";
import type { Pwf3NavigationBridge } from "./pwf3-navigation-bridge";
import { validateArchivedThreadLookup, type FederationArchivedThreadLookupRequest, type FederationProjectPageRequest } from "./federation-collection-reads";
import type { FederationRpcRequestOptions } from "./federation-rpc";

export type Reader = Pick<Pwf3NavigationBridge, "read" | "describe">;

function reject(code: E = E.ERR_INVALID_REQUEST): never {
  throw Object.assign(new Error("Invalid PWF3 navigation read"), { code });
}

function unwrap<T>(result: Pwf3IpcResult<T>) {
  if (!result.ok) {
    const detail = result.error.message ? `${result.error.code}: ${result.error.message}` : String(result.error.code);
    throw Object.assign(new Error(`PWF3 navigation read failed (${detail})`), result.error);
  }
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

  private async boundedList<T, M>(scope: Infer<typeof collections[typeof Id.THREAD_LIST]["scope"]>, item: Schema<T>, meta: Schema<M>) {
    const scope_params = encodeValue(collections[Id.THREAD_LIST].scope, scope);
    const items: T[] = [];
    let cursor: Uint8Array | undefined;
    let revision: string | undefined;
    let metadata: M;
    do {
      this.signal.throwIfAborted();
      const result = await this.read({ collection_id: Id.THREAD_LIST, scope_params, page_limit: 100, ...(cursor && { cursor }) });
      if (result.kind !== "Page" || !result.metadata || result.items.length + items.length > 100) return reject(E.ERR_PROTOCOL_VIOLATION);
      const next = token(result.collection_rev);
      if (revision && revision !== next) return reject(E.ERR_CURSOR_EXPIRED);
      revision = next;
      metadata = decodeValue(meta, result.metadata);
      for (const row of result.items) items.push(decodeValue(item, row));
      cursor = result.next_cursor;
      if (cursor && !result.items.length) return reject(E.ERR_PROTOCOL_VIOLATION);
    } while (cursor);
    return { items, metadata };
  }

  async projects({ projectKey, afterKey }: FederationProjectPageRequest) {
    const { items, metadata } = await this.boundedList({
      kind: "project", projection: "full", selector: { projectKey: "picker" },
      projectPicker: { ...(projectKey !== undefined && { projectKey }), ...(afterKey !== undefined && { afterKey }) },
    }, pickerProject, pickerMetadata);
    let previous = afterKey;
    for (const { key } of items) {
      if ((previous !== undefined && key <= previous) || (projectKey !== undefined && projectKey !== key)) return reject(E.ERR_PROTOCOL_VIOLATION);
      previous = key;
    }
    if (metadata.nextAfterKey && metadata.nextAfterKey !== items.at(-1)?.key) return reject(E.ERR_PROTOCOL_VIOLATION);
    return { ...metadata, directories: items.map(item => ({ ...item, threadKeys: [] as string[] })) };
  }

  async archived(request: FederationArchivedThreadLookupRequest) {
    const ids = validateArchivedThreadLookup(request);
    if (!ids.size) return { threads: [] };
    const { backend, includeParent } = request;
    const { items, metadata } = await this.boundedList({
      kind: "archive", projection: "full", selector: Array.from(ids, threadId => ({ backend, threadId })),
      archiveLookup: includeParent ? { includeParent } : {},
    }, archivedThread, archiveMetadata);
    const parents = new Set<string>();
    for (const item of items) {
      if (item.source !== backend || !ids.delete(item.id)) return reject(E.ERR_PROTOCOL_VIOLATION);
      parents.add(item.id);
    }
    for (const link of metadata.parentLinks ?? []) {
      if (!includeParent || link.backend !== backend || !parents.delete(link.threadId)) return reject(E.ERR_PROTOCOL_VIOLATION);
    }
    if (includeParent && (!metadata.parentLinks || parents.size)) return reject(E.ERR_PROTOCOL_VIOLATION);
    return { threads: items, ...metadata };
  }

  async page(request: NavigationQueryRequest): Promise<NavigationQueryPage> {
    const { query, anchor } = request;
    if (query.kind !== "lens" || request.inventory === "viewer" || anchor && anchor.kind !== "thread") return reject();
    const { lens, filter, roots, attention, reactions } = query;
    const scope = encodeValue(collections[Id.THREAD_LIST].scope, {
      kind: "lens", projection: "full", selector: {
        ...(request.attentionView && {
          attentionLease: request.attentionView.id, promoteOnTurnEnd: request.attentionView.promoteOnTurnEnd,
        }),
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
    if (page && page.items.length > (request.pageSize ?? 50)) return reject(E.ERR_PROTOCOL_VIOLATION);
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
    const resultPage: NavigationQueryPage = {
      protocol: 2, queryKey: navigationQueryKey(request), generation, ownerEpoch: this.peer + "/" + result.resume_epoch,
      countsRevision: generation, ...meta, entries, directories: [],
      complete: !page?.next_cursor, nextCursor: page?.next_cursor && token(page.next_cursor),
      ...(!page && { unchanged: true }),
    };
    recordSidebarAdmission(resultPage, page && admittedCollectionPage(page)?.byteLength);
    return resultPage;
  }

  async selected(request: NavigationSelectedDetailRequest): Promise<NavigationSelectedDetailResponse> {
    if (request.protocol !== 2) return reject();
    const { ref: { backend, threadId }, lookup, collection, knownRevision,
      includeWorkspaceConfiguration, workspaceDirectoryScope, probeWorkingStates } = request;
    const thread = { backend, threadId };
    const description = unwrap(await this.reader.describe({
      thread, viewOnly: lookup === "thread-link",
      selection: {
        ...(collection && { collection: { name: collection.name, ...(collection.cursor && { cursor: collection.cursor }) } }),
        ...(knownRevision && { knownRevision }), ...(includeWorkspaceConfiguration && { includeWorkspaceConfiguration }),
        ...(workspaceDirectoryScope && { workspaceDirectoryScope }), ...(probeWorkingStates && { probeWorkingStates }),
      },
    }, this.remaining(), this.signal));
    const selected = description.header.selection;
    if (!selected) return reject(E.ERR_PROTOCOL_VIOLATION);
    const { configuration, ...facts } = selected;
    const result: NavigationSelectedDetailResponse = {
      protocol: 2, ref: thread, lookup, ...facts,
      ...(configuration && { thread: { ...configuration, id: threadId, source: backend } }),
    };
    const bytes = admittedDescriptions.get(description);
    if (bytes) admittedDetails.set(result, { codecBytes: bytes.length });
    return result;
  }

  async queueEntry(request: import("@pwragent/shared/contracts/agent").ReadQueuedTurnRequest):
    Promise<import("@pwragent/shared/contracts/agent").ReadQueuedTurnResponse> {
    const { queueEntryId, backend, threadId } = request;
    const schema = collections[Id.THREAD_QUEUE];
    const result = await this.read({
      collection_id: Id.THREAD_QUEUE, page_limit: 1,
      scope_params: encodeValue(schema.scope, { kind: "entry", thread: { backend, threadId }, queueEntryId,
        inspect: { forEdit: request.forEdit === true } }),
    });
    if (result.kind !== "Page" || result.items.length !== 1 || result.next_cursor) return reject(E.ERR_PROTOCOL_VIOLATION);
    const value = decodeValue(schema.item, result.items[0]);
    if (value.queueEntryId !== queueEntryId || !("inspection" in value) || !value.inspection) return reject(E.ERR_PROTOCOL_VIOLATION);
    const { parts, ...detail } = value.inspection;
    const input = parts.map(item => {
      if (item.type !== "file") return item;
      const { content, ...fields } = item;
      return { ...fields, data: Buffer.from(content).toString("base64") };
    });
    return { queueEntryId, input, ...detail };
  }

  async queue(request: NavigationQueueProjectionRequest): Promise<NavigationQueueProjection> {
    if (request.protocol !== 2) return reject();
    this.signal.throwIfAborted();
    const thread = { backend: request.ref.backend, threadId: request.ref.threadId };
    const result = await this.read({
      collection_id: Id.THREAD_QUEUE, page_limit: 100, ...paging(request.cursor, request.knownRevision),
      scope_params: encodeValue(collections[Id.THREAD_QUEUE].scope, { kind: "summary", thread }),
    });
    const page = result.kind === "Page" ? result : undefined;
    this.signal.throwIfAborted();
    this.remaining();
    const projection: NavigationQueueProjection = {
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
    const bytes = admittedCollectionPage(result);
    if (bytes) admittedQueues.set(projection, bytes.byteLength);
    return projection;
  }
}
