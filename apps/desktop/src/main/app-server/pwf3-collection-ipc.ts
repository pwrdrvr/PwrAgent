import { admittedDescriptions } from "./detail-admission";
import { describe, detail } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue, SchemaError } from "@pwragent/shared/contracts/pwf3-schema";
import type { DescribeRequest, DescribeResult } from "../../shared/pwf3-navigation";
import { admittedCollectionPage } from "@pwragent/federation/pwf3-navigation/rpc";
import { body, readRequest, responseMap } from "@pwragent/federation/pwf3-navigation/wire";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { Pwf3CollectionId, WireErrorCode, type CollectionRead, type CollectionResponse, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { navigationIpcFailure } from "../../shared/navigation-ipc-result";
import type { LiveCollections } from "./pwf3-live-collections";
import type { NavigationQueryPool } from "./navigation-query-pool";

export async function readCollectionIpc(collections: LiveCollections, pool: Pick<NavigationQueryPool, "readCollection" | "readPwf3">,
  bytes: Uint8Array): Promise<Pwf3IpcResult<Uint8Array>> {
  try {
    const request = readRequest(body(bytes));
    const signal = AbortSignal.timeout(5000);
    const read = async () => {
      if (request.collection_id === Pwf3CollectionId.THREAD_QUEUE) return collections.readQueue(pool, request, signal);
      const sources = await collections.forRead(request, signal);
      let encodedPage: Uint8Array | undefined;
      const result = pool.readCollection(request, sources, undefined, value => { encodedPage = value; });
      return { result, encodedPage };
    };
    const { result, encodedPage: page } = await read();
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
    return result.ok ? { ok: true, value: new Uint8Array(admittedCollectionPage(result.value) ?? encodeCbor(responseMap(result.value))) } : result;
  } catch (error) {
    return navigationIpcFailure(error instanceof RangeError ? { code: WireErrorCode.ERR_INVALID_REQUEST } : error);
  }
}

// Like collection.read, this byte surface is scoped by the sending window.
// Neither caller identity nor a route is accepted from the renderer.
export async function describeThreadIpc(bytes: Uint8Array,
  read: (request: DescribeRequest) => Promise<Pwf3IpcResult<DescribeResult>>): Promise<Pwf3IpcResult<Uint8Array>> {
  try {
    const request = decodeValue(describe, body(bytes));
    const result = await read(request);
    if (!result.ok) return result;
    const { thread } = result.value;
    if (thread.backend !== request.thread.backend || thread.threadId !== request.thread.threadId) {
      return navigationIpcFailure({ code: WireErrorCode.ERR_PROTOCOL_VIOLATION });
    }
    return { ok: true, value: new Uint8Array(admittedDescriptions.get(result.value) ?? encodeCbor(encodeValue(detail, result.value))) };
  } catch (error) {
    return navigationIpcFailure(error instanceof RangeError || error instanceof SchemaError
      ? { code: WireErrorCode.ERR_INVALID_REQUEST } : error);
  }
}
