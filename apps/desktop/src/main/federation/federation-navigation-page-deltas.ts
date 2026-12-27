import { recordSidebarAdmission, sidebarAdmission } from "./sidebar-admission";
import { createHash, randomUUID } from "node:crypto";
import { navigationQueryKey } from "@pwragent/owner-core/navigation-query-projection";
import {
  NAVIGATION_QUERY_MAX_PAGE_ROWS,
  NAVIGATION_QUERY_MAX_RESULT_BYTES,
  NAVIGATION_RANGE_INHERITED_FIELDS,
  type FederationNavigationPagePatch,
  type FederationNavigationPageRequest,
  type FederationNavigationPageResult,
  type FederationNavigationRangePage,
  type NavigationQueryPage,
  type NavigationQueryRequest,
} from "@pwragent/shared/contracts/navigation";
import { navigationMetadataHash, navigationPageFingerprints, navigationPageSlots, type PageFingerprints } from "../navigation-page-slots";

export function ownerPageKey(ownerOrRequester: string, request: NavigationQueryRequest, offset?: number): string {
  return createHash("sha256").update(JSON.stringify([ownerOrRequester, request.consumer, navigationQueryKey(request),
    request.pageSize, offset ?? request.cursor, request.anchor, request.readReason === "pins"])).digest("base64url");
}

export class NavigationBaselineCache<T> {
  private readonly entries = new Map<string, { value: T; bytes: number }>();
  private bytes = 0;

  constructor(
    private readonly maxBytes: number,
    private readonly maxEntries = maxBytes,
    private readonly onDelete?: (key: string, value: T) => void,
  ) {}

  get retainedBytes(): number {
    return this.bytes;
  }

  get(key: string): T | undefined {
    return this.entries.get(key)?.value;
  }

  delete(key: string): void {
    const old = this.entries.get(key);
    if (old) {
      this.bytes -= old.bytes;
      this.entries.delete(key);
      this.onDelete?.(key, old.value);
    }
  }

  set(key: string, value: T, bytes: number): void {
    this.delete(key);
    if (bytes > this.maxBytes) return;
    this.entries.set(key, { value, bytes });
    this.bytes += bytes;
    this.trimTo(this.maxBytes);
  }

  trimTo(bytes: number): void {
    while (this.entries.size && (this.bytes > bytes || this.entries.size > this.maxEntries)) {
      this.delete(this.entries.keys().next().value!);
    }
  }
}

function collection(page: NavigationQueryPage) {
  return page.modelGroups ? "modelGroups" : page.directories && !page.entries.length ? "directories" : "entries";
}

type OwnerBaseline = PageFingerprints & {
  metadataHash?: string;
  token: string;
  scope: string;
  connection: WeakRef<object>;
};

function matchesPage(prior: OwnerBaseline, current: PageFingerprints, metadataHash: string | undefined): boolean {
  return prior.metadataHash === metadataHash
    && prior.hashes.length === current.hashes.length && prior.order.length === current.order.length
    && prior.hashes.every((hash, i) => hash === current.hashes[i])
    && prior.order.every((key, i) => key === current.order[i]);
}

const requesterBytes = 256 * 1024;

class RequesterBaselines {
  // RemoteNavigationPageBaselines and readFederationPinnedSnapshot retain
  // independent sets of tokens. Share the byte budget, not the page slots.
  private readonly history = new NavigationBaselineCache<OwnerBaseline[]>(requesterBytes, 128);
  private readonly clearHistory = (key: string) => this.history.delete(key);
  private readonly sidebar = new NavigationBaselineCache<OwnerBaseline>(requesterBytes, 64, this.clearHistory);
  private readonly pins = new NavigationBaselineCache<OwnerBaseline>(requesterBytes, 64, this.clearHistory);

  get(key: string, pins: boolean): OwnerBaseline[] {
    const latest = (pins ? this.pins : this.sidebar).get(key);
    return latest ? [latest, ...(this.history.get(key) ?? [])] : [];
  }

