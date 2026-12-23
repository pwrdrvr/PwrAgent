import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import type { FactoryHostConditions } from "@pwragent/shared/factory-availability";

type Interfaces = Record<string, NetworkInterfaceInfo[] | undefined>;

// Tunnels, bridges and peer-to-peer links ride on another interface.
const VIRTUAL_INTERFACE = /^(?:utun|tun|tap|tailscale|wg|bridge|br-|vmnet|vnic|veth|docker|awdl|llw|anpi|lo)/i;

/**
 * True when an iPhone hotspot is the only network: iOS always assigns
 * 172.20.10.0/28. Nothing else is portable, so any other network is unknown
 * rather than unmetered, and the owner can set it by hand.
 */
export function detectMeteredHotspot(interfaces: Interfaces): true | undefined {
  const addresses = Object.entries(interfaces)
    .filter(([name]) => !VIRTUAL_INTERFACE.test(name))
    .flatMap(([, entries]) => entries ?? [])
    .filter((entry) => !entry.internal && entry.family === "IPv4" && !entry.address.startsWith("169.254."))
    .map((entry) => entry.address.split(".").map(Number));
  return addresses.length > 0
    && addresses.every(([a, b, c, d]) => a === 172 && b === 20 && c === 10 && d! < 16)
    ? true
    : undefined;
}

export function readFactoryHostConditions(
  now: number, isOnBattery?: () => boolean, interfaces: () => Interfaces = networkInterfaces,
): FactoryHostConditions {
  let onBattery: boolean | undefined;
  let onMetered: boolean | undefined;
  try {
    onBattery = isOnBattery?.();
  } catch { /* Unknown stays unknown. */ }
  try {
    onMetered = detectMeteredHotspot(interfaces());
  } catch { /* Unknown stays unknown. */ }
  return {
    sampledAt: now,
    ...(onBattery === undefined ? {} : { onBattery }),
    ...(onMetered === undefined ? {} : { onMetered }),
  };
}
