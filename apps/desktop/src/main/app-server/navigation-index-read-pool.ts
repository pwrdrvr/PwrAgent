import { ArchiveDisplayDemand } from "./archive-display-demand";
import { listingDiagnostics } from "../diagnostics/listing-diagnostics";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { navigationQuerySnapshotAuxiliaryBytes, navigationQuerySnapshotSharedThreads, navigationQuerySnapshotToken,
  navigationQuerySnapshotTrayBytes, releaseNavigationQuerySnapshotProjection, setNavigationQuerySnapshotTrayBudget } from "@pwragent/owner-core/navigation-query-projection";

export const NAVIGATION_RETAINED_BYTE_BUDGET = 8 * 1024 * 1024;

/** Measure only enough of a snapshot to admit it. Native JSON serialization
 * runs on bounded row batches, avoiding one full temporary snapshot string.
 * The shell includes empty-array brackets; batches add contents and commas.
 * Every retained snapshot is charged exactly its original JSON UTF-8 size.
 */
function rowBytes(rows: readonly unknown[], start = 0, remaining = NAVIGATION_RETAINED_BYTE_BUDGET): number {
  let bytes = 0;
  for (let offset = start; offset < rows.length; offset += 128) {
    bytes += Buffer.byteLength(JSON.stringify(rows.slice(offset, offset + 128))) - 2 + (offset ? 1 : 0);
    if (bytes > remaining) break;
  }
  return bytes;
}

export function retainedIndexBytes(index: NavigationQueryIndex, sharedRows: number, budget: number,
  sizeRows: (rows: readonly unknown[], start: number, remaining: number) => number = rowBytes,
  sharedDirectories?: ReadonlySet<unknown>): number {
  let bytes = Buffer.byteLength(JSON.stringify({
    ...index,
    threads: [],
    directories: [],
    inputRequestThreadKeys: [],
    ...(index.approvalRequestThreadKeys ? { approvalRequestThreadKeys: [] } : {}),
    ...(index.userInputRequestThreadKeys ? { userInputRequestThreadKeys: [] } : {}),
    ...(index.openQuestionThreadKeys ? { openQuestionThreadKeys: [] } : {}),
    ...(index.stacks ? { stacks: [] } : {}),
  }));
  for (const [offset, stack] of (index.stacks ?? []).entries()) {
    if (bytes > budget) break;
    const { layers, ...header } = stack;
    bytes += Buffer.byteLength(JSON.stringify({ ...header, layers: [] })) + (offset ? 1 : 0);
    if (bytes <= budget) bytes += sizeRows(layers, 0, budget - bytes);
  }
  if (bytes <= budget) bytes += sizeRows(index.threads, sharedRows, budget - bytes);
  if (bytes <= budget) {
    const directories = sharedDirectories
      ? index.directories.filter((directory) => !sharedDirectories.has(directory))
      : index.directories;
    if (directories.length) bytes += sizeRows(directories, 0, budget - bytes);
  }
  if (bytes <= budget && index.inputRequestThreadKeys) bytes += rowBytes([...index.inputRequestThreadKeys], 0, budget - bytes);
  if (bytes <= budget && index.approvalRequestThreadKeys) bytes += rowBytes([...index.approvalRequestThreadKeys], 0, budget - bytes);
  if (bytes <= budget && index.userInputRequestThreadKeys) bytes += rowBytes([...index.userInputRequestThreadKeys], 0, budget - bytes);
  if (bytes <= budget && index.openQuestionThreadKeys) bytes += rowBytes([...index.openQuestionThreadKeys], 0, budget - bytes);
  return bytes;
}

/**
 * Gives readers to a waiting follow-up if this scan was overtaken. A stage
 * that observes its abort signal can opt into hand-off while it is running.
 */
export type NavigationIndexCheckpoint = (canHandOffWhileRunning?: () => boolean) => void;
type Load = (signal: AbortSignal, checkpoint: NavigationIndexCheckpoint, previous: () => NavigationQueryIndex | undefined,
  limitReuseTo: (key: string, index: NavigationQueryIndex) => void, display: ArchiveDisplayDemand) => Promise<NavigationQueryIndex>;
type Member = { pending: Pending; display?: ArchiveDisplayDemand };
type Pending = {
  display: ArchiveDisplayDemand;
  projection: boolean;
  controller: AbortController;
  members: Set<Member>;
  version?: string;
  retentionMs: number;
  reuseUntil?: number;
  /** A change landed after this scan began. Its readers still get it. */
  stale: boolean;
  /** It took readers from an overtaken scan, so it finishes no matter what. */
  inherited: boolean;
  canHandOffWhileRunning?: () => boolean;
  started: boolean;
  load: Load;
  promise: Promise<NavigationQueryIndex>;
  settle?: { resolve: (index: NavigationQueryIndex) => void; reject: (error: unknown) => void };
};
type Slot = { current?: Pending; next?: Pending };

