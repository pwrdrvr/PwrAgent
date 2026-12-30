import { WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import {
  maxConnectImageBytes, maxConnectImages, resourceOperations, type ResourceMethod, type ThreadKey,
} from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue, type Schema } from "@pwragent/shared/contracts/pwf3-schema";
import { viewerUploadSlots, type ViewerBulk } from "./bulk";
import { equalDigest, uploadResource, verifyCommit, type Asset } from "./resources";

type Fields = Map<number, DetCbor>;
type Port = {
  read(method: string, params: Fields, owner?: string, signal?: AbortSignal): Promise<Fields>;
  bulk: ViewerBulk;
  allowed(): boolean;
};
export type AttachmentFile = {
  name: string; mediaType: string; bytes: Uint8Array<ArrayBuffer>; expectedDigest?: Uint8Array;
};
export type AttachmentOptions = {
  signal: AbortSignal;
  progress?: (consumed: number) => void;
  /** Keep the identity in the local draft until commit or explicit surrender. */
  pending?(asset: Asset): void;
  previous?: Asset;
};

function fail(code: E = E.ERR_CONFLICT): never {
  throw Object.assign(new Error("Unable to stage this attachment."), { code });
}

/** The owner sanitizes display names too. No path is accepted from a phone. */
export function attachmentName(name: string) {
  const base = name.trim().split(/[\\/]/).at(-1)?.replace(/\0/g, "").replace(/[^a-zA-Z0-9._@()+,= -]/g, "_").slice(0, 160);
  return base && base !== "." && base !== ".." ? base : "attachment";
}

export function references(assets: readonly Asset[], owner: string, target: ThreadKey) {
  if (!assets.length || assets.length > maxConnectImages || new Set(assets.map(asset => asset.ref.transferId)).size !== assets.length) fail();
  return assets.map(asset => {
    if (asset.ref.owner !== owner || asset.ref.purpose !== "turnInput"
      || asset.target.threadId !== target.threadId || asset.target.backend !== target.backend) fail(E.ERR_SCOPE_DENIED);
    return asset.ref;
  });
}

