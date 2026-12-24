import type { NetworkInterfaceInfo } from "node:os";
import { describe, expect, it } from "vitest";
import { detectMeteredHotspot, readFactoryHostConditions } from "../factory/factory-host-conditions";

function ipv4(address: string, internal = false): NetworkInterfaceInfo {
  return { address, internal, family: "IPv4", netmask: "255.255.255.240", mac: "00:00:00:00:00:00", cidr: null };
}

describe("Factory host conditions", () => {
  it.each([
    ["an iPhone hotspot alone", { en0: [ipv4("172.20.10.3")] }, true],
    ["a hotspot with a tailnet over it", { en0: [ipv4("172.20.10.3")], utun4: [ipv4("100.64.0.2")], lo0: [ipv4("127.0.0.1", true)] }, true],
    ["a hotspot beside a wired network", { en0: [ipv4("172.20.10.3")], en7: [ipv4("10.0.0.4")] }, undefined],
    ["a private network near the hotspot range", { en0: [ipv4("172.20.10.40")] }, undefined],
    ["home Wi-Fi", { en0: [ipv4("192.168.1.4")] }, undefined],
    ["no network", {}, undefined],
  ])("reads %s", (_name, interfaces, expected) => {
    expect(detectMeteredHotspot(interfaces)).toBe(expected);
  });

  it("reports only what the host can tell", () => {
    const failing = () => { throw new Error("not available"); };
    expect(readFactoryHostConditions(7, undefined, () => ({}))).toEqual({ sampledAt: 7 });
    expect(readFactoryHostConditions(7, () => false, () => ({}))).toEqual({ sampledAt: 7, onBattery: false });
    expect(readFactoryHostConditions(7, failing, failing)).toEqual({ sampledAt: 7 });
  });
});
