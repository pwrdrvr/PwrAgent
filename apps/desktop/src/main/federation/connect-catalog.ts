import { createHash, randomBytes } from "node:crypto";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { OwnerThreads, SummaryReader } from "@pwragent/federation/pwf3-transport/connect-bridge";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { sanitizeMachineDisplayName } from "@pwragent/shared/connect-display-labels";
import { Pwf3ConnectVersion, Pwf3PeerRole, type DetCbor } from "@pwragent/shared/contracts/pwf3";

interface Directory {
  local(): string;
  candidates(): ReadonlyMap<string, string | undefined>;
  dashboard(phone: Session): ReadonlySet<string> | undefined;
  discover(phone: Session, id: string, incomplete?: () => void, picker?: AbortSignal): Promise<boolean>;
  threads(phone: Session, id: string): OwnerThreads | "offline" | "denied";
  summaryReader(phone: Session, id: string): SummaryReader | undefined;
}

type Binding = Omit<OwnerThreads, "call"> & { reader: SummaryReader };
type Scan = {
  directory: symbol;
  revision: Buffer;
  offset: number;
  next?: Buffer;
  rows: Map<string, Binding>;
};
type Selection = {
  id: string;
  owner: Binding;
  revision: Buffer;
  collection: Uint8Array;
  next?: Buffer;
  cursor?: Uint8Array;
};
type Visit = {
  device: string;
  local: string;
  scopes: bigint;
  expires: number;
  timer?: NodeJS.Timeout;
  probes: Map<string, AbortController>;
  scan?: Scan;
  selection?: Selection;
};

const batch = 16;
const threads = 25;
const matches = (token: Buffer | undefined, value: DetCbor | undefined) => !!token && value instanceof Uint8Array && token.equals(value);

function same(prior: Binding, current: Binding | undefined) {
  return current && current.reader === prior.reader && current.session === prior.session
    && (prior.currentGrant?.() ?? current.grant) === prior.grant
    && current.grant === prior.grant && current.version === prior.version
    && current.via === prior.via && current.routeRevision === prior.routeRevision;
}

/** A scan retains at most one batch of identities. Choosing one replaces
 * that batch with a single binding and one upstream continuation. Neither
 * is a grant, a dashboard contributor or part of detached phone history. */
export class ConnectCatalog {
  private readonly visits = new Map<Session, Visit>();
  private readonly reading = new WeakSet<Session>();
  // One untrusted directory per gateway, never one copy per phone or page.
  private directory?: { key: symbol; ids: string[]; labels: ReadonlyMap<string, string | undefined> };
  private expiry?: NodeJS.Timeout;

  constructor(private readonly gateway: Directory, private readonly now = () => performance.now()) {}

  private release(visit: Visit, keep?: string) {
    for (const [id, controller] of visit.probes) if (id !== keep) {
      controller.abort();
      visit.probes.delete(id);
    }
  }

  private expire(phone: Session, visit: Visit, duration: number) {
    clearTimeout(visit.timer);
    visit.expires = this.now() + duration;
    visit.timer = setTimeout(() => this.close(phone), duration).unref();
  }

  close(phone: Session) {
    const visit = this.visits.get(phone);
    if (!visit) return;
    this.visits.delete(phone);
    clearTimeout(visit.timer);
    this.release(visit);
  }
  invalidate() {
    for (const phone of this.visits.keys()) this.close(phone);
    this.refresh([]);
  }

  refresh(phones: Iterable<Session>) {
    clearTimeout(this.expiry);
    this.directory = undefined;
    for (const phone of phones) {
      const visit = this.visits.get(phone);
      if (!visit) continue;
      const selected = visit.selection;
      if (!selected || !this.current(phone, visit) || !same(selected.owner, this.owner(phone, selected.id))) this.close(phone);
    }
  }

