import { createHash, randomUUID, type Hash } from "node:crypto";
import { setTimeout as retryDelay } from "node:timers/promises";
import { realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveReadableLocalFilePath } from "@pwragent/agent-tools/local-file-access";
import { decodeWireError, encodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { incomingRoute, outgoingRoute, type CollectionRoute } from "@pwragent/federation/pwf3-navigation/rpc";
import { body, uint } from "@pwragent/federation/pwf3-navigation/wire";
import { fields, type Session } from "@pwragent/federation/pwf3-transport/session";
import {
  decodeNativeRequest, decodeNativeResponse, encodeNativeRequest, encodeNativeResponse, type NativeCall,
} from "@pwragent/federation/pwf3-transport/native-rpc";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { WireErrorCode as E, wireRetryable, type DetCbor, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { phoneOperations, phoneScope, phoneUpload } from "@pwragent/shared/contracts/pwf3-phone";
import type { ConnectCaller } from "./connect-threads";
import { maxConnectImageBytes, maxConnectImages, PeerRole, resourceOperations, resourceRef, type ResourceMethod, type ResourceRef, type ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { MCP_RESOURCE_IMAGE_MIME_TYPES } from "@pwragent/shared/transcript-image-sources";
import { getDesktopBackendRegistry } from "../app-server/backend-registry";
import { createInboxDirectory, THREAD_FILE_MIME, verifiedThreadFilePrompt } from "../app-server/thread-file-delivery";
import { MAX_TURN_INPUT_ATTACHMENT_BYTES as maxBytes, sanitizeTurnAttachmentName } from "../app-server/turn-input-attachment-files";
import { checkHostFilePathSafety, readSafeRegularFileBounded, resolveCanonicalPwragentRoots } from "../host-path-safety";
import {
  filePushLifetime, filePushQuota, FileStagingPool, PrefixDigest, type FileStage, type UploadSource,
} from "./pwf3-file-stage";
import { RemoteResourceAbort, type BlobBridge, type RawBinding } from "./pwf3-blob-bridge";
import { remainingBudget, validPath, type Routing } from "./pwf3-stream-relay";

export const resourceMethods = Object.keys(resourceOperations);
type Target = { kind: "thread"; thread: ThreadKey } | { kind: "project"; projectKey: string } | { kind: "owner"; owner: string };
type UploadPurpose = "filePush" | "turnInput" | "messagingAttachment";
type Download = {
  direction: "download";
  purpose: "filePull" | "preview" | "transcriptMedia";
  target: Target;
  selector: { path: string } | { visualizationPath: string; visualizationMessageId?: string; visualizationTurnId?: string } | { turnId: string; itemId: string }
    | { url: string; kind: "image" | "audio" | "pdf" | "pdfCover"; preview?: true; offset?: number; maxBytes?: number };
};
type Prepare = Download | (Pick<ResourceRef, "name" | "digest" | "mediaType" | "length"> & {
  direction: "upload";
  requestedLifetime: bigint;
  purpose: Exclude<ResourceRef["purpose"], Download["purpose"]>;
  target: Target;
});
type Open = { ref: ResourceRef; direction: Prepare["direction"]; streamId: number; verifiedOffset: bigint; prefixDigest?: Uint8Array };
type Status = { state: "prepared" | "transferring" | "aborted" | "committed" | "expired"; verifiedOffset: bigint };
type Media = { kind: "image"; preview?: true } | { kind: "pdfCover"; width: number; height: number; pageCount: number }
  | { kind: "pdf"; offset: number; totalBytes: number; fileVersion?: string };
type Prepared = { ref: ResourceRef; status: Status; media?: Media };
type Source = { name: string; mediaType: string; bytes: Buffer; media?: Media };
type Receipt = Prepared & {
  caller: string;
  request: Prepare;
  bytes?: Buffer;
  disk?: FileStage;
  cleanup?: Promise<void>;
  opening?: boolean;
  prefix?: PrefixDigest;
  stream?: RawBinding;
  barrier: boolean;
  publishing?: Promise<ResourceRef>;
  file?: { path: string; bytes: number; sha256: string };
  timer: ReturnType<typeof setTimeout>;
  idle: ReturnType<typeof setTimeout>;
  claim?: "verifying" | "claimed";
  stage?: { session: Session; authorize(): void; detach(): void };
};

export interface UploadProgress {
  progress(sent: number, committed: number, resumed?: number): void;
  waiting?(): void;
  reconnect?(signal: AbortSignal): Promise<void>;
}

export async function reconnectUpload(client: Pick<ResourceRpc, "status">, ref: ResourceRef,
  report: UploadProgress, signal?: AbortSignal) {
  if (!report.reconnect) fail(E.ERR_PEER_DISCONNECTED);
  report.waiting?.();
  const timeout = AbortSignal.timeout(30000);
  const wait = signal ? AbortSignal.any([timeout, signal]) : timeout;
  // The first hop can still advertise a route while a downstream session
  // is being replaced. Only retry a disconnected route, never a denial.
  for (let delay = 100; ; delay = Math.min(delay * 2, 1000)) {
    wait.throwIfAborted();
    await report.reconnect(wait);
    try {
      return await client.status(ref, wait);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === E.ERR_PEER_DISCONNECTED)) throw error;
      await retryDelay(delay, undefined, { signal: wait });
    }
  }
}

export interface ResourceHost {
  routing?: Routing;
  full(peer: string): boolean;
  permissions(): { filePush: boolean; filePull?: boolean };
  resources?: {
    inbox?: string;
    download?(request: Download, caller: string): Promise<Source>;
    // Opt in only when file.push is enabled and its owner delivery port is bound.
    filePushEnabled?(caller: string): boolean;
    filePushDirectory?(): string;
  };
  session(peer: string): Session | undefined;
  capabilities(session: Session): FederationCapability[] | undefined;
}

const capability = {
  threadFile: "turn_input_blobs", turnInput: "turn_input_blobs", filePush: "file_push",
  filePull: "file_pull", preview: "file_pull", transcriptMedia: "file_pull", messagingAttachment: "messaging_files",
} satisfies Record<ResourceRef["purpose"], FederationCapability>;
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();
function wireRef(ref: ResourceRef) {
  try {
    return fields(encodeValue(resourceRef, ref));
  } catch {
    fail(E.ERR_INVALID_REQUEST);
  }
}
const ttl = 600000;

function sameTarget(a: Target, b: Target) {
  switch (a.kind) {
    case "owner": return b.kind === "owner" && a.owner === b.owner;
    case "project": return b.kind === "project" && a.projectKey === b.projectKey;
    case "thread": return b.kind === "thread" && a.thread.backend === b.thread.backend && a.thread.threadId === b.thread.threadId;
  }
}

function fail(code: E = E.ERR_SCOPE_DENIED): never {
  throw Object.assign(new Error("PWF3 resource operation failed"), { code });
}

function checkPhoneFile(file: Pick<ResourceRef, "mediaType" | "length">) {
  const mime = file.mediaType.trim().toLowerCase();
  const image = mime.startsWith("image/");
  if (!mime || mime === THREAD_FILE_MIME || (image && (mime !== "image/jpeg" && mime !== "image/png" || !file.length))) {
    fail(E.ERR_INVALID_REQUEST);
  }
  if (file.length > BigInt(maxConnectImageBytes * (image ? 1 : maxConnectImages))) fail(E.ERR_ITEM_TOO_LARGE);
}

function value<T>(result: Pwf3IpcResult<T>) {
  return result.ok ? result.value : fail(result.error.code);
}

async function readSource({ selector, target, purpose }: Download): Promise<Source> {
  if (target.kind !== "thread" || !("path" in selector) || purpose === "transcriptMedia"
    || !isAppServerBackendKind(target.thread.backend) || !path.isAbsolute(selector.path)) fail();
  const thread = await getDesktopBackendRegistry().resolveThread({
    backend: target.thread.backend, threadId: target.thread.threadId,
  });
  if (!thread) fail();
  const roots = thread.linkedDirectories.flatMap(d => [d.path, d.worktreePath])
    .filter((p): p is string => !!p && path.isAbsolute(p));
  if (!checkHostFilePathSafety(selector.path, { approvedRoots: roots }).ok) fail();
  const source = await resolveReadableLocalFilePath(selector.path, { allowedRoots: roots });
  if (!source.ok || !checkHostFilePathSafety(source.path, {
    approvedRoots: roots, canonicalPwragentRoots: await resolveCanonicalPwragentRoots(),
  }).ok) fail();
  const { bytes } = await readSafeRegularFileBounded(source.path, { maxBytes });
  if (await realpath(selector.path) !== source.path) fail();
  return { bytes, name: path.basename(source.path), mediaType: "application/octet-stream" };
}

export class ResourceRpc {
  private readonly staging = new FileStagingPool();
  private readonly receipts = new Map<string, Receipt>();
  private readonly pending = new WeakMap<Session, Map<number, (frame: Pwf3Frame) => void>>();
  private readonly reservations = new Map<string, number>();
  private disposed = false;
  private reserved = 0;
  private preparing = 0;

  constructor(private readonly host: ResourceHost, private readonly blobs: BlobBridge) {}

  private next(owner: string) {
    const routing = this.host.routing;
    // A direct socket may outlive its route. Follow the same selected hop
    // as domain reads and subscriptions, including a withdrawn route.
    const peer = routing?.next(owner);
    const session = peer && this.host.session(peer);
    if (this.disposed || !routing || routing.revoked(owner) || (peer && routing.revoked(peer))) fail();
    if (!peer || !session || session.signal.aborted) fail(E.ERR_PEER_DISCONNECTED);
    if (!this.host.full(peer) || !this.host.full(owner)) fail();
    return session;
  }

  private async call(session: Session, call: NativeCall, signal: AbortSignal, route?: CollectionRoute, budget = 30000) {
    signal.throwIfAborted();
    if (!budget) fail(E.ERR_DEADLINE_EXCEEDED);
    const request = call.request as Prepare | { ref: ResourceRef };
    const purpose = "ref" in request ? request.ref.purpose : request.purpose;
    if (!this.host.capabilities(session)?.includes(capability[purpose])) fail();
    const id = session.allocateRpcId();
    const calls = this.pending.get(session) ?? new Map<number, (frame: Pwf3Frame) => void>();
    this.pending.set(session, calls);
    const reply = Promise.withResolvers<Pwf3Frame>();
    const cancel = () => reply.reject(Object.assign(new Error("Resource cancelled"), { code: E.ERR_CANCELLED }));
    const closed = () => reply.reject(Object.assign(new Error("Resource disconnected"), {
      code: session.closeCode ?? E.ERR_PEER_DISCONNECTED,
    }));
    calls.set(id, reply.resolve);
    session.signal.addEventListener("abort", closed, { once: true });
    if (signal !== session.signal) signal.addEventListener("abort", cancel, { once: true });
    try {
      session.request(id, call.method, budget, call.params, signal, outgoingRoute(session, route));
      const frame = await reply.promise;
      if (frame.frameType === 3) fail(value(decodeWireError(frame.payload)).code);
      return value(decodeNativeResponse(call, body(frame.payload).get(1)!));
    } finally {
      calls.delete(id);
      signal.removeEventListener("abort", cancel);
      session.signal.removeEventListener("abort", closed);
    }
  }

  private async request(owner: string, method: string, request: unknown, signal?: AbortSignal) {
    const session = this.next(owner);
    const call = value(encodeNativeRequest(session, method, request));
    const route = session.peer === owner ? undefined : { target: owner, path: [this.host.routing!.local] };
    const reply = await this.call(session, call, signal ?? session.signal, route);
    if (session !== this.next(owner)) fail(E.ERR_PEER_DISCONNECTED);
    return reply;
  }

  async prepare(owner: string, request: Prepare, signal?: AbortSignal) {
    const result = await this.request(owner, "resource.prepare", request, signal) as Prepared;
    const { ref } = result;
    if (result.status.verifiedOffset > ref.length || ref.owner !== owner || ref.purpose !== request.purpose
      || ref.length > BigInt(request.purpose === "filePush" ? filePushQuota : maxBytes)
      || ref.lifetime <= BigInt(Date.now()) || (request.direction === "upload"
        && (ref.length !== request.length || !Buffer.from(ref.digest).equals(request.digest)))) fail(E.ERR_INVALID_REQUEST);
    return result;
  }

  async status(ref: ResourceRef, signal?: AbortSignal) {
    return await this.request(ref.owner, "resource.status", { ref }, signal) as Status;
  }

  async commit(ref: ResourceRef, signal?: AbortSignal) {
    return await this.request(ref.owner, "resource.commit", { ref }, signal) as ResourceRef;
  }

  async abort(ref: ResourceRef, signal?: AbortSignal) {
    return await this.request(ref.owner, "resource.abort", { ref }, signal) as Status;
  }

  async releaseUpload(ref: ResourceRef, signal?: AbortSignal) {
    return await this.request(ref.owner, "resource.abort", { ref, release: true }, signal) as Status;
  }

  async upload(ref: ResourceRef, bytes: UploadSource, start = 0, signal?: AbortSignal, report?: UploadProgress) {
    if (BigInt(bytes.length) !== ref.length) fail(E.ERR_INVALID_REQUEST);
    if (!report || ref.purpose !== "filePush") return this.transfer(ref, "upload", bytes, start, signal);
    let committed = start;
    let resumed: number | undefined;
    // File sources own their hash checkpoints. For in-memory callers,
    // extend the previous proof with only newly acknowledged bytes.
    let prefix: Hash | undefined;
    let hashed = 0;
    for (;;) {
      const link = this.next(ref.owner);
      if (committed > 0 && bytes instanceof Uint8Array) {
        if (!prefix || committed < hashed) {
          prefix = createHash("sha256");
          hashed = 0;
        }
        prefix.update(bytes.subarray(hashed, committed));
        hashed = committed;
      }
      try {
        return await this.transfer(ref, "upload", bytes, committed, signal, offset => {
          // Each ordered ACK proves a contiguous write. Sparse hash snapshots
          // bound proof I/O but do not restrict where a stream may resume.
          committed = Number(offset);
          report.progress(committed, committed, resumed);
        }, prefix?.copy().digest());
      } catch (error) {
        signal?.throwIfAborted();
        // Lane 5 aborts carry no reason. A gateway may have lost its next
        // hop. Require fresh owner status and never loop on an unchanged
        // checkpoint after another remote refusal.
        const routedAbort = link.peer !== ref.owner && error instanceof RemoteResourceAbort && resumed !== committed;
        const disconnected = link.closeCode === E.ERR_PEER_DISCONNECTED
          || (error instanceof Error && "code" in error && error.code === E.ERR_PEER_DISCONNECTED);
        if ((!disconnected && !routedAbort) || !committed || !report.reconnect) throw error;
        const status = await reconnectUpload(this, ref, report, signal);
        if (status.state !== "transferring" || status.verifiedOffset < BigInt(committed)) fail(E.ERR_CONFLICT);
        // Re-open the same reference. The owner verifies the digest of the
        // prefix before accepting more bytes, including after a route change.
        resumed = committed;
        report.progress(committed, committed, resumed);
      }
    }
  }

  async download(ref: ResourceRef, prefix = Buffer.alloc(0), signal?: AbortSignal) {
    if (ref.length > BigInt(maxBytes) || prefix.length > ref.length) fail(E.ERR_INVALID_REQUEST);
    const bytes = Buffer.alloc(Number(ref.length));
    bytes.set(prefix);
    await this.transfer(ref, "download", bytes, prefix.length, signal);
    return bytes;
  }

  private async transfer(ref: ResourceRef, direction: Open["direction"], bytes: UploadSource, start: number, signal?: AbortSignal,
    progress?: (offset: bigint) => void, prefixDigest?: Uint8Array) {
    if (start && !prefixDigest) {
      prefixDigest = bytes instanceof Uint8Array ? hash(bytes.subarray(0, start)) : await bytes.prefix(start);
    }
    const session = this.next(ref.owner);
    const id = session.allocateBulkId();
    const open: Open = { ref, direction, streamId: id, verifiedOffset: BigInt(start),
      ...(start && { prefixDigest }) };
    const call = value(encodeNativeRequest(session, "resource.open", open));
    const check = () => {
      if (this.next(ref.owner) !== session || ref.lifetime <= BigInt(Date.now())
        || !this.host.capabilities(session)?.includes(capability[ref.purpose])) fail();
    };
    const binding = this.blobs.bind(session, id, call.operation.requiredGrantScopes, false, {
      check, start: open.verifiedOffset, length: ref.length, progress,
      routed: session.peer !== ref.owner,
      consume: direction === "download" ? async frame => {
        if (!(bytes instanceof Uint8Array)) fail(E.ERR_INVALID_REQUEST);
        if (frame.frameType === 2) bytes.set(frame.payload.subarray(8), Number(Buffer.from(frame.payload).readBigUInt64BE()));
        else if (!hash(bytes).equals(ref.digest)) fail(E.ERR_CONFLICT);
      } : undefined,
    });
    signal?.addEventListener("abort", binding.abort, { once: true });
    try {
      await this.open(session, call, open, signal ?? session.signal,
        session.peer === ref.owner ? undefined : { target: ref.owner, path: [this.host.routing!.local] });
      if (direction === "upload") await binding.push(bytes);
      await binding.done;
    } catch (error) {
      binding.abort();
      throw error;
    } finally {
      signal?.removeEventListener("abort", binding.abort);
    }
  }

  private async open(session: Session, call: NativeCall, open: Open, signal: AbortSignal, route?: CollectionRoute, budget?: number) {
    const result = await this.call(session, call, signal, route, budget) as { streamId: number; acceptedOffset: bigint };
    if (result.streamId !== open.streamId || result.acceptedOffset !== open.verifiedOffset) fail(E.ERR_CONFLICT);
  }

  /** Only already bound native streams enter here. No compatibility BLOB_OPEN. */
  phoneBytes(session: Session, frame: Pwf3Frame, signal: AbortSignal) {
    if (this.disposed || !session.authenticatedConnectIngress || frame.lane !== 5 || frame.frameType === 1
      || frame.streamId < 0x40000000) fail();
    return this.blobs.handle(frame, signal, session);
  }

  private phoneCheck(session: Session, caller: ConnectCaller) {
    if (this.disposed || session.signal.aborted || !session.peer || session.peer !== caller.origin
      || caller.owner !== this.host.routing?.local || !caller.allows(phoneUpload)
      || !(phoneOperations(session.receiveScopes, session.features, session.profiles) & phoneScope.attachments)) fail();
  }

  /** Caller already came from a verified pairing or an admitted two-hop
   * delegation. Keep device receipts separate even on the same owner link. */
  async phoneRequest(session: Session, caller: ConnectCaller, method: ResourceMethod, params: DetCbor, route: DetCbor | undefined,
    signal: AbortSignal, visible: (target: ThreadKey) => Promise<unknown>) {
    const call = value(decodeNativeRequest(session, "incoming", method, params, route));
    if (route === undefined ? !session.authenticatedConnectIngress : call.connect !== "owner") fail();
    const check = () => this.phoneCheck(session, caller);
    check();
    const request = call.request as Prepare | Open | { ref: ResourceRef };
    if ("ref" in request) {
      if (request.ref.owner !== caller.owner || request.ref.purpose !== "turnInput"
        || ("streamId" in request && (request.streamId < 0x40000000 || request.direction !== "upload"))) fail();
    } else {
      if (request.direction !== "upload" || request.purpose !== "turnInput" || request.target.kind !== "thread") fail();
      checkPhoneFile(request);
      await visible(request.target.thread);
      signal.throwIfAborted();
      check();
    }
    // Observe losing thread access as well as losing the upload grant.
    const scoped = { ...call, operation: { ...call.operation, requiredGrantScopes: phoneUpload } };
    const result = await this.serve(session, scoped, caller.receipts, check, signal);
    signal.throwIfAborted();
    check();
    return value(encodeNativeResponse(call, result));
  }

  async forwardPhone(session: Session, owner: Session, call: NativeCall, route: CollectionRoute,
    signal: AbortSignal, budget: number, check: () => void): Promise<Pwf3IpcResult<DetCbor>> {
    try {
      if (!session.authenticatedConnectIngress || call.connect !== "phone" || !route.delegatedCaller
        || owner.peer !== route.target || route.path.length !== 1 || route.path[0] !== session.peer
        || !(phoneOperations(route.effectiveScopeMask ?? 0n, owner.features, owner.profiles) & phoneScope.attachments)) fail();
      if (call.method === "resource.open" && (call.request as Open).streamId < 0x40000000) fail();
      check();
      const result = await this.forward(session, call, route, signal, performance.now(), budget, check, owner);
      return encodeNativeResponse(call, result);
    } catch (error) {
      const code = error instanceof Error && "code" in error && typeof error.code === "number"
        && Object.hasOwn(wireRetryable, error.code) ? error.code as E : E.ERR_INVALID_REQUEST;
      return { ok: false, error: { code, retryable: wireRetryable[code] } };
    }
  }

  async handle(session: Session, frame: Pwf3Frame, signal: AbortSignal) {
    if (frame.lane !== 2) return false;
    if (frame.frameType !== 1) {
      const resolve = this.pending.get(session)?.get(frame.streamId);
      if (!resolve) return false;
      resolve(frame);
      return true;
    }
    const started = performance.now();
    const envelope = body(frame.payload);
    const method = envelope.get(1);
    if (typeof method !== "string" || !resourceMethods.includes(method)) return false;
    const reply = { lane: 2 as const, flags: 0, streamId: frame.streamId };
    try {
      const call = value(decodeNativeRequest(session, "incoming", method, envelope.get(3)!));
      const scope = call.operation.requiredGrantScopes;
      const route = incomingRoute(session, envelope.get(5), scope);
      const routing = this.host.routing;
      const from = session.peer!;
      const caller = route?.path[0] ?? from;
      if (!routing || (route && !validPath(route.path, routing.local, from, route.target))) fail();
      if (route && session.peerRole === PeerRole.client && route.path.length !== 1) fail();
      const owner = route?.target ?? routing.local;
      const request = call.request as Prepare | Open | { ref: ResourceRef };
      const ref = "ref" in request ? request.ref : undefined;
      const purpose = "ref" in request ? request.ref.purpose : request.purpose;
      const required = capability[purpose];
      if (ref && ref.owner !== owner) fail();
      const check = () => {
        if (this.disposed || session.signal.aborted || this.host.session(from) !== session) fail(E.ERR_PEER_DISCONNECTED);
        const grants = this.host.capabilities(session);
        if (!this.host.full(from) || !this.host.full(caller)
          || routing.revoked(from) || routing.revoked(caller) || routing.revoked(owner)
          || (scope & ~session.receiveScopes) || !grants?.includes(required)
          || (route && !routing.source(caller, from, required)?.includes(required))) fail();
        if (owner === routing.local) {
          if ((purpose === "filePush" || purpose === "messagingAttachment") && !this.host.permissions().filePush) fail();
          if ((scope & 256n) && !this.host.permissions().filePull) fail();
        }
      };
      check();
      const result = route && owner !== routing.local
        ? await this.forward(session, call, route, signal, started, uint(envelope.get(2)), check)
        : await this.serve(session, call, caller, check, signal);
      signal.throwIfAborted();
      check();
      const encoded = value(encodeNativeResponse(call, result));
      session.send({ ...reply, frameType: 2, payload: fields(encoded) });
    } catch (error) {
      const code = error instanceof Error && "code" in error && typeof error.code === "number"
        && Object.hasOwn(wireRetryable, error.code) ? error.code as E : E.ERR_INVALID_REQUEST;
      if (!signal.aborted) session.send({ ...reply, frameType: 3, payload: encodeWireError({ code, retryable: wireRetryable[code] }) });
    }
    return true;
  }

  private async forward(session: Session, call: NativeCall, route: CollectionRoute, signal: AbortSignal,
    started: number, budget: number, authorize: () => void, selected?: Session) {
    const next = selected ?? this.next(route.target);
    if (route.path.length >= 8 || route.path.includes(next.peer!)) fail();
    const onward = { ...route, path: [...route.path, this.host.routing!.local] };
    const check = () => {
      authorize();
      if (next.signal.aborted || next !== (selected ?? this.next(route.target)) || call.operation.requiredGrantScopes & ~next.peerReceiveScopes) fail();
    };
    if (call.method !== "resource.open") {
      const outgoing = value(decodeNativeRequest(next, "outgoing", call.method, call.params));
      const result = await this.call(next, outgoing, signal, onward, remainingBudget(started, budget));
      check();
      return result;
    }
    const request = call.request as Open;
    const open = { ...request, streamId: next.allocateBulkId() };
    const outgoing = value(encodeNativeRequest(next, call.method, open));
    const scope = call.operation.requiredGrantScopes | outgoing.operation.requiredGrantScopes;
    const common = { start: open.verifiedOffset, length: open.ref.length, routed: true, check: () => {
      check();
      if (open.ref.lifetime <= BigInt(Date.now())
        || !this.host.capabilities(next)?.includes(capability[open.ref.purpose])) fail();
    } };
    const upload = open.direction === "upload";
    let receiver: RawBinding | undefined;
    const sender = this.blobs.bind(upload ? next : session, upload ? open.streamId : request.streamId, scope, !upload, {
      ...common, progress: (offset, barrier) => receiver!.acknowledge(offset, barrier),
    });
    try {
      receiver = this.blobs.bind(upload ? session : next, upload ? request.streamId : open.streamId, scope, upload, {
        ...common, relay: sender,
        ended: error => { if (error) sender.abort(); },
      });
      void sender.done.catch(receiver.abort);
      await this.open(next, outgoing, open, signal, onward, remainingBudget(started, budget));
      check();
      return { streamId: request.streamId, acceptedOffset: open.verifiedOffset };
    } catch (error) {
      sender.abort();
      receiver?.abort();
      throw error;
    }
  }

  private release(caller: string, size: number) {
    this.reserved -= size;
    const count = this.reservations.get(caller)! - 1;
    if (count) this.reservations.set(caller, count);
    else this.reservations.delete(caller);
  }

  private discard(entry: Receipt, state: Status["state"]) {
    clearTimeout(entry.idle);
    entry.stage?.detach();
    entry.stage = undefined;
    entry.stream?.abort();
    if (entry.disk) {
      this.release(entry.caller, 0);
      entry.cleanup = entry.disk.dispose();
      // Timers and grant callbacks cannot await cleanup. Explicit callers
      // still observe any filesystem error through the same promise.
      void entry.cleanup.catch(() => {});
      entry.disk = undefined;
      // Long active transfer lifetimes must not tie up the receipt table
      // for an entire day once a file is delivered or abandoned.
      if (entry.ref.lifetime > BigInt(Date.now() + ttl) && !this.disposed) {
        clearTimeout(entry.timer);
        entry.timer = setTimeout(() => this.receipts.delete(entry.ref.transferId), ttl).unref();
      }
    }
    if (entry.bytes) this.release(entry.caller, entry.bytes.length);
    entry.bytes = undefined;
    entry.prefix = undefined;
    entry.status.state = state;
    if (state !== "committed") entry.status.verifiedOffset = 0n;
  }

  // Keep observing the incoming grant between streams and after commit.
  // Release the binding immediately so idle receipts never occupy bulk slots.
  private stageGrant(session: Session, scope: bigint) {
    try {
      const grant = session.bindBulk(session.allocateBulkId(), scope, true);
      grant.release();
      return grant.signal;
    } catch {
      fail(E.ERR_OVERLOADED_BUSY);
    }
  }

  private async reserve(session: Session, caller: string, call: NativeCall, check: () => void, signal: AbortSignal) {
    const request = call.request as Prepare;
    const owner = this.host.routing!.local;
    const target = request.target;
    if ((target.kind === "owner" && target.owner !== owner)
      || (request.purpose === "filePush" && target.kind !== "owner")
      || (request.purpose === "threadFile" && target.kind === "owner")
      || (request.purpose === "turnInput" && target.kind === "owner")) fail();
    const upload = request.direction === "upload";
    if (request.purpose === "filePush" && !this.host.resources?.filePushEnabled?.(caller)) {
      fail(E.ERR_PROFILE_UNSUPPORTED);
    }
    const size = upload ? Number(request.length) : maxBytes;
    const limit = request.purpose === "filePush" ? filePushQuota : maxBytes;
    if (size > limit || (upload && !request.requestedLifetime)) fail(E.ERR_INVALID_REQUEST);
    const count = this.reservations.get(caller) ?? 0;
    const memory = request.purpose === "filePush" ? 0 : size;
    if (count >= 8 || this.reserved + memory > 2 * maxBytes || this.receipts.size + this.preparing >= 1024) fail(E.ERR_OVERLOADED_BUSY);
    this.reservations.set(caller, count + 1);
    this.reserved += memory;
    this.preparing++;
    let disk: FileStage | undefined;
    try {
      if (request.purpose === "filePush") {
        const directory = this.host.resources?.filePushDirectory?.() ?? fail(E.ERR_PROFILE_UNSUPPORTED);
        disk = await this.staging.create(directory, size).catch(() => fail(E.ERR_STORAGE_IO));
      }
      const source = upload ? undefined : await (this.host.resources?.download?.(request, caller) ?? readSource(request));
      signal.throwIfAborted();
      check();
      const grant = request.purpose === "filePush" || request.purpose === "turnInput" || request.purpose === "messagingAttachment"
        ? this.stageGrant(session, call.operation.requiredGrantScopes) : undefined;
      const bytes = disk ? undefined : source?.bytes ?? Buffer.alloc(size);
      const length = bytes?.length ?? size;
      if (length > size) fail(E.ERR_ITEM_TOO_LARGE);
      const prefix = new PrefixDigest(length);
      if (!upload) prefix.append(bytes!);
      const duration = upload ? Math.min(disk ? filePushLifetime : ttl, Number(request.requestedLifetime)) : ttl;
      const ref: ResourceRef = {
        owner, transferId: randomUUID(), purpose: request.purpose, lifetime: BigInt(Date.now() + duration),
        digest: upload ? request.digest : prefix.digest(), length: BigInt(length),
        name: request.purpose === "filePush" ? request.name : sanitizeTurnAttachmentName(upload ? request.name : source!.name),
        mediaType: upload ? request.mediaType : source!.mediaType,
      };
      wireRef(ref);
      const status: Status = { state: "prepared", verifiedOffset: 0n };
      const entry: Receipt = { request, caller, ref, status, bytes, disk, prefix, barrier: false,
        idle: setTimeout(() => {
          if (!entry.opening && !entry.publishing) this.discard(entry, "aborted");
        }, 30000).unref(),
        timer: setTimeout(() => {
          this.discard(entry, "expired");
          // Retain only the bounded identity briefly for resource.status.
          entry.file = undefined;
          entry.timer = setTimeout(() => this.receipts.delete(ref.transferId), 30000).unref();
        }, duration).unref(),
      };
      if (grant) this.stage(entry, session, grant, check);
      this.reserved -= memory - (bytes?.length ?? 0);
      this.receipts.set(ref.transferId, entry);
      return { ref, status, ...(source?.media && { media: source.media }) };
    } catch (error) {
      this.release(caller, memory);
      await disk?.dispose();
      throw error;
    } finally {
      this.preparing--;
    }
  }

  private stage(entry: Receipt, session: Session, grant: AbortSignal, authorize: () => void) {
    const abort = () => {
      // Interrupted file pushes retain a verified prefix or committed stage;
      // turnInput and messagingAttachment retain an unclaimed committed stage
      // so a lost commit reply can be recovered after reconnect.
      const recoverableCommit = entry.status.state === "committed"
        && (entry.ref.purpose === "filePush" || entry.ref.purpose === "turnInput" || entry.ref.purpose === "messagingAttachment");
      const recoverablePrefix = entry.ref.purpose === "filePush"
        && entry.status.state === "transferring" && entry.status.verifiedOffset > 0n;
      if (session.closeCode === E.ERR_PEER_DISCONNECTED && !entry.claim && (recoverableCommit || recoverablePrefix)) {
        entry.idle.refresh();
        entry.stage = undefined;
        entry.stream?.abort();
        return;
      }
      this.discard(entry, "aborted");
    };
    grant.addEventListener("abort", abort, { once: true });
    entry.stage = { session, authorize, detach: () => grant.removeEventListener("abort", abort) };
  }

  private lookup(caller: string, ref: ResourceRef) {
    const entry = this.receipts.get(ref.transferId);
    if (!entry || entry.caller !== caller || !Buffer.from(wireRef(entry.ref)).equals(wireRef(ref))) fail(E.ERR_RESOURCE_NOT_FOUND);
    return entry;
  }

  private async serve(session: Session, call: NativeCall, caller: string, authorize: () => void, signal: AbortSignal) {
    if (call.method === "resource.prepare") return this.reserve(session, caller, call, authorize, signal);
    const open = call.request as Open;
    const { ref } = open;
    const entry = this.lookup(caller, ref);
    if (entry.stage && entry.stage.session !== session) fail();
    const { status } = entry;
    const check = () => {
      authorize();
      if (ref.lifetime <= BigInt(Date.now()) || status.state === "expired") fail(E.ERR_RESOURCE_NOT_FOUND);
    };
    if (status.state === "expired" || ref.lifetime <= BigInt(Date.now())) {
      if (call.method === "resource.status") return { state: "expired", verifiedOffset: 0n };
      fail(E.ERR_RESOURCE_NOT_FOUND);
    }
    if (call.method === "resource.status") {
      // After losing a commit reply, rebind only a verified, unclaimed
      // committed stage for this exact authenticated caller.
      const rebindable = ref.purpose === "filePush" || ref.purpose === "turnInput" || ref.purpose === "messagingAttachment";
      if (rebindable && !entry.stage && !entry.claim && (entry.bytes || entry.disk) && status.state === "committed") {
        check();
        if (ref.purpose === "filePush" && !this.host.resources?.filePushEnabled?.(caller)) fail();
        this.stage(entry, session, this.stageGrant(session, call.operation.requiredGrantScopes), authorize);
        if (entry.disk) entry.idle.refresh();
        else clearTimeout(entry.idle);
      }
      return status;
    }
    if (call.method === "resource.abort") {
      if (entry.publishing) await entry.publishing.catch(() => {});
      // A sender cleaning up after a lost commit reply must still be able to recover it.
      const rebindable = ref.purpose === "filePush" || ref.purpose === "turnInput" || ref.purpose === "messagingAttachment";
      const surrender = "release" in open && open.release === true && !entry.claim
        && (entry.stage?.session === session || (!entry.stage && rebindable)) && entry.request.direction === "upload";
      if (status.state !== "committed" || surrender) this.discard(entry, "aborted");
      await entry.cleanup;
      return status;
    }
    if (status.state === "aborted") fail(E.ERR_CONFLICT);
    if (call.method === "resource.commit") {
      if (status.state === "committed") return ref;
      if (ref.purpose === "filePush" && !entry.stage) fail(E.ERR_CONFLICT);
      // On a download, Lane 2 can overtake the relayed final Lane 5 ACK.
      // Never commit on the strength of the last chunk acknowledgement.
      if (entry.request.direction === "download" && entry.stream) {
        await entry.stream.done.catch(() => fail(E.ERR_CONFLICT));
        signal.throwIfAborted();
        check();
      }
      if (entry.opening || !entry.barrier || status.verifiedOffset !== ref.length) fail(E.ERR_CONFLICT);
      entry.publishing ??= this.publish(entry, check).finally(() => {
        entry.publishing = undefined;
        if (entry.status.state === "transferring") entry.idle.refresh();
      });
      return entry.publishing;
    }
    const { bytes, disk, prefix } = entry;
    const start = open.verifiedOffset;
    const upload = open.direction === "upload";
    if ((!bytes && !disk) || !prefix || entry.stream || entry.opening || entry.publishing
      || status.state === "committed" || open.direction !== entry.request.direction
      || (upload && start > status.verifiedOffset)) fail(E.ERR_CONFLICT);
    entry.opening = true;
    entry.idle.refresh();
    let state: Hash;
    try {
      state = await prefix.at(disk ?? bytes!, Number(start));
      check();
      signal.throwIfAborted();
      if (prefix !== entry.prefix || entry.publishing || (entry.stage && entry.stage.session !== session)) fail(E.ERR_CONFLICT);
    } finally {
      entry.opening = false;
      // A disk proof can outlast the idle interval. Rearm on rejection too,
      // unless abort or absolute expiry already discarded this stage.
      if (entry.prefix === prefix) entry.idle.refresh();
    }
    if (start && !state.copy().digest().equals(open.prefixDigest!)) fail(E.ERR_CONFLICT);
    if (ref.purpose === "filePush" && !entry.stage) {
      if (!start || !this.host.resources?.filePushEnabled?.(caller)) fail();
      this.stage(entry, session, this.stageGrant(session, call.operation.requiredGrantScopes), authorize);
    }
    const progress = (offset: bigint, barrier: boolean) => {
      entry.idle.refresh();
      status.verifiedOffset = offset;
      entry.barrier = barrier;
    };
    const binding = this.blobs.bind(session, open.streamId, call.operation.requiredGrantScopes, true, {
      start, length: ref.length, progress, routed: caller !== session.peer,
      check: () => {
        try {
          check();
        } catch (error) {
          if (entry.stage) this.discard(entry, "aborted");
          throw error;
        }
      },
      // Lane 5 interruption ends the binding only. Retain the verified prefix
      // until resume, explicit resource.abort, grant loss or timeout.
      ended: () => { entry.stream = undefined; },
      consume: upload ? async (frame, next) => {
        if (frame.frameType === 2) {
          const chunk = frame.payload.subarray(8);
          if (disk) {
            try {
              await disk.write(chunk, Number(status.verifiedOffset));
            } catch {
              this.discard(entry, "aborted");
              fail(E.ERR_STORAGE_IO);
            }
            if (entry.stream !== binding) return;
          } else bytes!.set(chunk, Number(status.verifiedOffset));
          prefix.append(chunk);
        } else if (!prefix.digest().equals(ref.digest)) {
          status.verifiedOffset = 0n;
          if (entry.stage) this.discard(entry, "aborted");
          fail(E.ERR_CONFLICT);
        }
        if (disk && frame.frameType === 4) {
          await disk.seal();
          if (entry.stream !== binding) return;
        }
        progress(next, frame.frameType === 4);
      } : undefined,
    });
    if (upload) prefix.rewind(Number(start), state);
    entry.stream = binding;
    status.state = "transferring";
    progress(start, false);
    if (!upload) void binding.push(bytes!).catch(binding.abort);
    return { streamId: open.streamId, acceptedOffset: start };
  }

  private async publish(entry: Receipt, check: () => void) {
    const { bytes, ref } = entry;
    if (entry.disk) {
      if (!entry.prefix?.digest().equals(ref.digest)) fail(E.ERR_CONFLICT);
      entry.prefix = undefined;
      entry.status.state = "committed";
      entry.idle.refresh();
      return ref;
    }
    if (!bytes || !hash(bytes).equals(ref.digest)) {
      if (entry.stage) this.discard(entry, "aborted");
      fail(E.ERR_CONFLICT);
    }
    // Only threadFile selects the durable inbox. Other uploads remain
    // bounded, purpose-specific content until the owner's consumer takes them.
    if (entry.request.direction === "upload" && ref.purpose !== "threadFile") {
      clearTimeout(entry.idle);
      entry.prefix = undefined;
      entry.status.state = "committed";
      return ref;
    }
    if (ref.purpose === "threadFile") {
      const directory = await createInboxDirectory(bytes.length, this.host.resources?.inbox)
        .catch(() => fail(E.ERR_STORAGE_IO));
      try {
        const file = path.join(directory, ref.name);
        await writeFile(file, bytes, { flag: "wx", mode: 0o600 });
        check();
        entry.file = { path: file, bytes: bytes.length, sha256: Buffer.from(ref.digest).toString("hex") };
      } catch (error) {
        await rm(directory, { recursive: true, force: true });
        if (error instanceof Error && "code" in error && typeof error.code === "number") throw error;
        fail(E.ERR_STORAGE_IO);
      }
    }
    this.discard(entry, "committed");
    return ref;
  }

  private discardUploads(session: Session, caller: string, refs: ResourceRef[]) {
    for (const ref of refs) {
      const entry = this.receipts.get(ref.transferId);
      if (entry?.caller === caller && !entry.claim && entry.stage?.session === session) this.discard(entry, "aborted");
    }
  }

  private uploadReceipt(session: Session, caller: string, target: Target, purpose: UploadPurpose, ref: ResourceRef) {
    const entry = this.lookup(caller, ref);
    const { stage, bytes, request } = entry;
    if (entry.claim === "verifying") fail(E.ERR_CONFLICT);
    if (!stage || (!bytes && !entry.disk) || entry.claim || entry.status.state !== "committed"
      || entry.ref.lifetime <= BigInt(Date.now())) fail(E.ERR_RESOURCE_NOT_FOUND);
    if (stage.session !== session || request.purpose !== purpose || !sameTarget(request.target, target)) fail();
    return entry;
  }

  private verifiedUpload(entry: Receipt) {
    // Expiry, disposal or grant loss can discard the stage during an inbox read.
    const { stage, bytes } = entry;
    if (!stage || !bytes || entry.status.state !== "committed" || entry.ref.lifetime <= BigInt(Date.now())) {
      fail(E.ERR_RESOURCE_NOT_FOUND);
    }
    stage.authorize();
    if (BigInt(bytes.length) !== entry.ref.length || !hash(bytes).equals(entry.ref.digest)) fail(E.ERR_CONFLICT);
    if (entry.ref.lifetime <= BigInt(Date.now())) fail(E.ERR_RESOURCE_NOT_FOUND);
    return { entry, bytes };
  }

  // Claim the staged inode exactly once and recheck the live grant after
  // every asynchronous filesystem lookup before exposing a destination.
  async deliverFilePush<T>(session: Session, caller: string, ref: ResourceRef,
    publish: (stage: Pick<FileStage, "root" | "path" | "length">, authorize: () => void) => Promise<T>) {
    const entry = this.uploadReceipt(session, caller, { kind: "owner", owner: ref.owner }, "filePush", ref);
    const disk = entry.disk ?? fail(E.ERR_RESOURCE_NOT_FOUND);
    entry.claim = "verifying";
    clearTimeout(entry.idle);
    const authorize = () => {
      if (!entry.stage || entry.disk !== disk || entry.ref.lifetime <= BigInt(Date.now())) fail(E.ERR_RESOURCE_NOT_FOUND);
      entry.stage.authorize();
      if (!this.host.resources?.filePushEnabled?.(caller)) fail();
    };
    try {
      authorize();
      await disk.verify().catch(() => fail(E.ERR_CONFLICT));
      authorize();
      return await publish(disk, authorize);
    } finally {
      entry.claim = "claimed";
      this.discard(entry, "committed");
      await entry.cleanup;
    }
  }

  // No await between checking, taking ownership and dropping the reservation.
  redeemUpload(session: Session, caller: string, target: Target, purpose: Exclude<UploadPurpose, "filePush">, ref: ResourceRef) {
    try {
      const { entry, bytes } = this.verifiedUpload(this.uploadReceipt(session, caller, target, purpose, ref));
      entry.claim = "claimed";
      this.discard(entry, "committed");
      return bytes;
    } catch (error) {
      this.discardUploads(session, caller, [ref]);
      throw error;
    }
  }

  // A launchpad has no thread until the owner creates it. Claim the entire
  // batch against its project, never against a guessed future thread ID.
  redeemLaunchpad(session: Session, caller: string, projectKey: string, refs: ResourceRef[]) {
    try {
      if (!refs.length || refs.length > 8 || new Set(refs.map(r => r.transferId)).size !== refs.length) fail();
      let remaining = maxBytes;
      const batch = refs.map(ref => {
        if ((remaining -= Number(ref.length)) < 0) fail(E.ERR_ITEM_TOO_LARGE);
        const mime = ref.mediaType.trim().toLowerCase();
        if (!mime || mime === THREAD_FILE_MIME || (!ref.length && MCP_RESOURCE_IMAGE_MIME_TYPES.has(mime))) fail();
        return this.verifiedUpload(this.uploadReceipt(session, caller, { kind: "project", projectKey }, "turnInput", ref));
      });
      return batch.map(({ entry, bytes }) => {
        entry.claim = "claimed";
        this.discard(entry, "committed");
        return { ref: entry.ref, bytes };
      });
    } catch (error) {
      this.discardUploads(session, caller, refs);
      throw error;
    }
  }

  // Claim all references atomically. A safe steer fallback reuses the
  // verified prompt object. A fresh invocation needs fresh transfer IDs.
  async threadPrompt(session: Session, caller: string, target: ThreadKey, refs: ResourceRef[], text: string) {
    if (refs.some(ref => ref.purpose !== "threadFile")) {
      this.discardUploads(session, caller, refs);
      fail();
    }
    return (await this.redeemTurn(session, caller, target, refs, text)).prompt;
  }

  async redeemTurn(session: Session, caller: string, target: ThreadKey | string, refs: ResourceRef[], text: string) {
    const check = () => {
      const from = session.peer!;
      if (this.disposed || session.signal.aborted || (session.profiles?.get(2) ?? 0) < 2 || !(session.receiveScopes & 512n)
        || !this.host.full(caller) || !this.host.full(from) || this.host.session(from) !== session
        || !this.host.capabilities(session)?.includes("turn_input_blobs")
        || this.host.routing?.revoked(caller) || this.host.routing?.revoked(from)
        || (caller !== from && !this.host.routing?.source(caller, from, "turn_input_blobs")?.includes("turn_input_blobs"))) fail();
    };
    return this.claimTurn(session, caller, target, refs, text, check);
  }

  redeemPhone(session: Session, caller: ConnectCaller, target: ThreadKey, refs: ResourceRef[]) {
    this.phoneCheck(session, caller);
    let remaining = BigInt(maxConnectImages * maxConnectImageBytes);
    for (const ref of refs) {
      if (ref.purpose !== "turnInput" || ref.owner !== caller.owner) fail();
      checkPhoneFile(ref);
      if ((remaining -= ref.length) < 0n) fail(E.ERR_ITEM_TOO_LARGE);
    }
    return this.claimTurn(session, caller.receipts, target, refs, "", () => this.phoneCheck(session, caller));
  }

  private async claimTurn(session: Session, caller: string, target: ThreadKey | string, refs: ResourceRef[], text: string,
    check: () => void) {
    const destination: Target = typeof target === "string" ? { kind: "project", projectKey: target } : { kind: "thread", thread: target };
    try {
      check();
      if (!refs.length || refs.length > 8 || new Set(refs.map(ref => ref.transferId)).size !== refs.length) fail();
      let remaining = maxBytes;
      const uploads: Receipt[] = [];
      const entries: { entry: Receipt; file: NonNullable<Receipt["file"]> }[] = [];
      for (const ref of refs) {
        if ((remaining -= Number(ref.length)) < 0) fail(E.ERR_ITEM_TOO_LARGE);
        if (ref.purpose === "turnInput") {
          const mimeType = ref.mediaType.trim().toLowerCase();
          if (!mimeType || mimeType === THREAD_FILE_MIME
            || (ref.length === 0n && MCP_RESOURCE_IMAGE_MIME_TYPES.has(mimeType))) fail(E.ERR_INVALID_REQUEST);
          uploads.push(this.uploadReceipt(session, caller, destination, "turnInput", ref));
          continue;
        }
        const entry = this.lookup(caller, ref);
        const { file, request } = entry;
        if (entry.claim === "verifying") fail(E.ERR_CONFLICT);
        if (!file || entry.claim || entry.status.state !== "committed" || entry.ref.lifetime <= BigInt(Date.now())
          || ref.purpose !== "threadFile"
          || !sameTarget(request.target, destination)) fail();
        entries.push({ entry, file });
      }
      // Reserve the whole batch before yielding. A competing claim must
      // neither re-read these files nor discard uploads owned by this read.
      const batch = [...uploads, ...entries.map(({ entry }) => entry)];
      for (const entry of batch) entry.claim = "verifying";
      try {
        for (const { file } of entries) {
          const { bytes } = await readSafeRegularFileBounded(file.path, { maxBytes: file.bytes })
            .catch(() => fail(E.ERR_STORAGE_IO));
          if (bytes.length !== file.bytes || hash(bytes).toString("hex") !== file.sha256) fail(E.ERR_CONFLICT);
        }
      } finally {
        for (const entry of batch) entry.claim = undefined;
      }
      check();
      const attachments = uploads.map(entry => this.verifiedUpload(entry));
      const now = BigInt(Date.now());
      if (batch.some(entry => entry.status.state !== "committed" || entry.ref.lifetime <= now)) fail(E.ERR_RESOURCE_NOT_FOUND);
      for (const entry of batch) entry.claim = "claimed";
      for (const entry of uploads) this.discard(entry, "committed");
      const prompt = { type: "text" as const, text };
      return {
        prompt: entries.length ? verifiedThreadFilePrompt(prompt, entries.map(({ file }) => file)) : prompt,
        attachments: attachments.map(({ entry, bytes }) => ({ ref: entry.ref, bytes })),
      };
    } catch (error) {
      this.discardUploads(session, caller, refs);
      throw error;
    }
  }

  dispose() {
    this.disposed = true;
    for (const entry of this.receipts.values()) {
      clearTimeout(entry.timer);
      this.discard(entry, "expired");
    }
    this.receipts.clear();
  }
}
