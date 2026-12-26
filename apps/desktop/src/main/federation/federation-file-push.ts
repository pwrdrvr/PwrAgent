import { randomUUID } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import {
  pushFederationFile as legacyPush, type FilePushResult, type PushFederationFileOptions,
} from "@pwragent/federation/federation-file-push";
import type { Dispatch, Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import { openSafeRegularFile } from "../host-path-safety";
import type { desktopTransfers } from "./pwf3-desktop-resource-adapter";
import { fileSource, sourceDigest, type UploadSource } from "./pwf3-file-stage";

export * from "@pwragent/federation/federation-file-push";

type NativePeer = {
  peer: string;
  transfers: Pick<ReturnType<typeof desktopTransfers>, "filePush" | "releaseUpload">;
  command(request: Dispatch, signal?: AbortSignal): Promise<Receipt>;
};
type Endpoint = Parameters<typeof legacyPush>[0];

// Pass the connected desktop client when available. Never retry a native
// delivery over the standalone protocol after an ambiguous acknowledgement.
export async function pushFederationFile(rpc: Endpoint | NativePeer, source: string | Uint8Array,
  name?: string, options: PushFederationFileOptions = {},
  reconnect?: (signal: AbortSignal) => Promise<void>): Promise<FilePushResult> {
  if (!("transfers" in rpc)) return legacyPush(rpc, source, name, options);
  const { signal } = options;
  signal?.throwIfAborted();
  if (typeof source === "string" && !isAbsolute(source)) throw new Error("The source file path must be absolute.");
  const filename = name ?? (typeof source === "string" ? basename(source) : "file");
  if (typeof source !== "string") return sendNative(rpc, source, filename, options, reconnect);
  const { handle, stats } = await openSafeRegularFile(source);
  try {
    return await sendNative(rpc, await fileSource(handle, stats, signal), filename, options, reconnect);
  } finally {
    await handle.close();
  }
}

async function sendNative(rpc: NativePeer, bytes: UploadSource, filename: string, options: PushFederationFileOptions,
  reconnect?: (signal: AbortSignal) => Promise<void>) {
  const { signal, onProgress, onTransferProgress } = options;
  const size = bytes.length;
  let bytesSent = 0;
  let bytesCommitted = 0;
  let resumedFromBytes: number | undefined;
  const progress = (sent: number, committed: number, resumed?: number) => {
    bytesSent = sent;
    bytesCommitted = committed;
    resumedFromBytes = resumed ?? resumedFromBytes;
    onProgress?.(sent, size);
    onTransferProgress?.({
      bytesCommitted: committed, bytesSent: sent, bytesTotal: size, resumedFromBytes,
      link: "connected", transport: reconnect ? "resumable" : "single_shot",
    });
  };
  progress(0, 0);
  const waiting = () => onTransferProgress?.({
    bytesCommitted, bytesSent, bytesTotal: size, resumedFromBytes,
    link: "waiting", disconnectedAt: new Date().toISOString(), transport: "resumable",
  });
  const ref = await rpc.transfers.filePush(filename, bytes, signal, { progress, waiting, reconnect });
  try {
    const sha256 = sourceDigest(bytes).toString("hex");
    if (ref.owner !== rpc.peer || ref.purpose !== "filePush" || ref.name !== filename
      || ref.length !== BigInt(size) || Buffer.from(ref.digest).toString("hex") !== sha256) {
      throw new Error("Invalid file push reference.");
    }
    signal?.throwIfAborted();
    const receipt = await rpc.command({
      tag: "file.push", target: { owner: rpc.peer }, owner: rpc.peer, requestId: randomUUID(),
      createdAtMs: BigInt(Date.now()), payloadHash: new Uint8Array(32), typedInput: { ref: { ...ref, purpose: "filePush" } },
    }, signal);
    if (receipt.tag !== "file.push" || receipt.owner !== rpc.peer || receipt.outcome !== "completed"
      || receipt.result?.sha256 !== sha256 || receipt.result.sizeBytes !== size || !receipt.result.path) {
      throw new Error("File delivery was not confirmed.");
    }
    progress(size, size);
    return receipt.result;
  } catch (error) {
    await rpc.transfers.releaseUpload(ref);
    throw error;
  }
}
