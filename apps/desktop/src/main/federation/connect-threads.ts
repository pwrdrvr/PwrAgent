import { createHash } from "node:crypto";
import { hostId } from "@pwragent/federation/connect";
import { CborSizeError, encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { record, string, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { findLocalNavigationThread, type NavigationQueryIndex as Inventory } from "@pwragent/owner-core/navigation-query-projection";
import type { DurableTurnPayload, DurableTurnReceipt, GetDurableTurnRequest, SubmitDurableTurnRequest } from "@pwragent/shared/contracts/durable-turn-requests";
import { phoneUpload } from "@pwragent/shared/contracts/pwf3-phone";
import type { ResourceRef, ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { ResourceRpc } from "./pwf3-resource-rpc";
import type { AppServerReadThreadRequest, AppServerThreadReplay, AppServerLocalFileInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E, wireRetryable, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
import {
  activityField, historyActivityField, historyImagesField, historyPicturesField, historyStepsField, historyWorkingField, stepsField, workingField,
} from "@pwragent/federation/pwf3-transport/connect-route";
import { dispatchHashInput, turnCommand, validatePwf3Request } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue, recordKeys } from "@pwragent/shared/contracts/pwf3-schema";
import type { ConnectFeed } from "./connect-feed";
import { ImageRefusal, stagePhoneImage, type ConnectImageDestination, type ConnectImages, type ConnectImagesPort, type TurnImage } from "./connect-images";
import { liveAuthor, stepsBefore, threadActivity, withLive } from "./connect-activity";
import { historyPage } from "./connect-history";
import type { ConnectLive, LiveText } from "./connect-live";
import type { ConnectPictures, ConnectPicturesPort, PictureThread, Replies } from "./connect-pictures";

export interface ConnectThreadOwner {
  settings?(thread: { backend: NonNullable<AppServerReadThreadRequest["backend"]>; threadId: string }, owner: string):
    Promise<import("@pwragent/shared/contracts/pwf3-thread-settings").ThreadSettingsSnapshot>;
  placement?: {
    read: (signal: AbortSignal) => Promise<import("@pwragent/shared/contracts/pwf3-phone-placement").PlacementReport>;
    consent(): { sharePhoneCapacity?: boolean; sharePhoneConnection?: boolean };
  };
  windows?: import("@pwragent/owner-core/history-tail-index").OwnerTailIndex;
  index(signal: AbortSignal): Promise<Inventory>;
  read(request: AppServerReadThreadRequest & { preserveAutomaticArchive: true }): Promise<{ replay?: AppServerThreadReplay }>;
  replies?: {
    ownerId(): string;
    submit(scope: string, submission: SubmitDurableTurnRequest, digest: string, current: () => boolean): Promise<DurableTurnReceipt>;
    get(scope: string, lookup: GetDurableTurnRequest): Promise<DurableTurnReceipt | null>;
  };
  /** Materialize only a verified resource at turn redemption, never an arbitrary supplied path. */
  stageFile?(data: Buffer, name: string, mimeType: string): Promise<AppServerLocalFileInputItem>;
  /** Absent where this owner cannot take images from a phone. */
  images?: ConnectImagesPort;
  /** Absent where this owner cannot show a phone the images of a message. */
  pictures?: ConnectPicturesPort;
  /** Absent where this owner cannot follow the text of a running turn. */
  live?: ConnectLive;
}

/** The authenticated phone behind one call, however it reached this owner. */
export interface ConnectCaller {
  /** Explicit device policy, independent of the legacy sending/manage mask. */
  settingsAllowed?(): boolean;
  /** Capability prediction for a read; never used to admit a mutation. */
  settingsWritable?(): boolean;
  bindStart?(ref: import("@pwragent/shared/contracts/pwf3-registry").VoiceStart): import("./connect-start-admission").PhoneStart;
  /** The owner identity this caller must name in every command. */
  owner: string;
  /** Authenticated first hop, distinct from a delegated caller. */
  origin?: string;
  /** Durable receipt namespace. Bind every authority that attested the phone. */
  receipts: string;
  /** Recheck live authority. A grant can narrow during any awaited step. */
  allows(mask: bigint): boolean;
}

type Fields = ReturnType<typeof record>;

export function refusal(code: E) {
  return Object.assign(new Error("Connect request refused"), { code });
}

export function refusalCode(error: unknown): E {
  if (error instanceof Error && "code" in error) {
    if (error.code === "request_conflict") return E.ERR_CONFLICT;
    if (typeof error.code === "number" && Object.hasOwn(wireRetryable, error.code)) return error.code as E;
  }
  return error instanceof CborSizeError ? E.ERR_ITEM_TOO_LARGE : E.ERR_INVALID_REQUEST;
}

async function inventory(owner: ConnectThreadOwner, signal: AbortSignal) {
  const index = await owner.index(signal);
  signal.throwIfAborted();
  return index;
}

/** The thread a phone's images are for, with the model its next turn uses. */
export function imageDestination(owner: ConnectThreadOwner, signal: AbortSignal) {
  return async ({ backend, threadId }: { backend: string; threadId: string }): Promise<ConnectImageDestination> => {
    const thread = findLocalNavigationThread(await inventory(owner, signal), backend, threadId);
    if (!thread) throw refusal(E.ERR_SCOPE_DENIED);
    return { backend: thread.source, threadId: thread.id, model: thread.model };
  };
}

/** The calls of `connect.image` that read. The others send an image. */
export const readsConnectFile = (params: DetCbor) => ["get", "file"].includes(record(params).get(1) as string);

/** Read one piece of a picture, or of a file that a reply links, with the authority that reads the message. */
export function readConnectPicture(owner: ConnectThreadOwner, pictures: ConnectPictures, params: DetCbor,
  caller: ConnectCaller, signal: AbortSignal) {
  const authorize = async ({ backend, threadId }: PictureThread) => {
    if (!caller.allows(3n)) throw refusal(E.ERR_SCOPE_DENIED);
    const thread = findLocalNavigationThread(await inventory(owner, signal), backend, threadId);
    if (!thread || !caller.allows(3n)) throw refusal(E.ERR_SCOPE_DENIED);
    return { backend: thread.source, threadId: thread.id };
  };
  if (record(params).get(1) === "file") return pictures.callFile(params, authorize, repliesOf(owner, signal));
  return pictures.call(params, authorize, async thread => (await owner.read(page(thread, 10))).replay?.messages ?? []);
}

/** How far back a tap on a link may look: the newest page, then this many longer ones. */
const OLDER_PAGES = 20;

function repliesOf(owner: ConnectThreadOwner, signal: AbortSignal): Replies {
  return async function* (thread) {
    // The provider may not list a message of a running turn yet.
    yield (owner.live?.read(JSON.stringify([thread.backend, thread.threadId])).texts ?? [])
      .flatMap(({ kind, text }) => kind === "message" ? [{ role: "assistant" as const, text, streaming: true }] : []);
    let before: string | undefined;
    for (let read = 0; read <= OLDER_PAGES; read++) {
      signal.throwIfAborted();
      const { replay } = await owner.read(page(thread, read ? 50 : 10, before));
      if (!replay) return;
      yield replay.messages;
      const { hasPreviousPage, previousCursor } = replay.pagination;
      if (!hasPreviousPage || !previousCursor || previousCursor === before) return;
      before = previousCursor;
    }
  };
}

/** A bounded read that never marks a thread seen or resumes its provider. */
function page({ backend, threadId }: PictureThread, limit: number, before?: string) {
  return {
    backend: backend as AppServerReadThreadRequest["backend"], threadId, before, limit, viewOnly: true,
    includeTurns: true, countsAsActivity: false, includeAccounting: false, preserveAutomaticArchive: true,
  } as const;
}

const receiptKeys = recordKeys(turnCommand.receipt, "snapshot");

/** Read one bounded page of messages. Never marks seen or resumes a provider. */
export async function readConnectHistory(owner: ConnectThreadOwner, args: Fields, feed: ConnectFeed,
  caller: ConnectCaller, signal: AbortSignal, send: (page: Map<number, DetCbor>) => void, pictures?: ConnectPictures) {
  const target = record(args.get(1));
  const id = string(target.get(1)), source = string(target.get(2));
  if (!caller.allows(3n) || args.has(4) || args.has(5)) throw refusal(E.ERR_SCOPE_DENIED);
  const key = JSON.stringify([source, id]);
  if (args.has(historyStepsField)) return send(await readSteps(owner, args, feed, key, caller, signal));
  const position = args.has(3) ? feed.resolve(key, string(args.get(3))) : undefined;
  if (args.has(3) && !position) throw refusal(E.ERR_CURSOR_EXPIRED);
  const thread = findLocalNavigationThread(await inventory(owner, signal), source, id);
  if (!thread) throw refusal(E.ERR_SCOPE_DENIED);
  signal.throwIfAborted();
  if (position && feed.thread !== key) throw refusal(E.ERR_CURSOR_EXPIRED);
  const capture = feed.select({ threadId: id, backend: source }, !position, signal);
  const limit = Math.min(10, Number(args.get(2)));
  const active = args.has(historyActivityField);
  const cached = position?.cache;
  const read = { backend: thread.source, threadId: thread.id };
  const { replay } = cached ? {} : await owner.read(page(read, position?.within?.limit ?? limit, position?.before));
  if (!cached && !replay) throw refusal(E.ERR_RESOURCE_NOT_FOUND);
  const names = args.has(historyPicturesField) ? pictures : undefined;
  const named = names && replay ? await names.list(read, replay.messages) : undefined;
  signal.throwIfAborted();
  const latest = findLocalNavigationThread(await inventory(owner, signal), source, id);
  if (!caller.allows(3n) || !latest || signal.aborted) throw refusal(E.ERR_SCOPE_DENIED);
  if (feed.thread !== key) throw refusal(E.ERR_CURSOR_EXPIRED);
  const working = latest.threadStatus === "active";
  // From here to the reply nothing waits, so the page holds exactly the text
  // that was pushed up to its cursor.
  const { texts, running } = (active && !position && owner.live?.read(key)) || { texts: [], running: [] };
  const now = feed.log.current;
  const missing = new Set<string>();
  let current = replay;
  // A refresh must seed every active message at the offset of its next push.
  // The phone shows just the newest thinking row.
  let thinkingRow: LiveText | undefined, next: LiveText | undefined;
  for (const row of texts) {
    if (!current) break;
    if (row.kind === "thinking") {
      if (thinkingRow) missing.add(row.id);
      else thinkingRow = row;
      continue;
    }
    const updated = withLive(current, row, next);
    if (updated === current) missing.add(row.id);
    current = updated;
    next = row;
  }
  const activity = active && current ? threadActivity(current, thinkingRow, running, working) : undefined;
  const thinking = thinkingRow?.text ?? "";
  const shown = historyPage(current, position, limit, args.has(historyImagesField), active && !position && now.epoch === capture.epoch ? now : capture,
    names && { named, rows: names.rows.bind(names) }, activity?.marks, activity && !position ? 1024 + (thinking ? thinking.length + 512 : 0) : 0);
  if (!shown) throw refusal(E.ERR_CURSOR_EXPIRED);
  let { left } = shown;
  for (const row of texts) {
    if (row.kind === "message" && !shown.turns.some(turn => turn.get(1) === row.id)) missing.add(row.id);
  }
  if (thinkingRow) {
    // The rest of the page took the room of an unusually long message.
    if (left < thinking.length + 512) missing.add(thinkingRow.id);
    else {
      const { role, origin } = liveAuthor.thinking;
      shown.turns.push(tuple(thinkingRow.id, [tuple(thinkingRow.id, role, thinking, origin, 0)]));
      left -= thinking.length + 512;
    }
  }
  feed.sendPage(key, !!position, shown.anchor, shown.next, anchor => {
    const answer = tuple(shown.turns, anchor, undefined, tuple(shown.cursor.epoch, shown.cursor.seq));
    // Only a live turn can take a steer. Work that outlives it cannot.
    if (args.has(historyWorkingField)) answer.set(workingField, working);
    const wire = position ? undefined : activity?.wire(left * 3);
    if (wire) answer.set(activityField, wire);
    send(answer);
  });
  if (active && !position) feed.follow(missing, thinkingRow?.id);
  if (activity) feed.listSteps(activity.ids, { before: position?.before, limit: position?.within?.limit ?? limit });
}

/** What a turn did before one message. Its page is read again, so nothing keeps the output. */
async function readSteps(owner: ConnectThreadOwner, args: Fields, feed: ConnectFeed, key: string, caller: ConnectCaller, signal: AbortSignal) {
  const target = record(args.get(1)), message = string(args.get(3));
  const find = async () => {
    const thread = findLocalNavigationThread(await inventory(owner, signal), string(target.get(2)), string(target.get(1)));
    if (!caller.allows(3n) || !thread) throw refusal(E.ERR_SCOPE_DENIED);
    return { backend: thread.source, threadId: thread.id };
  };
  const thread = await find();
  const known = feed.stepsPage(key, message);
  // New turns push a message off the page that showed it. Look further once.
  for (const { before, limit } of [known ?? { limit: 10 }, ...known?.before ? [] : [{ before: undefined, limit: 50 }]]) {
    const { replay } = await owner.read(page(thread, limit, before));
    signal.throwIfAborted();
    const steps = replay && stepsBefore(replay, message);
    if (!steps) continue;
    // Access can end while the provider reads.
    await find();
    const { epoch, seq } = feed.log.current;
    return new Map<number, DetCbor>([[1, []], [4, tuple(epoch, seq)], [stepsField, steps]]);
  }
  throw refusal(E.ERR_RESOURCE_NOT_FOUND);
}

type Uploads = { rpc: ResourceRpc; session: Session };

async function turnFiles(owner: ConnectThreadOwner, caller: ConnectCaller, transfer: Uploads | undefined,
  thread: ThreadKey, model: string | undefined, refs: ResourceRef[], authorize: () => void) {
  if (!transfer || !owner.stageFile) throw refusal(E.ERR_PROFILE_UNSUPPORTED);
  const image = refs.some(ref => ref.mediaType.trim().toLowerCase().startsWith("image/"));
  if (image) {
    if (!owner.images) throw refusal(E.ERR_PROFILE_UNSUPPORTED);
    const reason = await owner.images.refusal({ ...thread, model });
    if (reason) throw new ImageRefusal(E.ERR_PROFILE_UNSUPPORTED, reason);
  }
  authorize();
  const { attachments } = await transfer.rpc.redeemPhone(transfer.session, caller, thread, refs);
  const items = [];
  for (const { ref, bytes } of attachments) {
    authorize();
    const mime = ref.mediaType.trim().toLowerCase();
    items.push(mime === "image/png" || mime === "image/jpeg"
      ? await stagePhoneImage(owner.images!, bytes, mime, authorize)
      : await owner.stageFile(bytes, ref.name, mime));
  }
  return items;
}

/** Submit or look up one turn. Prior paired image identities remain recoverable. */
export async function replyConnect(owner: ConnectThreadOwner, method: "command.dispatch" | "command.receipt",
  args: Fields, caller: ConnectCaller, signal: AbortSignal, uploads?: ConnectImages, transfer?: Uploads) {
  const command = validatePwf3Request(method, args);
  const commands = owner.replies;
  if (!commands || !caller.allows(7n) || command.tag !== "turn.start" || Object.keys(command.target).length !== 2
    || command.owner !== caller.owner || command.callerScope !== undefined) throw refusal(E.ERR_SCOPE_DENIED);
  const { requestId, target } = command;
  const refs = "typedInput" in command ? command.typedInput.resources : undefined;
  const required = refs ? phoneUpload : 7n;
  const authorize = () => {
    signal.throwIfAborted();
    if (!caller.allows(required)) throw refusal(E.ERR_SCOPE_DENIED);
  };
  authorize();
  const { threadId: id, backend: source } = target;
  if (!hostId.test(requestId)) throw refusal(E.ERR_INVALID_REQUEST);
  const thread = findLocalNavigationThread(await inventory(owner, signal), source, id);
  const permitted = caller.allows(required);
  signal.throwIfAborted();
  if (!thread || !permitted) throw refusal(E.ERR_SCOPE_DENIED);
  // Keep the existing durable identity and canonical local payload hash
  // so an interrupted submission survives the wire protocol upgrade.
  let receipt: DurableTurnReceipt | null;
  if ("typedInput" in command) {
    const input = command.typedInput;
    if (input.queuePolicy !== "queue" || (refs && (!refs.length || input.connectImages)) || Object.keys(input).some(k =>
      !["input", "queuePolicy", "connectImages", "resources", "joinRunning"].includes(k))) throw refusal(E.ERR_SCOPE_DENIED);
    const createdAt = Number(command.createdAtMs);
    const images = (input.connectImages ?? []).map(({ digest, mediaType }) => ({ digest, type: mediaType }));
    const text = input.input;
    const digest = createHash("sha256").update(encodeCbor(dispatchHashInput(command))).digest();
    if (!digest.equals(command.payloadHash) || !Number.isSafeInteger(createdAt)
      || (!text.trim() && !images.length && !refs) || Buffer.byteLength(text) > 16384) {
      throw refusal(E.ERR_INVALID_REQUEST);
    }
    const known = images.length || refs ? await repeated(commands, caller, refs ? undefined : uploads, images, digest,
      { id: requestId, backend: thread.source, threadId: thread.id }) : undefined;
    if (known) receipt = known;
    else {
      // Construct a local turn. No caller-selected modes, tools, paths, owner
      // override or arbitrary backend request fields. The files are ours.
      const attached = refs ? await turnFiles(owner, caller, transfer, target, thread.model, refs, authorize)
        : !images.length ? [] : uploads ? await uploads.stage(caller.receipts, images,
        { backend: thread.source, threadId: thread.id, model: thread.model })
        : (() => { throw new ImageRefusal(E.ERR_PROFILE_UNSUPPORTED, "That computer cannot take images."); })();
      authorize();
      const request: DurableTurnPayload = {
        backend: thread.source, threadId: thread.id,
        input: [...(text.trim() ? [{ type: "text" as const, text }] : []), ...attached],
        ...(input.joinRunning ? { delivery: "steer" as const } : {}),
      };
      const clientRequest = { version: 1 as const, id: requestId, createdAt };
      const canonical = canonicalDurableTurnRequest(commands.ownerId(), { clientRequest, request });
      const payloadHash = createHash("sha256").update(canonical).digest("hex");
      receipt = await commands.submit(caller.receipts, { request, clientRequest: { ...clientRequest, payloadHash } },
        digest.toString("hex"), () => !signal.aborted && caller.allows(required));
      uploads?.release(caller.receipts, images);
    }
  } else {
    receipt = await commands.get(caller.receipts, { id: requestId, backend: thread.source, threadId: thread.id });
  }
  const current = caller.allows(required);
  signal.throwIfAborted();
  if (!current) throw refusal(E.ERR_SCOPE_DENIED);
  if (!receipt) throw refusal(E.ERR_RESOURCE_NOT_FOUND);
  if (receipt.id !== requestId || receipt.threadId !== id || receipt.backend !== source
    || receipt.ownerInstanceId !== commands.ownerId()) throw refusal(E.ERR_SCOPE_DENIED);
  const hash = Buffer.from(receipt.nativePayloadHash ?? receipt.payloadHash, "hex");
  if ("payloadHash" in command && receipt.nativePayloadHash && !hash.equals(command.payloadHash)) throw refusal(E.ERR_CONFLICT);
  const snapshot = new Map(record(encodeValue(turnCommand.receipt, {
    tag: "turn.start", target, owner: caller.owner, requestId,
    payloadHash: "payloadHash" in command ? command.payloadHash : hash,
    state: receipt.state, ...(receipt.outcome && { outcome: receipt.outcome }),
    acceptedAtMs: BigInt(receipt.acceptedAt), updatedAtMs: BigInt(receipt.updatedAt), expiresAtMs: BigInt(receipt.expiresAt),
    ...(receipt.result?.queueStatus === "queued" && { queueEntryId: receipt.queueEntryId }),
    ...(receipt.result?.turnId && { result: { turnId: receipt.result.turnId } }),
    snapshot: { epoch: 0n, seq: 0n },
  })));
  // Preserve the original epoch over the immutable projection without its cursor.
  snapshot.delete(receiptKeys.snapshot);
  const epoch = createHash("sha256").update(encodeCbor(snapshot)).digest().readBigUInt64BE();
  snapshot.set(receiptKeys.snapshot, tuple(epoch, 0n));
  return snapshot;
}

// A turn with images can be asked for again after its images were used and
// forgotten. The receipt answers for it, whatever is still in memory.
async function repeated(commands: NonNullable<ConnectThreadOwner["replies"]>, caller: ConnectCaller, uploads: ConnectImages | undefined,
  images: readonly TurnImage[], digest: Buffer, lookup: GetDurableTurnRequest) {
  const receipt = await commands.get(caller.receipts, lookup);
  if (!receipt) return;
  if (receipt.nativePayloadHash !== digest.toString("hex")) throw refusal(E.ERR_CONFLICT);
  // Accepted but never started. The inbox starts it if it can be rebuilt.
  if (receipt.state === "accepted" && !receipt.result && uploads?.has(caller.receipts, images)) return;
  return receipt;
}
