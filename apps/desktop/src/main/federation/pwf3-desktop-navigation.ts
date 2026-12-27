import { admittedDescriptions, admittedDetails, admittedQueues } from "../app-server/detail-admission";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { responseMap } from "@pwragent/federation/pwf3-navigation/wire";
import { admittedCollectionPage, collectionDeltaGrant } from "@pwragent/federation/pwf3-navigation/rpc";
import { recordSidebarAdmission } from "./sidebar-admission";
import { navigationQueryKey } from "@pwragent/owner-core/navigation-query-projection";
import { isAppServerBackendKind, NAVIGATION_RANGE_REVALIDATION_MAX_PAGES, type FederationNavigationPageRequest, type FederationNavigationPageResult,
  type FederationNavigationPagePatch,
  type NavigationQueueProjection, type NavigationQueueProjectionRequest, type NavigationRow,
  type NavigationSelectedDetailRequest, type NavigationSelectedDetailResponse } from "@pwragent/shared/contracts/navigation";
import { Pwf3CollectionId as Id, WireErrorCode as E, type CollectionRead, type CollectionResponse,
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

// Keep the native token and range digest together in the existing viewer
// cache. A JSON token or missing proof can only request a full native page.
function lensBase(value?: string) {
  if (!value || !/^pwf3:[A-Za-z0-9_-]{64}$/.test(value)) return;
  const bytes = binary(value.slice(5));
  return { baseline_token: bytes.subarray(0, 16), range_rev: bytes.subarray(16) };
}

function lensPaging(request: FederationNavigationPageRequest) {
  const known_baseline = lensBase(request.ownerPageBase);
  if (!known_baseline) return paging(request.cursor, request.completeBaselineRevision);
  const known_range = [];
  if (!request.cursor && !request.anchor) {
    for (const offer of request.ownerRange ?? []) {
      if (known_range.length === NAVIGATION_RANGE_REVALIDATION_MAX_PAGES) break;
      const prior = lensBase(offer.base);
      if (!prior) break;
      known_range.push({ page_limit: offer.pageSize, ...prior });
    }
  }
  return { ...paging(request.cursor), known_baseline, ...(known_range.length && { known_range }) };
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

  private async read(request: CollectionRead, lens = false) {
    const result = unwrap(await this.reader.read(request, this.remaining(), this.signal));
    if (!lens && (result.range_pages || result.kind === "Delta" || result.kind === "RangeUnchanged")) {
      return reject(E.ERR_PROTOCOL_VIOLATION);
    }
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

  async page(request: FederationNavigationPageRequest): Promise<FederationNavigationPageResult> {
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
      ...lensPaging(request),
    }, true);
    const deltas = request.ownerPageBase !== undefined ? collectionDeltaGrant(result) : undefined;
    // RangeUnchanged omits total_hint. A Page or Delta in this same
    // snapshot supplies the current hint for every reconstructed header.
    let total = "total_hint" in result ? result.total_hint : undefined;
    for (const page of result.range_pages ?? []) {
      if ("total_hint" in page) total ??= page.total_hint;
    }
    const head = this.lensPage(request, result, total, deltas);
    if (result.range_pages) {
      const offers = request.ownerRange;
      if (!deltas || !offers || result.range_pages.length > offers.length) return reject(E.ERR_PROTOCOL_VIOLATION);
      head.ownerRangePages = result.range_pages.map((page, i) => this.lensPage({
        ...request, pageSize: offers[i].pageSize, ownerPageBase: offers[i].base,
      }, { ...page, metadata: result.metadata }, total, deltas));
    }
    return head;
  }

  private lensPage(request: FederationNavigationPageRequest, result: CollectionResponse,
    total: number | undefined, deltas?: () => boolean): FederationNavigationPageResult {
    const generation = token(result.collection_rev);
    const page = result.kind === "Unchanged" ? undefined : result;
    const meta = decodeValue(lensMetadata, result.metadata);
    const items = page?.kind === "Page" ? page.items
      : page?.kind === "Delta" ? page.ops.flatMap(op => op.kind === "Insert" ? [op.item] : []) : [];
    const limit = request.pageSize ?? 50;
    if ((page?.kind === "Delta" ? page.ops.length : items.length) > limit) return reject(E.ERR_PROTOCOL_VIOLATION);
    let patch: FederationNavigationPagePatch | undefined;
    const prior = lensBase(request.ownerPageBase);
    if (page && page.kind !== "Page" && (!deltas || !prior)) return reject(E.ERR_PROTOCOL_VIOLATION);
    if (page && deltas) {
      if (page.kind === "RangeUnchanged") {
        if (!prior?.range_rev.equals(page.range_rev)) return reject(E.ERR_PROTOCOL_VIOLATION);
        patch = { token: request.ownerPageBase!, base: request.ownerPageBase };
      } else {
        patch = { token: "pwf3:" + token(Buffer.concat([page.baseline_token, page.range_rev])) };
        if (page.kind === "Delta") {
          patch.base = request.ownerPageBase;
          patch.length = page.ops.length;
          patch.slots = Object.fromEntries(page.ops.map((op, i) => [i, op.kind === "Insert" ? -1 : op.prior_idx]));
        }
      }
    }
    const entries = items.map(item => {
      const { backend, threadId, title, navigation } = decodeValue(fullRow, item);
      if (!navigation || !isAppServerBackendKind(backend)) return reject(E.ERR_PROTOCOL_VIOLATION);
      const { fields, orderKey, siblingOrder, attentionRank, parent, directoryAncestors } = navigation;
      const row: NavigationRow = { ...fields, ref: { backend, threadId }, id: threadId, source: backend, title };
      return {
        row, orderKey, siblingOrder, attentionRank,
        placement: parent ? { kind: "child" as const, parent } : { kind: "root" as const, directoryAncestors },
      };
    });
    const resultPage: FederationNavigationPageResult = {
      protocol: 2, queryKey: navigationQueryKey(request), generation, ownerEpoch: this.peer + "/" + result.resume_epoch,
      countsRevision: generation, ...meta, entries, directories: [],
      complete: !page?.next_cursor, nextCursor: page?.next_cursor && token(page.next_cursor),
      ...(!page && { unchanged: true }), ...(patch && { ownerPagePatch: patch }),
    };
    if (page && patch) {
      // Reconstruct the full Page charge from local row sizes, never the
      // compact patch length or a size supplied by the other endpoint.
      const header = encodeCbor(responseMap({
        kind: "Page", collection_rev: page.collection_rev, resume_epoch: page.resume_epoch, resume_seq: page.resume_seq,
        metadata: page.metadata, range_rev: page.range_rev, next_cursor: page.next_cursor, items: [],
        baseline_token: page.kind === "RangeUnchanged" ? prior!.baseline_token : page.baseline_token,
        // An edit outside the retained range can leave every window
        // unchanged. Reserve the largest u32 when no page supplies a hint.
        total_hint: page.kind === "RangeUnchanged" ? total ?? 0xffffffff : page.total_hint,
      }));
      recordSidebarAdmission(resultPage, undefined, {
        limit, header: header.length, rows: items.map(item => encodeCbor(item).length), current: deltas,
      });
    } else {
      recordSidebarAdmission(resultPage, page && admittedCollectionPage(page)?.byteLength);
    }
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
