import { decideThreadAuthority } from "@pwragent/owner-core/thread-origin";
import type { FederationProtocolEngine } from "../federation/federation-coordinator";
import { createOwnerCapabilitiesHost, type OwnerCapabilitiesHost } from "@pwragent/owner-core/owner-capabilities";
import type { DesktopBackendRegistry } from "./backend-registry";

type Registry = Pick<DesktopBackendRegistry, "renameThread">;
const hosts = new WeakMap<Registry, OwnerCapabilitiesHost>();

// Desktop and headless share a registry lifetime. Do not start federation or
// open the registry eagerly to install a listener.
export function ownerCapabilities(registry: Registry): OwnerCapabilitiesHost {
  let host = hosts.get(registry);
  if (!host) {
    host = createOwnerCapabilitiesHost(registry);
    hosts.set(registry, host);
  }
  return host;
}

export function localEngine(owner: string, host: OwnerCapabilitiesHost): FederationProtocolEngine {
  return {
    renameThread: request => host.threads.rename({
      owner, principal: owner, route: [owner], grants: { renameThread: true },
      threads: decideThreadAuthority({ actor: owner, directAdmin: true, canOperate: true, fullThreadAccess: true }),
      origin: () => undefined,
    }, request),
  };
}
