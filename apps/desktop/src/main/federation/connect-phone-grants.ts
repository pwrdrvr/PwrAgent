import { connectDevice } from "@pwragent/federation/pwf3-transport/connect-route";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";

// Each owner explicitly lists the pairing it accepts. There is no default
// principal, label lookup, wildcard, or inheritance from a desktop administrator.
export function phoneRelayGrant(entries: readonly string[] | undefined, gateway: string, device: string) {
  if (!gateway || gateway.includes("/") || !connectDevice.test(device)) return 0;
  const prefix = gateway + "/" + device + "/";
  let matched = false, grant = 0;
  for (const entry of entries ?? []) {
    if (!entry.startsWith(prefix)) continue;
    if (matched) return 0;
    matched = true;
    const mode = entry.slice(prefix.length);
    grant = mode === "read" ? 3 : mode === "send" ? 7 : mode === "manage" ? 15 : 0;
  }
  return grant;
}

export function relayCeiling(capabilities: readonly FederationCapability[] | undefined) {
  if (!capabilities?.includes("gateway_relay") || !capabilities.includes("thread_navigation")
    || !capabilities.includes("thread_detail")) return 0;
  return capabilities.includes("turn_control") ? 15 : 3;
}
