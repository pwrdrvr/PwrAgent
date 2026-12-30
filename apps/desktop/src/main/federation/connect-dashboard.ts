import { createHash, randomBytes } from "node:crypto";
import { dashboardRemoteSlots, type ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { connectActionsVersion, connectInboxVersion } from "@pwragent/federation/pwf3-transport/connect-route";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { encodeCollectionPage } from "@pwragent/federation/pwf3/budget-encoder";
import { encodeCbor, failure } from "@pwragent/federation/pwf3/cbor";
import { record, seq, string, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { DashboardChange } from "@pwragent/shared/contracts/pwf3-registry";
import type { Baseline, Candidate, Contributor, DashboardHistory, Head } from "./connect-dashboard-history";
import type { FederationEventSubscription } from "@pwragent/shared/contracts/federation";
import { sanitizeMachineDisplayName } from "@pwragent/shared/connect-display-labels";
import {
  Pwf3CoreFeature, Pwf3PeerRole, Pwf3ProfileId as Profile, WireErrorCode as E,
  type CollectionRead, type CollectionResponse, type DetCbor, type Pwf3IpcResult,
} from "@pwragent/shared/contracts/pwf3";

// Signed viewers retain the first coverage map across every page. Reserve
// one entry for this gateway. Voice resolves the full catalog separately.
export interface DashboardGateway {
  local(): string;
  owners: ConnectBridge["summaryOwners"];
  dashboard?: ConnectBridge["dashboard"];
  // Live per-owner thread rights for this phone, and this computer's own
  // display names for owners it already lists.
  access?(phone: Session, includeSiblings?: boolean): ReadonlyMap<string, number>;
  labels?(): ReadonlyMap<string, string>;
  /** The CONNECT version this phone's calls to an owner can use, end to end. */
  version?(phone: Session, owner: string): number;
  threads?: ConnectBridge["ownerThreads"];
  listed?: ConnectBridge["listed"];
  discover?: ConnectBridge["discover"];
  summaryReader?: ConnectBridge["summaryReader"];
  // The links a detached phone had that are still there, or nothing once
  // its own pairing is gone.
  retained?(device: string, grants: bigint, owners: Readers): Readers | undefined;
  setEventSubscriptions?(consumer: string, subscriptions: readonly FederationEventSubscription[]): void;
}

type Result = Pwf3IpcResult<CollectionResponse>;
type Page = Extract<CollectionResponse, { kind: "Page" }>;
type Contribution = Extract<CollectionResponse, { kind: "Page" | "Unchanged" }>;
type Readers = NonNullable<ReturnType<DashboardGateway["owners"]>>;
type Position = { cursor?: Uint8Array; offset: number };
const cursorLifetime = 90000;
type Continuation = { token: Buffer; positions: ReadonlyMap<string, Position>; expires: number };
type Checkpoint = {
  next?: Continuation;
  // The last successful continuation can lose its reply, even at the end.
  // Keep only its input positions, never a prior checkpoint or any rows.
  replay?: Continuation & { limit: number; range: Uint8Array };
  grants: bigint;
  timer: NodeJS.Timeout;
  owners: Readers;
  rev: Buffer;
  silent: ReadonlySet<string>;
};
export type Binding = { partial?: boolean; owners: Readers; local: string; grants: bigint; profile: number | undefined;
  access: ReadonlyMap<string, number> | undefined; historyWindow?: boolean; services?: boolean };

function compare(a: Candidate, b: Candidate) {
  const order = compareHeads(a, b);
  if (order) return order;
  if (a.backend !== b.backend) return a.backend < b.backend ? -1 : 1;
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

function candidate(owner: string, row: DetCbor): Candidate {
  const fields = record(row);
  return { owner, time: seq(fields.get(8) ?? 0), backend: string(fields.get(17)), id: string(fields.get(1)) };
}

// The rows of one owner page, or nothing if the owner broke its own order.
function ranked(owner: string, page: Page) {
  const rows = page.items.map(item => candidate(owner, item));
  return rows.every((row, i) => !i || compare(rows[i - 1]!, row) < 0) ? rows : undefined;
}

function contributor(reply: Contribution, link: unknown, baseline?: Baseline): Contributor {
  const metadata = record(reply.metadata);
  const page = reply.kind === "Page" ? reply : baseline;
  return {
    link, state: metadata.get(1) === "complete" ? "included" : "catching-up", name: metadata.get(2),
    inbox: metadata.get(3), revision: Buffer.from(reply.collection_rev), count: page?.items.length ?? 0,
    next: page?.next_cursor && Buffer.from(page.next_cursor),
  };
}

function refused(code: E) {
  return code === E.ERR_SCOPE_DENIED || code === E.ERR_AUTH_FAILED || code === E.ERR_PEER_REVOKED;
}

// Such a phone drops the rows of an unlisted computer from its whole range
// at once. An older one keeps them until it has read that range again.
export function removable({ profile = 0 }: Binding) {
  return profile >= 6;
}

export function sameAuthority(a: Binding, b: Binding) {
  return a.local === b.local && a.grants === b.grants && a.profile === b.profile && a.historyWindow === b.historyWindow && a.services === b.services;
}

export function sameAccess(a: ReadonlyMap<string, number> | undefined, b: ReadonlyMap<string, number> | undefined) {
  if ((a?.size ?? 0) !== (b?.size ?? 0)) return false;
  if (a) for (const [id, grant] of a) if (b?.get(id) !== grant) return false;
  return true;
}

function allowed(phone: Session) {
  phone.refresh();
  return phone.authenticatedConnectIngress && phone.peerRole === Pwf3PeerRole.client
    && (phone.profiles?.get(Profile.NAVIGATION) ?? 0) >= 3 && (phone.profiles?.get(Profile.CONNECT) ?? 0) >= 2
    && (phone.receiveScopes & 3n) === 3n;
}

type Rank = { owner: string; source: Page | Baseline; index: number; time: bigint };

// At most one head per owner. Owners already order ties by backend and ID,
// so only time and owner are needed to choose the next row across links.
function rank(owner: string, source: Page | Baseline, index: number): Rank {
  const time = "times" in source ? source.times[index]! : seq(record(source.items[index]).get(8) ?? 0);
  return { owner, source, index, time };
}

function compareHeads(a: Pick<Rank, "time" | "owner">, b: Pick<Rank, "time" | "owner">) {
  if (a.time !== b.time) return a.time > b.time ? -1 : 1;
  return a.owner === b.owner ? 0 : a.owner < b.owner ? -1 : 1;
}

// Sorting the initial heads builds a heap. Advancing the winning owner
// can only lower its rank, so repair just that path after each pop.
function advance(heads: Rank[]) {
  const { owner, source, index } = heads[0]!;
  if (index + 1 < source.items.length) heads[0] = rank(owner, source, index + 1);
  else {
    const last = heads.pop()!;
    if (!heads.length) return;
    heads[0] = last;
  }
  let parent = 0;
  while (parent * 2 + 1 < heads.length) {
    let child = parent * 2 + 1;
    if (child + 1 < heads.length && compareHeads(heads[child + 1]!, heads[child]!) < 0) child++;
    if (compareHeads(heads[parent]!, heads[child]!) <= 0) break;
    [heads[parent], heads[child]] = [heads[child]!, heads[parent]!];
    parent = child;
  }
}

// A continuation retains positions only and must revalidate each owner.
export class ConnectDashboard {
  private readonly checkpoints = new Map<Session | DashboardHistory, Checkpoint>();
  private reading?: Promise<void>;

  get busy() { return !!this.reading; }
  get pendingRead() { return this.reading; }

  constructor(readonly gateway: DashboardGateway,
    private readonly local: (phone: Session, cursor: Uint8Array | undefined, signal: AbortSignal,
      knownRev?: Uint8Array) => Promise<Result>) {}

  binding(phone: Session): Binding | undefined {
    if (!allowed(phone)) return;
    const projection = this.gateway.dashboard?.(phone);
    const available = this.gateway.dashboard ? projection?.owners : this.gateway.owners(phone);
    if (!available) return;
    const partial = projection?.partial ?? available.size > dashboardRemoteSlots;
    const owners = partial && !projection ? new Map([...available].slice(0, dashboardRemoteSlots)) : available;
    const local = this.gateway.local();
    if (local && !available.has(local)) return { owners, partial, local, grants: phone.receiveScopes,
      profile: phone.profiles?.get(Profile.CONNECT), access: projection?.access ?? this.gateway.access?.(phone),
      services: !!((phone.features ?? 0n) & Pwf3CoreFeature.CORE_PHONE_OPERATIONS),
      historyWindow: !!((phone.features ?? 0n) & Pwf3CoreFeature.CORE_HISTORY_WINDOW) };
  }

  /** What a detached phone keeps: its own pairing and the links it had. */
  retained(device: string, prior: Binding): Binding | undefined {
    const owners = this.gateway.local() === prior.local
      ? this.gateway.retained?.(device, prior.grants, prior.owners) : undefined;
    return owners && { ...prior, owners };
  }

  // Check the phone's own authority and any rows about to be delivered.
  // Other computers may change without ending this phone's view.
  permits(phone: Session, binding: Binding, event?: DashboardChange) {
    const now = this.binding(phone);
    return !!now && sameAuthority(binding, now) && (!event || event.upserts.every(({ owner }) =>
      owner === now.local || now.owners.get(owner) === binding.owners.get(owner)));
  }

  close(phone: Session | DashboardHistory) {
    clearTimeout(this.checkpoints.get(phone)?.timer);
    this.checkpoints.delete(phone);
  }

  // With a set of owners, read only those and change only their rows in the
  // installed head.
  async read(phone: Session, request: CollectionRead, signal: AbortSignal, capture: (bytes: Uint8Array) => void,
    history?: DashboardHistory, only?: ReadonlySet<string>): Promise<Result> {
    if (!allowed(phone)) return failure(E.ERR_SCOPE_DENIED);
    if (this.busy) return failure(E.ERR_OVERLOADED_BUSY);
    const binding = this.binding(phone);
    if (!binding) return failure(E.ERR_SCOPE_DENIED);
    const { owners, local } = binding;
    const key = history ?? phone;
    const prior = request.cursor ? this.checkpoints.get(key) : undefined;
    const limit = request.page_limit ?? 50;
    const replay = request.cursor && prior?.replay?.token.equals(request.cursor) ? prior.replay : undefined;
    const start = replay ?? prior?.next;
    // Contributors alone decide whether a continuation is still current. It
    // neither reads nor waits for a computer that is not in the list.
    if (request.cursor && (!prior || !start || prior.grants !== binding.grants || start.expires <= performance.now()
      || !start.token.equals(request.cursor) || replay && replay.limit !== limit || !start.positions.has(local)
      || [...start.positions.keys()].some(id => id !== local && prior.owners.get(id) !== owners.get(id)))) {
      return failure(E.ERR_CURSOR_EXPIRED);
    }
    const ids = only ? [...only].filter(id => owners.has(id))
      : start ? [...start.positions.keys()] : [local, ...owners.keys()];
    const results = new Map<string, Result>();
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 4500);
    const upstream = AbortSignal.any(history ? [deadline.signal, signal, history.signal] : [deadline.signal, signal]);
    let next = 0;
    const worker = async () => {
      while (next < ids.length && !upstream.aborted && allowed(phone)) {
        const i = next++;
        const id = ids[i]!;
        const cursor = start?.positions.get(id)?.cursor;
        // A continuation can still be partway through the first owner
        // page. Never apply a head hint to any leg of a continuation.
        const known = prior ? undefined : history?.knownRevision(id);
        try {
          results.set(id, id === local ? await this.local(phone, cursor, upstream, known)
            : await owners.get(id)!(phone, 50, cursor, upstream, known));
        } catch {
          results.set(id, failure(deadline.signal.aborted ? E.ERR_DEADLINE_EXCEEDED : E.ERR_INTERNAL));
        }
      }
    };
    const idle = Promise.withResolvers<void>();
    this.reading = idle.promise;
    try {
      await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
      const incremental = removable(binding);
      // A refusal takes that owner's rows. An older phone cannot remove
      // them from every range, so it loses the whole retained epoch. Inspect
      // all completed legs before cancellation, checkpoint expiry or any
      // ordinary error.
      if (history) {
        for (const [id, result] of results) {
          if (result.ok || !history.includedOwner(id) || !refused(result.error.code)) continue;
          if (!incremental) {
            this.close(key);
            return failure(E.ERR_SCOPE_DENIED);
          }
          if (prior) history.refused.add(id);
        }
        if (history.refused.size) return failure(E.ERR_CURSOR_EXPIRED);
      }
      signal.throwIfAborted();
      const now = this.binding(phone);
      if (history?.signal.aborted || !now || !sameAuthority(binding, now)) {
        this.close(key);
        return failure(E.ERR_SCOPE_DENIED);
      }
      if (start && (start.expires <= performance.now() || this.checkpoints.get(key) !== prior)) {
        return failure(E.ERR_CURSOR_EXPIRED);
      }
      const pages = new Map<string, Contribution>();
      const silent = new Set(prior?.silent);
      for (const id of ids.sort()) {
        // This computer left or reconnected during the read. Its answer
        // belongs to a link that no longer exists.
        if (id !== local && now.owners.get(id) !== owners.get(id)) {
          if (prior) return failure(E.ERR_CURSOR_EXPIRED);
          continue;
        }
        const result = results.get(id) ?? failure(E.ERR_DEADLINE_EXCEEDED);
        if (!result.ok) {
          if (id === local) return result;
          if (result.error.code === E.ERR_CURSOR_EXPIRED) return failure(E.ERR_CURSOR_EXPIRED);
          // No owner identity or count before a successful authorization.
          if (refused(result.error.code)) continue;
          if (history?.includedOwner(id) && (prior || !incremental)) return failure(E.ERR_CURSOR_EXPIRED);
          silent.add(id);
          continue;
        }
        if (result.value.kind === "Unchanged") {
          if (prior || !history?.knownRevision(id)?.equals(result.value.collection_rev)) {
            return failure(E.ERR_INVALID_REQUEST);
          }
        } else if (result.value.kind !== "Page") return failure(E.ERR_INVALID_REQUEST);
        pages.set(id, result.value);
      }
      if (only) {
        const code = this.edit(phone, now, history!, pages, only, silent);
        const { epoch, seq } = history!.log.current;
        return code !== undefined ? failure(code) : { ok: true, value: {
          kind: "Unchanged", collection_rev: history!.revision!, resume_epoch: epoch, resume_seq: seq,
        } };
      }
      return this.merge(phone, now, pages, silent, limit, prior, replay, capture, history);
    } finally {
      clearTimeout(timer);
      this.reading = undefined;
      idle.resolve();
    }
  }

  // Coverage, revision and metadata always describe the same contributors.
  private describe(phone: Session, { partial, access, owners, local, profile = 0, historyWindow, services }: Binding,
    contributors: Head["contributors"], silent: ReadonlySet<string>) {
    const coverage: DetCbor[] = [];
    const detailed = profile >= 5;
    const labels = detailed ? this.gateway.labels?.() : undefined;
    const version = (id: string) => {
      // Only a phone on v7 knows the field. Its absence means older calls only.
      const shared = access?.has(id) ? this.gateway.version?.(phone, id) ?? 0 : 0;
      return shared >= connectActionsVersion ? shared : undefined;
    };
    const digest = createHash("sha256");
    for (const [id, { state, revision, inbox }] of [...contributors].sort(([a], [b]) => a < b ? -1 : 1)) {
      const shown = (partial || silent.size) && id === local ? "catching-up" : state;
      const safeLabel = detailed && id !== local
        ? sanitizeMachineDisplayName(labels?.get(id), { instanceId: id })
        : undefined;
      const grant = access?.get(id);
      const entry = detailed && id !== local ? tuple(id, shown, grant === undefined ? undefined : grant & 7, safeLabel, version(id)) : tuple(id, shown);
      if (profile >= connectInboxVersion && inbox) entry.set(6, inbox);
      // Link readers have connection lifetime. A replacement owner must
      // prove support again, even if its dashboard rows have not changed.
      if (historyWindow && detailed && access?.has(id) && owners.get(id)?.historyWindow) entry.set(7, true);
      if (services && detailed && grant && (grant & ~15)) entry.set(8, grant & ~15);
      coverage.push(entry);
      digest.update(encodeCbor([entry, revision]));
    }
    const localName = sanitizeMachineDisplayName(contributors.get(local)!.name, { instanceId: local });
    const metadata = profile >= 3 ? tuple(coverage, 90, local, localName) : tuple(coverage, 90);
    return { rev: digest.digest(), metadata };
  }

  private checkpoint(key: Session | DashboardHistory, token: Buffer | undefined, positions: ReadonlyMap<string, Position>,
    entry: Omit<Checkpoint, "timer" | "next">) {
    this.close(key);
    if (!token && !entry.replay) return;
    const next = token ? { token, positions, expires: performance.now() + cursorLifetime } : undefined;
    if (this.checkpoints.size >= 8) this.close(this.checkpoints.keys().next().value!);
    const timer = setTimeout(() => {
      if (this.checkpoints.get(key)?.timer === timer) this.close(key);
    }, next ? cursorLifetime : Math.ceil(entry.replay!.expires - performance.now())).unref();
    this.checkpoints.set(key, { ...entry, next, timer });
  }

  // Rewrite the installed head for the computers that changed. Every other
  // row is already on the phone, so it is neither read nor sent again and
  // this can disclose nothing about its owner.
  edit(phone: Session, binding: Binding, history: DashboardHistory, pages: ReadonlyMap<string, Contribution> = new Map(),
    read: ReadonlySet<string> = history.refused, late: ReadonlySet<string> = new Set()): E | undefined {
    const { head } = history;
    if (!head) return;
    const { owners, local } = binding;
    const contributors = new Map(head.contributors);
    for (const [id, { link }] of head.contributors) {
      if (id !== local && (owners.get(id) !== link || read.has(id) && !pages.has(id))) contributors.delete(id);
    }
    const silent = new Set([...head.silent].filter(id => owners.has(id) && !read.has(id)));
    for (const id of late) silent.add(id);
    let { end } = head;
    const changed = new Map<string, Page>();
    const items = new Map<Candidate, DetCbor>();
    for (const [id, page] of pages) {
      if (page.kind !== "Page") continue;
      const rows = ranked(id, page);
      if (!rows || !rows.length && page.next_cursor) return E.ERR_INVALID_REQUEST;
      changed.set(id, page);
      contributors.set(id, contributor(page, owners.get(id)));
      for (const [index, row] of rows.entries()) items.set(row, tuple(id, page.items[index]));
      const last = rows.at(-1);
      if (page.next_cursor && last && (!end || compare(last, end) < 0)) end = last;
    }
    const kept = head.rows.filter(row => contributors.has(row.owner) && !changed.has(row.owner));
    let rows = [...kept, ...items.keys()].sort(compare);
    // Rows past this point could have unseen rows of another owner between.
    if (end) rows = rows.filter(row => compare(row, end!) <= 0);
    if (rows.length > head.limit) {
      rows.length = head.limit;
      end = rows.at(-1);
    }
    const positions = new Map<string, Position>();
    let more = false;
    for (const [id, { count, next }] of contributors) {
      const offset = rows.reduce((sum, row) => sum + Number(row.owner === id), 0);
      if (offset < count || next) more = true;
      positions.set(id, offset === count && next ? { cursor: next, offset: 0 } : { offset });
    }
    const { rev, metadata } = this.describe(phone, binding, contributors, silent);
    history.head = { ...head, silent };
    if (history.holds(rev, contributors)) return;
    const token = more ? randomBytes(32) : undefined;
    // Stay short until a read fills the page, however many computers leave.
    const short = more && (history.short || rows.length < head.rows.length);
    const code = history.commit({ ...head, contributors, rows, silent, end: more ? end : undefined },
      items, rev, metadata, token);
    if (code !== undefined) return code;
    history.short = short;
    history.update(new Map([...changed].filter(([id]) => owners.get(id)?.supportsKnownRev !== false)));
    this.checkpoint(history, token, positions, { grants: binding.grants, owners, rev, silent });
  }

  private merge(phone: Session, binding: Binding, contributions: ReadonlyMap<string, Contribution>, silent: ReadonlySet<string>,
    limit: number, prior: Checkpoint | undefined, replay: Checkpoint["replay"],
    capture: (bytes: Uint8Array) => void, history?: DashboardHistory): Result {
    const { owners, local, grants } = binding;
    const contributors = new Map([...contributions].map(([id, page]) => [id, contributor(page,
      id === local ? undefined : owners.get(id), history?.baseline(id, page.collection_rev))]));
    const { rev, metadata } = this.describe(phone, binding, contributors, silent);
    if (prior && !prior.rev.equals(rev)) return failure(E.ERR_CURSOR_EXPIRED);
    const cursor = history?.log.current;
    // Only a background head refresh can have an installed revision and
    // no continuation. Every owner has reauthorized its revision above.
    // Leave the live cursor and any later-page checkpoint untouched.
    if (!prior && cursor && history?.holds(rev, contributors)) {
      return { ok: true, value: {
        kind: "Unchanged", collection_rev: rev, resume_epoch: cursor.epoch, resume_seq: cursor.seq,
      } };
    }
    const start = replay ?? prior?.next;
    const positions = new Map<string, Position>();
    const rows: Candidate[] = [];
    const pages = new Map<string, Page | Baseline>();
    const heads: Rank[] = [];
    for (const [id, reply] of contributions) {
      const page = reply.kind === "Page" ? reply : history?.baseline(id, reply.collection_rev);
      if (!page) return failure(E.ERR_CURSOR_EXPIRED);
      pages.set(id, page);
      const position = { offset: 0, ...start?.positions.get(id) };
      positions.set(id, position);
      if (position.offset > page.items.length) return failure(E.ERR_CURSOR_EXPIRED);
      if (!("times" in page) && !ranked(id, page)) return failure(E.ERR_INVALID_REQUEST);
      if (position.offset < page.items.length) heads.push(rank(id, page, position.offset));
      else if (page.next_cursor) return failure(E.ERR_INVALID_REQUEST);
    }
    heads.sort(compareHeads);
    const items: DetCbor[] = [];
    // Let the encoder stop the merge at either limit. Only the admitted
    // prefix advances positions, excluding the first row that did not fit.
    function* rankedItems() {
      while (heads.length) {
        const { owner, source, index } = heads[0]!;
        const item = "times" in source ? history!.restore(source, index) : source.items[index]!;
        rows.push(candidate(owner, item));
        const entry = tuple(owner, item);
        items.push(entry);
        yield entry;
        // A byte-truncated owner's next unseen row could precede all other heads.
        if (index + 1 === source.items.length && source.next_cursor) break;
        advance(heads);
      }
    }
    let page!: Page;
    const token = replay ? prior?.next?.token : randomBytes(32);
    let more = false;
    const encoded = encodeCollectionPage(rankedItems(), count => {
      items.length = count;
      for (const { owner } of rows.slice(0, count)) positions.get(owner)!.offset++;
      for (const [owner, position] of positions) {
        const source = pages.get(owner)!;
        if (position.offset < source.items.length) more = true;
        else if (source.next_cursor) {
          position.cursor = Buffer.from(source.next_cursor);
          position.offset = 0;
          more = true;
        }
      }
      const range = createHash("sha256").update(rev);
      for (const { owner, backend, id } of rows.slice(0, count)) range.update(encodeCbor([owner, backend, id]));
      page = {
        kind: "Page", items, metadata, collection_rev: rev,
        resume_epoch: cursor?.epoch ?? rev.readBigUInt64BE(), resume_seq: cursor?.seq ?? 0n, range_rev: range.digest(),
        baseline_token: randomBytes(16), next_cursor: more ? token : undefined,
      };
      return page;
    }, limit, undefined, metadata);
    if (!encoded.ok) return encoded;
    const key = history ?? phone;
    if (history && !prior) {
      const shown = rows.slice(0, page.items.length);
      const code = history.install(page, encoded.value.bytes.length,
        { contributors, rows: shown, end: page.next_cursor && shown.at(-1), silent, limit });
      if (code !== undefined) return failure(code);
      // A v2 link contributes rows but always returns a full page. Leave
      // the bounded cache for the local index and conditional owner links.
      history.retain(new Map([...pages].filter(([id]) => id === local || owners.get(id)?.supportsKnownRev !== false)));
    }
    if (replay) {
      // Return the same successor even if the first reply eventually arrives.
      // A retry neither advances the checkpoint nor renews either deadline.
      if (more !== !!prior?.next || !Buffer.from(page.range_rev).equals(replay.range)) return failure(E.ERR_CURSOR_EXPIRED);
    } else {
      const last = history && prior?.next ? { ...prior.next, limit, range: page.range_rev } : undefined;
      this.checkpoint(key, more ? token : undefined, positions, { grants, owners, rev, silent, replay: last });
    }
    capture(encoded.value.bytes);
    return { ok: true, value: page };
  }
}
