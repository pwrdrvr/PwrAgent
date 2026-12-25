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

  constructor(private readonly maxBytes: number, private readonly maxEntries: number) {}

  get(key: string): T | undefined {
    return this.entries.get(key)?.value;
  }

  delete(key: string): void {
    const old = this.entries.get(key);
    if (old) {
      this.bytes -= old.bytes;
      this.entries.delete(key);
    }
  }

  set(key: string, value: T, bytes: number): void {
    this.delete(key);
    if (bytes > this.maxBytes) return;
    this.entries.set(key, { value, bytes });
    this.bytes += bytes;
    while (this.bytes > this.maxBytes || this.entries.size > this.maxEntries) {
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

/** Fingerprints only. Every read still runs the authorized owner projection, including cursor validation. */
export class FederationNavigationPageDeltas {
  private readonly baselines = new NavigationBaselineCache<{
    offered: OwnerBaseline;
    overlapping?: OwnerBaseline;
    confirmed?: OwnerBaseline;
  }>(1024 * 1024, 128);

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
  ): { result: FederationNavigationRangePage; bytes: number; commit(): void } {
    // Cursors change with every generation. Only after the authorized read
    // validates one can its actual offset identify a prior continuation.
    const key = ownerPageKey(requester, request, request.cursor ? page.rangeStart : undefined);
    const kind = collection(page);
    const scope = JSON.stringify([page.ownerEpoch, page.queryKey, page.rangeStart ?? 0, kind]);
    // Two reads can echo the same token and finish in either order. Keep
    // both offers until the viewer echoes one, charging all fingerprints
    // together to the same cache limit. Never infer acceptance from send order.
    const held = this.baselines.get(key);
    const confirmed = held && [held.offered, held.overlapping, held.confirmed].find(prior =>
      prior && prior.token === request.ownerPageBase && prior.scope === scope && prior.connection.deref() === connection);
    const overlapping = held && held.offered !== confirmed && held.offered.scope === scope
      && held.offered.connection.deref() === connection ? held.offered : undefined;
    const current = navigationPageFingerprints(page);
    const metadataHash = navigationMetadataHash(page);
    const token = randomUUID();
    let result: FederationNavigationRangePage = { ...page, ownerPagePatch: { token } };
    if (confirmed) {
      const { slots, orderKeys } = navigationPageSlots(confirmed, current);
      const changes = Object.fromEntries(slots.flatMap((slot, i) => slot === i ? [] : [[i, slot]]));
      const patch: FederationNavigationPagePatch = { token, base: confirmed.token,
        ...(slots.length !== confirmed.hashes.length ? { length: slots.length } : {}),
        ...(Object.keys(changes).length ? { slots: changes } : {}),
        ...(Object.keys(orderKeys).length ? { orderKeys } : {}),
      };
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
    const baseline = { offered: { ...current, metadataHash, token, scope, connection: new WeakRef(connection) }, overlapping, confirmed };
    return { result, bytes, commit: () => {
      this.baselines.set(key, baseline, Buffer.byteLength(JSON.stringify(baseline)) + key.length);
    } };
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

export function expandOwnerPage(
  wire: FederationNavigationPageResult,
  baseline?: { token?: string; page: NavigationQueryPage; codecBytes?: number; rowBytes?: number[] },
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
  // Only a range reply can resolve inherited fields, before its pages reach here.
  if (patch.inherit !== undefined) return undefined;
  if (patch.base === undefined) {
    if (patch.slots || patch.orderKeys || patch.length !== undefined || patch.metadataUnchanged !== undefined) return undefined;
    return lens ? admitLens(page, lens.header, lens.rows) : page;
  }
  if (!baseline || patch.base !== baseline.token || page.ownerEpoch !== baseline.page.ownerEpoch
    || page.queryKey !== baseline.page.queryKey || (page.rangeStart ?? 0) !== (baseline.page.rangeStart ?? 0)) return undefined;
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
