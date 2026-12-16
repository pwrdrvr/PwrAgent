import { createRoutes, type GatewayOptions } from "@pwragent/federation/pwf3-transport/gateway";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import type { connectFederationClient, FederationClientWebSocketClient } from "./federation-transport";
import type { Pwf3IdentityKeyStore } from "./pwf3-identity-key-store";

export interface CarrierConfig extends Omit<GatewayOptions, "identity"> {
  // The adapter must queue delivery until the runtime calls startReceiving.
  // A lane delegate alone cannot carry the router's envelope contract.
  adaptClient?(session: Session, callbacks: Pick<Parameters<typeof connectFederationClient>[0],
    "onEnvelope" | "onEnvelopeTransfer">): FederationClientWebSocketClient;
  keys: Pick<Pwf3IdentityKeyStore, "loadOrCreate">;
}

export async function prepareCarrier({ keys, ...options }: CarrierConfig) {
  const identity = await keys.loadOrCreate();
  return () => createRoutes({ ...options, identity });
}