  set(key: string, pins: boolean, offered: OwnerBaseline, older: OwnerBaseline[]): number {
    const pages = pins ? this.pins : this.sidebar;
    const other = pins ? this.sidebar : this.pins;
    pages.set(key, offered, key.length + Buffer.byteLength(JSON.stringify(offered)));
    other.trimTo(requesterBytes - pages.retainedBytes);
    // A head edit must not evict the very continuation the range is about
    // to read. Retain older versions only in space left by current offers.
    const current = pages.retainedBytes + other.retainedBytes;
    if (older.length && pages.get(key)) {
      this.history.set(key, older, key.length + Buffer.byteLength(JSON.stringify(older)));
    }
    this.history.trimTo(requesterBytes - current);
    return current + this.history.retainedBytes;
  }
}

type PageOffer = {
  result: FederationNavigationRangePage;
  bytes: number;
  commit(): void;
  // Only for this reply. Even a page with no local matches may have range matches.
  range?: {
    kind: ReturnType<typeof collection>;
    confirmed: OwnerBaseline;
    current: PageFingerprints;
    patch: FederationNavigationPagePatch;
  };
};

/** Fingerprints only. Every read still runs the authorized owner projection, including cursor validation. */
export class FederationNavigationPageDeltas {
  private readonly requesters = new NavigationBaselineCache<RequesterBaselines>(8 * 1024 * 1024, 128);

  constructor(private readonly options: { shiftedPinContinuations?: boolean } = {}) {}

  encode(
    requester: string, connection: object, request: FederationNavigationPageRequest, page: NavigationQueryPage,
  ): FederationNavigationPageResult {
    const offer = this.offer(requester, connection, request, page);
    offer.commit();
    return offer.result;
  }

  /** Encode without recording the offer. Commit before the next await, or a range reply
   * that omits this page would leave the cache holding a token the viewer never saw. */
  offer(
    requester: string, connection: object, request: FederationNavigationPageRequest, page: NavigationQueryPage,
  ): PageOffer {
    // Cursors change with every generation. Only after the authorized read
    // validates one can its actual offset identify a prior continuation.
    const offset = request.cursor ? page.rangeStart : undefined;
    const key = ownerPageKey(requester, request, offset);
    const kind = collection(page);
    const pins = request.readReason === "pins" && request.query.kind === "group-members";
    const scopeAt = (start: number) => JSON.stringify([page.ownerEpoch, page.queryKey, start, kind]);
    const scope = scopeAt(page.rangeStart ?? 0);
    const cache = this.requesters.get(requester);
    const held = cache?.get(key, pins).filter(prior =>
      prior.scope === scope && prior.connection.deref() === connection) ?? [];
    let confirmed = held.find(prior => prior.token === request.ownerPageBase);
    // A byte-limited continuation can move by a row. For PWF3 pins the
    // opaque token includes its original offset for one bounded lookup.
    // Only compare fingerprints there, never use it to advance a cursor.
    const movable = this.options.shiftedPinContinuations && pins && offset !== undefined && offset > 0;
    if (movable && !confirmed && request.ownerPageBase) {
      const start = Number(/^([1-9]\d{0,9}):/.exec(request.ownerPageBase)?.[1]);
      if (start < offset + page.entries.length && start + NAVIGATION_QUERY_MAX_PAGE_ROWS > offset && start !== offset) {
        const previous = ownerPageKey(requester, request, start);
        const priorScope = scopeAt(start);
        confirmed = cache?.get(previous, true).find(prior =>
          start + prior.hashes.length > offset && prior.token === request.ownerPageBase
          && prior.scope === priorScope && prior.connection.deref() === connection);
      }
    }
    const current = navigationPageFingerprints(page);
    const metadataHash = navigationMetadataHash(page);
    // A token names only reusable rows, order and dependencies. Repeated reads
    // of the same content must not charge another copy or displace a live token.
    const offered = held.find(prior => matchesPage(prior, current, metadataHash))
      ?? { ...current, metadataHash, token: movable ? `${offset}:${randomUUID()}` : randomUUID(),
        scope, connection: new WeakRef(connection) };
    const { token } = offered;
    let result: FederationNavigationRangePage = { ...page, ownerPagePatch: { token } };
    let range: PageOffer["range"];
    if (confirmed) {
      const { slots, orderKeys } = navigationPageSlots(confirmed, current);
      const changes = Object.fromEntries(slots.flatMap((slot, i) => slot === i ? [] : [[i, slot]]));
      const patch: FederationNavigationPagePatch = { token, base: confirmed.token,
        ...(slots.length !== confirmed.hashes.length ? { length: slots.length } : {}),
        ...(Object.keys(changes).length ? { slots: changes } : {}),
        ...(Object.keys(orderKeys).length ? { orderKeys } : {}),
      };
      range = { kind, confirmed, current, patch };
      // Even if every visible row changed, the off-page dependencies may be identical.
      const reuseMetadata = request.reuseOwnerMetadata === true && metadataHash && metadataHash === confirmed.metadataHash;
      if (reuseMetadata || !slots.length || slots.some(slot => slot >= 0)) {
        result = { ...page, [kind]: page[kind]!.filter((_, i) => slots[i] === -1), ownerPagePatch: patch };
        if (reuseMetadata) {
          patch.metadataUnchanged = true;
          delete result.metadataDependencies;
        }
      }
    }
    const bytes = Buffer.byteLength(JSON.stringify(result));
    if (bytes > NAVIGATION_QUERY_MAX_RESULT_BYTES) {
      return { result: page, bytes: Buffer.byteLength(JSON.stringify(page)), commit: () => undefined };
    }
    // Keep the latest distinct overlapping offer until the viewer confirms the
    // newest one. Never infer acceptance from the order of concurrent replies.
    const older: OwnerBaseline[] = [];
    const overlapping = held[0] !== confirmed && held.find(prior => prior !== offered && prior !== confirmed);
    if (overlapping) older.push(overlapping);
    if (confirmed && confirmed !== offered && confirmed.scope === scope) older.push(confirmed);
    return { result, bytes, range, commit: () => {
      const pages = this.requesters.get(requester) ?? new RequesterBaselines();
      const retained = pages.set(key, pins, offered, older);
      // Refresh recency and replace the previous charge only for committed replies.
      this.requesters.set(requester, pages, Buffer.byteLength(requester) + retained);
    } };
  }
}

