import { body, readRequest, responseMap } from "@pwragent/federation/pwf3-navigation/wire";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { WireErrorCode, type CollectionRead, type CollectionResponse, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { navigationIpcFailure } from "../../shared/navigation-ipc-result";
import type { LiveCollections } from "./pwf3-live-collections";
import type { NavigationQueryPool } from "./navigation-query-pool";

export async function readCollectionIpc(collections: LiveCollections, pool: Pick<NavigationQueryPool, "readCollection">,
  bytes: Uint8Array) {
  try {
    const request = readRequest(body(bytes));
    const sources = await collections.forRead(request, AbortSignal.timeout(5000));
    let page: Uint8Array | undefined;
    const result = pool.readCollection(request, sources, undefined, value => { page = value; });
    if (!result.ok) return result;
    return { ok: true, value: new Uint8Array(page ?? encodeCbor(responseMap(result.value))) };
  } catch (error) {
    return navigationIpcFailure(error instanceof RangeError ? { code: WireErrorCode.ERR_INVALID_REQUEST } : error);
  }
}

export async function readRemoteCollectionIpc(bytes: Uint8Array,
  read: (request: CollectionRead) => Promise<Pwf3IpcResult<CollectionResponse>>): Promise<Pwf3IpcResult<Uint8Array>> {
  try {
    const result = await read(readRequest(body(bytes)));
    return result.ok ? { ok: true, value: new Uint8Array(encodeCbor(responseMap(result.value))) } : result;
  } catch (error) {
    return navigationIpcFailure(error instanceof RangeError ? { code: WireErrorCode.ERR_INVALID_REQUEST } : error);
  }
}
