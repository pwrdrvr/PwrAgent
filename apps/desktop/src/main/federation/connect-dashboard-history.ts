import { createHash } from "node:crypto";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { body, record, seq } from "@pwragent/federation/pwf3-navigation/wire";
import { ReplayLog, type ReplayCursor, type Update } from "@pwragent/federation/pwf3-transport/replay-log";
import { WireErrorCode as E, type CollectionResponse, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import {
  dashboardChange, dashboardItem, dashboardMetadata, eventBatch, type DashboardChange, type DashboardItem,
} from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";

type Page = Extract<CollectionResponse, { kind: "Page" }>;
export type Baseline = {
  revision: Buffer;
  next_cursor?: Buffer;
  times: BigUint64Array;
  items: Buffer[];
  bytes: number;
};
export type Candidate = { owner: string; time: bigint; backend: string; id: string };
export type Contributor = {
  // Unset for this computer's own rows, which have no link.
  link?: unknown;
  state: string;
  revision: Uint8Array;
  name?: DetCbor;
  // How many items wait on the operator there, for a phone on CONNECT v11.
  inbox?: DetCbor;
  // The first owner page, whose prefix is on the phone.
  count: number;
  next?: Uint8Array;
};
export type Head = {
  contributors: ReadonlyMap<string, Contributor>;
  rows: readonly Candidate[];
  // With more rows behind the cursor, every unseen row sorts after this.
  end?: Candidate;
  // Owners that did not answer. Never name or count them to the phone.
  silent: ReadonlySet<string>;
  limit: number;
};
// The last event taken from the log, and the owners it told the phone about
// for the first time. That is all a write in progress can still disclose.
type Feed = { sent: bigint; writing: boolean; fresh?: ReadonlySet<string> };
const baselineBudget = 1536 * 1024;
const batch = eventBatch(dashboardChange);

// Retain just enough ordering information to merge without decoding
// unrelated rows. Charge the rank index and continuation to the same cap.
function encodeBaseline(page: Page, budget: number): Baseline | undefined {
  const revision = Buffer.from(page.collection_rev);
  const next_cursor = page.next_cursor && Buffer.from(page.next_cursor);
  const times = new BigUint64Array(page.items.length);
  let bytes = revision.length + (next_cursor?.length ?? 0) + times.byteLength;
  if (bytes > budget) return;
  const items: Buffer[] = [];
  for (const item of page.items) {
    const encoded = encodeCbor(item);
    bytes += encoded.length;
    if (bytes > budget) return;
    times[items.length] = seq(record(item).get(8) ?? 0);
    items.push(encoded);
  }
  return { revision, next_cursor, times, items, bytes };
}

// Keep fingerprints of the live head. History size includes a full
// one-event batch with the largest possible subscription ID.
export class DashboardHistory {
  // This view owns its pages, never a desktop cache or another phone.
  // Keep them encoded so a no-op refresh neither decodes nor ranks rows.
  private baselines = new Map<string, Baseline>();

  knownRevision(owner: string) {
    const entry = this.baselines.get(owner);
    return entry && Buffer.from(entry.revision);
  }

  baseline(owner: string, revision: Uint8Array) {
    const entry = this.baselines.get(owner);
    return entry?.revision.equals(revision) ? entry : undefined;
  }

  restore(page: Baseline, index: number) {
    return body(page.items[index]!);
  }

  // Replace the pages of some owners and keep the rest.
  update(pages: ReadonlyMap<string, Page>) {
    this.retain(new Map<string, Page | Baseline>([...this.baselines, ...pages]));
  }

  retain(pages: ReadonlyMap<string, Page | Baseline>) {
    if (this.signal.aborted) return;
    const next = new Map<string, Baseline>();
    let left = baselineBudget;
    for (const [owner, page] of pages) {
      const entry = "times" in page ? page : this.baseline(owner, page.collection_rev) ?? encodeBaseline(page, left);
      if (!entry || entry.bytes > left) continue;
      next.set(owner, entry);
      left -= entry.bytes;
    }
    this.baselines = next;
  }

  readonly log = new ReplayLog<DashboardChange, null>(null, () => null, 128);
  private readonly entries: { seq: bigint; expires: number; bytes: number; fresh: ReadonlySet<string> }[] = [];
  private timer?: NodeJS.Timeout;
  private bytes = 0;
  private snapshotBytes = 0;
  private hashes = new Map<string, Buffer>();
  private included = new Set<string>();
  private feed?: Feed;
  revision?: Buffer;
  head?: Head;
  // A removal left room for rows the gateway has not read yet.
  short = false;
  // Owners that refused a later page. Their rows still have to go.
  readonly refused = new Set<string>();
  private readonly lifetime = new AbortController();
  get signal() { return this.lifetime.signal; }

  // Missing contributors might have denied the device. Do not replay
  // formerly visible rows, including changes preceding a removal.
  includedOwner(owner: string) {
    return this.included.has(owner);
  }

  // The phone already shows exactly this, contributed over the same links.
  holds(revision: Uint8Array, contributors: Head["contributors"]) {
    return !this.short && !!this.revision?.equals(revision)
      && [...contributors].every(([id, { link }]) => this.head?.contributors.get(id)?.link === link);
  }

  install(page: Page, snapshotBytes: number, head: Head) {
    if (this.holds(page.collection_rev, head.contributors)) return;
    const items = new Map(head.rows.map((row, index) => [row, page.items[index]!]));
    return this.commit(head, items, page.collection_rev, page.metadata, page.next_cursor, snapshotBytes);
  }

  // Record the head that the phone will hold and publish the difference.
  // An item may be omitted only for a row that the phone already holds.
  commit(head: Head, items: ReadonlyMap<Candidate, DetCbor>, revision: Uint8Array, coverage: DetCbor | undefined,
    nextCursor: Uint8Array | undefined, snapshotBytes = this.snapshotBytes): E | undefined {
    const metadata = decodeValue(dashboardMetadata, coverage);
    const owners = new Set(metadata.coverage.map(c => c.owner));
    const lost = [...this.included].filter(owner => !owners.has(owner));
    if (lost.length) {
      if (this.exposes(lost)) return E.ERR_SCOPE_DENIED;
      this.forget(lost);
    }
    const hashes = new Map<string, Buffer>();
    const order: DashboardChange["order"] = [];
    const upserts: DashboardItem[] = [];
    const fresh = new Set([...owners].filter(owner => !this.included.has(owner)));
    for (const row of head.rows) {
      const id = JSON.stringify([row.owner, row.backend, row.id]);
      const known = this.hashes.get(id);
      const item = items.get(row);
      const digest = item ? createHash("sha256").update(encodeCbor(item)).digest() : known;
      if (!digest) return E.ERR_CURSOR_EXPIRED;
      if (item && !known?.equals(digest)) {
        upserts.push(decodeValue(dashboardItem, item));
        fresh.add(row.owner);
      }
      hashes.set(id, digest);
      order.push({ owner: row.owner, backend: row.backend, threadId: row.id });
    }
    const initial = !this.revision;
    this.revision = Buffer.from(revision);
    this.head = head;
    this.hashes = hashes;
    this.included = owners;
    this.snapshotBytes = snapshotBytes;
    this.short = false;
    if (initial) return;
    const event: DashboardChange = {
      order, upserts, collectionRev: revision, metadata, ...nextCursor ? { nextCursor } : {},
    };
    const { epoch, seq } = this.log.current;
    const bytes = encodeCbor(encodeValue(batch, {
      subId: 0xffffffff, epoch, baseSeq: seq, newSeq: seq + 1n, events: [event],
    })).length;
    if (bytes > 65536) return E.ERR_CURSOR_EXPIRED;
    this.prune(bytes);
    this.entries.push({ seq: seq + 1n, expires: performance.now() + 90000, bytes, fresh });
    this.bytes += bytes;
    this.schedule();
    this.log.append(event);
  }

  // Nothing before a removal may be replayed, and a new link for the same
  // computer never receives a revision learned through the old one.
  forget(owners: Iterable<string>) {
    for (const owner of owners) this.baselines.delete(owner);
    this.entries.length = 0;
    this.bytes = 0;
    this.log.pruneThrough(this.log.current.seq);
  }

  // True if the stream still has to carry something of these owners that
  // the phone does not hold. Only a reset can withdraw it.
  exposes(owners: readonly string[]) {
    const { feed } = this;
    if (!feed) return false;
    if (feed.sent !== this.log.current.seq) return true;
    return feed.writing && owners.some(owner => feed.fresh?.has(owner));
  }

  get writing() { return !!this.feed?.writing; }

  // Track what the live stream has taken from the log.
  follow(after: ReplayCursor, signal: AbortSignal, ack: (cursor: ReplayCursor) => void | Promise<void>,
    deliver: (update: Update<DashboardChange>) => void | Promise<void>, expired: (current: ReplayCursor) => void,
    idle: () => void) {
    const feed: Feed = this.feed = { sent: after.seq, writing: false };
    const end = () => { if (this.feed === feed) this.feed = undefined; };
    signal.addEventListener("abort", end, { once: true });
    this.log.follow(after, signal, ack, update => {
      feed.sent = update.seq;
      feed.fresh = this.entries.find(entry => entry.seq === update.seq)?.fresh;
      feed.writing = true;
      const write = deliver(update);
      if (!write) {
        feed.writing = false;
        return;
      }
      return write.finally(() => {
        feed.writing = false;
        if (this.feed === feed) idle();
      });
    }, current => {
      end();
      expired(current);
    });
  }

  affordable(cursor: ReplayCursor) {
    const { epoch, seq } = this.log.current;
    if (epoch !== cursor.epoch || cursor.seq > seq) return false;
    this.prune(0);
    if (seq - cursor.seq > BigInt(this.entries.length)) return false;
    let bytes = 0;
    for (const entry of this.entries) if (entry.seq > cursor.seq) bytes += entry.bytes;
    return bytes <= this.snapshotBytes;
  }

  dispose() {
    this.lifetime.abort();
    this.baselines.clear();
    clearTimeout(this.timer);
  }

  private prune(incoming: number) {
    const now = performance.now();
    while (this.entries.length && (this.entries[0]!.expires <= now
      || this.bytes + incoming > 256 * 1024 || (incoming && this.entries.length >= 128))) {
      const removed = this.entries.shift()!;
      this.bytes -= removed.bytes;
      this.log.pruneThrough(removed.seq);
    }
  }

  private schedule() {
    if (this.timer || !this.entries.length) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.prune(0);
      this.schedule();
    }, Math.max(1, Math.ceil(this.entries[0]!.expires - performance.now()))).unref();
  }
}