type Charge = { bytes: number; leases: number };
type ThreadCharge = Charge & { rows: NonNullable<ReturnType<typeof navigationQuerySnapshotSharedThreads>> };

class HandOff extends Error {}

/**
 * Shared physical reads with optional short, version-keyed, byte-bounded reuse.
 *
 * A change during a scan never fails or restarts it. It only stops later
 * readers from joining; they wait for one queued follow-up, which every
 * reader that arrives meanwhile shares. A key has at most one scan running
 * and one queued, however many changes land.
 *
 * An overtaken scan finishes for its readers unless it reaches a checkpoint
 * or is in a cancellable stage when a follow-up has readers. It then hands
 * its readers to that follow-up and stops. A scan that receives readers this
 * way never hands them on, so a reader waits for at most two scans.
 */
export class NavigationIndexReadPool {
  // A projection passes its scan signal to every nested read. Keep those reads
  // in the same owner generation even when a queued loader starts after reset.
  private readonly scanSlots = new WeakMap<AbortSignal, Map<string, Slot>>();
  private slots = new Map<string, Slot>();
  private readonly physical = new Set<Pending>();
  private readers = 0;
  private readonly retained = new Map<string, { index: NavigationQueryIndex; backing: Charge; threads?: ThreadCharge; completedAt: number; expires: number;
    discardAt: number; timer: ReturnType<typeof setTimeout>; owner: Pending }>();
  private readonly collectionBytes = new WeakMap<readonly unknown[], { start: number; bytes: number }>();
  private retainedBytes = 0;

  constructor(private readonly retentionMs = 0, private readonly revalidationMs = retentionMs) {}

  private evict(key: string): void {
    const entry = this.retained.get(key);
    if (!entry) return;
    this.retained.delete(key);
    if (--entry.backing.leases === 0) {
      this.retainedBytes -= entry.backing.bytes;
      setNavigationQuerySnapshotTrayBudget(entry.index, 0);
    }
    if (entry.threads && --entry.threads.leases === 0) this.retainedBytes -= entry.threads.bytes;
    clearTimeout(entry.timer);
    entry.owner.controller.abort();
    this.distributeTrayBudget();
  }

