import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { readDirectoryGitProof } from "@pwragent/shared/navigation-metadata-dependencies";
import type {
  FederationNavigationPageRequest, FederationNavigationPageResult, FederationNavigationRangePage, NavigationDirectoryGitProof,
  NavigationQueryPage, NavigationSnapshot, NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  buildThreadIdentityKey,
  parseThreadIdentityKey,
  NAVIGATION_QUERY_MAX_PAGE_ROWS,
  NAVIGATION_QUERY_MAX_RESULT_BYTES,
  NAVIGATION_RANGE_REVALIDATION_MAX_PAGES,
} from "@pwragent/shared/contracts/navigation";
import { federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import type { FederationBackendOperations } from "./federation-backend-bridge";
import { expandOwnerPage, expandRangePage, inheritRangePage } from "./federation-navigation-page-deltas";
import { FEDERATION_COLLECTION_PAGE_ROWS } from "./federation-collection-reads";
import { hasFederationErrorCode, type FederationRpcRequestOptions } from "./federation-rpc";

type PinPageBase = { token: string; page: NavigationQueryPage; pageIndex: number };
type PinPageBases = Map<number, PinPageBase>;

/** One retained complete baseline of a bounded root query. */
export type PinnedNavigationBatch = {
  queryKey: string;
  revision: string;
  ownerEpoch: string;
  directoryGitProof?: NavigationDirectoryGitProof;
  /** Raw owner pages by starting offset, sharing rows with threads before viewer stamping. */
  patchBases?: PinPageBases;
  threads: NavigationThreadSummary[];
  /** The caller's count of this owner's notices when the batch was last known current. */
  noticesSeen?: number;
  /** The caller proved that no later notice can change this batch. Read it only if the owner restarted. */
  current?: boolean;
};

/** Baselines by root batch; replaced atomically after a successful read. */
export type PinnedNavigationReadState = Map<string, PinnedNavigationBatch>;

export class PinnedNavigationCoveragePending extends Error {
  constructor() { super("Pinned navigation owner coverage is checking."); }
}

export async function readFederationPinnedSnapshot(
  backend: Pick<FederationBackendOperations, "getNavigationQueryPage">,
  threadKeys: string[],
  rpcOptions: FederationRpcRequestOptions = { deadlineAt: Date.now() + 10_000 },
  state?: PinnedNavigationReadState,
  pageDeltas = false,
  rangeRevalidation = false,
): Promise<NavigationSnapshot> {
  if (backend.getNavigationQueryPage) {
    try {
      const roots = [...new Set(threadKeys)].sort().map((key) => {
        const identity = parseThreadIdentityKey(key);
        if (!identity?.threadId) throw new Error("Pinned navigation requires valid thread identities.");
        return identity;
      });
      if (!roots.length) throw new Error("Pinned navigation requires at least one root.");
      const result: NavigationSnapshot = {
        backend: "all", fetchedAt: Date.now(), unchanged: false,
        threads: [], inboxThreadKeys: [], directories: [],
        launchpadDefaults: { backend: "codex", executionMode: "auto" },
      };
      const nextState: PinnedNavigationReadState = new Map();
      let proofBytes = 0;
      let patchBytes = 0;
      let bytes = 0;
      let pages = 0;
      const getPage = backend.getNavigationQueryPage.bind(backend);
      const read = async (request: FederationNavigationPageRequest): Promise<FederationNavigationPageResult> => {
        rpcOptions.signal?.throwIfAborted();
        if (++pages > 256 || (rpcOptions.deadlineAt !== undefined && Date.now() >= rpcOptions.deadlineAt)) {
          throw new Error("Pinned navigation pagination exceeded its page/deadline budget.");
        }
        const wire = await getPage(request, rpcOptions);
        rpcOptions.signal?.throwIfAborted();
        const pageBytes = Buffer.byteLength(JSON.stringify(wire), "utf8");
        bytes += pageBytes;
        if (pageBytes > NAVIGATION_QUERY_MAX_RESULT_BYTES || bytes > 16 * 1024 * 1024) {
          throw new Error("Pinned navigation returned an oversized collection.");
        }
        return wire;
      };
      // The pin cache must use the same owner projection as visible rows.
      // The retired descendant-snapshot RPC leaves persisted unread flags
      // stuck forever on peers that correctly reject that old protocol.
      const batches: Array<{ batch: typeof roots; batchKey: string; baseline?: PinnedNavigationBatch }> = [];
      for (let offset = 0; offset < roots.length; offset += NAVIGATION_QUERY_MAX_PAGE_ROWS) {
        const batch = roots.slice(offset, offset + NAVIGATION_QUERY_MAX_PAGE_ROWS);
        const batchKey = JSON.stringify(batch);
        batches.push({ batch, batchKey, baseline: state?.get(batchKey) });
      }
      const retain = (batchKey: string, retained: PinnedNavigationBatch) => {
        // Charge a full admitted page plus its token, avoiding another serialization
        // of the retained group on every compact acknowledgement.
        patchBytes += (retained.patchBases?.size ?? 0) * (NAVIGATION_QUERY_MAX_RESULT_BYTES + 1024);
        if (retained.directoryGitProof) {
          proofBytes += Buffer.byteLength(JSON.stringify({ directoryGitProof: retained.directoryGitProof })) - 1;
        }
        nextState.set(batchKey, retained);
      };
      const batchRows = new Map<string, NavigationThreadSummary[]>();
      let observedEpoch: string | undefined;
      // Read the stale batches first. A current batch is reused only beside a
      // reply from the same owner process, so every refresh reads the owner.
      for (const { batch, batchKey, baseline } of [
        ...batches.filter((entry) => !entry.baseline?.current), ...batches.filter((entry) => entry.baseline?.current),
      ]) {
        if (baseline?.current && baseline.ownerEpoch === observedEpoch) {
          retain(batchKey, baseline);
          batchRows.set(batchKey, baseline.threads);
          continue;
        }
        let patchBases: PinPageBases = new Map();
        const batchThreads: NavigationThreadSummary[] = [];
        let batchProof: NavigationDirectoryGitProof | undefined;
        let ownerEpoch: string | undefined;
        let batchRevision: string | undefined;
        let batchQueryKey: string | undefined;
        let cursor: string | undefined;
        let revision: string | undefined;
        const cursors = new Set<string>();
        // Continuations the head reply already carried, in owner order, and the head they inherit from.
        let batched: FederationNavigationRangePage[] = [];
        let head: NavigationQueryPage | undefined;
        const offer = pageDeltas && state !== undefined;
        // A full page can fit without room for a token. Keep its position
        // empty both in range offers and when following individual cursors.
        const previous: (PinPageBase | undefined)[] = [];
        if (offer && baseline?.patchBases) {
          for (const held of baseline.patchBases.values()) previous[held.pageIndex] = held;
        }
        const ranged = rangeRevalidation ? previous.slice(1, NAVIGATION_RANGE_REVALIDATION_MAX_PAGES + 1) : [];
        let bases = [previous[0]];
        do {
          // Follow only this generation's cursor. If the byte limit moved a
          // page boundary, the corresponding old continuation can still
          // supply rows. The new page must start at the current offset.
          const offset = batchThreads.length;
          const pageIndex = cursors.size;
          const prior = previous[pageIndex];
          const start = prior?.page.rangeStart;
          const overlaps = prior && start !== undefined && start < offset + NAVIGATION_QUERY_MAX_PAGE_ROWS
            && start + prior.page.entries.length > offset;
          const base = baseline?.patchBases?.get(offset)
            ?? (overlaps ? { ...prior, pinStart: offset } : undefined);
          const request: FederationNavigationPageRequest = {
            protocol: 2, consumer: "main-sidebar", inventory: "owner", readReason: "pins",
            query: { kind: "group-members", roots: batch },
            pageSize: NAVIGATION_QUERY_MAX_PAGE_ROWS,
            ...(cursor ? { cursor } : baseline ? { completeBaselineRevision: baseline.revision } : {}),
            ...(offer && { ownerPageBase: base?.token ?? "" }),
            ...(!cursor && ranged.length && { reuseRangeRows: true,
              ownerRange: Array.from(ranged, held => ({ pageSize: NAVIGATION_QUERY_MAX_PAGE_ROWS, base: held?.token ?? "" })) }),
          };
          const index = cursor ? bases.length - batched.length : 0;
          const carried = cursor ? batched.shift() : undefined;
          // A batched page must continue exactly where the group stands. Restore
          // the fields it shares with its head. Otherwise read the owner instead.
          const inherited = carried && head && (carried.rangeStart ?? 0) === batchThreads.length
            ? inheritRangePage(carried, head) : undefined;
          if (carried && !inherited) batched = [];
          if (inherited) rpcOptions.signal?.throwIfAborted();
          let wire: FederationNavigationPageResult = inherited ?? await read(request);
          if (!cursor && Array.isArray(wire.ownerRangePages)) {
            batched = wire.ownerRangePages.slice(0, ranged.length);
            bases = [base, ...ranged.slice(0, batched.length)];
          }
          let page: NavigationQueryPage | undefined = wire;
          if (wire.ownerPagePatch) {
            if (!offer) throw new Error("Pinned navigation returned an unexpected page patch.");
            page = inherited || (!cursor && batched.length)
              ? expandRangePage(wire, index, bases) : expandOwnerPage(wire, base);
            if (!page) {
              // Repair once, without either proof. Charge both replies to the
              // same collection and never install a second dependent delta.
              // A repaired head starts a new generation. Its batch is unusable.
              const { completeBaselineRevision: _revision, ownerRange: _range, reuseRangeRows: _rows, ...fresh } = request;
              batched = [];
              wire = await read({ ...fresh, ownerPageBase: "" });
              page = expandOwnerPage(wire);
              if (!page) throw new Error("Pinned navigation returned an invalid page patch.");
            }
          } else if (wire.ownerRangePages) {
            const { ownerRangePages: _pages, ...owned } = wire;
            page = owned;
          }
          if (!cursor) head = page;
          if (page.coverage.state === "checking") throw new PinnedNavigationCoveragePending();
          if (page.coverage.state !== "complete") {
            throw new Error(`Pinned navigation owner coverage is ${page.coverage.state} (pending providers: ${page.coverage.pendingProviders ?? "unknown"}, failed providers: ${page.coverage.failedProviders ?? "unknown"}).`);
          }
          const pageRevision = JSON.stringify([page.ownerEpoch, page.generation, page.queryKey, page.countsRevision]);
          ownerEpoch = page.ownerEpoch;
          // A relay can reconnect between two root batches. Never publish
          // rows or install proofs collected from different owner processes.
          if (observedEpoch !== undefined && observedEpoch !== ownerEpoch) {
            throw new Error("Pinned navigation owner changed between root batches.");
          }
          if (page.unchanged) {
            if (!baseline || cursor || page.protocol !== 2 || !page.complete || page.nextCursor !== undefined
              || page.rangeUnchanged || page.entries.length || page.directories?.length || page.modelGroups?.length
              || page.queryKey !== baseline.queryKey || page.countsRevision !== baseline.revision) {
              throw new Error("Pinned navigation returned an invalid unchanged baseline.");
            }
            batchThreads.push(...baseline.threads);
            if (ownerEpoch === baseline.ownerEpoch) {
              batchProof = baseline.directoryGitProof;
              if (offer && baseline.patchBases) patchBases = baseline.patchBases;
            }
            batchRevision = baseline.revision;
            batchQueryKey = baseline.queryKey;
            break;
          }
          if (page.protocol !== 2 || page.rangeUnchanged
            || (page.rangeStart ?? 0) !== offset || page.entries.length > NAVIGATION_QUERY_MAX_PAGE_ROWS
            || (revision !== undefined && revision !== pageRevision)
            || (!page.complete && (!page.nextCursor || cursors.has(page.nextCursor)))
            || (page.complete && page.nextCursor !== undefined)) {
            throw new Error("Pinned navigation returned an oversized, incomplete or inconsistent collection.");
          }
          revision = pageRevision;
          if (wire.ownerPagePatch) patchBases.set(offset, { token: wire.ownerPagePatch.token, page, pageIndex });
          if (state && !batchProof) batchProof = readDirectoryGitProof(page.directoryGitProof);
          batchThreads.push(...page.entries.map(({ row }) => row));
          batchRevision = page.countsRevision;
          batchQueryKey = page.queryKey;
          cursor = page.complete ? undefined : page.nextCursor;
          if (cursor) cursors.add(cursor);
        } while (cursor !== undefined);
        observedEpoch = ownerEpoch;
        batchRows.set(batchKey, batchThreads);
        if (batchRevision && batchQueryKey && ownerEpoch) {
          retain(batchKey, {
            queryKey: batchQueryKey, revision: batchRevision, ownerEpoch, threads: batchThreads,
            directoryGitProof: batchProof, patchBases,
          });
        }
      }
      for (const { batchKey } of batches) result.threads.push(...batchRows.get(batchKey)!);
      result.threads = [...new Map(result.threads.map((thread) => [
        thread.federation?.ref ? federatedThreadIdentityKey(thread.federation.ref)
          : buildThreadIdentityKey(thread.source, thread.id), thread,
      ])).values()];
      result.inboxThreadKeys = result.threads.filter((thread) => thread.inbox.inInbox).map((thread) =>
        thread.federation?.ref ? federatedThreadIdentityKey(thread.federation.ref)
          : buildThreadIdentityKey(thread.source, thread.id));
      // Wire bytes can be tiny for unchanged replies; bound retained data too.
      const rowBytes = Buffer.byteLength(JSON.stringify(result.threads), "utf8");
      if (rowBytes > 16 * 1024 * 1024) {
        throw new Error("Pinned navigation exceeded its retained row budget.");
      }
      if (state) {
        state.clear();
        const admitProofs = nextState.size === Math.ceil(roots.length / NAVIGATION_QUERY_MAX_PAGE_ROWS)
          && rowBytes + proofBytes <= 16 * 1024 * 1024;
        for (const [key, baseline] of nextState) {
          if (!admitProofs) delete baseline.directoryGitProof;
          if (rowBytes + proofBytes + patchBytes > 16 * 1024 * 1024) delete baseline.patchBases;
          state.set(key, baseline);
        }
      }
      return result;
    } catch (error) {
      if (!hasFederationErrorCode(error, "method_not_found")) throw error;
    }
  }
  throw new Error("Bounded pinned-thread navigation is unavailable. Upgrade the peer PwrAgent instance to navigation query protocol 2.");
}

export async function readFederationProjectSnapshot(
  backend: FederationBackendOperations,
  projectKey?: string,
): Promise<NavigationSnapshot> {
  const rpcOptions = { deadlineAt: Date.now() + 10_000 };
  if (backend.getProjectPage) {
    try {
      let page = await backend.getProjectPage({ projectKey }, rpcOptions);
      const snapshot: NavigationSnapshot = {
        backend: page.backend,
        fetchedAt: page.fetchedAt,
        launchpadDefaults: page.launchpadDefaults,
        directories: [...page.directories],
        threads: [],
        inboxThreadKeys: [],
        unchanged: false,
      };
      const seen = new Set<string>();
      while (page.nextAfterKey !== undefined) {
        if (seen.has(page.nextAfterKey) || Date.now() >= rpcOptions.deadlineAt) {
          throw new Error("Federation project pagination did not complete within its deadline.");
        }
        seen.add(page.nextAfterKey);
        page = await backend.getProjectPage({ projectKey, afterKey: page.nextAfterKey }, rpcOptions);
        snapshot.directories.push(...page.directories);
      }
      return snapshot;
    } catch (error) {
      if (!hasFederationErrorCode(error, "method_not_found")) throw error;
    }
  }
  throw new Error("Bounded project navigation is unavailable. Upgrade the peer PwrAgent instance to navigation query protocol 2.");
}

export async function lookupFederationArchivedThreads(
  backend: Pick<FederationBackendOperations, "lookupArchivedThreads">,
  scope: AppServerBackendKind,
  threadIds: readonly string[],
  rpcOptions: FederationRpcRequestOptions = { deadlineAt: Date.now() + 10_000 },
) {
  const ids = [...new Set(threadIds)];
  if (ids.length === 0) return [];
  if (backend.lookupArchivedThreads) {
    try {
      const threads = [];
      for (let offset = 0; offset < ids.length; offset += FEDERATION_COLLECTION_PAGE_ROWS) {
        const response = await backend.lookupArchivedThreads({
          backend: scope,
          threadIds: ids.slice(offset, offset + FEDERATION_COLLECTION_PAGE_ROWS),
        }, rpcOptions);
        threads.push(...response.threads);
      }
      return threads;
    } catch (error) {
      if (!hasFederationErrorCode(error, "method_not_found")) throw error;
    }
  }
  throw new Error("Exact archived-thread lookup is unavailable. Upgrade the peer PwrAgent instance before resolving archived threads.");
}