/** A consistency check inside the authenticated reply. In-bounds coordinates alone
 * cannot distinguish a different held row, or a reference copied from another patch. */
function rangeRowCheck(
  generation: string, patch: FederationNavigationPagePatch, position: number, source: number, slot: number, base: string, row: object,
): string {
  const binding = [generation, patch.token, patch.base, position, source, slot, base, row];
  return createHash("sha256").update(JSON.stringify(binding)).digest("base64url");
}

type RangeSource = { page: number; slot: number; token: string };
type RangePage = { offer: PageOffer; wire: FederationNavigationRangePage; bytes: number };

function compactRangeRows(page: RangePage, index: number, sources: Map<string, RangeSource>): RangePage {
  const { offer: { range, result }, wire } = page;
  if (!range?.patch.slots) return page;
  const { kind, current, patch } = range;
  const rangeRows: NonNullable<FederationNavigationPagePatch["rangeRows"]> = {};
  const orderKeys = { ...patch.orderKeys };
  const retained = [];
  let next = 0;
  for (const [i, hash] of current.hashes.entries()) {
    if (patch.slots![i] !== -1) continue;
    const row = result[kind]![next++]!;
    const source = sources.get(kind + hash);
    if (!source || source.page === index) {
      retained.push(row);
      continue;
    }
    const check = rangeRowCheck(result.generation, patch, i, source.page, source.slot, source.token, row);
    rangeRows[i] = [source.page, source.slot, check];
    if (kind === "entries") orderKeys[i] = current.order[i]!;
  }
  if (!Object.keys(rangeRows).length) return page;
  const compact = { ...wire, [kind]: retained, ownerPagePatch: {
    ...patch, ...wire.ownerPagePatch, rangeRows, ...(Object.keys(orderKeys).length && { orderKeys }),
  } };
  const bytes = Buffer.byteLength(JSON.stringify(compact));
  return bytes < page.bytes ? { ...page, wire: compact, bytes } : page;
}

/** Index the new pages at each budget check. A later base can displace
 * payloads anywhere in the reply, so remember which pages need each hash. */