  private current(phone: Session, visit: Visit) {
    phone.refresh();
    if (this.visits.get(phone) !== visit) return false;
    if (visit.expires > this.now() && !phone.signal.aborted
      && phone.authenticatedConnectIngress && phone.peerRole === Pwf3PeerRole.client
      && phone.peer === visit.device && phone.receiveScopes === visit.scopes && (visit.scopes & 3n) === 3n
      && visit.local && this.gateway.local() === visit.local) return true;
    this.close(phone);
    return false;
  }

  private owner(phone: Session, id: string): Binding | undefined {
    const link = this.gateway.threads(phone, id);
    if (typeof link === "string" || link.session.signal.aborted || (link.grant & 3) !== 3 || link.version < Pwf3ConnectVersion.threads) return;
    const reader = this.gateway.summaryReader(phone, id);
    const { session, grant, version, via, routeRevision, currentGrant } = link;
    if (!reader || currentGrant && currentGrant() !== grant) return;
    return { session, reader, grant, version, via, routeRevision, currentGrant };
  }

  /** Synchronous admission check on the same wire session. The relay still
   * checks method, grant, device and route at the owner on every use. */
  admit(phone: Session, id: string) {
    const visit = this.visits.get(phone);
    const selected = visit?.selection;
    if (!visit || !selected || selected.id !== id) return;
    // Even selecting that same computer again on the same connection must
    // not validate the result of a call made under an earlier selection.
    const valid = () => {
      if (!this.current(phone, visit) || visit.selection !== selected) return false;
      if (same(selected.owner, this.owner(phone, id))) return true;
      this.close(phone);
      return false;
    };
    if (valid()) return valid;
  }

  async read(phone: Session, request: ReadonlyMap<number, DetCbor>, signal: AbortSignal) {
    if (signal.aborted || this.reading.has(phone)) return;
    this.reading.add(phone);
    try {
      phone.refresh();
      const tag = request.get(1);
      const head = tag === "scan" && !request.has(2);
      if (head) {
        if (!phone.peer) return;
        this.close(phone);
        const fresh: Visit = {
          device: phone.peer, local: this.gateway.local(), scopes: phone.receiveScopes, expires: 0, probes: new Map(),
        };
        this.visits.set(phone, fresh);
        this.expire(phone, fresh, 120_000);
      }
      const visit = this.visits.get(phone);
      if (!visit || !this.current(phone, visit)) return;
      const abort = AbortSignal.any([signal, phone.signal, AbortSignal.timeout(8_000)]);
      const active = () => !abort.aborted && this.current(phone, visit);
      if (tag === "scan") {
        const prior = visit.scan;
        if (!head && (!prior || !matches(prior.revision, request.get(2)) || !matches(prior.next, request.get(3)))) return;
        visit.scan = undefined;
        this.release(visit);
        return await this.scan(phone, visit, prior, abort, active);
      }
      const id = request.get(3);
      if (tag !== "threads" || typeof id !== "string") return;
      const prior = visit.selection;
      const continuing = request.has(4);
      const owner = prior ? prior.owner : visit.scan?.rows.get(id);
      if (!prior && visit.scan?.directory !== this.directory?.key) return;
      if (!owner || (prior ? prior.id !== id || !matches(prior.revision, request.get(2)) || continuing && !matches(prior.next, request.get(4))
        : !matches(visit.scan?.revision, request.get(2)) || continuing)) return;
      visit.scan = visit.selection = undefined;
      this.release(visit, id);
      if (!await this.gateway.discover(phone, id, undefined, visit.probes.get(id)?.signal)
        || !active() || !same(owner, this.owner(phone, id))) return;
      const result = await owner.reader(phone, threads, continuing ? prior?.cursor : undefined, abort);
      if (!result?.ok || result.value.kind !== "Page" || result.value.items.length > threads
        || !active() || !same(owner, this.owner(phone, id))) return;
      const { items, next_cursor: cursor, collection_rev: collection } = result.value;
      if (prior && continuing && !Buffer.from(prior.collection).equals(collection)) return;
      const next = cursor && randomBytes(16);
      const revision = prior && continuing ? prior.revision : randomBytes(16);
      visit.selection = { id, owner, revision, collection, cursor, next };
      this.expire(phone, visit, 900_000);
      return tuple(revision, items, next);
    } finally {
      const visit = this.visits.get(phone);
      if (visit && !visit.scan && !visit.selection) this.close(phone);
      this.reading.delete(phone);
    }
  }

