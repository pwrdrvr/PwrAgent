import { recordSidebarAdmission, sidebarAdmission } from "./sidebar-admission";
import { deserialize, serialize } from "node:v8";
import { NavigationBaselineLruCache, baselineByteLimit } from "@pwragent/owner-core/navigation-baseline-lru-cache";
import {
  NAVIGATION_QUERY_MAX_PAGE_ROWS,
  NAVIGATION_RANGE_REVALIDATION_MAX_PAGES,
  type NavigationQueryPage,
  type NavigationQueryRequest,
  type FederationNavigationPageRequest,
  type FederationNavigationPageResult,
  type FederationNavigationRangeBase,
  type FederationNavigationRangePage,
} from "@pwragent/shared/contracts/navigation";
import { expandOwnerPage, hasNavigationPageRows, inheritRangePage, NavigationBaselineCache, ownerPageKey } from "./federation-navigation-page-deltas";

type Baseline = { page: NavigationQueryPage; token?: string; codecBytes?: number };
type Load = (request: FederationNavigationPageRequest) => Promise<FederationNavigationPageResult>;
/** One continuation of the last walk from a head read, as its own request asked for it. */
type RangeStep = { offset: number; pageSize: number };
type Continuation = { start: number; head: string; depth: number };
type RangeOffer = { step: RangeStep; prior: Baseline };

/** A renderer follows a head page's cursors at once. Never serve a batched page much later. */
const RANGE_PAGE_TTL_MS = 10_000;

function acknowledgesCompletePage(wire: FederationNavigationPageResult, previous: NavigationQueryPage): boolean {
  return wire.unchanged === true && !wire.ownerPagePatch && !wire.remoteOwner && !wire.windowPagePatch && !wire.windowProjectProof
    && !wire.rangeUnchanged && wire.complete && !wire.nextCursor
    && hasNavigationPageRows(wire) && !wire.entries.length && !wire.directories?.length && !wire.modelGroups?.length
    && wire.protocol === 2 && wire.queryKey === previous.queryKey && wire.countsRevision === previous.countsRevision
    && wire.coverage?.state === "complete";
}

function pageRows(page: NavigationQueryPage): number {
  return Math.max(page.entries.length, page.directories?.length ?? 0, page.modelGroups?.length ?? 0);
}

/** Owner-only baselines. Viewer overlays are reapplied after every owner read.
 * Never treat a renderer revision as proof of the cached owner's contents.
 */
export class RemoteNavigationPageBaselines {
  private readonly entries: NavigationBaselineLruCache;
  // An opaque cursor is only a lookup hint. Retain bounded digests, never
  // cursors or extra row sets. The owner validates the original request.
  private readonly continuationOffsets = new NavigationBaselineCache<Continuation>(16 * 1024, 128);
  /** Offsets and page sizes only. Tokens stay with their baselines. */
  private readonly ranges = new NavigationBaselineCache<RangeStep[]>(64 * 1024, 64);
  /** Pages a range reply delivered with its head page, used once by their exact continuation request. */
  private readonly batched = new NavigationBaselineCache<{ bytes: Uint8Array; token?: string; expiresAt: number }>(
    4 * 1024 * 1024, 64);
  private readonly recency = new Map<string, string>();
  /** Shared only while reads for this key overlap. Evicting a page cannot erase their acceptance order. */
  private readonly pending = new Map<string, { active: number; issued: number; accepted: number }>();

  constructor(maxBytes = baselineByteLimit, private readonly maxEntries = 64) {
    this.entries = new NavigationBaselineLruCache(maxBytes, 2 * 1024 * 1024);
  }

