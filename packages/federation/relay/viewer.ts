import {
  pwf3ProfileOffers, Pwf3ConnectVersion, Pwf3ProfileId as Profile,
  PWF3_MAGIC, PWF3_PRE_AUTH_BYTES, PWF3_REKEY_RECORDS, Pwf3CoreFeature, Pwf3FrameType, Pwf3PeerRole, WireErrorCode,
  type DetCbor,
} from "@pwragent/shared/contracts/pwf3";
import {
  commands, commandSchemas, connectImagePiece, connectImageScopes, connectImageType, dispatchKeys, getPwf3Operation, isResourceMethod, lookupKeys, phoneService, turnKeys,
  decodeInboxReply, encodeInboxCall, replayCursor, sessionRole, type InboxWireItem,
  turnCommand, validatePwf3Request, validatePwf3Response, type ConnectImageType, type DomainRead, type ReplayCursor,
} from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue, type Infer } from "@pwragent/shared/contracts/pwf3-schema";
import { phoneExtras, phoneGit, phoneOperations, phoneScope, phoneTerminal, phoneUpload } from "@pwragent/shared/contracts/pwf3-phone";
import { backend as nativeBackend } from "@pwragent/shared/contracts/pwf3-navigation-fields";
import { deliverCommand, prepareCommand, threadCreation, type CommandAnswer, type Foreground } from "../src/pwf3-client/commands";
import type { QueryResult, ReceiptClient } from "../src/pwf3-client/operations";
import { gitOperations } from "../src/pwf3-client/git";
import { terminalOperations } from "../src/pwf3-client/terminal";
import { ViewerTerminals } from "../src/pwf3-client/terminal-streams";
import { inventoryRequest, ViewerInterests } from "../src/pwf3-client/interests";
import { ViewerBulk } from "../src/pwf3-client/bulk";
import { references, turnAttachments } from "../src/pwf3-client/turn-attachments";
import type { Asset } from "../src/pwf3-client/resources";
import { bindDecision, decideOperator, type DecisionAttempt, type InboxAnswer } from "../src/pwf3-client/operator";
import { messageCommand } from "../src/pwf3-client/messages";
import { codexSpeedSettings, type CodexSpeed } from "@pwragent/shared/codex-speed";
import type { ThreadStartupStage } from "@pwragent/shared/contracts/agent";
import { windowThread, windowRequest, windowReply } from "@pwragent/shared/contracts/pwf3-history-window";
import { requestHistoryWindow, type HistoryFocus, type SavedText, type ViewerHistory, type VerifiedWindow } from "../src/pwf3-client/history";
import { fillHistoryScreen } from "../src/pwf3-client/history-screen";
import { check, decodeCbor, encodeBytes } from "../src/pwf3/cbor-values";
import { connectKey, hostId } from "../src/connect";
import {
  connectActionsVersion, connectActivityVersion, connectCallVersion, connectImageVersion, connectInboxVersion, connectLaunchVersion,
  connectLinkVersion, connectNavigationVersion, connectPictureVersion, connectReopenVersion, connectSteerVersion, connectVoiceVersion,
  historyActivityField, historyImagesField, historyPicturesField, historyStepsField, historyWorkingField, stepsField, todoReopenField,
} from "../src/pwf3-transport/connect-route";

export interface Machine {
  id: string;
  label: string;
  key: string;
  hostname: string;
  protocol: number;
  provisioned: boolean;
}

const encoder = new TextEncoder();
type Fields = Map<number, DetCbor>;

export function tuple(...values: (DetCbor | undefined)[]) {
  const map: Fields = new Map();
  values.forEach((value, i) => { if (value !== undefined) map.set(i + 1, value); });
  return map;
}

export function fields(value: DetCbor | undefined): Fields {
  check(value instanceof Map);
  return value;
}

function unpack(data: Uint8Array) {
  const result = decodeCbor(data);
  check(result.ok);
  return fields(result.value);
}

function join(...parts: (string | Uint8Array)[]) {
  const bytes = parts.map(part => typeof part === "string" ? encoder.encode(part) : part);
  const result = new Uint8Array(bytes.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of bytes) {
    result.set(part, at);
    at += part.length;
  }
  return result;
}

function binary(value: DetCbor | undefined, length?: number) {
  check(value instanceof Uint8Array && (length === undefined || value.length === length));
  return new Uint8Array(value);
}

function u64(n: number) {
  const data = new Uint8Array(8);
  dataView(data).setBigUint64(0, BigInt(n));
  return data;
}

function lp(text: string) {
  const bytes = encoder.encode(text);
  check(bytes.length < 256);
  return join(Uint8Array.of(0, bytes.length), bytes);
}