class RangeRowIndex {
  private readonly sources = new Map<string, RangeSource>();
  private readonly waiting = new Map<string, number[]>();
  private indexed = 0;

  replacements(pages: RangePage[]) {
    const affected = new Set<number>();
    while (this.indexed < pages.length) {
      const index = this.indexed++;
      const range = pages[index]!.offer.range;
      if (!range) continue;
      const { kind, confirmed, current, patch } = range;
      for (const [slot, hash] of confirmed.hashes.entries()) {
        const key = kind + hash;
        this.sources.set(key, { page: index, slot, token: confirmed.token });
        for (const prior of this.waiting.get(key) ?? []) affected.add(prior);
        this.waiting.delete(key);
      }
      if (!patch.slots) continue;
      for (const [i, hash] of current.hashes.entries()) {
        if (patch.slots[i] !== -1) continue;
        const key = kind + hash;
        if (this.sources.has(key)) {
          affected.add(index);
        } else {
          const waiting = this.waiting.get(key) ?? [];
          waiting.push(index);
          this.waiting.set(key, waiting);
        }
      }
    }
    return Array.from(affected, index => ({
      index, page: compactRangeRows(pages[index]!, index, this.sources),
    }));
  }
}

export class NavigationRangeReply {
  private readonly pages: RangePage[] = [];
  private rows = new RangeRowIndex();
  private bytes = Buffer.byteLength(",\"ownerRangePages\":[]");

  constructor(head: PageOffer, private readonly reuseRows: boolean) {
    this.pages.push({ offer: head, wire: head.result, bytes: head.bytes });
    this.bytes += head.bytes;
  }

  append(offer: PageOffer, wire: FederationNavigationRangePage): boolean {
    const bytes = wire === offer.result ? offer.bytes : Buffer.byteLength(JSON.stringify(wire));
    const total = this.bytes + bytes + 1;
    if (total > NAVIGATION_QUERY_MAX_RESULT_BYTES && !this.reuseRows) return false;
    this.pages.push({ offer, wire, bytes });
    if (total <= NAVIGATION_QUERY_MAX_RESULT_BYTES) {
      this.bytes = total;
      return true;
    }
    // A candidate may supply forward references. Install its savings only
    // if it fits, otherwise finish with just the previously admitted bases.
    const replacements = this.rows.replacements(this.pages);
    const saved = replacements.reduce((sum, { index, page }) => sum + this.pages[index]!.bytes - page.bytes, 0);
    if (total - saved > NAVIGATION_QUERY_MAX_RESULT_BYTES) {
      this.pages.pop();
      this.rows = new RangeRowIndex();
      return false;
    }
    this.bytes = total - saved;
    for (const { index, page } of replacements) this.pages[index] = page;
    return true;
  }

  finish(): FederationNavigationPageResult {
    if (this.pages.length === 1) return this.pages[0]!.wire;
    if (this.reuseRows && this.pages.some(({ offer: { range } }) =>
      range?.patch.slots && Object.values(range.patch.slots).includes(-1))) {
      for (const { index, page } of this.rows.replacements(this.pages)) this.pages[index] = page;
    }
    return { ...this.pages[0]!.wire, ownerRangePages: this.pages.slice(1).map(page => page.wire) };
  }
}

/** Omit each generation-wide field a range page repeats from its raw head page. */
export function compactRangePage(page: FederationNavigationRangePage, head: NavigationQueryPage): FederationNavigationRangePage {
  if (!page.ownerPagePatch) return page;
  const compact: Record<string, unknown> = { ...page };
  let inherit = 0;
  for (const [bit, field] of NAVIGATION_RANGE_INHERITED_FIELDS.entries()) {
    if (page[field] === undefined || head[field] === undefined || JSON.stringify(page[field]) !== JSON.stringify(head[field])) continue;
    delete compact[field];
    inherit |= 1 << bit;
  }
  return inherit ? { ...compact, ownerPagePatch: { ...page.ownerPagePatch, inherit } } as FederationNavigationRangePage : page;
}

