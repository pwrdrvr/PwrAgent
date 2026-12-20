import { createHash } from "node:crypto";
import { Pwf3CollectionId as Id, Pwf3FrameType, WireErrorCode as E, wireRetryable } from "@pwragent/shared/contracts/pwf3";
import { canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
import type { DurableTurnPayload, DurableTurnReceipt, SubmitDurableTurnRequest, GetDurableTurnRequest } from "@pwragent/shared/contracts/durable-turn-requests";
import { connectOrigin, hostId } from "@pwragent/federation/connect";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { boundedText, inventoryScope, project, threadRow } from "./connect-inventory";
import type { AppServerReadThreadRequest, AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";
import { CborSizeError, encodeCbor, failure } from "@pwragent/federation/pwf3/cbor";
import { encodeWireError } from "@pwragent/federation/pwf3/codec";
import { CollectionRpc } from "@pwragent/federation/pwf3-navigation/rpc";
import { ConnectDashboard, type DashboardGateway } from "./connect-dashboard";
import { DashboardStreams } from "./connect-dashboard-streams";
import { ConnectFeed } from "./connect-feed";
import { body, record, string, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { fields, type Options, type Session } from "@pwragent/federation/pwf3-transport/session";
import { findLocalNavigationThread, type NavigationQueryIndex as Inventory } from "@pwragent/owner-core/navigation-query-projection";
import type { CollectionSources } from "@pwragent/owner-core/pwf3-collection-service";
import { prSummariesEqual } from "../app-server/thread-pull-request-summaries";
import { createCollectionService, MAX_PWF3_PROJECTION_BYTES, projectCollection } from "../app-server/pwf3-collection-service";

// The phone has no general-purpose owner projection. Bind only the snapshot
// from the local inventory that this request was authorized to see.
const deniedSources = {} as CollectionSources;
for (const id of Object.values(Id)) {
  deniedSources[id] = () => {
    throw Object.assign(new Error("Collection unavailable"), { code: E.ERR_SCOPE_DENIED });
  };
}

type Observation = { pr: PrSummary; fetchedAt: number };

interface Owner {
  canonicalReview(pr: PrSummary, signal: AbortSignal): Promise<PrSummary | undefined>;
  verify?(thread: NavigationThreadSummary, pr: PrSummary, signal: AbortSignal): Promise<Observation | undefined>;
  ownerName?(): string;
  gateway?: DashboardGateway;
  replies?: {
    ownerId(): string;
    submit(scope: string, submission: SubmitDurableTurnRequest, digest: string): Promise<DurableTurnReceipt>;
    get(scope: string, lookup: GetDurableTurnRequest): Promise<DurableTurnReceipt | null>;
  };
  index(signal: AbortSignal): Promise<Inventory>;
  read(request: AppServerReadThreadRequest & { preserveAutomaticArchive: true }): Promise<{ replay?: AppServerThreadReplay }>;
}

function sameReview(left: PrSummary, right: PrSummary) {
  return left.url === right.url && left.provider === right.provider && left.org === right.org
    && left.repo === right.repo && left.number === right.number;
}

function sameStatus(left: PrSummary, right: PrSummary) {
  return left.baseSha === right.baseSha && prSummariesEqual([left], [right]);
}

function attachment(thread: NavigationThreadSummary, key: ReturnType<typeof record>) {
  return thread.prs?.slice(0, 8).find(pr => pr.provider === key.get(1) && pr.org === key.get(2)
    && pr.repo === key.get(3) && pr.number === key.get(4));
}

export class ConnectReads {
  private readonly verifying = new Map<string, { pr: PrSummary; result: Promise<Observation | undefined> }>();
  private readonly projections = new WeakMap<object, ReturnType<typeof project>>();
  private readonly collections = createCollectionService();
  private readonly rpc = new CollectionRpc(() => { throw new Error("Owner cannot initiate viewer requests"); });
  private readonly feeds = new Map<Session, ConnectFeed>();
  private sequence = 1n;
  private busy = 0;

  private readonly aggregate?: DashboardStreams;

  constructor(private readonly owner: Owner) {
    if (owner.gateway) this.aggregate = new DashboardStreams(new ConnectDashboard(owner.gateway, async (session, cursor, signal, knownRev) => {
      const index = await this.inventory(signal);
      return this.collections.read("local:" + session.peer, {
        collection_id: Id.THREAD_LIST, scope_params: inventoryScope, cursor, page_limit: 50, known_rev: knownRev,
      }, { ...deniedSources, [Id.THREAD_LIST]: () => this.dashboard(index, session) });
    }));
  }

  private async inventory(signal: AbortSignal) {
    const index = await this.owner.index(signal);
    signal.throwIfAborted();
    return index;
  }

  // A selection can only refresh a URL already attached by this owner.
  // Coalesce duplicate taps across phones. Keep a slot until the provider
  // settles even if a viewer times out or leaves the screen.
  private async verify(thread: NavigationThreadSummary, pr: PrSummary, signal: AbortSignal) {
    const key = JSON.stringify([thread.source, thread.id, pr.url]);
    const active = this.verifying.get(key);
    // A second viewer must not join a lookup started against older status.
    if (active && !sameStatus(active.pr, pr)) return;
    let pending = active?.result;
    if (!pending) {
      if (!this.owner.verify || this.verifying.size >= 4) return;
      pending = this.owner.verify(thread, pr, AbortSignal.timeout(7000))
        .catch(() => undefined).finally(() => this.verifying.delete(key));
      this.verifying.set(key, { pr, result: pending });
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(7000)]);
    return new Promise<Observation | undefined>(resolve => {
      const finish = () => resolve(undefined);
      deadline.addEventListener("abort", finish, { once: true });
      void pending.then(result => {
        deadline.removeEventListener("abort", finish);
        resolve(result);
      });
    });
  }

  private dashboard(index: Inventory, session: Session) {
    let value = this.projections.get(index);
    if (!value) {
      value = project(index, this.sequence);
      if (value.backingBytes <= MAX_PWF3_PROJECTION_BYTES) this.projections.set(index, value);
    }
    // Keep one row projection across versions and renames. Bind the small
    // metadata overlay to the revision used for cursors and known-rev reads.
    if ((session.profiles?.get(1) ?? 0) < 3 || !this.owner.ownerName) return value;
    const metadata = tuple(index.coverage?.state ?? "complete", this.owner.ownerName());
    const revision = createHash("sha256").update(value.revision).update(encodeCbor(metadata)).digest();
    return { ...value, metadata, revision };
  }

  invalidateOwnerName() {
    this.aggregate?.invalidate();
    for (const [session, events] of this.feeds) {
      if (!events.thread && (session.profiles?.get(1) ?? 0) >= 3) events.log.rotate();
    }
  }

  invalidate(changed?: ReadonlySet<string>) {
    this.aggregate?.invalidate();
    this.sequence++;
    for (const [session, events] of this.feeds) {
      const thread = events.thread;
      if (thread && changed && !changed.has(thread)) continue;
      session.refresh();
      events.log.rotate();
    }
  }

  invalidateRemote(owner: string) { this.aggregate?.invalidate(owner); }
  refreshDashboard() { this.aggregate?.refresh(); }
  dispose() { this.aggregate?.dispose(); }

  closed = (session: Session) => {
    this.feeds.delete(session);
    this.aggregate?.closed(session);
  };

  handle: Options["handle"] = async (frame, signal, session) => {
    const { streamId } = frame;
    const refuse = (code: E) => {
      if (!signal.aborted) session.send({ lane: 2, flags: 0, streamId, frameType: 3,
        payload: encodeWireError({ code, retryable: wireRetryable[code] }) });
    };
    const envelope = body(frame.payload);
    let feed = this.feeds.get(session);
    if (!feed) {
      feed = new ConnectFeed(session);
      this.feeds.set(session, feed);
    }
    if (frame.lane === 3) {
      if (this.aggregate && !envelope.has(5) && frame.frameType === Pwf3FrameType.EventStream.SUB_OPEN
        && envelope.get(2) === "dashboard") {
        return this.aggregate.open(frame, signal, session, feed.server);
      }
      if (envelope.has(5) || !await feed.server.handle(frame, signal, session)) session.close();
      return;
    }
    // A direct device pin never authorizes a route or delegated caller.
    if (envelope.has(5)) return refuse(E.ERR_SCOPE_DENIED);
    const method = envelope.get(1);
    if (method !== "collection.read" && method !== "thread.history"
      && method !== "command.dispatch" && method !== "command.receipt") return refuse(E.ERR_SCOPE_DENIED);
    if (this.busy >= 8) return refuse(E.ERR_OVERLOADED_BUSY);
    this.busy++;
    try {
      if (await this.rpc.handle(session, frame, signal, async (request, abort, page) => {
        const scope = request.scope_params;
        if (request.collection_id !== Id.THREAD_LIST || !(scope instanceof Map)) return failure(E.ERR_SCOPE_DENIED);
        if (scope.get(1) === "gateway") {
          if (!this.aggregate) return failure(E.ERR_SCOPE_DENIED);
          return this.aggregate.read(session, request, abort, page);
        }
        const exact = scope.get(1) === "exact" && (scope.get(2) === "summary" || scope.get(2) === "compact");
        if (!exact && !encodeCbor(scope).equals(encodeCbor(inventoryScope))) return failure(E.ERR_SCOPE_DENIED);
        // A one-shot selection must not invalidate the active list or transcript.
        const cursor = exact ? undefined : feed.select();
        const index = await this.inventory(abort);
        let snapshot: ReturnType<typeof project>;
        if (exact) {
          const key = record(scope.get(3));
          const thread = findLocalNavigationThread(index, string(key.get(2)), string(key.get(1)));
          if (!thread) return failure(E.ERR_SCOPE_DENIED);
          if (scope.has(4)) {
            const selector = record(scope.get(4));
            const linked = attachment(thread, selector);
            if (!linked || !session.peer?.startsWith("device-") || (session.profiles?.get(1) ?? 0) < 4) {
              return failure(E.ERR_SCOPE_DENIED);
            }
            // The navigation index can stay unchanged across registry updates.
            const before = await this.owner.canonicalReview(linked, abort);
            abort.throwIfAborted();
            if (before && !sameReview(before, linked)) return failure(E.ERR_SCOPE_DENIED);
            const observation = before && await this.verify(thread, before, abort);
            const latest = await this.inventory(abort);
            const current = findLocalNavigationThread(latest, thread.source, thread.id);
            const attached = current && attachment(current, selector);
            if (!current || !attached || attached.url !== linked.url) return failure(E.ERR_SCOPE_DENIED);
            const after = await this.owner.canonicalReview(attached, abort);
            if (after && !sameReview(after, attached)) return failure(E.ERR_SCOPE_DENIED);
            const valid = observation && before && after && sameStatus(before, after)
              && sameReview(observation.pr, after);
            const row = threadRow({ ...current, prs: [valid ? observation.pr : after ?? attached] }, latest,
              latest.evaluatedAt ?? Date.now(), "exact");
            snapshot = projectCollection([row], this.sequence, undefined,
              valid ? { scope, metadata: tuple(observation.fetchedAt) } : undefined);
          } else {
            const row = threadRow(thread, index, index.evaluatedAt ?? Date.now(), scope.get(2) === "compact" ? "compact" : "exact");
            snapshot = projectCollection([row], this.sequence);
          }
        } else snapshot = this.dashboard(index, session);
        session.refresh();
        abort.throwIfAborted();
        return this.collections.read("connect:" + session.peer, request, {
          ...deniedSources, [Id.THREAD_LIST]: () => ({
            ...snapshot, ...(cursor ?? { epoch: Buffer.from(snapshot.revision).readBigUInt64BE(), seq: 0n }),
          }),
        }, page, true);
      })) return;
      const args = record(envelope.get(3));
      const dispatch = method === "command.dispatch";
      const reply = method !== "thread.history";
      const target = record(args.get(reply ? dispatch ? 6 : 4 : 1));
      const id = string(target.get(1)), source = string(target.get(2));
      if (reply) {
        const commands = this.owner.replies;
        const peer = session.peer;
        if (!commands || !peer || (session.scopes & 7n) !== 7n || args.get(1) !== "turn.start"
          || args.get(2) !== session.localId || args.has(dispatch ? 8 : 5)) return refuse(E.ERR_SCOPE_DENIED);
        const requestId = string(args.get(3));
        if (!hostId.test(requestId)) return refuse(E.ERR_INVALID_REQUEST);
        const thread = findLocalNavigationThread(await this.inventory(signal), source, id);
        session.refresh();
        signal.throwIfAborted();
        if (!thread || (session.scopes & 7n) !== 7n) return refuse(E.ERR_SCOPE_DENIED);
        // Keep the existing durable identity and canonical local payload hash
        // so an interrupted submission survives the wire protocol upgrade.
        const scope = `phone:${peer}`;
        let receipt: DurableTurnReceipt | null;
        if (dispatch) {
          const input = record(args.get(7));
          if (input.has(2) || input.get(3) !== "queue") return refuse(E.ERR_SCOPE_DENIED);
          const createdAt = args.get(4);
          const text = string(input.get(1));
          const digest = createHash("sha256").update(encodeCbor(tuple("turn.start", session.localId,
            undefined, undefined, undefined, target, input))).digest();
          const hash = args.get(5);
          if (!(hash instanceof Uint8Array) || !digest.equals(hash) || typeof createdAt !== "number"
            || !Number.isSafeInteger(createdAt) || !text.trim() || Buffer.byteLength(text) > 16384) {
            return refuse(E.ERR_INVALID_REQUEST);
          }
          // Construct a local text-only turn. No caller-selected modes, tools,
          // attachments, owner override or arbitrary backend request fields.
          const request: DurableTurnPayload = {
            backend: thread.source, threadId: thread.id, input: [{ type: "text", text }],
          };
          const clientRequest = { version: 1 as const, id: requestId, createdAt };
          const canonical = canonicalDurableTurnRequest(commands.ownerId(), { clientRequest, request });
          const payloadHash = createHash("sha256").update(canonical).digest("hex");
          receipt = await commands.submit(scope, { request, clientRequest: { ...clientRequest, payloadHash } }, digest.toString("hex"));
        } else {
          receipt = await commands.get(scope, { id: requestId, backend: thread.source, threadId: thread.id });
        }
        session.refresh();
        signal.throwIfAborted();
        if (!receipt) return refuse(E.ERR_RESOURCE_NOT_FOUND);
        if (receipt.id !== requestId || receipt.threadId !== id || receipt.backend !== source
          || receipt.ownerInstanceId !== commands.ownerId()) return refuse(E.ERR_SCOPE_DENIED);
        const result = receipt.result?.turnId ? tuple(receipt.result.turnId) : undefined;
        const queued = receipt.result?.queueStatus === "queued";
        const hash = dispatch ? args.get(5) : Buffer.from(receipt.nativePayloadHash ?? receipt.payloadHash, "hex");
        const snapshot = tuple(requestId, session.localId, hash, receipt.state, receipt.acceptedAt, receipt.updatedAt,
          receipt.expiresAt, queued ? receipt.queueEntryId : undefined, result, receipt.outcome, "turn.start", target);
        // Receipt lookup has no replay stream. Each immutable receipt version
        // has its own epoch, independent of navigation and connection changes.
        const epoch = createHash("sha256").update(encodeCbor(snapshot)).digest().readBigUInt64BE();
        snapshot.set(13, tuple(epoch, 0n));
        session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(snapshot) });
        return;
      }
      if ((session.scopes & 3n) !== 3n || args.has(4)) return refuse(E.ERR_SCOPE_DENIED);
      const key = JSON.stringify([source, id]);
      const before = args.has(3) ? feed.resolve(key, string(args.get(3))) : undefined;
      if (args.has(3) && !before) return refuse(E.ERR_CURSOR_EXPIRED);
      const thread = findLocalNavigationThread(await this.inventory(signal), source, id);
      if (!thread) return refuse(E.ERR_SCOPE_DENIED);
      const { epoch, seq } = feed.select({ threadId: id, backend: source });
      const { replay } = await this.owner.read({
        backend: thread.source, threadId: thread.id, before, limit: Math.min(10, Number(args.get(2))), viewOnly: true,
        includeTurns: true, countsAsActivity: false, includeAccounting: false, preserveAutomaticArchive: true,
      });
      if (!replay) return refuse(E.ERR_RESOURCE_NOT_FOUND);
      signal.throwIfAborted();
      const latest = await this.inventory(signal);
      session.refresh();
      const current = findLocalNavigationThread(latest, source, id);
      if (!current || signal.aborted) return refuse(E.ERR_SCOPE_DENIED);
      const turns = replay.messages.map(message => {
        if (Buffer.byteLength(message.text) > 262144) throw new CborSizeError();
        const items = [];
        for (let offset = 0; offset < message.text.length || !offset;) {
          const text = boundedText(message.text.slice(offset), 10000);
          items.push(tuple(message.id, message.role, text, connectOrigin(message.origin?.kind) ?? "local", offset));
          if (!text) break;
          offset += text.length;
        }
        return tuple(message.id, items);
      });
      feed.sendPage(key, replay.messages[0]?.id,
        replay.pagination.hasPreviousPage ? replay.pagination.previousCursor : undefined, anchor => {
          session.send({ lane: 2, streamId, flags: 0, frameType: 2,
            payload: fields(tuple(turns, anchor, undefined, tuple(epoch, seq))) });
        });
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "request_conflict") return refuse(E.ERR_CONFLICT);
      refuse(error instanceof CborSizeError ? E.ERR_ITEM_TOO_LARGE : E.ERR_INVALID_REQUEST);
    } finally {
      this.busy--;
    }
  };
}
