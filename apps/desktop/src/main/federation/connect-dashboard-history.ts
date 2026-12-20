import { createHash } from "node:crypto";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { body, record, seq } from "@pwragent/federation/pwf3-navigation/wire";
import { ReplayLog, type ReplayCursor } from "@pwragent/federation/pwf3-transport/replay-log";
import type { CollectionResponse } from "@pwragent/shared/contracts/pwf3";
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

function key({ owner, summary }: DashboardItem) {
  return { owner, backend: summary.backend, threadId: summary.threadId };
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
  private readonly entries: { seq: bigint; expires: number; bytes: number }[] = [];
  private timer?: NodeJS.Timeout;
  private bytes = 0;
  private snapshotBytes = 0;
  private hashes = new Map<string, Buffer>();
  private included = new Set<string>();
  revision?: Buffer;
  private readonly lifetime = new AbortController();
  get signal() { return this.lifetime.signal; }

  // Missing contributors might have denied the device. Do not replay
  // formerly visible rows, including changes preceding a removal.
  includedOwner(owner: string) {
    return this.included.has(owner);
  }

  install(page: Page, snapshotBytes: number) {
    if (this.revision?.equals(page.collection_rev)) return true;
    const metadata = decodeValue(dashboardMetadata, page.metadata);
    const owners = new Set(metadata.coverage.map(c => c.owner));
    const hashes = new Map<string, Buffer>();
    const order: DashboardChange["order"] = [];
    const upserts: DashboardItem[] = [];
    for (const row of page.items) {
      const item = decodeValue(dashboardItem, row);
      const identity = key(item);
      const id = JSON.stringify([identity.owner, identity.backend, identity.threadId]);
      const digest = createHash("sha256").update(encodeCbor(row)).digest();
      if (!this.hashes.get(id)?.equals(digest)) upserts.push(item);
      hashes.set(id, digest);
      order.push(identity);
    }
    const initial = !this.revision;
    this.revision = Buffer.from(page.collection_rev);
    this.hashes = hashes;
    this.included = owners;
    this.snapshotBytes = snapshotBytes;
    if (initial) return true;
    const event: DashboardChange = {
      order, upserts, collectionRev: page.collection_rev, metadata,
      ...page.next_cursor ? { nextCursor: page.next_cursor } : {},
    };
    const { epoch, seq } = this.log.current;
    const bytes = encodeCbor(encodeValue(batch, {
      subId: 0xffffffff, epoch, baseSeq: seq, newSeq: seq + 1n, events: [event],
    })).length;
    if (bytes > 65536) return false;
    this.prune(bytes);
    this.entries.push({ seq: seq + 1n, expires: performance.now() + 90000, bytes });
    this.bytes += bytes;
    this.schedule();
    this.log.append(event);
    return true;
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
