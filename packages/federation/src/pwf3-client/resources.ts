import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { resourceOperations, ResourceMethod, ResourceRef, ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import type { Infer } from "@pwragent/shared/contracts/pwf3-schema";

export type ResourceRequest<M extends ResourceMethod> = Infer<typeof resourceOperations[M]["request"]>;
export type ResourceReply<M extends ResourceMethod> = Infer<typeof resourceOperations[M]["reply"]>;
type Upload = Extract<ResourceRequest<"resource.prepare">, { direction: "upload" }>;
export type Asset = { target: ThreadKey; ref: ResourceRef };

function conflict(): never {
  throw Object.assign(new Error("The owner returned a different attachment."), { code: E.ERR_CONFLICT });
}

export function equalDigest(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** Commit exactly once. When its reply is lost, prove the outcome from
 * the owner of this reservation, including the offset after the barrier. */
export async function verifyCommit(ref: ResourceRef, commit: () => Promise<ResourceRef>,
  status: (error: unknown) => Promise<ResourceReply<"resource.status"> | undefined>) {
  const saved = await commit().catch(async error => {
    const observed = await status(error);
    if (observed?.state !== "committed" || observed.verifiedOffset !== ref.length) throw error;
    return ref;
  });
  if (saved.transferId !== ref.transferId || saved.lifetime !== ref.lifetime || saved.owner !== ref.owner
    || saved.length !== ref.length || saved.purpose !== ref.purpose || saved.name !== ref.name
    || saved.mediaType !== ref.mediaType || !equalDigest(saved.digest, ref.digest)) conflict();
  return saved;
}

/** Desktop and mobile own their sources and current authorization. The
 * transfer identity and cleanup rules belong to the operation. */
export async function uploadResource(owner: string, request: Upload, port: {
  prepare(request: Upload): Promise<{ ref: ResourceRef }>;
  transfer(ref: ResourceRef): Promise<void>;
  finish(ref: ResourceRef): Promise<ResourceRef>;
  release(ref: ResourceRef): Promise<void>;
}, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { ref } = await port.prepare(request);
  try {
    signal?.throwIfAborted();
    if (ref.owner !== owner || ref.purpose !== request.purpose || ref.name !== request.name
      || ref.mediaType !== request.mediaType || ref.length !== request.length || !equalDigest(ref.digest, request.digest)) conflict();
    await port.transfer(ref);
    signal?.throwIfAborted();
    const saved = await port.finish(ref);
    signal?.throwIfAborted();
    return saved;
  } catch (error) {
    if (ref.owner === owner && request.purpose === ref.purpose) await port.release(ref).catch(() => {});
    throw error;
  }
}