export function turnAttachments(port: Port, owner: string, remote?: string) {
  async function request<I, O>(method: ResourceMethod, op: { request: Schema<I>; reply: Schema<O> }, input: NoInfer<I>, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!port.allowed()) fail(E.ERR_SCOPE_DENIED);
    const encoded = encodeValue(op.request, input);
    if (!(encoded instanceof Map)) fail(E.ERR_INVALID_REQUEST);
    const result = await port.read(method, encoded, remote, signal);
    signal.throwIfAborted();
    if (!port.allowed()) fail(E.ERR_SCOPE_DENIED);
    return decodeValue(op.reply, result);
  }
  const release = async ({ ref }: Asset) => {
    if (ref.owner !== owner || ref.purpose !== "turnInput") fail(E.ERR_SCOPE_DENIED);
    await request("resource.abort", resourceOperations["resource.abort"], { ref, release: true }, AbortSignal.timeout(5000));
  };
  return {
    release,
    async confirm(target: ThreadKey, asset: Asset, signal: AbortSignal) {
      const ref = references([asset], owner, target)[0]!;
      const status = await request("resource.status", resourceOperations["resource.status"], { ref }, signal);
      if (status.state !== "committed" || status.verifiedOffset !== ref.length) fail(E.ERR_RESOURCE_NOT_FOUND);
    },
    async upload(target: ThreadKey, file: AttachmentFile, options: AttachmentOptions): Promise<Asset> {
      const thread = { threadId: target.threadId, backend: target.backend };
      const { signal, progress, previous } = options;
      const { bytes } = file;
      const name = attachmentName(file.name);
      const mediaType = file.mediaType.trim().toLowerCase() || "application/octet-stream";
      signal.throwIfAborted();
      if (!port.allowed()) fail(E.ERR_SCOPE_DENIED);
      if (bytes.length > maxConnectImageBytes * (mediaType.startsWith("image/") ? 1 : maxConnectImages)) fail(E.ERR_ITEM_TOO_LARGE);
      const length = BigInt(bytes.length);
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      if (file.expectedDigest && !equalDigest(digest, file.expectedDigest)) fail();
      const status = (asset: Asset) => request("resource.status", resourceOperations["resource.status"], { ref: asset.ref }, signal);
      if (previous) {
        const ref = references([previous], owner, thread)[0]!;
        if (ref.length !== length || !equalDigest(digest, ref.digest) || ref.mediaType !== mediaType || ref.name !== name) fail();
        const saved = await status(previous).catch((error: unknown) => {
          // A fresh, explicit retry may outlive even the owner's tombstone.
          if (error instanceof Error && "code" in error && error.code === E.ERR_RESOURCE_NOT_FOUND) return;
          throw error;
        });
        if (saved?.state === "committed" && saved.verifiedOffset === length) {
          progress?.(bytes.length);
          return previous;
        }
        // The owner did not commit it. A new stage starts from zero.
        if (saved?.state === "prepared" || saved?.state === "transferring") await release(previous);
      }
      let uncertain = false;
      const ref = await uploadResource(owner, { direction: "upload", purpose: "turnInput", target: { kind: "thread", thread },
        name, mediaType, length, digest, requestedLifetime: 600000n }, {
        prepare: metadata => request("resource.prepare", resourceOperations["resource.prepare"], metadata, signal),
        transfer: async ref => {
          if (ref.lifetime <= BigInt(Date.now())) fail(E.ERR_RESOURCE_NOT_FOUND);
          options.pending?.({ target: thread, ref });
          await port.bulk.push(ref, bytes, input =>
            request("resource.open", resourceOperations["resource.open"], input, signal), signal, progress);
        },
        finish: ref => verifyCommit(ref,
          () => request("resource.commit", resourceOperations["resource.commit"], { ref }, signal),
          () => status({ ref, target: thread }).catch(() => {
            uncertain = true;
            return undefined;
          })),
        // A draft with the exact identity can still recover a lost commit.
        // Abort any incomplete stream but do not surrender a committed asset
        // until the user cancels, removes the attachment or changes target.
        release: async ref => {
          if (uncertain && options.pending && !signal.aborted) {
            await request("resource.abort", resourceOperations["resource.abort"], { ref }, AbortSignal.timeout(5000));
          } else await release({ ref, target: thread });
        },
      }, signal);
      return { target: thread, ref };
    },
  };
}

export type TurnAttachments = ReturnType<typeof turnAttachments>;

/** Two transfers can finish out of order. Address the results by input
 * position. Keep the successful stages with the caller on partial failure. */
export async function stageTurnFiles(port: Pick<TurnAttachments, "upload">, owner: string, target: ThreadKey,
  files: readonly (AttachmentFile & AttachmentOptions)[], current: () => boolean) {
  if (!files.length || files.length > maxConnectImages) fail(E.ERR_INVALID_REQUEST);
  if (files.reduce((total, file) => total + file.bytes.length, 0) > maxConnectImageBytes * maxConnectImages) fail(E.ERR_ITEM_TOO_LARGE);
  const assets: Asset[] = [];
  let next = 0, failed = false;
  const check = () => { if (!current()) fail(E.ERR_CANCELLED); };
  const worker = async () => {
    try {
      while (!failed && next < files.length) {
        check();
        const i = next++;
        const file = files[i]!;
        file.signal.throwIfAborted();
        const asset = await port.upload(target, file, file);
        file.signal.throwIfAborted();
        if (!asset) fail(E.ERR_RESOURCE_NOT_FOUND);
        assets[i] = asset;
      }
    } catch (error) {
      failed = true;
      throw error;
    }
  };
  const outcomes = await Promise.allSettled(Array.from({ length: Math.min(viewerUploadSlots, files.length) }, worker));
  for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
  check();
  references(assets, owner, target);
  return assets;
}