/** Restore inherited fields from the expanded head. A field the owner says it omitted must be absent. */
export function inheritRangePage(wire: FederationNavigationRangePage, head: NavigationQueryPage): FederationNavigationRangePage | undefined {
  const inherit = wire?.ownerPagePatch?.inherit;
  if (inherit === undefined) return wire;
  if (!Number.isInteger(inherit) || inherit < 1 || inherit >= 2 ** NAVIGATION_RANGE_INHERITED_FIELDS.length) return undefined;
  const page: Record<string, unknown> = { ...wire };
  for (const [bit, field] of NAVIGATION_RANGE_INHERITED_FIELDS.entries()) {
    if (!(inherit & (1 << bit))) continue;
    if (Object.hasOwn(wire, field) || head[field] === undefined) return undefined;
    page[field] = head[field];
  }
  const { inherit: _inherit, ...patch } = wire.ownerPagePatch!;
  return { ...page, ownerPagePatch: patch } as FederationNavigationRangePage;
}

function validPosition(key: string, length: number): boolean {
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < length && String(index) === key;
}

export function hasNavigationPageRows(page: NavigationQueryPage): boolean {
  return Array.isArray(page.entries)
    && (page.directories === undefined || Array.isArray(page.directories))
    && (page.modelGroups === undefined || Array.isArray(page.modelGroups));
}

type ViewerBase = {
  token?: string; page: NavigationQueryPage; codecBytes?: number; rowBytes?: number[];
  /** Start derived from the current group's preceding pages, even when the retained page moved. */
  pinStart?: number;
};

/** Resolve against the immutable offers from this request, never newly expanded pages. */
export function expandRangePage(
  wire: FederationNavigationRangePage, index: number, bases: (ViewerBase | undefined)[], offset?: number,
): NavigationQueryPage | undefined {
  const patch = wire?.ownerPagePatch;
  const base = bases[index];
  if (patch?.rangeRows === undefined) return expandOwnerPage(wire, base, offset);
  if (sidebarAdmission(wire)?.lens) return undefined;
  const { rangeRows, ...ordinary } = patch;
  if (!base?.token || patch.base !== base.token || !hasNavigationPageRows(wire)
    || typeof patch.token !== "string" || patch.token.length > 128
    || !rangeRows || typeof rangeRows !== "object" || Array.isArray(rangeRows)) return undefined;
  const kind = collection(base.page);
  const payloads = wire[kind];
  if (!payloads) return undefined;
  const length = patch.length ?? base.page[kind]!.length;
  if (!Number.isInteger(length) || length < 1 || length > NAVIGATION_QUERY_MAX_PAGE_ROWS) return undefined;
  const changed = [];
  const used = new Set<string>();
  let next = 0;
  for (let i = 0; i < length; i++) {
    if (patch.slots?.[i] !== -1) continue;
    if (!Object.hasOwn(rangeRows, i)) {
      changed.push(payloads[next++]);
      continue;
    }
    const ref = rangeRows[i];
    if (!Array.isArray(ref) || ref.length !== 3) return undefined;
    const [source, slot, check] = ref;
    if (!Number.isInteger(source) || source === index || !Number.isInteger(slot) || slot < 0) return undefined;
    const held = bases[source];
    if (!held?.token || held.page.ownerEpoch !== wire.ownerEpoch || held.page.queryKey !== wire.queryKey
      || collection(held.page) !== kind || used.has(`${source}:${slot}`)) return undefined;
    used.add(`${source}:${slot}`);
    const prior = held.page[kind]![slot];
    if (!prior) return undefined;
    const orderKey = patch.orderKeys?.[i];
    if (kind === "entries" && typeof orderKey !== "string") return undefined;
    const row = kind === "entries" ? { ...prior, orderKey } : prior;
    if (check !== rangeRowCheck(wire.generation, patch, i, source, slot, held.token, row)) return undefined;
    changed.push(row);
  }
  if (!used.size || used.size !== Object.keys(rangeRows).length || next !== payloads.length) return undefined;
  return expandOwnerPage({ ...wire, [kind]: changed, ownerPagePatch: ordinary }, base);
}

