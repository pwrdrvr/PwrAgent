import { createRoutes, type GatewayOptions } from "@pwragent/federation/pwf3-transport/gateway";
import type { Pwf3IdentityKeyStore } from "./pwf3-identity-key-store";

export interface CarrierConfig extends Omit<GatewayOptions, "identity"> {
  keys: Pick<Pwf3IdentityKeyStore, "loadOrCreate">;
}

export async function prepareCarrier({ keys, ...options }: CarrierConfig) {
  const identity = await keys.loadOrCreate();
  return () => createRoutes({ ...options, identity });
}