function base64url(key: Uint8Array) {
  return btoa(String.fromCharCode(...key)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function inventory(cursor?: string | Uint8Array) {
  return tuple(1, tuple("lens", "summary", tuple("inventory")), cursor, 50);
}

// Exact reads are one-shot. They never replace the live history or list subscription.
export async function selectedRow(viewer: Awaited<ReturnType<typeof openViewer>>,
  thread: { id: string; backend: string }, projection: "compact" | "summary") {
  const scope = tuple("exact", projection, tuple(thread.id, thread.backend));
  return exactRow(await viewer.read("collection.read", tuple(1, scope, undefined, 1)), thread);
}

export async function selectedReview(viewer: Awaited<ReturnType<typeof openViewer>>,
  thread: { id: string; backend: string }, review: { provider: string; org: string; repo: string; number: number },
  owner?: string, signal?: AbortSignal) {
  const verify = (viewer.navigation ?? 0) >= 4 ? tuple(review.provider, review.org, review.repo, review.number) : undefined;
  const scope = tuple("exact", "summary", tuple(thread.id, thread.backend), verify);
  let page: Fields;
  try {
    page = await viewer.read("collection.read", tuple(1, scope, undefined, 1), owner, signal);
  } catch (error) {
    if (error instanceof ReadError && error.code === WireErrorCode.ERR_SCOPE_DENIED) return;
    throw error;
  }
  const metadata = page.get(10);
  const observed = verify && metadata instanceof Map ? metadata.get(1) : undefined;
  return { row: exactRow(page, thread), observed: typeof observed === "number" ? observed : undefined };
}

function exactRow(page: Fields, thread: { id: string; backend: string }) {
  const rows = page.get(6);
  check(Array.isArray(rows) && rows.length === 1);
  const row = fields(rows[0]);
  check(row.get(1) === thread.id && row.get(17) === thread.backend);
  return row;
}

export function transcriptItems(turns: DetCbor | undefined) {
  check(Array.isArray(turns));
  const result: Fields[] = [];
  for (const turn of turns) {
    const items = fields(turn).get(2);
    check(Array.isArray(items));
    let previous: Fields | undefined;
    let end = 0;
    for (const value of items) {
      const item = fields(value);
      const text = item.get(3);
      const offset = item.get(5);
      check(typeof text === "string" && typeof offset === "number");
      if (previous && previous.get(1) === item.get(1) && previous.get(2) === item.get(2)
        && previous.get(4) === item.get(4) && offset === end) {
        previous.set(3, String(previous.get(3)) + text);
      } else {
        previous = new Map(item);
        result.push(previous);
      }
      end = offset + encoder.encode(text).length;
    }
  }
  return result;
}

/** An image ready to send, named by its SHA-256. */
export interface WireImage { digest: Uint8Array; type: string }

type TurnDispatch = Infer<typeof turnCommand.dispatch>;
type TurnIdentity = Pick<Infer<typeof turnCommand.lookup>, "owner" | "requestId"> & {
  target: Pick<TurnDispatch["target"], "threadId" | "backend">;
};
type PhoneTurn = TurnIdentity & {
  created: number;
  text: string;
  images?: readonly { digest: Uint8Array; type: ConnectImageType }[];
  assets?: readonly Asset[];
  steer?: boolean;
};
type TurnMethod = "command.dispatch" | "command.receipt";
type TurnReader = { read(method: TurnMethod, params: Fields, remote?: string): Promise<Fields> };
export type TurnReceipt = Infer<typeof turnCommand.receipt>;

async function prepareReplyCommand({ owner, target, requestId, created, text, images, assets, steer }: PhoneTurn) {
  check(Number.isSafeInteger(created) && !(images?.length && assets?.length));
  return prepareCommand(messageCommand({ owner, target, requestId, createdAtMs: BigInt(created) }, {
    ...(assets?.length && { resources: references(assets, owner, target) }),
    input: text, previousImages: images?.map(({ digest, type }) => {
      check(digest instanceof Uint8Array);
      return { digest: new Uint8Array(digest), mediaType: type };
    }),
  }, steer ? { kind: "join" } : { kind: "submit", busy: "queue" }));
}

// The caller can move to another thread or lose the route while awaiting a
// result. Never accept a different command's receipt, including on recovery.
function bindTurn(method: TurnMethod, params: Fields, digest: Uint8Array) {
  const expected = digest.slice();
  return async (viewer: TurnReader, remote?: string): Promise<TurnReceipt> => {
    const response = await viewer.read(method, structuredClone(params), remote);
    const receipt = validatePwf3Response(method, params, response);
    check(receipt.tag === "turn.start" && expected.length === 32 && expected.every((b, i) => receipt.payloadHash[i] === b));
    return receipt;
  };
}

/** Keep the send separate so a viewer can recheck its session after hashing. */
export async function prepareTurn(input: PhoneTurn) {
  const request = await prepareReplyCommand(input);
  const send = bindTurn("command.dispatch", fields(encodeValue(turnCommand.dispatch, request)), request.payloadHash);
  return Object.assign(send, { payloadHash: request.payloadHash.slice() });
}

export function lookupTurn({ owner, requestId, target }: TurnIdentity, payloadHash: Uint8Array) {
  return bindTurn("command.receipt", fields(encodeValue(turnCommand.lookup, { tag: "turn.start", owner, requestId, target })), payloadHash);
}

/** Wire fixtures also exercise the expanded form a CBOR reader hands to the owner. */
export async function turnDispatch(owner: string, target: Fields, id: string, created: number, text: string,
  images: readonly WireImage[] = [], steer = false) {
  const params = fields(encodeValue(turnCommand.dispatch, await prepareReplyCommand({
    owner, target: decodeValue(commands["turn.start"].target, target), requestId: id, created, text, steer,
    images: images.map(({ digest, type }) => ({ digest, type: decodeValue(connectImageType, type) })),
  })));
  return params.set(dispatchKeys.createdAtMs, created);
}

/** Where a new thread can start, with what it can run on if that computer says (CONNECT v10). */
export async function projectTargets(viewer: Awaited<ReturnType<typeof openViewer>>, owner?: string, launch = false) {
  return viewer.read("collection.read", tuple(2, tuple("roots", launch || undefined), undefined, 200), owner);
}

export async function threadTodos(viewer: Awaited<ReturnType<typeof openViewer>>,
  thread?: { id: string; backend: string }, owner?: string) {
  const scope = thread ? tuple("thread", tuple(thread.id, thread.backend)) : tuple("feed", "connect");
  return viewer.read("collection.read", tuple(11, scope, undefined, 200), owner);
}

/** Why this thread, or a new one with this provider, cannot take images. */
export async function imageRefusal(viewer: Awaited<ReturnType<typeof openViewer>>,
  destination: { thread: { id: string; backend: string } } | { backend: string; model?: string }, owner?: string) {
  const to = "thread" in destination ? tuple("check", tuple(destination.thread.id, destination.thread.backend))
    : tuple("check", undefined, tuple(destination.backend, destination.model || undefined));
  const refusal = (await viewer.read("connect.image", to, owner)).get(1);
  return typeof refusal === "string" ? refusal : undefined;
}

/** One piece of an image, either way. A busy computer did nothing, so repeating it is always safe. */
async function imagePiece(viewer: Awaited<ReturnType<typeof openViewer>>, params: Fields, owner: string | undefined, signal: AbortSignal) {
  for (let attempt = 1;; attempt++) {
    try {
      const reply = await viewer.read("connect.image", params, owner);
      signal.throwIfAborted();
      return reply;
    } catch (error) {
      if (signal.aborted || attempt === 4 || !(error instanceof ReadError) || error.code !== WireErrorCode.ERR_OVERLOADED_BUSY) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 250 * 2 ** attempt));
    signal.throwIfAborted();
  }
}

/** One picture of a message, by the name its history page gave it (CONNECT v13). */
export async function readPicture(viewer: Awaited<ReturnType<typeof openViewer>>, thread: { id: string; backend: string; remote?: string },
  picture: { message: string; ref: Uint8Array }, size: "preview" | "full", signal: AbortSignal, progress?: (share: number) => void) {
  const { bytes, first: { type, reduced } } = await readPieces(async offset => {
    const reply = await imagePiece(viewer, tuple("get", tuple(thread.id, thread.backend), picture.message, picture.ref, size, offset),
      thread.remote, signal);
    return { digest: reply.get(1) as Uint8Array, type: reply.get(2) as string, length: Number(reply.get(3)),
      data: reply.get(4) as Uint8Array, reduced: reply.get(5) === true };
  }, signal, progress);
  return { bytes, type, reduced };
}

/** A file that a reply in this thread links, by that link (CONNECT v28). */
export async function readReplyFile(viewer: Awaited<ReturnType<typeof openViewer>>, thread: { id: string; backend: string; remote?: string },
  path: string, signal: AbortSignal, progress?: (share: number) => void) {
  const { bytes } = await readPieces(async offset => {
    const reply = await imagePiece(viewer, tuple("file", tuple(thread.id, thread.backend), path, offset), thread.remote, signal);
    return { digest: reply.get(1) as Uint8Array, length: Number(reply.get(2)), data: reply.get(3) as Uint8Array };
  }, signal, progress);
  return bytes;
}

/** All of one file, two pieces at a time. */
async function readPieces<T extends { digest: Uint8Array; length: number; data: Uint8Array }>(piece: (offset: number) => Promise<T>,
  signal: AbortSignal, progress?: (share: number) => void) {
  signal.throwIfAborted();
  const first = await piece(0);
  const { length } = first;
  const bytes = new Uint8Array(length);
  let next = connectImagePiece, got = 0;
  const place = (offset: number, { data, ...from }: T) => {
    // The owner may have read a changed file in between.
    check(from.length === length && data.length === Math.min(connectImagePiece, length - offset)
      && from.digest.every((byte, i) => byte === first.digest[i]));
    bytes.set(data, offset);
    progress?.((got += data.length) / length);
  };
  const lane = async () => {
    while (next < length) {
      const offset = next;
      next += connectImagePiece;
      try { place(offset, await piece(offset)); }
      catch (error) {
        next = length;
        throw error;
      }
    }
  };
  place(0, first);
  await Promise.all([lane(), lane()]);
  return { bytes, first };
}

/**
 * Send one image ahead of its turn, a few pieces at a time. The owner keeps
 * pieces by content, so sending again after a failure resumes or repeats
 * harmlessly. The first piece reports an image the owner already holds.
 */
export async function sendImage(viewer: Awaited<ReturnType<typeof openViewer>>, image: WireImage & { bytes: Uint8Array },
  owner: string | undefined, signal: AbortSignal, progress: (sent: number) => void) {
  const { bytes, digest, type } = image;
  const stop = () => { next = bytes.length; };
  let sent = 0, next = 0, complete = false;
  const piece = async () => {
    const offset = next;
    next += connectImagePiece;
    const data = bytes.slice(offset, next);
    const params = tuple("put", digest, type, bytes.length, offset, data);
    const reply = await imagePiece(viewer, params, owner, signal).catch(error => {
      stop();
      throw error;
    });
    complete ||= reply.get(1) === true;
    progress(complete ? bytes.length : sent += data.length);
  };
  const lane = async () => { while (next < bytes.length && !complete) await piece(); };
  signal.throwIfAborted();
  await piece();
  await Promise.all([lane(), lane(), lane()]);
  check(complete);
}

async function commandDispatch(tag: string, owner: string, target: Fields, id: string, created: number, input: Fields) {
  const hash = await digest(encodeBytes(tuple(tag, owner, undefined, undefined, undefined, target, input)));
  return tuple(tag, owner, id, created, hash, target, input);
}

/** What a person chose for a new thread. Each value comes from the computer's own list. */
export interface LaunchChoice {
  effort?: string;
  speed?: CodexSpeed;
  access?: "default" | "auto" | "full-access";
  workspace?: "local" | "worktree";
  /** An environment of the project, or an empty string for none. */
  environment?: string;
}

const creation = commandSchemas("thread.create");

function prepareCreation(owner: string, id: string, created: number,
  backend: string, projectKey?: string, model?: string, title?: string, choice: LaunchChoice = {}) {
  check(Number.isSafeInteger(created));
  const { serviceTier, fastMode } = choice.speed ? codexSpeedSettings(choice.speed) : {};
  return prepareCommand(threadCreation({ owner, requestId: id, createdAtMs: BigInt(created) }, {
    backend: decodeValue(nativeBackend, backend), ...(projectKey && { projectKey }), ...(model && { model }), ...(title && { title }),
    ...(choice.access && { executionMode: choice.access }), ...(choice.effort && { reasoningEffort: choice.effort }),
    ...(serviceTier && { serviceTier }), ...(fastMode !== undefined && { fastMode }), ...(choice.workspace && { workMode: choice.workspace }),
    ...(choice.environment !== undefined && { codexEnvironmentRuntime: {
      ...(choice.environment && { environmentId: choice.environment }), executionTarget: "local",
    } }),
  }));
}

/** Expose the same encoding to compatibility fixtures. */
export async function createThreadDispatch(...args: Parameters<typeof prepareCreation>) {
  const command = await prepareCreation(...args);
  return fields(encodeValue(creation.dispatch, command)).set(dispatchKeys.createdAtMs, Number(command.createdAtMs));
}

export function createThreadLookup(owner: string, requestId: string) {
  return fields(encodeValue(creation.lookup, { tag: "thread.create", owner, requestId, target: { owner } }));
}

async function commandAnswer(viewer: TurnReader, method: TurnMethod, params: Fields, remote?: string): Promise<CommandAnswer> {
  let reply;
  try {
    reply = await viewer.read(method, structuredClone(params), remote);
  } catch (error) {
    return { ok: false, error: error instanceof ReadError
      ? { code: error.code as WireErrorCode, message: error.detail, retryable: error.retryable }
      : { code: WireErrorCode.ERR_PEER_DISCONNECTED, retryable: true } };
  }
  // A malformed answer is never proof of a refused effect.
  try {
    return { ok: true, value: validatePwf3Response(method, params, reply) };
  } catch {
    return { ok: false, error: { code: WireErrorCode.ERR_INTERNAL, message: "The command receipt did not match.", retryable: false } };
  }
}

/** Project the registry onto one verified device / destination. Transport
 * policy lives here so individual features cannot resend an uncertain effect. */
function viewerOperations(viewer: {
  services: number;
  scopes: number;
  decisions: boolean;
  read(method: string, params: Fields, owner?: string, cancel?: AbortSignal): Promise<Fields>;
}, local: string, remote?: string): ReceiptClient {
  const peer = remote ?? local;
  const request = (method: string, tag: string, value: unknown) => {
    const operation = getPwf3Operation(method, tag);
    if (!operation) throw new ReadError(WireErrorCode.ERR_PROFILE_UNSUPPORTED);
    const params = fields(encodeValue(operation.requestSchema, value));
    const required = phoneService(method, params);
    if (!required || (required === 15n && (!viewer.decisions || (viewer.scopes & 15) !== 15))
      || (BigInt(viewer.services) & required) !== (required & phoneExtras)) throw new ReadError(WireErrorCode.ERR_SCOPE_DENIED);
    return { params, operation };
  };
  return {
    peer,
    async read<Q extends DomainRead>(query: Q, signal?: AbortSignal): Promise<QueryResult<Q["tag"]>> {
      const { params, operation } = request("domain.read", query.tag, query);
      const result = await viewer.read("domain.read", params, remote, signal);
      return decodeValue(operation.resolve(params).responseSchema, result) as QueryResult<Q["tag"]>;
    },
    async receipt(key, signal) {
      if (key.owner !== peer) throw new ReadError(WireErrorCode.ERR_SCOPE_DENIED);
      const { params } = request("command.receipt", key.tag, key);
      return validatePwf3Response("command.receipt", params, await viewer.read("command.receipt", params, remote, signal));
    },
    async command(input, signal = new AbortController().signal) {
      if (input.owner !== peer) throw new ReadError(WireErrorCode.ERR_SCOPE_DENIED);
      const command = await prepareCommand(input);
      const { params } = request("command.dispatch", command.tag, command);
      const reader: TurnReader = { read: (method, packet) => viewer.read(method, packet, remote, signal) };
      const deadline = performance.now() + 60000;
      signal.throwIfAborted();
      const answer = await deliverCommand(command, {
        dispatch: () => commandAnswer(reader, "command.dispatch", params),
        receipt: key => commandAnswer(reader, "command.receipt", request("command.receipt", key.tag, key).params),
      }, {
        kind: "deadline", long: true, signal, remaining: () => deadline - performance.now(),
        pause: ms => new Promise(resolve => setTimeout(resolve, ms)),
      });
      if (!answer.ok) throw Object.assign(new ReadError(answer.error.code, answer.error.message,
        answer.error.retryable && !answer.uncertain), { uncertain: answer.uncertain });
      return answer.value;
    },
  };
}

/** What a computer reports of a start that is still running. Its times are by its own clock. */
export interface StartProgress {
  now: number;
  /** Absent where the computer does not report its steps. */
  stages?: ThreadStartupStage[];
}
export type StartPolicy = Omit<Foreground, "kind" | "starting"> & { starting(progress: StartProgress): void };

/** The first call must use the selected connection. Only receipt reads may cross a reconnect. */
export async function startViewerThread(
  connection: {
    selected: TurnReader;
    current(): TurnReader | undefined;
    remote?: string;
    /** Whether the route can carry the steps of the start now (CONNECT v18). */
    stages?(): boolean;
  },
  policy: StartPolicy, ...args: Parameters<typeof prepareCreation>
) {
  const { selected, remote } = connection;
  const current = connection.current.bind(connection);
  const command = await prepareCreation(...args);
  if (remote !== undefined && remote !== command.owner) throw new ReadError(WireErrorCode.ERR_SCOPE_DENIED);
  if (current() !== selected) throw new ReadError(WireErrorCode.ERR_PEER_DISCONNECTED);
  const answer = await deliverCommand(command, {
    dispatch: () => commandAnswer(selected, "command.dispatch", fields(encodeValue(creation.dispatch, command)), remote),
    receipt: key => {
      const viewer = current();
      if (viewer && key.tag === "thread.create") {
        return commandAnswer(viewer, "command.receipt", fields(encodeValue(creation.lookup, {
          ...key, ...(connection.stages?.() && { stages: true as const }),
        })), remote);
      }
    },
  }, { ...policy, kind: "foreground", starting(receipt) {
    const steps = receipt.tag === "thread.create" ? receipt.stages : undefined;
    policy.starting({ now: Number(receipt.updatedAtMs), ...(steps && { stages: steps.map(({ id, startedAtMs, endedAtMs, outcome }) => ({
      id, startedAt: Number(startedAtMs), ...(endedAtMs !== undefined && { endedAt: Number(endedAtMs) }), ...(outcome && { outcome }),
    })) }) });
  } });
  if (!answer.ok) throw new ReadError(answer.error.code, answer.error.message, answer.error.retryable && !answer.uncertain);
  const receipt = answer.value;
  if (receipt.tag !== "thread.create" || receipt.outcome !== "completed" || !receipt.result
    || receipt.result.backend !== command.typedInput.backend) throw new ReadError(WireErrorCode.ERR_INTERNAL);
  return receipt.result;
}

export function todoRevision(updatedAtMs: number | bigint): Uint8Array {
  const bytes = new Uint8Array(16);
  dataView(bytes).setBigUint64(0, BigInt(updatedAtMs));
  return bytes;
}

export function todoActionDispatch(owner: string, thread: { id: string; backend: string }, id: string,
  created: number, itemId: string, updatedAtMs: number | bigint, actionId: string, start?: Fields) {
  return commandDispatch("todo.action", owner, tuple("thread", tuple(thread.id, thread.backend)), id, created,
    tuple(itemId, todoRevision(updatedAtMs), actionId, start));
}

export function todoResolveDispatch(owner: string, thread: { id: string; backend: string }, id: string,
  created: number, itemId: string, updatedAtMs: number | bigint) {
  return commandDispatch("todo.resolve", owner, tuple("thread", tuple(thread.id, thread.backend)), id, created,
    tuple(itemId, todoRevision(updatedAtMs)));
}

/** Take back a dismissal (CONNECT v16). `updatedAtMs` is the version that the dismissal made. */
export function todoReopenDispatch(owner: string, thread: { id: string; backend: string }, id: string,
  created: number, itemId: string, updatedAtMs: number | bigint) {
  return commandDispatch("todo.resolve", owner, tuple("thread", tuple(thread.id, thread.backend)), id, created,
    tuple(itemId, todoRevision(updatedAtMs)).set(todoReopenField, true));
}

export function todoCheckDispatch(owner: string, thread: { id: string; backend: string }, id: string,
  created: number, itemId: string, updatedAtMs: number | bigint, checked: boolean) {
  return commandDispatch("todo.check", owner, tuple("thread", tuple(thread.id, thread.backend)), id, created,
    tuple(itemId, todoRevision(updatedAtMs), checked));
}

export function todoDeployDispatch(owner: string, thread: { id: string; backend: string }, id: string,
  created: number, itemId: string, updatedAtMs: number | bigint, environment: string) {
  return commandDispatch("todo.deploy", owner, tuple("thread", tuple(thread.id, thread.backend)), id, created,
    tuple(itemId, todoRevision(updatedAtMs), environment));
}

async function raw(key: CryptoKey) {
  return new Uint8Array(await crypto.subtle.exportKey("raw", key));
}

export async function deviceId(pair: CryptoKeyPair) {
  return base64url(await raw(pair.publicKey));
}

async function digest(data: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

// WebCrypto implementation of the fixed Connect profile of PWF3 §3.2.4.
// Never sign a client identity until the encrypted server proof matches the pin.
// One live thread feed change, in feed order. A fresh turn ends the
// previous one. A repeated turn ID with no items marks its completion.
export type LiveChange =
  | { kind: "turn"; turnId: string; fresh: boolean }
  | { kind: "item"; turnId: string; id: string; role: string; origin: DetCbor | undefined; text: string; fresh: boolean };

export interface ViewerSocket extends EventTarget {
  readonly protocol: string;
  readonly bufferedAmount: number;
  close(): void;
  send(data: Uint8Array<ArrayBuffer>): void;
  /**
   * A carrier that can add a direct link below the same records. Its setup
   * messages carry addresses, so they travel encrypted, inside the session.
   */
  readonly direct?: {
    /** The computer can do it too. */
    ready(send: (attempt: number, payload: Uint8Array) => void): void;
    receive(attempt: number, payload: Uint8Array): void;
  };
}

export interface PhoneIdentity {
  socket: ViewerSocket;
  key: Uint8Array;
  sign(data: Uint8Array): Promise<Uint8Array>;
  pairingNonce?: string;
}

export type DashboardListener = {
  ready(): void;
  batch(value: Fields): void;
  reset(reason: ReadError): void;
};

async function initiate(host: Machine, identity: CryptoKeyPair | PhoneIdentity) {
  const subtle = crypto.subtle;
  const base = Number(Pwf3CoreFeature.CORE_NATIVE | Pwf3CoreFeature.CORE_RPC_CANCEL);
  const direct = Number(Pwf3CoreFeature.CORE_CARRIER_UPGRADE);
  const features = base | ("sign" in identity && identity.socket.direct ? direct : 0)
    | ("sign" in identity && !identity.pairingNonce ? Number(Pwf3CoreFeature.CORE_HISTORY_WINDOW | Pwf3CoreFeature.CORE_PHONE_OPERATIONS | Pwf3CoreFeature.CORE_STREAM_RELAY) : 0);
  const paired = "sign" in identity && !identity.pairingNonce;
  const scopes = paired ? Number(15n | phoneExtras) : "sign" in identity ? 15 : 3;
  const request = pwf3ProfileOffers(paired ? "services" : "sign" in identity ? "local" : "viewer");
  const offeredThreads = request.get(Profile.THREADS_CORE)!;
  const offeredGit = request.get(Profile.WORKSPACE_GIT) ?? 0;
  const offeredTerminal = request.get(Profile.REALTIME_PTY) ?? 0;
  const ephemeral = await subtle.generateKey("X25519", false, ["deriveBits"]) as CryptoKeyPair;
  const pub = await raw(ephemeral.publicKey);
  const nonce = crypto.getRandomValues(new Uint8Array(32));
  const offered = request.get(Profile.NAVIGATION)!;
  const offeredTodos = request.get(Profile.THREAD_TODOS) ?? 0;
  const gateway = request.get(Profile.CONNECT) ?? 0;
  const profiles = (navigation: number, todosVer: number, routes: number, threads: number, git: number, terminal: number) => {
    const entries: [number, number][] = [[Profile.NAVIGATION, navigation], [Profile.THREADS_CORE, threads]];
    if (todosVer) entries.push([Profile.THREAD_TODOS, todosVer]);
    if (git) entries.push([Profile.WORKSPACE_GIT, git]);
    if (terminal) entries.push([Profile.REALTIME_PTY, terminal]);
    if (routes) entries.push([Profile.CONNECT, routes]);
    const bytes = new Uint8Array(2 + entries.length * 4);
    bytes[1] = entries.length;
    let offset = 2;
    for (const [id, version] of entries) {
      bytes[offset + 1] = id;
      bytes[offset + 3] = version;
      offset += 4;
    }
    return bytes;
  };
  return {
    init: encodeBytes(tuple(3, pub, nonce, features, request, scopes)),
    async accept(bytes: Uint8Array) {
      check(bytes.length <= PWF3_PRE_AUTH_BYTES);
      const msg = unpack(bytes);
      check(msg.size === 5 && msg.get(1) === 3);
      const chosen = msg.get(4);
      check(typeof chosen === "number" && Number.isSafeInteger(chosen) && chosen >= base && chosen <= features
        && (chosen & features) === chosen && (chosen & base) === base);
      const remote = binary(msg.get(2), 32);
      const serverNonce = binary(msg.get(3), 32);
      const sealed = binary(msg.get(5));
      const th = await digest(join("PWF3-transcript-v3\0", Uint8Array.of(3), pub, nonce, u64(features),
        profiles(offered, offeredTodos, gateway, offeredThreads, offeredGit, offeredTerminal), u64(scopes), remote, serverNonce, u64(chosen)));
      const server = await subtle.importKey("raw", remote, "X25519", false, []);
      const secret = await subtle.deriveBits({ name: "X25519", public: server }, ephemeral.privateKey, 256);
      const ikm = await subtle.importKey("raw", secret, "HKDF", false, ["deriveKey", "deriveBits"]);
      new Uint8Array(secret).fill(0);
      const derive = (label: string, usage: KeyUsage) => subtle.deriveKey({
        name: "HKDF", hash: "SHA-256", salt: th, info: join("PWF3-", label, "\0", th),
      }, ikm, { name: "AES-GCM", length: 256 }, false, [usage]);
      const application = async (label: string, usage: KeyUsage) => trafficKey(await subtle.deriveBits({
        name: "HKDF", hash: "SHA-256", salt: th, info: join("PWF3-", label, "\0", th),
      }, ikm, 256), usage, 0);
      const algorithm = { name: "AES-GCM", iv: new Uint8Array(12), additionalData: th };
      const auth = unpack(new Uint8Array(await subtle.decrypt(algorithm, await derive("hs-s2c", "decrypt"), sealed)));
      const key = binary(auth.get(2), 32);
      const selected = fields(auth.get(3));
      const navigation = selected.get(Profile.NAVIGATION);
      check(typeof navigation === "number" && Number.isInteger(navigation)
        && (navigation === 2 || (offered === connectNavigationVersion && navigation >= 3 && navigation <= offered)));
      const todos = selected.get(Profile.THREAD_TODOS) ?? 0;
      check(typeof todos === "number" && Number.isInteger(todos) && todos >= 0 && todos <= offeredTodos);
      const routes = selected.get(Profile.CONNECT) ?? 0;
      check(typeof routes === "number" && Number.isInteger(routes) && routes >= 0 && routes <= gateway);
      const threads = selected.get(Profile.THREADS_CORE);
      check(threads === 1 || (offeredThreads === 2 && threads === 2));
      const git = selected.get(Profile.WORKSPACE_GIT) ?? 0;
      check(typeof git === "number" && Number.isInteger(git) && git >= 0 && git <= offeredGit);
      const terminal = selected.get(Profile.REALTIME_PTY) ?? 0;
      check(terminal === 0 || (offeredTerminal === 1 && terminal === 1));
      const granted = auth.get(4);
      check(typeof granted === "number" && Number.isInteger(granted) && granted > 0
        && (granted & ~scopes) === 0 && (granted & 3) === 3);
      check(auth.size === 5 && auth.get(1) === host.id && base64url(key) === host.key
        && selected.size === 2 + (todos ? 1 : 0) + (routes ? 1 : 0) + (git ? 1 : 0) + terminal);
      const pin = await subtle.importKey("raw", key, "Ed25519", false, ["verify"]);
      check(await subtle.verify("Ed25519", pin, binary(auth.get(5), 64),
        join("PWF3-handshake-server-v3\0", th, lp(host.id), key, profiles(navigation, todos, routes, threads, git, terminal), u64(granted))));
      const full = await digest(join(th, sealed));
      const device = "sign" in identity ? identity.key : await raw(identity.publicKey);
      const id = "sign" in identity && identity.pairingNonce
        ? "pair-" + identity.pairingNonce : "device-" + base64url(device);
      const input = join("PWF3-handshake-client-v3\0", full, lp(id), device);
      const signature = "sign" in identity ? await identity.sign(input)
        : await subtle.sign("Ed25519", identity.privateKey, input);
      const finish = await subtle.encrypt({ ...algorithm, additionalData: full }, await derive("hs-c2s", "encrypt"),
        encodeBytes(tuple(id, device, new Uint8Array(signature))));
      return {
        finish: encodeBytes(tuple(new Uint8Array(finish))),
        scopes: granted, navigation, todos, routes, threads, git,
        services: Number(phoneOperations(BigInt(granted), BigInt(chosen), new Map([[Profile.THREADS_CORE, threads], [Profile.WORKSPACE_GIT, git], [Profile.REALTIME_PTY, terminal], [Profile.CONNECT, routes]]))),
        direct: (chosen & direct) !== 0, features: BigInt(chosen),
        tx: await application("app-c2s", "encrypt"), rx: await application("app-s2c", "decrypt"),
      };
    },
  };
}

function dataView(bytes: Uint8Array) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// Retain only non-extractable handles, wiping raw material immediately.
async function trafficKey(raw: ArrayBuffer, usage: KeyUsage, epoch: number) {
  try {
    const aes = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, [usage]);
    const mac = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return { aes, mac, epoch, usage, count: 0, started: Date.now() };
  } finally {
    new Uint8Array(raw).fill(0);
  }
}

type TrafficKey = Awaited<ReturnType<typeof trafficKey>>;

async function rotate(key: TrafficKey) {
  const epoch = (key.epoch + 1) & 255;
  const raw = await crypto.subtle.sign("HMAC", key.mac, join("PWF3-rekey-v3\0", Uint8Array.of(epoch, 1)));
  return trafficKey(raw, key.usage, epoch);
}

function cipher(counter: Uint8Array, epoch: number) {
  return { name: "AES-GCM", iv: join(new Uint8Array(4), counter), additionalData: join(Uint8Array.of(epoch), counter) };
}

export class ReadError extends Error {
  constructor(readonly code: number, readonly detail?: string, readonly retryable = false, readonly retry_after_ms?: number) {
    super(detail || "PWF3 read refused");
  }
}

/** What a turn did before one message (CONNECT v14). */
export async function readSteps(viewer: Awaited<ReturnType<typeof openViewer>>,
  thread: { id: string; backend: string; remote?: string }, message: string) {
  const params = tuple(tuple(thread.id, thread.backend), 1, message).set(historyStepsField, true);
  return fields((await viewer.read("thread.history", params, thread.remote)).get(stepsField));
}

export async function readHistory(viewer: Awaited<ReturnType<typeof openViewer>>,
  thread: { id: string; backend: string; remote?: string }, before?: string | Uint8Array, images?: "count" | "name",
  working = false, activity = false, allowSizeRetry?: () => boolean) {
  const request = (limit: number) => {
    const params = tuple(tuple(thread.id, thread.backend), limit, before);
    // The wire refuses a map whose keys are out of order.
    if (images === "count") params.set(historyImagesField, true);
    if (working) params.set(historyWorkingField, true);
    if (images === "name") params.set(historyPicturesField, true);
    return activity ? params.set(historyActivityField, true) : params;
  };
  try {
    return await viewer.read("thread.history", request(10), thread.remote);
  } catch (error) {
    // A page can exceed the frame limit even when its newest message fits.
    // Only an explicit size refusal permits one smaller read at this anchor.
    if (!(error instanceof ReadError) || error.code !== WireErrorCode.ERR_ITEM_TOO_LARGE) throw error;
    if (allowSizeRetry && !allowSizeRetry()) throw error;
    return viewer.read("thread.history", request(1), thread.remote);
  }
}

function browserSocket(hostname: string) {
  const socket = new WebSocket("wss://" + hostname + "/v3/fed/ws", "pwragent-fed.v3");
  socket.binaryType = "arraybuffer";
  return socket;
}

// How long a phone waits without a word before it asks whether the link lives.
const quietMs = 30000;

// The dashboard, selected thread and tool interests share one connection.
// Bound ordinary calls to eight and serialize WebCrypto to preserve record order.
export async function openViewer(host: Machine, pair: CryptoKeyPair | PhoneIdentity, signal: AbortSignal,
  changed: (refreshThread?: boolean) => void, disconnected: (reason?: ReadError) => void, grantReduced?: (scopes: number, close: () => void) => void) {
  check(host.protocol === 3 && host.provisioned && hostId.test(host.id) && connectKey.test(host.key)
    && ("sign" in pair || host.hostname.startsWith("pwa-" + host.id + "."))
    && /^[a-z0-9.-]+$/.test(host.hostname));
  const handshake = await initiate(host, pair);
  signal.throwIfAborted();
  const caller = "sign" in pair ? "device-" + base64url(pair.key) : undefined;
  const ws: ViewerSocket = "sign" in pair ? pair.socket : browserSocket(host.hostname);
  let lastSubscription = 0;
  let feed: { abort: AbortController; thread: boolean } | undefined;
  let focus: { abort: AbortController; changed(): void; reduced(scopes: number): void; snapshotOnly: boolean } | undefined;
  let generation = 0;
  let currentPage: Fields | VerifiedWindow | undefined;
  let appendText: ((batch: Fields) => boolean) | undefined;
  // The selection of a thread's newest page that is still being read.
  let selecting: number | undefined;
  let missed = false;
  let dashboard: AbortController | undefined;
  let established = false;
  let stopped = false;
  let keys: Awaited<ReturnType<typeof handshake.accept>> | undefined;
  let feedCredit = 0, stream = 0, waiting = 0, outbound = 0, linking = 0, imaging = 0, voicing = 0;
  // Image calls waiting for one of their slots.
  const imageQueue: (() => void)[] = [];
  let sending = Promise.resolve(), receiving = Promise.resolve();
  let partial = new Uint8Array();
  type Call = {
    finish(reply?: Fields, error?: Error): void;
    narrow(scopes: bigint): void;
  };
  const pending = new Map<number, Call>();
  // Timed-out requests, and whether each one named another owner.
  const expired = new Map<number, { routed: boolean; narrowed: boolean }>();
  let probe: { timestamp: number; deadline: number; timeout: ReturnType<typeof setTimeout> } | undefined;
  const ready = Promise.withResolvers<void>();
  const timer = setTimeout(close, 15000);
  // The computer sends something at least every 20 seconds. A phone's link can
  // die in a dead zone without a word, so a longer silence is worth a question.
  let heard = 0, silence: ReturnType<typeof setTimeout> | undefined;
  function listen(wait = quietMs) {
    silence = setTimeout(() => {
      const left = heard + quietMs - performance.now();
      if (left <= 0) checkLiveness(5000);
      listen(left > 0 ? left : quietMs);
    }, wait);
  }
  const bulk = new ViewerBulk((type, id, payload, current) => send(5, type, id, payload, current));
  const interests = new ViewerInterests({
    owner: host.id, grants: () => BigInt(keys?.scopes ?? 0),
    next: () => ++lastSubscription, features: () => keys?.features ?? 0n,
    navigation: () => keys?.navigation,
    send: (type, body) => { if (!stopped) send(3, type, 0, body); },
  });
  const terminals = new ViewerTerminals({
    interests, error: code => new ReadError(code),
    send: (type, id, bytes, valid) => { if (!stopped) send(4, type, id, bytes, valid); },
    credit: (id, size) => { if (!stopped) send(1, 6, 0, tuple(4, id, size)); },
  });
  function close() { stop(); }
  function retireFeed() {
    const old = feed;
    missed = false;
    feed = currentPage = appendText = undefined;
    old?.abort.abort();
  }

  function endSelection(revision: number) {
    if (revision !== selecting) return;
    selecting = undefined;
    // Publishing a replacement cut retires the prior feed and clears
    // missed. A failed refresh must not swallow intervening text.
    if (missed && !stopped && revision === generation) {
      retireFeed();
      if (focus) focus.changed();
      else changed(true);
    }
  }

  function watchPage(
    request: { topic: "thread"; scope: Infer<typeof windowThread> } | { topic: "collection"; scope: Infer<typeof inventoryRequest> },
    resume: ReplayCursor, owner?: string, page?: Fields | VerifiedWindow,
  ) {
    retireFeed();
    const thread = request.topic === "thread";
    const active = feed = { abort: new AbortController(), thread };
    currentPage = page;
    const refresh = () => thread && focus ? focus.changed() : changed(thread);
    try {
      interests.watch({
        ...request, resume,
        ...(owner && { route: { destination: owner, path: [caller!], effectiveScopeMask: 3n } }),
      }, thread ? 3n : 1n, active.abort.signal, {
        ready() {},
        apply(_events, _cursor, packet) {
          // A pending selection will bring its own cut. A missed append
          // retires this feed before scheduling a single replacement read.
          if (feed !== active) return;
          if (selecting !== undefined) {
            missed = true;
            return;
          }
          if (appendText?.(packet)) return;
          if (appendText) retireFeed();
          currentPage = undefined;
          refresh();
        },
        reset(code) {
          if (feed !== active || stopped) return;
          retireFeed();
          // Grant loss is handled by grantReduced, never by a fresh read.
          const mask = thread ? 3 : 1;
          if (code === WireErrorCode.ERR_SCOPE_DENIED && ((keys?.scopes ?? 0) & mask) !== mask) return;
          // A routed failure belongs only to this owner. Keep the gateway
          // and its other projections alive, then reread this selection.
          if (!owner && (!focus || !thread) && code !== WireErrorCode.ERR_CURSOR_EXPIRED
            && !(thread && code === WireErrorCode.ERR_RESOURCE_NOT_FOUND)) return stop(new ReadError(code));
          refresh();
        },
      });
    } catch (error) {
      retireFeed();
      throw error;
    }
  }

  function deselect() {
    generation++;
    selecting = undefined;
    retireFeed();
    const old = focus;
    focus = undefined;
    old?.abort.abort();
  }

  function stop(refusal?: ReadError) {
    if (stopped) return;
    stopped = true;
    deselect();
    dashboard?.abort();
    dashboard = undefined;
    keys = undefined;
    bulk.revoke();
    terminals.narrow(true);
    interests.narrow(0n, true);
    signal.removeEventListener("abort", close);
    ws.removeEventListener("open", open);
    ws.removeEventListener("message", message);
    ws.removeEventListener("close", close);
    ws.removeEventListener("error", close);
    clearTimeout(timer);
    clearTimeout(silence);
    clearTimeout(probe?.timeout);
    ws.close();
    for (const call of pending.values()) call.finish();
    if (!established) ready.reject(new Error("Could not authenticate computer"));
    else if (!signal.aborted) disconnected(refusal);
  }

  function encode(lane: number, type: number, id: number, body: Fields | Uint8Array) {
    const payload = body instanceof Uint8Array ? body : encodeBytes(body);
    check(payload.length <= 65535 - 16);
    const header = new Uint8Array(16);
    const view = dataView(header);
    view.setUint32(0, PWF3_MAGIC);
    header.set([3, lane, 0, type], 4);
    view.setUint32(8, id);
    view.setUint32(12, payload.length);
    return join(header, payload);
  }

  async function write(key: TrafficKey, bytes: Uint8Array<ArrayBuffer>) {
    const counter = u64(key.count++);
    const data = await crypto.subtle.encrypt(cipher(counter, key.epoch), key.aes, bytes);
    check(!stopped && ws.bufferedAmount < 262144);
    ws.send(join(counter, new Uint8Array(data)));
  }

  function send(lane: number, type: number, id: number, body: Fields | Uint8Array, current?: () => boolean) {
    check(keys && !stopped && outbound < 32);
    const bytes = encode(lane, type, id, body);
    outbound++;
    sending = sending.then(async () => {
      if (current && !current()) { outbound--; return; }
      check(keys && !stopped);
      const tx = keys.tx;
      if (tx.count >= PWF3_REKEY_RECORDS || Date.now() - tx.started >= 3600000) {
        await write(tx, encode(1, 7, 0, tuple((tx.epoch + 1) & 255)));
        keys.tx = await rotate(tx);
        check(!stopped);
      }
      await write(keys.tx, bytes);
      outbound--;
    }).catch(close);
  }

  // Wakeups and timed-out reads share one encrypted challenge. A path
  // hint is never evidence of authorization or a replacement for replay.
  function checkLiveness(timeout = 3000) {
    if (stopped) return;
    const timestamp = Math.floor(performance.now());
    const deadline = timestamp + timeout;
    if (probe) {
      if (deadline < probe.deadline) {
        clearTimeout(probe.timeout);
        probe.deadline = deadline;
        probe.timeout = setTimeout(close, timeout);
      }
      return;
    }
    probe = { timestamp, deadline, timeout: setTimeout(close, timeout) };
    try { send(1, Pwf3FrameType.Control.PING, 0, tuple(probe.timestamp)); }
    catch { close(); }
  }

  async function receive(bytes: Uint8Array<ArrayBuffer>) {
    if (!keys) {
      const accepted = await handshake.accept(bytes);
      check(!stopped);
      keys = accepted;
      ws.send(keys.finish);
      send(1, Pwf3FrameType.Control.SESSION_ROLE, 0, tuple(Pwf3PeerRole.client, 0));
      return;
    }
    const rx = keys.rx;
    heard = performance.now();
    check(bytes.length >= 25 && dataView(bytes).getBigUint64(0) === BigInt(rx.count));
    const plain = await crypto.subtle.decrypt(cipher(bytes.subarray(0, 8), rx.epoch), rx.aes, bytes.subarray(8));
    // Only a count boundary can interrupt a fragmented frame. Never sniff
    // ordinary continuation bytes for a control header.
    const required = rx.count++ === PWF3_REKEY_RECORDS;
    const frame = required ? new Uint8Array(plain) : join(partial, new Uint8Array(plain));
    const header = dataView(frame);
    check(!stopped && header.getUint32(0) === PWF3_MAGIC && frame[4] === 3 && frame[6] === 0);
    const length = header.getUint32(12) + 16;
    check(length <= 262144 + 16 && frame.length <= length);
    const lane = frame[5], type = frame[7], id = header.getUint32(8);
    if (!established) {
      check(lane === 1 && type === Pwf3FrameType.Control.SESSION_ROLE && id === 0 && length === frame.length);
      const { role, receiveScopes } = decodeValue(sessionRole, unpack(frame.subarray(16)));
      check(role === Pwf3PeerRole.owner || role === Pwf3PeerRole.dual);
      check((receiveScopes & ~BigInt(keys.scopes)) === 0n && (receiveScopes & 1n) !== 0n);
      keys.scopes = Number(receiveScopes);
      established = true;
      clearTimeout(timer);
      if ("sign" in pair) listen();
      ready.resolve();
      if (keys.direct) ws.direct!.ready((attempt, payload) => send(1, Pwf3FrameType.Control.CARRIER_SIGNAL, 0, tuple(attempt, payload)));
      return;
    }
    if (required || (lane === 1 && type === 7)) {
      check(lane === 1 && type === 7 && id === 0 && length === frame.length);
      check(unpack(frame.subarray(16)).get(1) === ((rx.epoch + 1) & 255));
      keys.rx = await rotate(rx);
      return;
    }
    if (frame.length < length) {
      check(plain.byteLength === 65535);
      partial = frame;
      return;
    }
    partial = new Uint8Array();
    if (lane === 5) {
      check(!!(keys.features & Pwf3CoreFeature.CORE_PHONE_OPERATIONS) && id >= 0x40000000 && (type === 3 || type === 5));
      bulk.receive(type, id, frame.subarray(16));
      send(1, 6, 0, tuple(lane, id, length));
      return;
    }
    if (lane === 4) {
      if (id >= 0x40000000 && (type === 1 || type === 6) && (keys.services & Number(phoneScope.terminal))) {
        terminals.receive(id, type, frame.subarray(16));
        return;
      }
      check(type === Pwf3FrameType.RealtimeIo.CONNECT && id === 1 && keys.routes && "sign" in pair);
      // Builds 1.6.32 to 1.6.35 still offer the retired private circuits.
      send(1, 6, 0, tuple(lane, id, length));
      return;
    }
    const body = unpack(frame.subarray(16));
    if (lane === 1) {
      if (type === Pwf3FrameType.Control.PONG) {
        check(id === 0 && probe && body.get(1) === probe.timestamp);
        clearTimeout(probe.timeout);
        probe = undefined;
        return;
      }
      if (type === Pwf3FrameType.Control.CARRIER_SIGNAL) {
        const attempt = body.get(1);
        check(id === 0 && keys.direct && body.size === 2 && typeof attempt === "number");
        ws.direct!.receive(attempt, binary(body.get(2)));
        return;
      }
      check(id === 0 && (type === 3 || type === 6 || type === 10));
      if (type === Pwf3FrameType.Control.WINDOW_UPDATE && body.get(1) === 4) {
        terminals.credit(Number(body.get(2)), Number(body.get(3)));
      }
      if (type === 10) {
        const next = body.get(1);
        check(typeof next === "number" && Number.isInteger(next) && next >= 0
          && next <= keys.scopes && (next & ~keys.scopes) === 0);
        if (next !== keys.scopes) {
          // Enforce monotonic grants here. The active view decides which
          // reductions require disconnecting, independently of feed events.
          keys.scopes = next;
          // Session aborts pending RPCs that lose access. Their replies
          // may never arrive. Retire those calls without dropping siblings.
          for (const call of pending.values()) call.narrow(BigInt(next));
          if ((BigInt(next) & phoneUpload) !== phoneUpload) bulk.revoke();
          if ((BigInt(next) & phoneTerminal) !== phoneTerminal) terminals.narrow();
          interests.narrow(BigInt(next));
          focus?.reduced(next);
          grantReduced?.(next, close);
        }
      }
      if (type === 3) send(1, 4, 0, body);
      return;
    }
    if (lane === 3) {
      const subId = body.get(1);
      check(id === 0 && typeof subId === "number" && subId > 0 && subId <= lastSubscription);
      // A closed feed's last packet may cross a replacement SUB_OPEN.
      interests.receive(subId, type, body);
    } else {
      const pendingCall = pending.get(id);
      check(lane === 2 && (type === 2 || type === 3));
      if (!pendingCall) {
        // Return credit for one reply that crossed CANCEL. Never install
        // a subscription from it or silently discard a late access denial.
        const previous = expired.get(id);
        check(expired.delete(id));
        if (type === 3 && !previous?.routed) {
          const code = body.get(1);
          if ((code === WireErrorCode.ERR_SCOPE_DENIED && !previous?.narrowed) || code === WireErrorCode.ERR_AUTH_FAILED
            || code === WireErrorCode.ERR_PEER_REVOKED) return stop(new ReadError(code));
        }
      } else if (type === 2) pendingCall.finish(fields(body.get(1)));
      else {
        const detail = body.get(5);
        const hint = body.get(3);
        pendingCall.finish(undefined, new ReadError(Number(body.get(1)), typeof detail === "string" ? detail : undefined,
          body.get(2) === true, typeof hint === "number" && Number.isInteger(hint) && hint >= 0 && hint <= 0xffffffff ? hint : undefined));
      }
    }
    // Only lane 3 stream 0 persists. Even a maximum frame fits the
    // 512 KiB stream window with <32 KiB outstanding. RPC IDs are one-shot.
    if (lane === 3) {
      feedCredit += length;
      if (feedCredit < 32768) return;
      send(1, 6, 0, tuple(lane, id, feedCredit));
      feedCredit = 0;
    } else send(1, 6, 0, tuple(lane, id, length));
  }

  signal.addEventListener("abort", close, { once: true });
  ws.addEventListener("close", close);
  ws.addEventListener("error", close);
  const open = () => {
    if (ws.protocol !== "pwragent-fed.v3") return close();
    ws.send(handshake.init);
  };
  function message(event: Event) {
    const data = (event as MessageEvent).data;
    if (!(data instanceof ArrayBuffer) || data.byteLength > 65559 || ++waiting > 32) return close();
    receiving = receiving.then(() => receive(new Uint8Array(data))).then(() => { waiting--; }).catch(close);
  }
  ws.addEventListener("message", message);
  if ("sign" in pair) open();
  else ws.addEventListener("open", open);
  await ready.promise;
  return {
    close,
    // The dashboard owns the socket. The foreground view owns its calls
    // and live projection, even across A–B–A on the same physical link.
    focusThread(signal: AbortSignal, changed: () => void, reduced: (scopes: number) => void, snapshotOnly = false) {
      signal.throwIfAborted();
      check(!stopped && this.dashboard);
      deselect();
      const active = focus = { abort: new AbortController(), changed, reduced, snapshotOnly };
      const leave = () => { if (focus === active) deselect(); };
      signal.addEventListener("abort", leave, { once: true });
      active.abort.signal.addEventListener("abort", () => signal.removeEventListener("abort", leave), { once: true });
    },
    checkLiveness: () => checkLiveness(),
    get navigation() { return keys?.navigation; },
    get historyWindow() { return !!keys && !!(keys.features & Pwf3CoreFeature.CORE_HISTORY_WINDOW); },
    get todos() { return keys?.todos ?? 0; },
    /** The CONNECT version both ends speak. */
    get gitVersion() { return keys?.git ?? 0; },
    get connect() { return keys?.routes ?? 0; },
    // Whether this gateway can carry reads and replies for another owner.
    get routing() { return !!keys && keys.routes >= Pwf3ConnectVersion.threads; },
    // Whether it can also carry to-dos, new threads and review checks.
    get actions() { return !!keys && keys.routes >= connectActionsVersion; },
    // Whether it can carry the pages behind localhost links.
    get links() { return !!keys && keys.routes >= connectLinkVersion; },
    // Whether it can carry a message's images, for itself or another owner.
    get images() { return !!keys && keys.routes >= connectImageVersion; },
    // Whether it can carry the pictures of a message to this phone.
    /** Whether it can carry what a turn did, and its text as it is written. */
    get activity() { return !!keys && keys.routes >= connectActivityVersion; },
    get pictures() { return !!keys && keys.routes >= connectPictureVersion; },
    // Whether it can offer and carry the settings of a new thread.
    get launch() { return !!keys && keys.routes >= connectLaunchVersion; },
    // Whether it can carry the action inbox, for itself or another owner.
    get inbox() { return !!keys && keys.routes >= connectInboxVersion; },
    get decisions() {
      return !!keys && keys.routes >= Pwf3ConnectVersion.viewer && keys.threads >= 2
        && !!(keys.features & Pwf3CoreFeature.CORE_PHONE_OPERATIONS);
    },
    get decisionOrigin() { return JSON.stringify([host.id, caller]); },
    /** Whether a reply can join a running turn on this computer. */
    get steer() { return !!keys && keys.routes >= connectSteerVersion; },
    /** Whether this gateway can hold a live voice call. */
    get voice() { return !!keys && keys.routes >= connectVoiceVersion; },
    /** Whether it can report the steps of a thread that it is starting. */
    get starts() { return !!keys && keys.routes >= Pwf3ConnectVersion.starts; },
    /** Whether it can carry the taking back of a dismissed to-do. */
    get reopen() { return !!keys && keys.routes >= connectReopenVersion; },
    get dashboard() { return !!keys && keys.routes >= 3 && keys.navigation >= 3 && (keys.scopes & 3) === 3; },
    closeDashboard() {
      dashboard?.abort();
      dashboard = undefined;
    },
    followDashboard(cursor: Fields, listener: DashboardListener) {
      check(!stopped && !!keys && this.dashboard && !dashboard);
      const active = dashboard = new AbortController();
      try {
        interests.watch({
          topic: "dashboard", scope: { kind: "gateway", projection: "summary" },
          resume: decodeValue(replayCursor, cursor),
        }, 3n, active.signal, {
          ready: () => listener.ready(),
          apply: (_changes, _cursor, packet) => listener.batch(packet),
          reset(code) {
            if (active !== dashboard) return;
            dashboard = undefined;
            listener.reset(new ReadError(code));
          },
        });
      } catch (error) {
        if (active === dashboard) dashboard = undefined;
        active.abort();
        throw error;
      }
    },
    get scopes() { return keys?.scopes ?? 0; },
    terminals(remote?: string) {
      if (!(this.services & Number(phoneScope.terminal)) || !caller || (remote && !this.routing)) {
        throw new ReadError(WireErrorCode.ERR_SCOPE_DENIED);
      }
      const client = this.operations(remote);
      const control = terminalOperations(client, code => new ReadError(code));
      const reserve = async (id: number, signal: AbortSignal) => {
        const answer = await this.read("relay.pty", tuple(id), remote, signal);
        const ownerId = answer.get(1);
        check(typeof ownerId === "number" && ownerId >= 0x40000000 && (remote || ownerId === id));
        return ownerId;
      };
      const route = remote ? { destination: remote, path: [caller], effectiveScopeMask: phoneTerminal } : undefined;
      return {
        list: control.list, close: control.close,
        attach(thread: Parameters<ViewerTerminals["attach"]>[1], size: Parameters<ViewerTerminals["attach"]>[2],
          sink: Parameters<ViewerTerminals["attach"]>[3], signal: AbortSignal) {
          return terminals.attach(client, thread, size, sink, signal, { route, reserve });
        },
      };
    },
    git(remote?: string) {
      return gitOperations(this.operations(remote), code => new ReadError(code), (scope, resume, signal, listener) => {
        if (!caller || !(this.services & Number(phoneScope.git)) || (remote && !this.routing)) {
          throw new ReadError(WireErrorCode.ERR_SCOPE_DENIED);
        }
        interests.watch({
          topic: "git", scope, resume,
          ...(remote && { route: { destination: remote, path: [caller], effectiveScopeMask: phoneGit } }),
        }, phoneGit, signal, {
          ready: () => listener.ready(), apply: () => listener.changed(), reset: code => listener.reset(new ReadError(code)),
        });
      });
    },
    operations(remote?: string): ReceiptClient {
      return viewerOperations(this, host.id, remote);
    },
    get services() { return keys && !stopped && (keys.scopes & 7) === 7 ? keys.services & keys.scopes : 0; },
    async readWindow(cache: ViewerHistory, target: { id: string; backend: string; remote?: string }, before: string | undefined,
      access: () => number, saved?: readonly SavedText[], point?: HistoryFocus): Promise<VerifiedWindow> {
      const grant = access();
      const scopes = keys?.scopes;
      const { remote, id: threadId, backend } = target;
      if (!keys || !caller || !this.historyWindow || stopped || (grant & 3) !== 3
        || (keys.scopes & 3) !== 3 || (remote && !this.routing)) throw new ReadError(WireErrorCode.ERR_SCOPE_DENIED);
      const thread = { threadId, backend };
      const head = !before && !point;
      const selected = head ? ++generation : generation;
      const identity = { viewer: caller, profile: host.id, owner: remote ?? host.id, grants: JSON.stringify([scopes, grant]) };
      const authorized = () => !stopped && !signal.aborted && generation === selected && keys?.scopes === scopes && access() === grant;
      const pending = cache.prepare(identity, thread, "compact", before, authorized, point);
      if (head) selecting = selected;
      try {
        if (saved?.length) await pending.restore(saved);
        if (!pending.current()) throw new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED);
        const selectedSignal = focus ? AbortSignal.any([signal, focus.abort.signal]) : signal;
        // One deadline and retry budget cover a first screen's own pieces.
        const deadline = performance.now() + 10000, retries = { used: 0 };
        const open = async (part: typeof pending) => {
          const params = fields(encodeValue(windowRequest, part.request));
          const reply = await requestHistoryWindow({
            deadline, retries, current: part.current, signal: selectedSignal,
            stopped: code => new ReadError(code),
            read: async budget => decodeValue(windowReply, await this.read("thread.window", params, remote, selectedSignal, budget)),
          });
          const verified = await part.verify(reply).catch(() => {
            throw new ReadError(part.current() ? WireErrorCode.ERR_PROTOCOL_VIOLATION : WireErrorCode.ERR_CURSOR_EXPIRED);
          });
          if (!verified.commit()) throw new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED);
          return verified.page;
        };
        const latest = await open(pending);
        const page = head ? await fillHistoryScreen(latest, "compact", async handle => {
          const part = cache.prepare(identity, thread, "compact", handle, authorized);
          // A restart keeps these pieces only in the saved copy.
          if (saved?.length) await part.restore(saved);
          return open(part);
        }) : latest;
        if (!pending.current()) throw new ReadError(WireErrorCode.ERR_CURSOR_EXPIRED);
        if (page.snapshot) {
          // Commit the verified projection before publishing its cut. Never
          // let a hole read replace the selected subscription.
          watchPage({ topic: "thread", scope: thread }, page.snapshot, remote, page);
        }
        return page;
      } catch (error) {
        if (error instanceof ReadError && error.code === WireErrorCode.ERR_SCOPE_DENIED) {
          cache.retire(scope => scope.viewer === caller && scope.owner === identity.owner && scope.profile === identity.profile);
        }
        throw error;
      } finally {
        if (head) endSelection(selected);
      }
    },
    // Bind only after the matching page is installed. Until then a change
    // invalidates the read instead of appending to a previous selection.
    followText(page: Fields, append: (id: string, text: string, fresh: boolean) => boolean) {
      if (!feed || currentPage !== page || stopped || page.has(3)) return;
      const turns = page.get(1);
      check(Array.isArray(turns));
      const last = turns.length ? fields(turns.at(-1)) : undefined;
      let turnId = last?.get(1);
      const offsets = new Map<string, number>();
      if (last) {
        for (const row of transcriptItems([last])) {
          if (row.get(2) === "assistant") offsets.set(String(row.get(1)), encoder.encode(String(row.get(3))).length);
        }
      }
      appendText = body => {
        const events = body.get(4);
        if (!Array.isArray(events) || events.length !== 1) return false;
        const turn = fields(events[0]);
        const items = turn.get(2);
        if (turn.has(3) || !Array.isArray(items) || items.length !== 1 || (keys!.scopes & 3) !== 3) return false;
        const item = fields(items[0]);
        const id = String(item.get(1)), text = item.get(3);
        if (typeof text !== "string" || item.get(2) !== "assistant" || item.get(4) !== "message") return false;
        const sameTurn = turnId === turn.get(1);
        const previous = sameTurn ? offsets.get(id) : undefined;
        const offset = previous ?? 0;
        if (item.get(5) !== offset || !append(id, text, previous === undefined)) return false;
        if (!sameTurn) offsets.clear();
        turnId = turn.get(1);
        offsets.set(id, offset + encoder.encode(text).length);
        return true;
      };
    },
    // Apply every append-consistent feed event to the installed page: new
    // items at offset 0 in any role, contiguous UTF-8 appends, and turn
    // boundaries. Any other shape (gap, resource, new item in an older turn,
    // mismatched offset) returns false, and the caller recovers with one snapshot read.
    followThread(page: Fields | VerifiedWindow, apply: (change: LiveChange) => boolean) {
      if (!feed || currentPage !== page || stopped) return;
      const known = new Set<unknown>();
      let turnId: unknown;
      const offsets = new Map<string, number>();
      if (page instanceof Map) {
        if (page.has(3)) return;
        const turns = page.get(1);
        check(Array.isArray(turns));
        for (const turn of turns) {
          turnId = fields(turn).get(1);
          known.add(turnId);
          for (const value of (fields(turn).get(2) ?? []) as DetCbor[]) {
            const item = fields(value);
            const id = String(item.get(1)), text = item.get(3), offset = Number(item.get(5));
            // A resource segment ends a text run. It cannot be extended here.
            const end = typeof text === "string" ? offset + encoder.encode(text).length : -1;
            offsets.set(id, offsets.get(id) === -1 || end < 0 ? -1 : Math.max(offsets.get(id) ?? 0, end));
          }
        }
      } else {
        for (const item of page.entries) {
          if (item.type !== "message") continue;
          // ConnectFeed keys each independently growing writer by its item.
          turnId = item.id;
          known.add(turnId);
          offsets.set(item.id, item.partial ? item.liveEnd ?? -1 : item.bytes);
        }
      }
      appendText = body => {
        const events = body.get(4);
        if (!Array.isArray(events) || (keys!.scopes & 3) !== 3) return false;
        for (const value of events) {
          const turn = fields(value);
          const id = turn.get(1), items = turn.get(2);
          if (typeof id !== "string" || turn.has(3) || !Array.isArray(items)) return false;
          // A message can grow after a later one, such as a steer, joined its
          // page. Only text that the page already shows can grow there.
          const older = id !== turnId && known.has(id);
          if (older) {
            if (!items.length || !items.every(raw => offsets.has(String(fields(raw).get(1))))) return false;
          } else if (id !== turnId) {
            known.add(id);
            turnId = id;
            if (!apply({ kind: "turn", turnId: id, fresh: true })) return false;
          } else if (!items.length && !apply({ kind: "turn", turnId: id, fresh: false })) return false;
          for (const raw of items) {
            const item = fields(raw);
            const itemId = item.get(1), role = item.get(2), text = item.get(3), offset = item.get(5);
            if (typeof itemId !== "string" || typeof role !== "string" || typeof text !== "string") return false;
            const previous = offsets.get(itemId);
            if (offset !== (previous ?? 0)) return false;
            if (!apply({ kind: "item", turnId: id, id: itemId, role, origin: item.get(4), text, fresh: previous === undefined })) {
              return false;
            }
            offsets.set(itemId, offset + encoder.encode(text).length);
          }
        }
        return true;
      };
    },
    // An owner names another computer behind this gateway. The route carries
    // a destination and a ceiling. Both authorize this phone on every call.
    attachments(remote?: string) {
      return turnAttachments({
        bulk, read: (method, params, owner, cancel) => this.read(method, params, owner, cancel),
        allowed: () => !!(this.services & Number(phoneScope.attachments)) && (!remote || this.routing),
      }, remote ?? host.id, remote);
    },
    read(method: string, params: Fields, owner?: string, cancel?: AbortSignal, windowBudget?: number): Promise<Fields> {
      if (cancel?.aborted) return Promise.reject(new ReadError(WireErrorCode.ERR_CANCELLED));
      if (method === "thread.window" && windowBudget !== undefined) check(Number.isInteger(windowBudget) && windowBudget > 0);
      if (focus && (method === "thread.window" || method === "thread.history")) {
        cancel = cancel ? AbortSignal.any([cancel, focus.abort.signal]) : focus.abort.signal;
      }
      // A stopped upload can still hold every slot on a slow network. The next
      // one waits for its answers instead of failing.
      if (method === "connect.image" && imaging >= 4) {
        return new Promise<void>(free => { imageQueue.push(free); }).then(() => this.read(method, params, owner));
      }
      return new Promise<Fields>((resolve, reject) => {
        // A page's own calls are few and one always waits. They take no slot
        // from reads, and a full set of reads never breaks the page.
        // An upload keeps three calls going the same way.
        const link = method === "connect.link", image = method === "connect.image", voice = method === "connect.voice";
        check(!stopped && (link ? linking < 4 : image ? imaging < 4 : voice ? voicing < 4
          : pending.size - linking - imaging - voicing < 8));
        check(!owner || caller && keys && keys.routes >= (connectCallVersion(method, params) ?? Infinity));
        const via = (scopes: number) => owner ? tuple(owner, [caller!], scopes) : undefined;
        validatePwf3Request(method, params);
        const history = method === "thread.history";
        const selection = history ? !params.has(3) && !params.has(4)
          : method === "collection.read" && fields(params.get(2)).get(1) === "lens" && !params.has(3);
        const revision = selection ? ++generation : undefined;
        if (selection) {
          // Invalidation-only readers can also have an outstanding feed.
          if (feed?.thread && !currentPage) retireFeed();
          currentPage = appendText = undefined;
        }
        if (history) selecting = revision ?? selecting;
        const id = ++stream;
        const dispatch = method === "command.dispatch";
        const command = dispatch || method === "command.receipt";
        const tag = command ? params.get(dispatch ? dispatchKeys.tag : lookupKeys.tag) : undefined;
        // Opening a link searches the thread for its port on the owner. A pull
        // may wait there for 8 seconds, then send 128 KB over a slow network.
        const inbox = method === "connect.inbox";
        const resource = isResourceMethod(method);
        const service = phoneService(method, params);
        if (service === 15n) check(this.decisions && (this.scopes & 15) === 15);
        if (service && !resource) check((BigInt(this.services) & service) === (service & phoneExtras));
        const attachment = dispatch && tag === "turn.start" && fields(params.get(dispatchKeys.typedInput)).has(turnKeys.resources);
        const deadline = method === "thread.window" ? Math.min(10000, windowBudget ?? 10000)
          : (dispatch && "sign" in pair) || link || image || inbox || voice || resource ? 30000 : 10000;
        // Another owner can stall on any call. That never ends this session.
        const phoneRpc = "sign" in pair && (method === "collection.read" || history || method === "thread.window" || method === "connect.computers"
          || command || link || image || inbox || voice || resource || !!service || !!owner);
        // Session can abort a read or command silently at its deadline. Allow an error
        // to cross the wire, then cancel just this RPC and probe liveness
        // separately. Concurrent timeouts share one outstanding PING.
        const cancelCall = (code: WireErrorCode) => {
          if (!pending.has(id)) return;
          const narrowed = code === WireErrorCode.ERR_SCOPE_DENIED;
          pending.get(id)?.finish(undefined, new ReadError(code, undefined, !narrowed));
          if (expired.size >= 32) expired.delete(expired.keys().next().value!);
          expired.set(id, { routed: !!owner, narrowed });
          try {
            send(2, Pwf3FrameType.InteractiveRpc.RPC_CANCEL, id, tuple(WireErrorCode.ERR_CANCELLED));
            if (code === WireErrorCode.ERR_DEADLINE_EXCEEDED) checkLiveness(20000);
          } catch { close(); }
        };
        const abort = () => cancelCall(WireErrorCode.ERR_CANCELLED);
        cancel?.addEventListener("abort", abort, { once: true });
        const timeout = phoneRpc ? setTimeout(() => cancelCall(WireErrorCode.ERR_DEADLINE_EXCEEDED), deadline + 5000)
          : setTimeout(close, deadline);
        if (link) linking++;
        if (image) imaging++;
        if (voice) voicing++;
        const finish: Call["finish"] = (reply, error) => {
          cancel?.removeEventListener("abort", abort);
          clearTimeout(timeout);
          if (link) linking--;
          if (voice) voicing--;
          if (image) {
            imaging--;
            for (const free of imageQueue.splice(0)) free();
          }
          pending.delete(id);
          if (!reply) {
            if (revision !== undefined) endSelection(revision);
            return reject(error ?? new Error("Disconnected"));
          }
          try {
            validatePwf3Response(method, params, reply, keys?.features ?? Pwf3CoreFeature.CORE_NATIVE, keys?.navigation);
            // Catalog routes serve explicit reads, not a standing subscription.
            // A refused subscription would otherwise trigger another head read.
            if (revision === generation && !(history && focus?.snapshotOnly)) {
              // Subscribe from exactly the cut on the installed page.
              const resume = decodeValue(replayCursor, reply.get(history ? 4 : 3)!);
              if (history) watchPage({ topic: "thread", scope: decodeValue(windowThread, params.get(1)) }, resume, owner, reply);
              else watchPage({ topic: "collection", scope: decodeValue(inventoryRequest, params) }, resume, owner);
            }
            if (revision !== undefined) endSelection(revision);
            resolve(reply);
          } catch (cause) { reject(cause); close(); }
        };
        pending.set(id, {
          finish, narrow(scopes) {
            if (service && (service & scopes) !== service) cancelCall(WireErrorCode.ERR_SCOPE_DENIED);
          },
        });
        try { send(2, 1, id, tuple(method, deadline, params, dispatch ? params.get(dispatchKeys.requestId) : undefined,
          via(service ? Number(service) : resource || attachment ? Number(phoneUpload)
            : image ? Number(connectImageScopes(params)) : inbox ? 15 : !command ? 3 : tag === "turn.start" ? 7 : 15))); } catch { close(); }
      });
    },
  };
}

export type { DecisionAttempt, InboxAnswer };

export async function answerInbox(viewer: Awaited<ReturnType<typeof openViewer>>, remote: string | undefined,
  version: number | undefined, attempt: DecisionAttempt, item: InboxWireItem, answer: InboxAnswer) {
  const native = !!viewer.decisions && (remote === undefined || (version ?? 0) >= Pwf3ConnectVersion.viewer);
  if (!bindDecision(attempt, viewer.decisionOrigin, remote, native)) throw new ReadError(WireErrorCode.ERR_CONFLICT);
  if (native) return decideOperator(viewer.operations(remote), attempt, item, answer, code => new ReadError(code));
  const params = fields(encodeInboxCall({ ...answer, tag: "decide", requestId: attempt.id }));
  return decodeInboxReply("decide", await viewer.read("connect.inbox", params, remote));
}