export function expandOwnerPage(
  wire: FederationNavigationPageResult,
  baseline?: ViewerBase,
  offset?: number,
): NavigationQueryPage | undefined {
  if (!wire || !hasNavigationPageRows(wire)) return undefined;
  // Range pages are read separately, each against its own base.
  const { ownerPagePatch: patch, ownerRangePages: _range, ...page } = wire as FederationNavigationPageResult;
  if (page.protocol !== 2 || page.windowPagePatch || page.windowProjectProof || page.remoteOwner || page.unchanged || page.rangeUnchanged) return undefined;
  const lens = sidebarAdmission(wire)?.lens;
  if (lens && offset) page.rangeStart = offset;
  if (!patch) return page;
  if (typeof patch.token !== "string" || !patch.token.length || patch.token.length > 128) return undefined;
  if (patch.inherit !== undefined || patch.rangeRows !== undefined) return undefined;
  if (patch.base === undefined) {
    if (patch.slots || patch.orderKeys || patch.length !== undefined || patch.metadataUnchanged !== undefined) return undefined;
    return lens ? admitLens(page, lens.header, lens.rows) : page;
  }
  if (!baseline || patch.base !== baseline.token || page.ownerEpoch !== baseline.page.ownerEpoch
    || page.queryKey !== baseline.page.queryKey
    || (page.rangeStart ?? 0) !== (baseline.pinStart ?? baseline.page.rangeStart ?? 0)) return undefined;
  // RangeUnchanged omits the Page total_hint. For the identical snapshot
  // retain the exact prior admission (including its optional fields).
  if (lens && patch.length === undefined && baseline.rowBytes && baseline.codecBytes
    && page.generation === baseline.page.generation) {
    const restored = { ...page, entries: baseline.page.entries };
    recordSidebarAdmission(restored, baseline.codecBytes, { header: lens.header, rows: baseline.rowBytes });
    return restored;
  }
  if (patch.metadataUnchanged !== undefined) {
    if (patch.metadataUnchanged !== true || page.metadataDependencies !== undefined || !baseline.page.metadataDependencies) return undefined;
    page.metadataDependencies = baseline.page.metadataDependencies;
  }
  // Patched entries can be empty. The original page determines their collection type.
  const kind = lens ? "entries" : collection(baseline.page);
  if (!lens && kind !== collection(page)) return undefined;
  if (lens && !baseline.rowBytes) return undefined;
  const prior = baseline.page[kind]!;
  const changed = page[kind]!;
  const length = patch.length ?? prior.length;
  if (!Number.isInteger(length) || length < 0 || length > NAVIGATION_QUERY_MAX_PAGE_ROWS) return undefined;
  if (Object.keys(patch.slots ?? {}).some(key => !validPosition(key, length))) return undefined;
  const used = new Set<number>();
  const rows = [];
  const rowBytes: number[] = [];
  let next = 0;
  for (let i = 0; i < length; i++) {
    const slot = patch.slots && Object.hasOwn(patch.slots, i) ? patch.slots[i] : i;
    if (slot === undefined || used.has(slot)) return undefined;
    if (slot !== -1) used.add(slot);
    const row = slot === -1 ? changed[next++] : Number.isInteger(slot) && slot >= 0 ? prior[slot] : undefined;
    if (!row) return undefined;
    if (lens) rowBytes.push(slot === -1 ? lens.rows[next - 1] : baseline.rowBytes![slot]);
    rows.push(row);
  }
  if (next !== changed.length) return undefined;
  for (const [key, orderKey] of Object.entries(patch.orderKeys ?? {})) {
    if (kind !== "entries" || !validPosition(key, length) || typeof orderKey !== "string") return undefined;
    rows[Number(key)] = { ...rows[Number(key)]!, orderKey };
  }
  const expanded = { ...page, [kind]: rows };
  if (lens) return admitLens(expanded, lens.header, rowBytes);
  return Buffer.byteLength(JSON.stringify(expanded)) <= NAVIGATION_QUERY_MAX_RESULT_BYTES ? expanded : undefined;
}

function admitLens(page: NavigationQueryPage, header: number, rows: number[]) {
  // The empty CBOR array in the header gains one byte at 24 items (max 200).
  const bytes = rows.reduce((total, size) => total + size, header + Number(rows.length >= 24));
  if (!Number.isSafeInteger(bytes) || bytes > 256 * 1024) return undefined;
  recordSidebarAdmission(page, bytes, { header, rows });
  return page;
}
