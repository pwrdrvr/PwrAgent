import { replayImages } from "./pwf3-history-entry";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdtemp, realpath, rename, rmdir } from "node:fs/promises";
import path from "node:path";
import { resolveReadableLocalFilePath } from "@pwragent/agent-tools/local-file-access";
import { fields } from "@pwragent/federation/pwf3-transport/session";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { AppServerTurnInputItem } from "@pwragent/shared/contracts/normalized-app-server";
import { MCP_RESOURCE_IMAGE_MIME_TYPES, parseTranscriptImageUrl } from "@pwragent/shared/transcript-image-sources";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { commands, type Dispatch, type ResourceRef, type ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { threadInboxRoot, THREAD_FILE_MIME } from "../app-server/thread-file-delivery";
import { MAX_TURN_INPUT_ATTACHMENT_BYTES as maxBytes, sanitizeTurnAttachmentName } from "../app-server/turn-input-attachment-files";
import { checkHostFilePathSafety, readSafeRegularFileBounded, resolveCanonicalPwragentRoots } from "../host-path-safety";
import { parseSupportedImageDataUrl, readTranscriptImageProtocolRequest, toTranscriptImageProtocolUrl } from "../transcript-images";
import { filePushLifetime, filePushQuota, sourceDigest, type UploadSource } from "./pwf3-file-stage";
import type { FilePushResult } from "@pwragent/federation/federation-file-push";
import { reconnectUpload, type ResourceHost, type ResourceRpc, type UploadProgress } from "./pwf3-resource-rpc";

type Resources = NonNullable<ResourceHost["resources"]>;
type Download = Parameters<NonNullable<Resources["download"]>>[0];
type Upload = Extract<Parameters<ResourceRpc["prepare"]>[1], { direction: "upload" }>;
type Client = Pick<ResourceRpc, "prepare" | "upload" | "download" | "commit" | "abort" | "status" | "releaseUpload">;
type Destination = Extract<Dispatch, { tag: "messaging.upload" }>["target"];
type Ingress = (viewer: string) => Parameters<ResourceRpc["threadPrompt"]>[0] | undefined;
type Access = {
  registry: Pick<DesktopBackendRegistry, "resolveThread" | "readThreadTurnReplay" | "getThreadTranscriptImageRoots">;
  // In addition to the per-hop scope, capability and receiver checks in ResourceRpc.
  canRead(viewer: string, thread: ThreadKey, purpose: Download["purpose"]): boolean;
  // Resolve only retained URLs belonging to this thread, through the owning
  // media service. Never interpret a caller's URL as a filesystem path.
  ownerMedia?(caller: string, selector: Extract<Download["selector"], { url: string }>):
    ReturnType<NonNullable<Resources["download"]>>;
  inlineMedia?: ReturnType<typeof desktopHistoryMedia>["inline"];
  retainedMedia?(caller: string, thread: ThreadKey, selector: Extract<Download["selector"], { url: string }>):
    ReturnType<NonNullable<Resources["download"]>>;
  inbox?: string;
  filePushEnabled?: Resources["filePushEnabled"];
  filePushDirectory?: Resources["filePushDirectory"];
};

function fail(code: E = E.ERR_SCOPE_DENIED): never {
  throw Object.assign(new Error("Desktop resource unavailable"), { code });
}

// History carries a stable selector, never a local URL or an open transport
// lease. Prepare a fresh, viewer-authorized transfer when the image is used.
function mediaSelector(turnId: string, itemId: string, index: number) {
  return createHash("sha256").update(JSON.stringify([turnId, itemId, index])).digest("hex");
}

/** One transcript image, from the roots its thread may show and no others. */
export async function readImage(url: string, additionalAllowedRoots: string[], preview = false) {
  const parsed = parseTranscriptImageUrl(url);
  const local = parsed.kind === "file" ? toTranscriptImageProtocolUrl(url)
    : parsed.kind === "local-file" ? url : fail(E.ERR_RESOURCE_NOT_FOUND);
  const image = await readTranscriptImageProtocolRequest(local, { additionalAllowedRoots, preview });
  return { name: "image", mediaType: image.mimeType, bytes: Buffer.from(image.dataBase64, "base64"),
    ...(image.preview && { reduced: true }) };
}

export function desktopHistoryMedia(owner: string, options: Pick<Access, "registry" | "canRead">) {
  const canRead = (viewer: string, thread: ThreadKey) => options.canRead(viewer, thread, "transcriptMedia");
  // Inline-only providers cannot re-read a turn by selector. Retain just
  // the authorized bytes, bounded across every viewer of this engine.
  type Inline = { name: string; mediaType: string; bytes: Buffer; expires: number };
  const retained = new Map<string, Inline>();
  let retainedBytes = 0;
  const budget = 32 * 1024 * 1024;
  const key = (viewer: string, thread: ThreadKey, turnId: string, id: string) =>
    JSON.stringify([viewer, thread.backend, thread.threadId, turnId, id]);
  function evict(id: string) {
    retainedBytes -= retained.get(id)!.bytes.length;
    retained.delete(id);
  }
  return {
    canRead,
    inline(viewer: string, thread: ThreadKey, turnId: string, id: string) {
      const entry = key(viewer, thread, turnId, id);
      const cached = retained.get(entry);
      if (!cached) return;
      if (cached.expires <= Date.now()) return evict(entry);
      if (canRead(viewer, thread)) return cached;
    },
    capture(viewer: string, thread: ThreadKey) {
      // Resolve the owner roots lazily once per authorized capture, even for
      // long tool transcripts with multiple screenshots per activity.
      let roots: Promise<string[]> | undefined;
      return async (turnId: string, itemId: string, index: number, url: string): Promise<ResourceRef | undefined> => {
        if (!canRead(viewer, thread)) return;
        if (url.startsWith("data:")) {
          if (url.length > budget * 2) fail(E.ERR_ITEM_TOO_LARGE);
          const image = parseSupportedImageDataUrl(url);
          if (!image || !MCP_RESOURCE_IMAGE_MIME_TYPES.has(image.mimeType)) return;
          const bytes = image.buffer;
          if (bytes.length > budget) fail(E.ERR_ITEM_TOO_LARGE);
          const digest = hash(bytes);
          const transferId = Buffer.from(digest).toString("hex");
          const entry = key(viewer, thread, turnId, transferId);
          if (retained.has(entry)) evict(entry);
          while (retainedBytes + bytes.length > budget || retained.size >= 512) evict(retained.keys().next().value!);
          const expires = Date.now() + 600000;
          retained.set(entry, { name: "image", mediaType: image.mimeType, expires, bytes });
          retainedBytes += bytes.length;
          return { owner, transferId, purpose: "transcriptMedia", digest, length: BigInt(bytes.length),
            name: "image", mediaType: image.mimeType, lifetime: BigInt(expires) };
        }
        if (thread.backend !== "codex") return;
        roots ??= options.registry.getThreadTranscriptImageRoots({ backend: thread.backend, threadId: thread.threadId });
        const allowed = await roots;
        if (!canRead(viewer, thread)) return;
        const image = await readImage(url, allowed).catch(() => undefined);
        if (!image || !canRead(viewer, thread)) return;
        return {
          owner, transferId: mediaSelector(turnId, itemId, index), purpose: "transcriptMedia",
          digest: hash(image.bytes), length: BigInt(image.bytes.length), name: image.name,
          mediaType: image.mediaType, lifetime: BigInt(Date.now() + 600000),
        };
      };
    },
  };
}

export function createDesktopResourceAdapter(options: Access): Resources {
  const { registry } = options;
  return {
    inbox: options.inbox ?? threadInboxRoot(),
    filePushEnabled: options.filePushEnabled,
    filePushDirectory: options.filePushDirectory,
    async download({ purpose, target, selector }, caller) {
      if (target.kind === "owner" && purpose === "transcriptMedia" && "url" in selector) {
        if (!options.ownerMedia) fail(E.ERR_PROFILE_UNSUPPORTED);
        return options.ownerMedia(caller, selector);
      }
      if (target.kind !== "thread" || !isAppServerBackendKind(target.thread.backend)) fail();
      const key = { backend: target.thread.backend, threadId: target.thread.threadId };
      const check = () => {
        if (!options.canRead(caller, key, purpose)) fail();
      };
      check();
      if (purpose === "transcriptMedia") {
        if ("url" in selector) {
          if (!options.retainedMedia) fail(E.ERR_PROFILE_UNSUPPORTED);
          const source = await options.retainedMedia(caller, key, selector);
          check();
          return source;
        }
        if (!("turnId" in selector)) fail();
        const inline = options.inlineMedia?.(caller, key, selector.turnId, selector.itemId);
        if (inline) return { name: inline.name, mediaType: inline.mediaType, bytes: inline.bytes };
        const turn = await registry.readThreadTurnReplay({ ...key, turnId: selector.turnId });
        for (const entry of turn?.entries ?? []) {
          if (entry.turn?.id !== selector.turnId) continue;
          const images = replayImages(entry);
          const match = images.length === 1 && entry.id === selector.itemId ? images[0]
            : images.find((_, index) => mediaSelector(selector.turnId, entry.id, index) === selector.itemId);
          if (!match) continue;
          const roots = await registry.getThreadTranscriptImageRoots(key);
          check();
          const image = await readImage(match.url, roots);
          check();
          return image;
        }
        fail(E.ERR_RESOURCE_NOT_FOUND);
      }
      if (!("path" in selector) || !path.isAbsolute(selector.path)) fail();
      const thread = await registry.resolveThread(key);
      if (!thread || thread.id !== key.threadId || thread.source !== key.backend) fail();
      const roots = thread.linkedDirectories.flatMap(dir => [dir.worktreePath, dir.path])
        .filter((root): root is string => !!root && path.isAbsolute(root));
      if (!roots.length || !checkHostFilePathSafety(selector.path, { approvedRoots: roots }).ok) fail();
      const source = await resolveReadableLocalFilePath(selector.path, { allowedRoots: roots });
      if (!source.ok || !checkHostFilePathSafety(source.path, {
        approvedRoots: roots, canonicalPwragentRoots: await resolveCanonicalPwragentRoots(),
      }).ok) fail();
      check();
      const { bytes } = await readSafeRegularFileBounded(source.path, { maxBytes });
      if (await realpath(selector.path) !== source.path) fail();
      check();
      return { bytes, name: path.basename(source.path), mediaType: "application/octet-stream" };
    },
  };
}

function hash(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest();
}

// Resource targets have no messaging variant. Bind the complete canonical
// command destination (including an optional binding) in the opaque key.
function messagingTarget(destination: Destination) {
  const key = fields(encodeValue(commands["messaging.upload"].target, destination));
  return { kind: "project" as const, projectKey: "messaging:" + hash(key).toString("hex") };
}

async function verifiedCommit(client: Client, ref: ResourceRef, bytes: UploadSource, signal?: AbortSignal, report?: UploadProgress) {
  signal?.throwIfAborted();
  if (BigInt(bytes.length) !== ref.length || !sourceDigest(bytes).equals(ref.digest)) fail(E.ERR_CONFLICT);
  const committed = await client.commit(ref, signal).catch(async error => {
    // A reply can be lost after the owner crossed the commit barrier. Check
    // the exact reference without replaying a potentially durable publish.
    signal?.throwIfAborted();
    const disconnected = error instanceof Error && "code" in error && error.code === E.ERR_PEER_DISCONNECTED;
    let status = disconnected && report?.reconnect ? undefined : await client.status(ref, signal).catch(() => undefined);
    if (!status && disconnected && report?.reconnect) {
      status = await reconnectUpload(client, ref, report, signal);
      if (status.state === "committed" && status.verifiedOffset === ref.length) report.progress(bytes.length, bytes.length);
    }
    if (status?.state !== "committed" || status.verifiedOffset !== ref.length) throw error;
    return ref;
  });
  if (committed.transferId !== ref.transferId || committed.owner !== ref.owner || committed.purpose !== ref.purpose
    || committed.length !== ref.length || committed.name !== ref.name || committed.mediaType !== ref.mediaType
    || committed.lifetime !== ref.lifetime || !Buffer.from(committed.digest).equals(ref.digest)) fail(E.ERR_CONFLICT);
  return committed;
}

// ResourceRpc selects the direct or routed session. Neither path serializes
// the bytes as a string or accepts a filename as an inbox destination.
export function desktopTransfers(client: Client, owner: string) {
  async function releaseUpload(ref: ResourceRef) {
    // The caller may already have cancelled. Only an unclaimed upload on
    // this authenticated session can be surrendered by the owner.
    if (ref.owner === owner) await client.releaseUpload(ref, AbortSignal.timeout(5000)).catch(() => {});
  }

  async function upload(request: Pick<Upload, "purpose" | "target" | "name" | "mediaType">,
    bytes: UploadSource, signal?: AbortSignal, report?: import("./pwf3-resource-rpc").UploadProgress) {
    signal?.throwIfAborted();
    if (bytes.length > (request.purpose === "filePush" ? filePushQuota : maxBytes)) fail(E.ERR_ITEM_TOO_LARGE);
    if (request.purpose === "threadFile" && request.target.kind !== "thread") fail();
    if (request.purpose === "turnInput" && request.target.kind === "owner") fail();
    const name = request.purpose === "filePush" ? pushName(request.name) : sanitizeTurnAttachmentName(request.name);
    const { ref } = await client.prepare(owner, {
      ...request, name, direction: "upload", requestedLifetime: request.purpose === "filePush" ? BigInt(filePushLifetime) : 600000n,
      digest: sourceDigest(bytes), length: BigInt(bytes.length),
    }, signal);
    try {
      if (ref.owner !== owner || ref.purpose !== request.purpose || ref.name !== name || ref.mediaType !== request.mediaType) {
        fail(E.ERR_CONFLICT);
      }
      await client.upload(ref, bytes, 0, signal, report);
      const saved = await verifiedCommit(client, ref, bytes, signal, report);
      signal?.throwIfAborted();
      return saved;
    } catch (error) {
      await releaseUpload(ref);
      throw error;
    }
  }

  async function download(request: Omit<Download, "direction">, signal?: AbortSignal, expected?: ResourceRef) {
    signal?.throwIfAborted();
    if (expected && expected.lifetime <= BigInt(Date.now())) fail(E.ERR_RESOURCE_NOT_FOUND);
    const { ref, media } = await client.prepare(owner, { ...request, direction: "download" }, signal);
    try {
      if (ref.owner !== owner || ref.purpose !== request.purpose || ref.length > BigInt(maxBytes)) fail(E.ERR_CONFLICT);
      // A stable history selector may now resolve to different bytes.
      // Compare before opening the stream or consuming its transfer.
      if (expected) {
        if (expected.lifetime <= BigInt(Date.now())) fail(E.ERR_RESOURCE_NOT_FOUND);
        if (ref.length !== expected.length || ref.mediaType !== expected.mediaType
          || !Buffer.from(ref.digest).equals(expected.digest)) fail(E.ERR_CONFLICT);
      }
      const bytes = await client.download(ref, undefined, signal);
      await verifiedCommit(client, ref, bytes, signal);
      return { ref, bytes, ...(media && { media }) };
    } catch (error) {
      await client.abort(ref).catch(() => {});
      throw error;
    }
  }

  return {
    upload,
    releaseUpload,
    download,
    launchpadInput(projectKey: string, name: string, mediaType: string, bytes: Uint8Array, signal?: AbortSignal, report?: import("./pwf3-resource-rpc").UploadProgress) {
      return upload({ purpose: "turnInput", target: { kind: "project", projectKey }, name, mediaType }, bytes, signal, report);
    },
    retained(selector: Extract<Download["selector"], { url: string }>, signal?: AbortSignal) {
      return download({ purpose: "transcriptMedia", target: { kind: "owner", owner }, selector }, signal);
    },
    transcriptUrl(thread: ThreadKey, selector: Extract<Download["selector"], { url: string }>, signal?: AbortSignal) {
      return download({ purpose: "transcriptMedia", target: { kind: "thread", thread }, selector }, signal);
    },
    filePush(name: string, bytes: UploadSource, signal?: AbortSignal, report?: import("./pwf3-resource-rpc").UploadProgress) {
      return upload({ purpose: "filePush", target: { kind: "owner", owner }, name, mediaType: "application/octet-stream" }, bytes, signal, report);
    },
    turnInput(thread: ThreadKey, name: string, mediaType: string, bytes: Uint8Array, signal?: AbortSignal, report?: import("./pwf3-resource-rpc").UploadProgress) {
      return upload({ purpose: "turnInput", target: { kind: "thread", thread }, name, mediaType }, bytes, signal, report);
    },
    messagingAttachment(destination: Destination, name: string, mediaType: string, bytes: Uint8Array, signal?: AbortSignal, report?: import("./pwf3-resource-rpc").UploadProgress) {
      return upload({ purpose: "messagingAttachment", target: messagingTarget(destination), name, mediaType }, bytes, signal, report);
    },
    threadFile(thread: ThreadKey, name: string, bytes: Uint8Array, signal?: AbortSignal, report?: import("./pwf3-resource-rpc").UploadProgress) {
      return upload({ purpose: "threadFile", target: { kind: "thread", thread }, name, mediaType: THREAD_FILE_MIME }, bytes, signal, report);
    },
    async transcriptMedia(thread: ThreadKey, turnId: string, reference: ResourceRef, signal?: AbortSignal) {
      if (reference.owner !== owner || reference.purpose !== "transcriptMedia") fail();
      return download({
        purpose: "transcriptMedia", target: { kind: "thread", thread }, selector: { turnId, itemId: reference.transferId },
      }, signal, reference);
    },
  };
}

function pushName(name: string) {
  if (!name || Buffer.byteLength(name) > 180 || /[\\/:<>"|?*\p{Cc}]/u.test(name)
    || /^[. ]|[. ]$/.test(name) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name)) fail(E.ERR_INVALID_REQUEST);
  return name;
}

// Use the same owner settings and receipt sink as the standalone receiver.
// Never resolve a path supplied by the sender or replace an existing entry.
export function desktopFilePush(resources: Pick<ResourceRpc, "deliverFilePush">, ingress: Ingress, options: {
  directory(): string;
  onCompleted(viewer: string, result: FilePushResult): void;
}) {
  return async ({ authenticatedOrigin: viewer }: { authenticatedOrigin: string }, ref: ResourceRef) => {
    const session = ingress(viewer) ?? fail();
    const name = pushName(ref.name);
    const directory = options.directory();
    if (!path.isAbsolute(directory)) fail(E.ERR_STORAGE_IO);
    return resources.deliverFilePush(session, viewer, ref, async (stage, authorize) => {
      const root = await realpath(directory);
      if (root !== stage.root) fail(E.ERR_STORAGE_IO);
      const source = stage.path;
      const ext = path.extname(name);
      const stem = name.slice(0, name.length - ext.length);
      // Keep the first numbered copy familiar. After that, avoid probing
      // every previous download, even when several writers race.
      for (let i = 0; i < 6; i++) {
        const suffix = i < 2 ? i : randomUUID();
        let destination = path.join(root, suffix ? `${stem} (${suffix})${ext}` : name);
        if (Buffer.byteLength(destination) > 4096 || options.directory() !== directory) fail(E.ERR_STORAGE_IO);
        try {
          authorize();
          try {
            await link(source, destination);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (!["EPERM", "EACCES", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS"].includes(code ?? "")) throw error;
            // Without hard links there is no portable no-replace rename.
            // Claim a fresh directory so rename is atomic and cannot clobber
            // another download. Never copy into a visible partial file.
            const folder = await mkdtemp(path.join(root, "PwrAgent-"));
            try {
              destination = path.join(folder, name);
              if (Buffer.byteLength(destination) > 4096 || options.directory() !== directory) fail(E.ERR_STORAGE_IO);
              authorize();
              await rename(source, destination);
            } catch (failure) {
              await rmdir(folder);
              throw failure;
            }
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
          throw error;
        }
        const result = { path: destination, sizeBytes: stage.length, sha256: Buffer.from(ref.digest).toString("hex") };
        options.onCompleted(viewer, result);
        return result;
      }
      fail(E.ERR_STORAGE_IO);
    });
  };
}

// Bind to the authenticated ingress session (the last hop on a route).
// ResourceRpc checks the original caller, target and one-shot receipt.
export function desktopThreadFileInput(resources: Pick<ResourceRpc, "threadPrompt">,
  session: Ingress) {
  return async ({ authenticatedOrigin }: { authenticatedOrigin: string }, target: ThreadKey, text: string, refs: ResourceRef[]) => {
    const link = session(authenticatedOrigin);
    if (!link) fail();
    return [await resources.threadPrompt(link, authenticatedOrigin, target, refs, text)];
  };
}

export function desktopMessagingAttachment(resources: Pick<ResourceRpc, "redeemUpload">, session: Ingress) {
  return ({ authenticatedOrigin }: { authenticatedOrigin: string }, destination: Destination, ref: ResourceRef) => {
    const link = session(authenticatedOrigin);
    if (!link) fail();
    return resources.redeemUpload(link, authenticatedOrigin, messagingTarget(destination), "messagingAttachment", ref);
  };
}

export function desktopLaunchpadInput(resources: Pick<ResourceRpc, "redeemLaunchpad">, ingress: Ingress) {
  return async ({ authenticatedOrigin: viewer }: { authenticatedOrigin: string }, projectKey: string, text: string,
    refs: ResourceRef[]) => {
    const attachments = resources.redeemLaunchpad(ingress(viewer) ?? fail(), viewer, projectKey, refs);
    return turnItems({ type: "text", text }, attachments);
  };
}

// Convert only after the owner has verified the whole batch. Keep binary
// data on Lane 5 until this local AppServer boundary.
export function desktopTurnInput(resources: Pick<ResourceRpc, "redeemTurn">, session: Ingress) {
  return async ({ authenticatedOrigin }: { authenticatedOrigin: string }, target: ThreadKey | string, text: string,
    refs: ResourceRef[]): Promise<AppServerTurnInputItem[]> => {
    const link = session(authenticatedOrigin);
    if (!link) fail();
    const { prompt, attachments } = await resources.redeemTurn(link, authenticatedOrigin, target, refs, text);
    return turnItems(prompt, attachments);
  };
}

function turnItems(prompt: AppServerTurnInputItem, attachments: { ref: ResourceRef; bytes: Buffer }[]) {
  const input: AppServerTurnInputItem[] = [prompt];
  for (const { ref, bytes } of attachments) {
    const mimeType = ref.mediaType.trim().toLowerCase();
    if (MCP_RESOURCE_IMAGE_MIME_TYPES.has(mimeType)) {
      input.push({ type: "image", name: ref.name, url: `data:${mimeType};base64,${bytes.toString("base64")}` });
    } else {
      input.push({ type: "file", name: ref.name, mimeType: ref.mediaType, data: bytes.toString("base64"), sizeBytes: bytes.length });
    }
  }
  return input;
}
