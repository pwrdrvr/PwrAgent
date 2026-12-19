import { createHash, randomUUID } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import {
  pushFederationFile as legacyPush, type FilePushResult, type PushFederationFileOptions,
} from "@pwragent/federation/federation-file-push";
import type { Dispatch, Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import { MAX_TURN_INPUT_ATTACHMENT_BYTES } from "../app-server/turn-input-attachment-files";
import { readSafeRegularFileBounded } from "../host-path-safety";
import type { desktopTransfers } from "./pwf3-desktop-resource-adapter";

export * from "@pwragent/federation/federation-file-push";

type NativePeer = {
  peer: string;
  transfers: Pick<ReturnType<typeof desktopTransfers>, "filePush">;
  command(request: Dispatch, signal?: AbortSignal): Promise<Receipt>;
};
type Endpoint = Parameters<typeof legacyPush>[0];

// Pass the connected desktop client when available. Never retry a native
// delivery over the standalone protocol after an ambiguous acknowledgement.
export async function pushFederationFile(rpc: Endpoint | NativePeer, source: string | Uint8Array,
  name?: string, options: PushFederationFileOptions = {},
  reconnect?: (signal: AbortSignal) => Promise<void>): Promise<FilePushResult> {
  if (!("transfers" in rpc)) return legacyPush(rpc, source, name, options);
  const { signal, onProgress, onTransferProgress } = options;
  signal?.throwIfAborted();
  if (typeof source === "string" && !isAbsolute(source)) throw new Error("The source file path must be absolute.");
  const bytes = typeof source === "string"
    ? (await readSafeRegularFileBounded(source, { maxBytes: MAX_TURN_INPUT_ATTACHMENT_BYTES })).bytes : source;
  const filename = name ?? (typeof source === "string" ? basename(source) : "file");
  const size = bytes.length;
  let resumedFromBytes: number | undefined;
  const progress = (sent: number, committed: number, resumed?: number) => {
    resumedFromBytes = resumed ?? resumedFromBytes;
    onProgress?.(sent, size);
    onTransferProgress?.({
      bytesCommitted: committed, bytesSent: sent, bytesTotal: size, resumedFromBytes,
      link: "connected", transport: reconnect ? "resumable" : "single_shot",
    });
  };
  progress(0, 0);
  const ref = await rpc.transfers.filePush(filename, bytes, signal, { progress, reconnect });
  const sha256 = createHash("sha256").update(bytes).digest("hex");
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
}