  /** `range` is the peer's current navigation_range_revalidation_v1 grant, checked on every read. */
  async read(request: NavigationQueryRequest, load: Load, negotiated = false, range = false): Promise<NavigationQueryPage> {
    const { ownerPageBase: _peer, reuseOwnerMetadata: _reuse, ownerRange: _range, windowPageBase: _window,
      windowProjectProofView: _projectProof, retainedRange, completeBaselineRevision: _revision,
      ...ownerRequest } = request as FederationNavigationPageRequest;
    const target = request.federationTarget;
    const peer = target?.scope === "remote" ? target.instanceId : "";
    // The next request can ask for a different page size. Omit it from the
    // cursor lookup only, keeping size and anchor in the actual baseline key.
    const cursorKey = (cursor: string) =>
      ownerPageKey(peer, { ...ownerRequest, cursor, pageSize: undefined, anchor: undefined });
    const continuation = negotiated && request.cursor ? this.continuationOffsets.get(cursorKey(request.cursor)) : undefined;
    const offset = continuation?.start;
    const key = ownerPageKey(peer, ownerRequest, offset);
    // A walk starts at an unanchored head read and continues through its cursors.
    const head = request.cursor ? continuation?.head : request.anchor ? undefined : key;
    const depth = request.cursor ? continuation?.depth ?? 0 : -1;
    // The exact continuation a range reply answered. Revoking the grant or
    // replacing the request's page size sends it to the owner instead.
    const exact = request.cursor ? ownerPageKey(peer, ownerRequest) : undefined;
    const held = exact ? this.batched.get(exact) : undefined;
    if (held) this.batched.delete(exact!);
    const batched = held && negotiated && range && held.expiresAt > Date.now() ? held : undefined;
    const bytes = this.entries.get(peer, key);
    // A batched page was already expanded against this base.
    const prior: Baseline | undefined = bytes && !batched ? deserialize(bytes) : undefined;
    this.recency.delete(key);
    if (bytes) this.recency.set(key, peer);
    const eligible = !request.cursor && !request.anchor && !retainedRange;
    const revisionBase = eligible && !prior?.token ? prior?.page : undefined;
    const offers = negotiated && range && !request.cursor && head ? this.rangeOffers(peer, ownerRequest, head) : [];
    const pending = this.pending.get(key) ?? { active: 0, issued: 0, accepted: 0 };
    this.pending.set(key, pending);
    pending.active++;
    const acceptedAtStart = pending.accepted;
    const sequence = ++pending.issued;
    try {
      let page: NavigationQueryPage | undefined;
      let token: string | undefined;
      let unchanged = false;
      let admission: ReturnType<typeof sidebarAdmission> = undefined;
      if (batched) {
        page = deserialize(batched.bytes) as NavigationQueryPage;
        token = batched.token;
      } else {
        let wire = await load({ ...ownerRequest, completeBaselineRevision: revisionBase?.countsRevision,
          ...(negotiated && prior?.token && prior.page.metadataDependencies ? { reuseOwnerMetadata: true } : {}),
          ...(negotiated ? { ownerPageBase: prior?.token ?? "" } : {}),
          ...(offers.length ? { ownerRange: offers.map(rangeBase) } : {}) });
        admission = sidebarAdmission(wire);
        if (wire?.unchanged || wire?.rangeUnchanged) {
          if (revisionBase && acknowledgesCompletePage(wire, revisionBase)
            && (!negotiated || admission || wire.ownerEpoch === revisionBase.ownerEpoch)) {
            page = { ...revisionBase, ownerEpoch: wire.ownerEpoch, generation: wire.generation, coverage: wire.coverage, unchanged: false };
          } else if (!negotiated) {
            throw new Error("Remote navigation returned an invalid owner baseline.");
          }
        } else if (negotiated || !wire?.ownerPagePatch) {
          page = expandOwnerPage(wire, negotiated ? prior : undefined);
          if (page && offers.length && wire.ownerRangePages?.length) {
            this.batch(peer, ownerRequest, page, wire.ownerRangePages, offers);
          }
        }
        if (!page) {
          if (admission) throw new Error("Invalid native sidebar baseline");
          wire = await load(negotiated ? { ...ownerRequest, ownerPageBase: "" } : ownerRequest);
          page = negotiated || !wire?.ownerPagePatch ? expandOwnerPage(wire) : undefined;
          if (!page) throw new Error("Remote navigation did not return a fresh owner page.");
        }
        token = wire.ownerPagePatch?.token;
        unchanged = wire.unchanged === true;
      }
      if (negotiated && page.nextCursor && !page.complete) {
        const count = pageRows(page);
        const start = (page.rangeStart ?? 0) + count;
        const digest = cursorKey(page.nextCursor);
        if (count && Number.isSafeInteger(start) && start > 0) {
          const next = { start, head: head ?? "", depth: depth + 1 };
          this.continuationOffsets.set(digest, next, digest.length + next.head.length + 16);
        }
      }
      if (negotiated && request.cursor && continuation?.head && offset !== undefined) {
        // Remember where this walk went, so the next head read can offer it.
        const steps = (this.ranges.get(continuation.head) ?? []).slice(0, depth);
        steps.push({ offset, pageSize: ownerRequest.pageSize ?? NAVIGATION_QUERY_MAX_PAGE_ROWS });
        if (steps.length <= NAVIGATION_RANGE_REVALIDATION_MAX_PAGES) {
          this.ranges.set(continuation.head, steps, continuation.head.length + steps.length * 24);
        }
      }
      const codecBytes = admission && (unchanged ? prior?.codecBytes : admission.bytes);
      if (codecBytes !== undefined) recordSidebarAdmission(page, codecBytes);
      if (sequence > pending.accepted) {
        const superseded = pending.accepted !== acceptedAtStart;
        pending.accepted = sequence;
        if (token || (eligible && page.complete && (page.rangeStart ?? 0) === 0 && !page.nextCursor && page.coverage.state === "complete")) {
          // A compact revision acknowledgment can keep the already charged rows.
          if (!unchanged || superseded || !this.entries.get(peer, key, 0)) {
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

  /** The held continuations of the last walk from this head, stopping at the first missing base. */
  private rangeOffers(peer: string, ownerRequest: NavigationQueryRequest, head: string): RangeOffer[] {
    const offers: RangeOffer[] = [];
    for (const step of this.ranges.get(head) ?? []) {
      const bytes = this.entries.get(peer, ownerPageKey(peer, { ...ownerRequest, pageSize: step.pageSize }, step.offset));
      const prior: Baseline | undefined = bytes && deserialize(bytes);
      if (!prior?.token) break;
      offers.push({ step, prior });
    }
    return offers;
  }

  /** Expand the whole reply now, against the bases it was offered, and keep each page for its own cursor. */
  private batch(peer: string, ownerRequest: NavigationQueryRequest, head: NavigationQueryPage,
    wires: FederationNavigationRangePage[], offers: RangeOffer[]): void {
    const expiresAt = Date.now() + RANGE_PAGE_TTL_MS;
    let previous = head;
    for (const [i, wire] of wires.entries()) {
      const offer = offers[i];
      if (!offer || previous.complete || !previous.nextCursor) return;
      const owned = inheritRangePage(wire, head);
      const page = owned && expandOwnerPage(owned, offer.prior);
      const rows = page ? pageRows(page) : 0;
      // A page that does not continue this exact generation ends the batch. Its cursor reads the owner.
      if (!page || page.generation !== head.generation || page.ownerEpoch !== head.ownerEpoch
        || page.queryKey !== head.queryKey || page.unchanged || page.rangeUnchanged
        || (page.rangeStart ?? 0) !== (previous.rangeStart ?? 0) + pageRows(previous)
        || rows < 1 || rows > offer.step.pageSize || (!page.complete && !page.nextCursor)) return;
      const exact = ownerPageKey(peer, { ...ownerRequest, cursor: previous.nextCursor, pageSize: offer.step.pageSize });
      const bytes = serialize(page);
      this.batched.set(exact, { bytes, token: wire.ownerPagePatch?.token, expiresAt }, bytes.byteLength + exact.length);
      previous = page;
    }
  }
}

function rangeBase({ step, prior }: RangeOffer): FederationNavigationRangeBase {
  return { pageSize: step.pageSize, base: prior.token!, ...(prior.page.metadataDependencies ? { reuseOwnerMetadata: true } : {}) };
}
