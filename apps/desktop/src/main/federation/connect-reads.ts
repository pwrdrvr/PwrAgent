import { createHash } from "node:crypto";
import { Pwf3CollectionId as Id, WireErrorCode as E, wireRetryable } from "@pwragent/shared/contracts/pwf3";
import { canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
import type { DurableTurnPayload, DurableTurnReceipt, SubmitDurableTurnRequest, GetDurableTurnRequest } from "@pwragent/shared/contracts/durable-turn-requests";
import { connectOrigin, hostId } from "@pwragent/federation/connect";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerReadThreadRequest, AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";
import { CborSizeError, failure } from "@pwragent/federation/pwf3/cbor";
import { encodeWireError } from "@pwragent/federation/pwf3/codec";
import { CollectionRpc } from "@pwragent/federation/pwf3-navigation/rpc";
import { EventStream } from "@pwragent/federation/pwf3-navigation/events";
import { body, record, string, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { fields, type Options, type Session } from "@pwragent/federation/pwf3-transport/session";
import type { CollectionSources } from "@pwragent/owner-core/pwf3-collection-service";
import { createCollectionService, MAX_PWF3_PROJECTION_BYTES, projectCollection } from "../app-server/pwf3-collection-service";

// The phone has no general-purpose owner projection. Bind only the snapshot
// from the local inventory that this request was authorized to see.
const deniedSources = {} as CollectionSources;
for (const id of Object.values(Id)) {
  deniedSources[id] = () => {
    throw Object.assign(new Error("Collection unavailable"), { code: E.ERR_SCOPE_DENIED });
  };
}

interface Owner {
  replies?: {
    ownerId(): string;
    submit(scope: string, submission: SubmitDurableTurnRequest): Promise<DurableTurnReceipt>;
    get(scope: string, lookup: GetDurableTurnRequest): Promise<DurableTurnReceipt | null>;
  };
  index(signal: AbortSignal): Promise<{ threads: readonly NavigationThreadSummary[] }>;
  read(request: AppServerReadThreadRequest & { preserveAutomaticArchive: true }): Promise<{ replay?: AppServerThreadReplay }>;
}

function project(threads: readonly NavigationThreadSummary[], seq: bigint) {
  const members = new Map<string, NavigationThreadSummary>();
  const rows = [];
  for (const thread of threads) {
    if (thread.federation) continue;
    members.set(JSON.stringify([thread.source, thread.id]), thread);
    // Keep the PWF3 thread list field numbers. Field 17 disambiguates ACP backends.
    const row = tuple(thread.id, thread.parentThreadId, undefined, thread.title, undefined,
      thread.source === "codex" ? 1 : thread.source === "claude" ? 2 : 3, undefined, thread.updatedAt);
    row.set(17, thread.source);
    rows.push(row);
  }
  return { members, snapshot: projectCollection(rows, seq) };
}

export class ConnectReads {
  private readonly projections = new WeakMap<object, ReturnType<typeof project>>();
  private readonly collections = createCollectionService();
  private readonly rpc = new CollectionRpc(() => { throw new Error("Owner cannot initiate viewer requests"); });
  private readonly feeds = new Map<Session, EventStream>();
  private readonly watching = new WeakMap<Session, string>();
  private sequence = 1n;
  private busy = 0;

  constructor(private readonly owner: Owner) {}

  private async inventory(signal: AbortSignal) {
    const index = await this.owner.index(signal);
    signal.throwIfAborted();
    let value = this.projections.get(index);
    if (!value) {
      value = project(index.threads, this.sequence);
      if (value.snapshot.backingBytes <= MAX_PWF3_PROJECTION_BYTES) this.projections.set(index, value);
    }
    return value;
  }

  invalidate(changed?: ReadonlySet<string>) {
    this.sequence++;
    for (const [session, events] of this.feeds) {
      const thread = this.watching.get(session);
      if (thread && changed && !changed.has(thread)) continue;
      session.refresh();
      events.publish(1, this.sequence, []);
    }
  }

  closed = (session: Session) => { this.feeds.delete(session); };

  handle: Options["handle"] = async (frame, signal, session) => {
    const { streamId } = frame;
    const refuse = (code: E) => {
      if (!signal.aborted) session.send({ lane: 2, flags: 0, streamId, frameType: 3,
        payload: encodeWireError({ code, retryable: wireRetryable[code] }) });
    };
    const envelope = body(frame.payload);
    if (frame.lane === 3) {
      if (envelope.get(1) !== 1 || ![2, 4].includes(frame.frameType)
        || (frame.frameType === 2 && (envelope.get(2) !== Id.THREAD_LIST || envelope.get(3) !== null))) return session.close();
      let events = this.feeds.get(session);
      if (!events) {
        events = new EventStream(session, async () => this.sequence);
        this.feeds.set(session, events);
      }
      return events.handle(frame, signal);
    }
    if (this.busy >= 8) return refuse(E.ERR_OVERLOADED_BUSY);
    this.busy++;
    try {
      if (await this.rpc.handle(session, frame, signal, async (request, abort, page) => {
        if (request.collection_id !== Id.THREAD_LIST || request.scope_params !== null) return failure(E.ERR_SCOPE_DENIED);
        this.watching.delete(session);
        const { snapshot } = await this.inventory(abort);
        session.refresh();
        abort.throwIfAborted();
        return this.collections.read("connect:" + session.peer, request, {
          ...deniedSources, [Id.THREAD_LIST]: () => snapshot,
        }, page, true);
      })) return;
      const method = envelope.get(1);
      const reply = method === "thread.reply" || method === "thread.receipt";
      if ((!reply && method !== "thread.readPage") || (session.scopes & 3n) !== 3n) return refuse(E.ERR_SCOPE_DENIED);
      const args = record(envelope.get(3));
      const id = string(args.get(1));
      const source = string(args.get(2));
      if (reply) {
        const commands = this.owner.replies;
        const peer = session.peer;
        if (!commands || !peer || (session.scopes & 7n) !== 7n) return refuse(E.ERR_SCOPE_DENIED);
        const requestId = string(args.get(3));
        if (!hostId.test(requestId) || args.size !== (method === "thread.reply" ? 5 : 3)) return refuse(E.ERR_INVALID_REQUEST);
        const thread = (await this.inventory(signal)).members.get(JSON.stringify([source, id]));
        session.refresh();
        signal.throwIfAborted();
        if (!thread || (session.scopes & 7n) !== 7n) return refuse(E.ERR_SCOPE_DENIED);
        // This persisted caller identity predates the Lite route. Both lookup
        // and retry must address the same receipt across host upgrades.
        const scope = `phone:${peer}`;
        let receipt: DurableTurnReceipt | null;
        if (method === "thread.reply") {
          const createdAt = args.get(4);
          const text = string(args.get(5));
          if (typeof createdAt !== "number" || !Number.isSafeInteger(createdAt)
            || !text.trim() || Buffer.byteLength(text) > 16384) return refuse(E.ERR_INVALID_REQUEST);
          // Construct a local text-only turn. No caller-selected modes, tools,
          // attachments, owner override or arbitrary backend request fields.
          const request: DurableTurnPayload = {
            backend: thread.source, threadId: thread.id, input: [{ type: "text", text }],
          };
          const clientRequest = { version: 1 as const, id: requestId, createdAt };
          const canonical = canonicalDurableTurnRequest(commands.ownerId(), { clientRequest, request });
          const payloadHash = createHash("sha256").update(canonical).digest("hex");
          receipt = await commands.submit(scope, { request, clientRequest: { ...clientRequest, payloadHash } });
        } else {
          receipt = await commands.get(scope, { id: requestId, backend: thread.source, threadId: thread.id });
        }
        session.refresh();
        signal.throwIfAborted();
        session.send({ lane: 2, streamId, flags: 0, frameType: 2,
          payload: fields(tuple(receipt?.state ?? "missing", receipt?.outcome, requestId, receipt?.result?.queueStatus)) });
        return;
      }
      const before = args.has(3) ? string(args.get(3)) : undefined;
      if (args.size > 3 || !id || !source || (before !== undefined && (!before || before.length > 4096))) {
        return refuse(E.ERR_INVALID_REQUEST);
      }
      const key = JSON.stringify([source, id]);
      this.watching.set(session, key);
      const thread = (await this.inventory(signal)).members.get(key);
      if (!thread) return refuse(E.ERR_SCOPE_DENIED);
      const { replay } = await this.owner.read({
        backend: thread.source, threadId: thread.id, before, limit: 10, viewOnly: true,
        includeTurns: true, countsAsActivity: false, includeAccounting: false, preserveAutomaticArchive: true,
      });
      if (!replay) return refuse(E.ERR_RESOURCE_NOT_FOUND);
      signal.throwIfAborted();
      const latest = await this.inventory(signal);
      session.refresh();
      const current = latest.members.get(key);
      if (!current || signal.aborted) return refuse(E.ERR_SCOPE_DENIED);
      const messages = replay.messages.map(message =>
        tuple(message.id, message.role, message.text, connectOrigin(message.origin?.kind)));
      const cursor = replay.pagination.hasPreviousPage ? replay.pagination.previousCursor : undefined;
      const maySend = this.owner.replies && (session.scopes & 7n) === 7n;
      session.send({ lane: 2, streamId, flags: 0, frameType: 2, payload: fields(tuple(messages, cursor, maySend, current.title)) });
    } catch (error) {
      refuse(error instanceof CborSizeError ? E.ERR_ITEM_TOO_LARGE : E.ERR_INVALID_REQUEST);
    } finally {
      this.busy--;
    }
  };
}
