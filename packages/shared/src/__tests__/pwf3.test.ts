import { CORE_NATIVE, PeerRole, ProfileId } from "../contracts/pwf3-registry";
import { expect, it } from "vitest";
import {
  Pwf3CollectionId, Pwf3CoreFeature, Pwf3PeerRole, Pwf3ProfileId, Pwf3GrantScope, WireErrorCode, wireRetryable,
  type Pwf3IpcResult,
} from "../contracts/pwf3";

it("keeps assigned bits, collection ids and error codes closed and unique", () => {
  expect(Pwf3PeerRole).toEqual(PeerRole);
  expect(Pwf3ProfileId).toEqual(ProfileId);
  expect(Pwf3CoreFeature.CORE_NATIVE).toBe(CORE_NATIVE);
  expect(Object.values(Pwf3CoreFeature)).toEqual(Array.from({ length: 10 }, (_, i) => 1n << BigInt(i)));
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
