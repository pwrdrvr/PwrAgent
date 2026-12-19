import { expect, it } from "vitest";
import { tuple } from "../../pwf3-navigation/wire";
import { encodeBytes } from "../../pwf3/cbor-values";
import { unpackPacket } from "../connect-channel";

const gateway = { owner: "00000000-0000-4000-8000-000000000001", key: "A".repeat(43) };
const target = { owner: "00000000-0000-4000-8000-000000000002", key: "E".repeat(43) };
const device = "c".repeat(43);

it("keeps retired approval and monitor packets out of private circuits", () => {
  const pin = tuple(gateway.owner, gateway.key);
  const owner = tuple(target.owner, target.key);
  for (const message of [
    tuple(7, pin, device, true, 3, 7),
    tuple(8, 1, pin, device, owner, 50),
    tuple(9, 1, "included", new Uint8Array(32)),
    tuple(10, 1), tuple(11, 1), tuple(12, pin),
  ]) {
    expect(() => unpackPacket(encodeBytes(message))).toThrow();
  }
});
