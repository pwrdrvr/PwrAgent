import { expect, it } from "vitest";
import { tuple } from "../../pwf3-navigation/wire";
import { encodeBytes } from "../../pwf3/cbor-values";
import { dashboardPacket, readDashboardPacket, unpackPacket } from "../connect-channel";

const gateway = { owner: "00000000-0000-4000-8000-000000000001", key: "A".repeat(43) };
const target = { owner: "00000000-0000-4000-8000-000000000002", key: "E".repeat(43) };
const device = "c".repeat(43);

it("requires a canonical gateway device key for consent and monitoring", () => {
  const alias = "c".repeat(42) + "d";
  const pin = tuple(gateway.owner, gateway.key);
  expect(() => readDashboardPacket(encodeBytes(tuple(7, pin, alias, true, 3, 7)), 2, "phone")).toThrow();
  expect(() => readDashboardPacket(encodeBytes(tuple(8, 1, pin, alias, tuple(target.owner, target.key), 50)), 2, "peer")).toThrow();
});

it("keeps a request for consent on the authenticated pairing, separate from peer monitoring", () => {
  const request = { kind: 7, gateway, device, enable: true, mask: 3, days: 7 } as const;
  const bytes = dashboardPacket(request);
  expect(readDashboardPacket(bytes, 2, "phone")).toEqual(request);
  expect(() => readDashboardPacket(bytes, 1, "phone")).toThrow();
  expect(() => readDashboardPacket(bytes, 2, "peer")).toThrow();
  expect(() => unpackPacket(bytes)).toThrow();
  // The existing pin comes from the session. There is no field for a claimed local device key.
  const claim = tuple(7, tuple(gateway.owner, gateway.key), device, true, 3, 7, target.key);
  expect(() => readDashboardPacket(encodeBytes(claim), 2, "phone")).toThrow();
});

it("permits only bounded, direction-specific owner messages after v2 negotiation", () => {
  for (const packet of [
    { kind: 8, channel: 1, gateway, device, target, limit: 50 },
    { kind: 9, channel: 1, status: "removed" },
    { kind: 9, channel: 1, status: "included", page: new Uint8Array(60000) },
    { kind: 10, channel: 1 }, { kind: 11, channel: 1 }, { kind: 12, gateway }, { kind: 12 },
  ] as const) {
    const bytes = dashboardPacket(packet);
    expect(readDashboardPacket(bytes, 2, "peer")).toEqual(packet);
    expect(() => readDashboardPacket(bytes, 2, "phone")).toThrow();
    expect(() => readDashboardPacket(bytes, 1, "peer")).toThrow();
    expect(() => unpackPacket(bytes)).toThrow();
  }
  for (const wire of [tuple(9, 1, "removed", new Uint8Array(1)), tuple(9, 1, "included"),
    tuple(9, 1, "included", new Uint8Array(60001)), tuple(10, 0)]) {
    expect(() => readDashboardPacket(encodeBytes(wire), 2, "peer")).toThrow();
  }
});
