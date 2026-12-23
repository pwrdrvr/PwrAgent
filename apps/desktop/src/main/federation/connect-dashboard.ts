import { createHash, randomBytes } from "node:crypto";
import type { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { encodeCollectionPage } from "@pwragent/federation/pwf3/budget-encoder";
import { encodeCbor, failure } from "@pwragent/federation/pwf3/cbor";
import { record, seq, string, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import type { Baseline, DashboardHistory } from "./connect-dashboard-history";
import type { FederationEventSubscription } from "@pwragent/shared/contracts/federation";
import {
  Pwf3PeerRole, Pwf3ProfileId as Profile, WireErrorCode as E,
  type CollectionRead, type CollectionResponse, type DetCbor, type Pwf3IpcResult,
} from "@pwragent/shared/contracts/pwf3";

export interface DashboardGateway {
  local(): string;
  owners: ConnectBridge["summaryOwners"];
  // Live per-owner thread rights for this phone, and this computer's own
  // display names for owners it already lists.
  access?(phone: Session): ReadonlyMap<string, number>;
  labels?(): ReadonlyMap<string, string>;
  threads?: ConnectBridge["ownerThreads"];
  retained?(device: string, grants: bigint, owners: Readers): boolean;
  setEventSubscriptions?(consumer: string, subscriptions: readonly FederationEventSubscription[]): void;
}

type Result = Pwf3IpcResult<CollectionResponse>;
type Page = Extract<CollectionResponse, { kind: "Page" }>;
type Contribution = Extract<CollectionResponse, { kind: "Page" | "Unchanged" }>;
type Readers = NonNullable<ReturnType<DashboardGateway["owners"]>>;
type Position = { cursor?: Uint8Array; offset: number };
type Checkpoint = {
  token: Buffer;
  grants: bigint;
  timer: NodeJS.Timeout;
  expires: number;
  owners: Readers;
  rev: Buffer;
  positions: Map<string, Position>;
};
type Candidate = { owner: string; time: bigint; backend: string; id: string };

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

function sameLinks(a: Readers, b: Readers | undefined) {
  if (!b || a.size !== b.size) return false;
  for (const [id, reader] of a) if (reader !== b.get(id)) return false;
  return true;
}

function sameAccess(a: ReadonlyMap<string, number> | undefined, b: ReadonlyMap<string, number> | undefined) {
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

type Head = { owner: string; source: Page | Baseline; index: number; time: bigint };

// At most one head per owner. Owners already order ties by backend and ID,
// so only time and owner are needed to choose the next row across links.
function head(owner: string, source: Page | Baseline, index: number): Head {
  const time = "times" in source ? source.times[index]! : seq(record(source.items[index]).get(8) ?? 0);
  return { owner, source, index, time };
}

function compareHeads(a: Pick<Head, "time" | "owner">, b: Pick<Head, "time" | "owner">) {
  if (a.time !== b.time) return a.time > b.time ? -1 : 1;
  return a.owner === b.owner ? 0 : a.owner < b.owner ? -1 : 1;
}

// Sorting the initial heads builds a heap. Advancing the winning owner
// can only lower its rank, so repair just that path after each pop.
function advance(heads: Head[]) {
  const { owner, source, index } = heads[0]!;
  if (index + 1 < source.items.length) heads[0] = head(owner, source, index + 1);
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

  binding(phone: Session) {
    if (!allowed(phone)) return;
    const owners = this.gateway.owners(phone);
    const local = this.gateway.local();
    if (owners && local && !owners.has(local)) return { owners, local, grants: phone.receiveScopes,
      profile: phone.profiles?.get(Profile.CONNECT), access: this.gateway.access?.(phone) };
  }

  matches(phone: Session, binding: { owners: Readers; local: string; grants: bigint; profile: number | undefined;
    access: ReadonlyMap<string, number> | undefined }) {
    return allowed(phone) && phone.receiveScopes === binding.grants
      && binding.profile === phone.profiles?.get(Profile.CONNECT)
      && this.gateway.local() === binding.local && sameLinks(binding.owners, this.gateway.owners(phone))
      && sameAccess(binding.access, this.gateway.access?.(phone));
  }

  close(phone: Session | DashboardHistory) {
    clearTimeout(this.checkpoints.get(phone)?.timer);
    this.checkpoints.delete(phone);
  }

  async read(phone: Session, request: CollectionRead, signal: AbortSignal, capture: (bytes: Uint8Array) => void,
    history?: DashboardHistory): Promise<Result> {
    if (!allowed(phone)) return failure(E.ERR_SCOPE_DENIED);
    if (this.busy) return failure(E.ERR_OVERLOADED_BUSY);
    const grants = phone.receiveScopes;
    const profile = phone.profiles?.get(Profile.CONNECT);
    const local = this.gateway.local();
    const owners = this.gateway.owners(phone);
    const access = this.gateway.access?.(phone);
    if (!owners || !local || owners.has(local)) return failure(E.ERR_SCOPE_DENIED);
    const key = history ?? phone;
    const prior = request.cursor ? this.checkpoints.get(key) : undefined;
    if (request.cursor && (!prior || prior.grants !== grants || prior.expires <= performance.now() || !prior.token.equals(request.cursor)
      || !sameLinks(prior.owners, owners) || !prior.positions.has(local))) return failure(E.ERR_CURSOR_EXPIRED);
    const ids = [local, ...owners.keys()];
    const results = new Map<string, Result>();
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 4500);
    const upstream = AbortSignal.any(history ? [deadline.signal, signal, history.signal] : [deadline.signal, signal]);
    let next = 0;
    const worker = async () => {
      while (next < ids.length && !upstream.aborted && allowed(phone)) {
        const i = next++;
        const id = ids[i]!;
        const cursor = prior?.positions.get(id)?.cursor;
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
      // Refusal invalidates the whole retained epoch. Inspect all completed
      // legs before cancellation, checkpoint expiry or any ordinary error.
      if (history) {
        for (const [id, result] of results) {
          if (result.ok || !history.includedOwner(id)) continue;
          const code = result.error.code;
          if (code === E.ERR_SCOPE_DENIED || code === E.ERR_AUTH_FAILED || code === E.ERR_PEER_REVOKED) {
            this.close(key);
            return failure(E.ERR_SCOPE_DENIED);
          }
        }
      }
      signal.throwIfAborted();
      if (history?.signal.aborted || !this.matches(phone, { grants, local, owners, profile, access })) {
        this.close(key);
        return failure(E.ERR_SCOPE_DENIED);
      }
      if (prior && (prior.expires <= performance.now() || this.checkpoints.get(key) !== prior)) {
        return failure(E.ERR_CURSOR_EXPIRED);
      }
      const pages = new Map<string, Contribution>();
      let partial = false;
      for (const id of ids.sort()) {
        const result = results.get(id) ?? failure(E.ERR_DEADLINE_EXCEEDED);
        if (!result.ok) {
          if (id === local) return result;
          if (result.error.code === E.ERR_CURSOR_EXPIRED) return failure(E.ERR_CURSOR_EXPIRED);
          // No owner identity or count before a successful authorization.
          const code = result.error.code;
          if (code !== E.ERR_SCOPE_DENIED && code !== E.ERR_AUTH_FAILED && code !== E.ERR_PEER_REVOKED) {
            if (history?.includedOwner(id)) return failure(E.ERR_CURSOR_EXPIRED);
            partial = true;
          }
          continue;
        }
        if (result.value.kind === "Unchanged") {
          if (prior || !history?.knownRevision(id)?.equals(result.value.collection_rev)) {
            return failure(E.ERR_INVALID_REQUEST);
          }
        } else if (result.value.kind !== "Page") return failure(E.ERR_INVALID_REQUEST);
        pages.set(id, result.value);
      }
      return this.merge(phone, owners, local, access, pages, partial, request.page_limit ?? 50, prior, capture, history);
    } finally {
      clearTimeout(timer);
      this.reading = undefined;
      idle.resolve();
    }
  }

  private merge(phone: Session, owners: Readers, local: string,
    access: ReadonlyMap<string, number> | undefined, contributions: Map<string, Contribution>, partial: boolean,
    limit: number, prior: Checkpoint | undefined, capture: (bytes: Uint8Array) => void, history?: DashboardHistory): Result {
    const coverage: DetCbor[] = [];
    const detailed = (phone.profiles?.get(Profile.CONNECT) ?? 0) >= 5;
    const labels = detailed ? this.gateway.labels?.() : undefined;
    const digest = createHash("sha256");
    const positions = new Map<string, Position>();
    const rows: Candidate[] = [];
    for (const [id, page] of contributions) {
      const state = (partial && id === local) || record(page.metadata).get(1) !== "complete" ? "catching-up" : "included";
      const entry = detailed && id !== local ? tuple(id, state, access?.get(id), labels?.get(id)) : tuple(id, state);
      coverage.push(entry);
      digest.update(encodeCbor([entry, page.collection_rev]));
    }
    const rev = digest.digest();
    if (prior && !prior.rev.equals(rev)) return failure(E.ERR_CURSOR_EXPIRED);
    const cursor = history?.log.current;
    // Only a background head refresh can have an installed revision and
    // no continuation. Every owner has reauthorized its revision above.
    // Leave the live cursor and any later-page checkpoint untouched.
    if (!prior && cursor && history?.revision?.equals(rev)) {
      return { ok: true, value: {
        kind: "Unchanged", collection_rev: rev, resume_epoch: cursor.epoch, resume_seq: cursor.seq,
      } };
    }
    const pages = new Map<string, Page | Baseline>();
    const heads: Head[] = [];
    for (const [id, reply] of contributions) {
      const page = reply.kind === "Page" ? reply : history?.baseline(id, reply.collection_rev);
      if (!page) return failure(E.ERR_CURSOR_EXPIRED);
      pages.set(id, page);
      const position = { ...prior?.positions.get(id), offset: prior?.positions.get(id)?.offset ?? 0 };
      positions.set(id, position);
      if (position.offset > page.items.length) return failure(E.ERR_CURSOR_EXPIRED);
      if (!("times" in page)) {
        let last: Candidate | undefined;
        for (const item of page.items) {
          const row = candidate(id, item);
          if (last && compare(last, row) >= 0) return failure(E.ERR_INVALID_REQUEST);
          last = row;
        }
      }
      if (position.offset < page.items.length) heads.push(head(id, page, position.offset));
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
    const token = randomBytes(32);
    const metadata = (phone.profiles?.get(Profile.CONNECT) ?? 0) >= 3
      ? tuple(coverage, 90, local, record(contributions.get(local)!.metadata).get(2))
      : tuple(coverage, 90);
    const encoded = encodeCollectionPage(rankedItems(), count => {
      items.length = count;
      for (const { owner } of rows.slice(0, count)) positions.get(owner)!.offset++;
      let more = false;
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
      if (!history.install(page, encoded.value.bytes.length)) return failure(E.ERR_CURSOR_EXPIRED);
      // A v2 link contributes rows but always returns a full page. Leave
      // the bounded cache for the local index and conditional owner links.
      history.retain(new Map([...pages].filter(([id]) => id === local || owners.get(id)?.supportsKnownRev !== false)));
    }
    this.close(key);
    if (page.next_cursor) {
      if (this.checkpoints.size >= 8) this.close(this.checkpoints.keys().next().value!);
      const timer = setTimeout(() => {
        if (this.checkpoints.get(key)?.token === token) this.close(key);
      }, 90000).unref();
      this.checkpoints.set(key, { token, grants: phone.receiveScopes, owners, rev, positions, expires: performance.now() + 90000, timer });
    }
    capture(encoded.value.bytes);
    return { ok: true, value: page };
  }
}
