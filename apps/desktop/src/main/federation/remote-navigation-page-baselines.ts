import { recordSidebarAdmission, sidebarAdmission } from "./sidebar-admission";
import { deserialize, serialize } from "node:v8";
import { NavigationBaselineLruCache, baselineByteLimit } from "@pwragent/owner-core/navigation-baseline-lru-cache";
import type { NavigationQueryPage, NavigationQueryRequest, FederationNavigationPageRequest, FederationNavigationPageResult } from "@pwragent/shared/contracts/navigation";
import { expandOwnerPage, hasNavigationPageRows, NavigationBaselineCache, ownerPageKey } from "./federation-navigation-page-deltas";

type Baseline = { page: NavigationQueryPage; token?: string; codecBytes?: number };
type Load = (request: FederationNavigationPageRequest) => Promise<FederationNavigationPageResult>;

function acknowledgesCompletePage(wire: FederationNavigationPageResult, previous: NavigationQueryPage): boolean {
  return wire.unchanged === true && !wire.ownerPagePatch && !wire.remoteOwner && !wire.windowPagePatch && !wire.windowProjectProof
    && !wire.rangeUnchanged && wire.complete && !wire.nextCursor
    && hasNavigationPageRows(wire) && !wire.entries.length && !wire.directories?.length && !wire.modelGroups?.length
    && wire.protocol === 2 && wire.queryKey === previous.queryKey && wire.countsRevision === previous.countsRevision
    && wire.coverage?.state === "complete";
}

/** Owner-only baselines. Viewer overlays are reapplied after every owner read.
 * Never treat a renderer revision as proof of the cached owner's contents.
 */
export class RemoteNavigationPageBaselines {
  private readonly entries: NavigationBaselineLruCache;
  // An opaque cursor is only a lookup hint. Retain bounded digests, never
  // cursors or extra row sets. The owner validates the original request.
  private readonly continuationOffsets = new NavigationBaselineCache<number>(8 * 1024, 128);
  private readonly recency = new Map<string, string>();
  /** Shared only while reads for this key overlap. Evicting a page cannot erase their acceptance order. */
  private readonly pending = new Map<string, { active: number; issued: number; accepted: number }>();

  constructor(maxBytes = baselineByteLimit, private readonly maxEntries = 64) {
    this.entries = new NavigationBaselineLruCache(maxBytes, 2 * 1024 * 1024);
  }

  async read(request: NavigationQueryRequest, load: Load, negotiated = false): Promise<NavigationQueryPage> {
    const { ownerPageBase: _peer, reuseOwnerMetadata: _reuse, windowPageBase: _window, windowProjectProofView: _projectProof, retainedRange, completeBaselineRevision: _revision,
      ...ownerRequest } = request as FederationNavigationPageRequest;
    const target = request.federationTarget;
    const peer = target?.scope === "remote" ? target.instanceId : "";
    // The next request can ask for a different page size. Omit it from the
    // cursor lookup only, keeping size and anchor in the actual baseline key.
    const cursorKey = (cursor: string) =>
      ownerPageKey(peer, { ...ownerRequest, cursor, pageSize: undefined, anchor: undefined });
    const offset = negotiated && request.cursor ? this.continuationOffsets.get(cursorKey(request.cursor)) : undefined;
    const key = ownerPageKey(peer, ownerRequest, offset);
    const bytes = this.entries.get(peer, key);
    const prior: Baseline | undefined = bytes && deserialize(bytes);
    this.recency.delete(key);
    if (prior) this.recency.set(key, peer);
    const eligible = !request.cursor && !request.anchor && !retainedRange;
    const revisionBase = eligible && !prior?.token ? prior?.page : undefined;
    const pending = this.pending.get(key) ?? { active: 0, issued: 0, accepted: 0 };
    this.pending.set(key, pending);
    pending.active++;
    const acceptedAtStart = pending.accepted;
    const sequence = ++pending.issued;
    try {
      let wire = await load({ ...ownerRequest, completeBaselineRevision: revisionBase?.countsRevision,
        ...(negotiated && prior?.token && prior.page.metadataDependencies ? { reuseOwnerMetadata: true } : {}),
        ...(negotiated ? { ownerPageBase: prior?.token ?? "" } : {}) });
      const admission = sidebarAdmission(wire);
      let page: NavigationQueryPage | undefined;
      if (wire?.unchanged || wire?.rangeUnchanged) {
        if (revisionBase && acknowledgesCompletePage(wire, revisionBase)
          && (!negotiated || admission || wire.ownerEpoch === revisionBase.ownerEpoch)) {
          page = { ...revisionBase, ownerEpoch: wire.ownerEpoch, generation: wire.generation, coverage: wire.coverage, unchanged: false };
        } else if (!negotiated) {
          throw new Error("Remote navigation returned an invalid owner baseline.");
        }
      } else if (negotiated || !wire?.ownerPagePatch) {
        page = expandOwnerPage(wire, negotiated ? prior : undefined);
      }
      if (!page) {
        if (admission) throw new Error("Invalid native sidebar baseline");
        wire = await load(negotiated ? { ...ownerRequest, ownerPageBase: "" } : ownerRequest);
        page = negotiated || !wire?.ownerPagePatch ? expandOwnerPage(wire) : undefined;
        if (!page) throw new Error("Remote navigation did not return a fresh owner page.");
      }
      if (negotiated && page.nextCursor && !page.complete) {
        const count = Math.max(page.entries.length, page.directories?.length ?? 0, page.modelGroups?.length ?? 0);
        const start = (page.rangeStart ?? 0) + count;
        const digest = cursorKey(page.nextCursor);
        if (count && Number.isSafeInteger(start) && start > 0) {
          this.continuationOffsets.set(digest, start, digest.length + 8);
        }
      }
      const codecBytes = admission && (wire.unchanged ? prior?.codecBytes : admission.bytes);
      if (codecBytes !== undefined) recordSidebarAdmission(page, codecBytes);
      if (sequence > pending.accepted) {
        const superseded = pending.accepted !== acceptedAtStart;
        pending.accepted = sequence;
        const token = wire.ownerPagePatch?.token;
        if (token || (eligible && page.complete && (page.rangeStart ?? 0) === 0 && !page.nextCursor && page.coverage.state === "complete")) {
          // A compact revision acknowledgment can keep the already charged rows.
          if (!wire.unchanged || superseded || !this.entries.get(peer, key, 0)) {
            const baseline = { page, token, codecBytes };
            this.recency.delete(key);
            this.entries.delete(peer, key);
            if (this.maxEntries > 0 && this.entries.set(peer, key, serialize(baseline))) {
              this.recency.set(key, peer);
              if (this.recency.size > this.maxEntries) {
                const [oldest, scope] = this.recency.entries().next().value!;
                this.entries.delete(scope, oldest);
                this.recency.delete(oldest);
              }
            }
          }
        } else if (negotiated) {
          this.entries.delete(peer, key);
          this.recency.delete(key);
        }
      }
      return page;
    } finally {
      if (--pending.active === 0) this.pending.delete(key);
    }
  }
}
