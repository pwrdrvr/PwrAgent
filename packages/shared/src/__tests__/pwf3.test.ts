import { CORE_NATIVE, PeerRole, ProfileId } from "../contracts/pwf3-registry";
import { expect, it } from "vitest";
import {
  PWF3_CORE_FEATURE_MASK, Pwf3CollectionId, Pwf3CoreFeature, Pwf3PeerRole, Pwf3ProfileId, Pwf3GrantScope, WireErrorCode, wireRetryable,
  type Pwf3IpcResult,
} from "../contracts/pwf3";

it("keeps assigned bits, collection ids and error codes closed and unique", () => {
  expect(Pwf3PeerRole).toEqual(PeerRole);
  expect(Pwf3ProfileId).toEqual(ProfileId);
  expect(Pwf3CoreFeature.CORE_NATIVE).toBe(CORE_NATIVE);
  expect(Pwf3CoreFeature).toEqual({
    CORE_ZSTD: 1n, CORE_ID_TABLE: 2n, CORE_COLLECTION_DELTA: 4n, CORE_PEER_DIR_DELTA: 8n,
    CORE_PQ_MLKEM768: 16n, CORE_RPC_CANCEL: 32n, CORE_BULK_RESUME: 64n, CORE_STREAM_RELAY: 128n,
    CORE_NATIVE: 256n, CORE_CARRIER_UPGRADE: 512n, CORE_BULK_WINDOW: 1024n, CORE_THREAD_INSPECTION: 2048n,
    CORE_HISTORY_WINDOW: 4096n, CORE_JOIN_RUNNING: 8192n, CORE_PHONE_OPERATIONS: 16384n,
  });
  expect(Pwf3CoreFeature.CORE_THREAD_INSPECTION).toBe(1n << 11n);
  expect(Pwf3CoreFeature.CORE_HISTORY_WINDOW).toBe(1n << 12n);
  expect(Pwf3CoreFeature.CORE_JOIN_RUNNING).toBe(1n << 13n);
  expect(Pwf3CoreFeature.CORE_PHONE_OPERATIONS).toBe(1n << 14n);
  expect(PWF3_CORE_FEATURE_MASK).toBe(32767n);
  expect(Pwf3CoreFeature.CORE_STREAM_RELAY).toBe(1n << 7n);
  expect(Pwf3CoreFeature.CORE_CARRIER_UPGRADE).toBe(1n << 9n);
  expect(Object.values(Pwf3GrantScope)).toEqual(Array.from({ length: 13 }, (_, i) => 1n << BigInt(i)));
  expect(Object.values(Pwf3CollectionId)).toEqual(Array.from({ length: 13 }, (_, i) => i + 1));
  expect(Object.values(WireErrorCode)).toEqual([6, 5, 4, 6, 4].flatMap((count, i) =>
    Array.from({ length: count }, (_, j) => (i + 1) * 256 + j + 1)));
  for (const code of Object.values(WireErrorCode)) {
    const result = { ok: false, error: { code, retryable: wireRetryable[code] } } satisfies Pwf3IpcResult<void>;
    expect(typeof result.error.retryable).toBe("boolean");
  }
});