  private snapshot(phone: Session, local: string) {
    // Never derive a route from the label. Sort by stable identity, excluding
    // the dashboard so visiting it never changes or re-reads those 31 slots.
    const shown = this.gateway.dashboard(phone);
    if (!shown) return;
    const labels = this.gateway.candidates();
    const ids = [...labels.keys()].filter(id => id && id !== local && !shown.has(id)).sort();
    const previous = this.directory;
    if (!previous || previous.ids.length !== ids.length
      || ids.some((id, i) => id !== previous.ids[i] || labels.get(id) !== previous.labels.get(id))) {
      this.directory = { ids, labels, key: Symbol() };
    }
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => { this.directory = undefined; }, 120_000).unref();
    return this.directory;
  }

  private async scan(phone: Session, visit: Visit, prior: Scan | undefined, signal: AbortSignal, active: () => boolean) {
    const snapshot = prior ? this.directory : this.snapshot(phone, visit.local);
    if (!snapshot || prior && prior.directory !== snapshot.key) return;
    const { ids, labels } = snapshot;
    const offset = prior?.offset ?? 0;
    const candidates = ids.slice(offset, offset + batch);
    const found = new Map<string, Binding>();
    let index = 0;
    // Each probe can take five seconds. Leave it that much of the eight
    // second budget and resume at the first unexamined identity.
    const startBefore = this.now() + 2_900;
    const worker = async () => {
      while (index < candidates.length && active() && this.now() < startBefore) {
        const id = candidates[index++]!;
        try {
          const probe = new AbortController();
          visit.probes.set(id, probe);
          if (!await this.gateway.discover(phone, id, undefined, probe.signal) || !active()) continue;
          const owner = this.owner(phone, id);
          if (!owner) continue;
          // Discovery probes a relayed owner. A direct link also needs a
          // positive answer from that computer before we disclose its name.
          if (!owner.via) {
            const answer = await owner.reader(phone, 1, undefined, signal);
            if (!answer?.ok || answer.value.kind !== "Page") continue;
          }
          found.set(id, owner);
        } catch {
          // Absence, refusal and an unavailable link look alike.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, worker));
    if (!active() || snapshot !== this.directory) return;
    const rows = new Map<string, Binding>();
    const entries: DetCbor[] = [];
    for (const id of candidates) {
      const owner = found.get(id);
      if (!owner || !same(owner, this.owner(phone, id))) {
        visit.probes.get(id)?.abort();
        visit.probes.delete(id);
        continue;
      }
      rows.set(id, owner);
      // A stable, non-routing hint even when duplicates are on different pages.
      const code = createHash("sha256").update(id).digest("hex").slice(0, 8).toUpperCase();
      const granted = owner.grant & Number(visit.scopes & 15n);
      const rights = granted === 15 ? 15 : (granted & 7) === 7 ? 7 : 3;
      // No service grants or attached-review evidence travel in the picker.
      // In particular the gateway's own CONNECT offer says nothing about Git
      // support at the selected owner. Carry the ordinary phone actions only.
      const version = Math.min(owner.version, Pwf3ConnectVersion.factoryFeed);
      const images = owner.via === undefined && version >= Pwf3ConnectVersion.images;
      entries.push(tuple(id, sanitizeMachineDisplayName(labels.get(id), { instanceId: id }), rights, version, code, images));
    }
    const revision = prior?.revision ?? randomBytes(16);
    const next = offset + index < ids.length ? randomBytes(16) : undefined;
    visit.scan = { directory: snapshot.key, revision, next, offset: offset + index, rows };
    return tuple(revision, entries, next);
  }
}