  private stopServing(key: string): void {
    const entry = this.retained.get(key);
    if (!entry || !entry.expires) return;
    const remaining = entry.discardAt - Date.now();
    if (remaining <= 0 || this.revalidationMs <= this.retentionMs || !navigationQuerySnapshotToken(entry.index)) {
      this.evict(key);
      return;
    }
    // The old inventory can certify identical backing in a fresh scan.
    // It cannot answer reads or keep its source subscription alive.
    entry.expires = 0;
    entry.owner.controller.abort();
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this.evict(key), remaining);
    entry.timer.unref?.();
  }

  private retain(key: string, index: NavigationQueryIndex, owner: Pending): void {
    if (!owner.retentionMs || owner.stale || owner.controller.signal.aborted) return;
    // Owner and viewer leases have independent generations and lifetimes.
    // Charge only certified identical objects together, including the native
    // row prefix when the viewer has appended pins. At most eight live keys.
    const rows = navigationQuerySnapshotSharedThreads(index);
    const sizeRows = (collection: readonly unknown[], start: number, remaining: number): number => {
      if (!rows) return rowBytes(collection, start, remaining);
      const cached = this.collectionBytes.get(collection);
      if (cached?.start === start) return cached.bytes;
      const bytes = rowBytes(collection, start, remaining);
      if (bytes <= remaining) this.collectionBytes.set(collection, { start, bytes });
      return bytes;
    };
    const entries = rows ? [...this.retained.values()] : [];
    const threads = rows ? entries.find((entry) => entry.threads?.rows === rows)?.threads
      ?? { rows, bytes: sizeRows(rows, 0, NAVIGATION_RETAINED_BYTE_BUDGET), leases: 0 } : undefined;
    const prefixBytes = threads?.bytes ?? 0;
    if (prefixBytes > NAVIGATION_RETAINED_BYTE_BUDGET) return;
    let backing = entries.find((entry) => entry.index === index)?.backing;
    if (!backing) {
      let bytes = retainedIndexBytes(index, rows?.length ?? 0, NAVIGATION_RETAINED_BYTE_BUDGET - prefixBytes, sizeRows);
      if (prefixBytes + bytes > NAVIGATION_RETAINED_BYTE_BUDGET) return;
      const auxiliaryBytes = navigationQuerySnapshotAuxiliaryBytes(index);
      if (prefixBytes + bytes + auxiliaryBytes > NAVIGATION_RETAINED_BYTE_BUDGET) {
        releaseNavigationQuerySnapshotProjection(index);
      } else bytes += auxiliaryBytes;
      backing = { bytes, leases: 0 };
    }
    const now = Date.now();
    const expires = Math.min(now + owner.retentionMs, owner.reuseUntil ?? Infinity);
    if (expires <= now) return;
    if (backing.leases++ === 0) this.retainedBytes += backing.bytes;
    if (threads && threads.leases++ === 0) this.retainedBytes += threads.bytes;
    this.evict(key);
    while (this.retained.size >= 8 || this.retainedBytes > NAVIGATION_RETAINED_BYTE_BUDGET) {
      const comparisonOnly = [...this.retained].find(([, entry]) => entry.expires <= now);
      this.evict(comparisonOnly?.[0] ?? this.retained.keys().next().value!);
    }
    const timer = setTimeout(() => this.stopServing(key), expires - now);
    timer.unref?.();
    this.retained.set(key, { index, backing, threads, completedAt: now, expires,
      discardAt: now + this.revalidationMs + owner.retentionMs - this.retentionMs, timer, owner });
    this.distributeTrayBudget();
  }

  private distributeTrayBudget(): void {
    if (!this.retained.size) return;
    const indexes = new Set([...this.retained.values()].map(({ index }) => index));
    // Base entries get first claim on the pool. Any shrink reclaims optional
    // trays before it can affect base admission or eviction.
    const share = Math.max(0, Math.floor((NAVIGATION_RETAINED_BYTE_BUDGET - this.retainedBytes) / indexes.size));
    for (const index of indexes) setNavigationQuerySnapshotTrayBudget(index, share);
  }

  retainedUsage(): { entries: number; bytes: number } {
    const indexes = new Set([...this.retained.values()].map(({ index }) => index));
    let bytes = this.retainedBytes;
    for (const index of indexes) bytes += navigationQuerySnapshotTrayBytes(index);
    return { entries: this.retained.size, bytes };
  }

  /** Detach outgoing scans without rejecting their readers or retaining late results. */
  reset(): void {
    this.slots = new Map();
    for (const key of this.retained.keys()) this.evict(key);
  }

  /** A change landed: the running scan stops admitting readers. */
  invalidate(key: string, signal?: AbortSignal): void {
    const slots = (signal && this.scanSlots.get(signal)) ?? this.slots;
    const current = slots.get(key)?.current;
    if (current) current.stale = true;
    if (slots === this.slots) this.stopServing(key);
  }

  private start(slots: Map<string, Slot>, key: string, slot: Slot, owned: Pending): void {
    this.scanSlots.set(owned.controller.signal, slots);
    owned.started = true;
    slot.current = owned;
    if (!owned.projection) this.physical.add(owned);
    const settle = owned.settle!;
    owned.settle = undefined;
    const checkpoint: NavigationIndexCheckpoint = (canHandOffWhileRunning) => {
      if (owned.stale && !owned.inherited && slot.next?.members.size) {
        listingDiagnostics.record(stage, "overtaken");
        throw new HandOff();
      }
      owned.canHandOffWhileRunning = canHandOffWhileRunning;
    };
    const stage = owned.projection ? "viewer-index" : "index";
    const previous = () => {
      if (slots !== this.slots) return;
      const entry = this.retained.get(key);
      if (entry && entry.discardAt > Date.now()) return entry.index;
    };
    // A derived snapshot cannot serve past the lease of the backing it read.
    const limitReuseTo = (dependencyKey: string, index: NavigationQueryIndex) => {
      if (slots !== this.slots) return;
      const entry = this.retained.get(dependencyKey);
      owned.reuseUntil = Math.min(owned.reuseUntil ?? Infinity, entry?.index === index ? entry.expires : 0);
    };
    const traced = listingDiagnostics.trace(stage, {}, () => owned.load(owned.controller.signal, checkpoint, previous, limitReuseTo, owned.display));
    listingDiagnostics.remember(owned.promise, traced);
    traced.then((index) => {
      try {
        if (slots === this.slots && !owned.stale) this.retain(key, index, owned);
        settle.resolve(index);
      } catch (error) {
        settle.reject(error);
      }
    }, (error: unknown) => {
      if (!(error instanceof HandOff) || !owned.members.size) return settle.reject(error);
      // The follow-up's own readers may have left since the checkpoint.
      const next = slot.next ??= this.create(owned.load, owned.version, owned.projection, owned.retentionMs);
      for (const member of owned.members) {
        member.pending = next;
        member.display?.bind(next.display.request);
        next.members.add(member);
      }
      owned.members.clear();
      // Nobody reads this scan now; end its lifetime and event listener.
      owned.stale = true;
      owned.controller.abort();
      next.inherited = true;
      next.promise.then(settle.resolve, settle.reject);
      listingDiagnostics.link(stage, "coalesced", next.promise);
    }).finally(() => {
      this.physical.delete(owned);
      if (slot.current === owned) slot.current = undefined;
      const next = slot.next;
      slot.next = undefined;
      if (next) this.start(slots, key, slot, next);
      else if (!slot.current && slots.get(key) === slot) slots.delete(key);
    });
  }

  private create(load: Load, version: string | undefined, projection: boolean, retentionMs: number): Pending {
    const members = new Set<Member>();
    // A queued scan (including a nested projection's source) takes demand
    // from its surviving readers when it binds to the provider.
    const display = new ArchiveDisplayDemand(() => {
      for (const member of members) {
        const caller = member.display?.currentCaller;
        if (caller !== undefined) return caller;
      }
    });
    const owned: Pending = { display, projection, controller: new AbortController(), members, version, retentionMs, stale: false, inherited: false,
      started: false, load, promise: undefined as unknown as Promise<NavigationQueryIndex> };
    owned.promise = new Promise<NavigationQueryIndex>((resolve, reject) => { owned.settle = { resolve, reject }; });
    // A reader that leaves sees its own rejection; no one else awaits this.
    owned.promise.catch(() => undefined);
    return owned;
  }

  /** Derived viewer work shares reader/retention budgets but consumes no
   * physical source slot: its nested owner read owns that admission.
   */
  read(key: string, load: Load, signal?: AbortSignal, version?: string, kind: "source" | "projection" = "source",
    retentionMs = this.retentionMs, display?: ArchiveDisplayDemand): Promise<NavigationQueryIndex> {
    signal?.throwIfAborted();
    const projection = kind === "projection";
    const stage = projection ? "viewer-index" : "index";
    const slots = (signal && this.scanSlots.get(signal)) ?? this.slots;
    const retained = slots === this.slots ? this.retained.get(key) : undefined;
    const now = Date.now();
    if (retained && retained.owner.version === version && retained.expires > now) {
      if (retained.completedAt + retentionMs > now) {
        listingDiagnostics.link(stage, "cache-hit", retained.owner.promise);
        display?.bind(retained.owner.display.request);
        return Promise.resolve(retained.index);
      }
    } else if (retained) {
      this.stopServing(key);
    }
    if (this.readers >= 256) return Promise.reject(new Error("Navigation index consumer admission is full."));
    let slot = slots.get(key);
    let owned: Pending;
    const current = slot?.current;
    if (slot && current && !current.stale && current.version === version) {
      owned = current;
      listingDiagnostics.link(stage, "coalesced", owned.promise);
    } else if (slot && current) {
      // The running scan predates this reader's changes, durable or evented.
      // Share the one follow-up; it has not read anything yet, so it takes
      // the latest version.
      current.stale = true;
      owned = slot.next ??= this.create(load, version, projection, retentionMs);
      owned.version = version;
      listingDiagnostics.link(stage, "coalesced", owned.promise);
    } else {
      if (!projection && this.physical.size >= 8) return Promise.reject(new Error("Navigation index source admission is full."));
      slot = {};
      slots.set(key, slot);
      owned = this.create(load, version, projection, retentionMs);
      this.start(slots, key, slot, owned);
    }
    owned.retentionMs = Math.max(owned.retentionMs, retentionMs);
    const ownedSlot = slot;
    display?.bind(owned.display.request);
    const member: Member = { pending: owned, display };
    owned.members.add(member);
    if (owned === ownedSlot.next && current && !current.inherited && !current.controller.signal.aborted && current.canHandOffWhileRunning?.()) {
      listingDiagnostics.record(stage, "overtaken");
      current.controller.abort(new HandOff());
    }
    this.readers += 1;
    return new Promise((resolve, reject) => {
      let settled = false;
      const release = (): boolean => {
        if (settled) return false;
        settled = true;
        signal?.removeEventListener("abort", abort);
        this.readers -= 1;
        // A hand-off may have moved this reader to the follow-up.
        const pending = member.pending;
        pending.members.delete(member);
        if (!pending.members.size) {
          if (!pending.started) {
            if (ownedSlot.next === pending) ownedSlot.next = undefined;
          } else if (this.retained.get(key)?.owner !== pending) {
            pending.stale = true;
            pending.controller.abort();
          }
        }
        return true;
      };
      const abort = (): void => { if (release()) {
        listingDiagnostics.link(stage, "cancel", member.pending.promise);
        reject(signal?.reason ?? new Error("Navigation index read cancelled."));
      } };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      owned.promise.then((index) => { if (release()) resolve(index); }, (error) => { if (release()) reject(error); });
    });
  }

  usage(): { physical: number; readers: number } { return { physical: this.physical.size, readers: this.readers }; }
}
