import { FEDERATION_BACKEND_METHODS } from "@pwragent/federation/federation-backend-methods";
import type { FederationRouter } from "@pwragent/federation/federation-router";
import type { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import type { OwnerCapabilitiesHost, OwnerOperationContext, RenameThread } from "@pwragent/owner-core/owner-capabilities";
import { decideThreadAuthority } from "@pwragent/owner-core/thread-origin";
import type { FederationRequestEnvelope } from "@pwragent/shared/contracts/federation";
import type { RenameThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import type { FederationNavigationPageRequest, FederationNavigationPageResult } from "@pwragent/shared/contracts/navigation";
import type { FederationRpcRequestOptions } from "./federation-rpc";
import type { FederationProtocolEngine } from "./federation-coordinator";

export function singleFlightRpcKey(method: string, params: unknown): string {
  return JSON.stringify([method, params], (key, value: unknown) => {
    if (key === "deadlineAt" || key === "diagnostic") return undefined;
    return value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : value;
  });
}

export class LegacyV2Engine implements FederationProtocolEngine {
  constructor(private readonly rpc: FederationRpcEndpoint) {}

  sidebar(request: FederationNavigationPageRequest, options?: FederationRpcRequestOptions) {
    const method = FEDERATION_BACKEND_METHODS.getNavigationQueryPage;
    return this.rpc.request<FederationNavigationPageResult>({
      method, params: request, singleFlightKey: singleFlightRpcKey(method, request), ...options,
    });
  }

  renameThread(request: RenameThread) {
    return this.rpc.request<RenameThreadResponse>({ method: FEDERATION_BACKEND_METHODS.renameThread, params: request });
  }
}

export type EnvelopeAuthority = (request: FederationRequestEnvelope, peer: string) =>
  Pick<OwnerOperationContext, "threads" | "origin" | "signal" | "grants"> | undefined;

export function registerLegacyThreads(router: FederationRouter, host: () => OwnerCapabilitiesHost, authority?: EnvelopeAuthority) {
  router.registerHandler(FEDERATION_BACKEND_METHODS.renameThread, async (request, peer) => {
    const connection = peer && router.getConnection(peer);
    if (!peer || !connection) throw new Error("Missing rename connection");
    const principal = request.sourceInstanceId;
    const access = authority?.(request, peer);
    if (connection.wireVersion === 3 && !access) throw new Error("Missing request session");
    // Router has verified the source against this hop. Standalone / has
    // capability-based access and does not participate in origin stamping.
    return host().threads.rename({
      owner: router.localInstanceId, principal, route: principal === peer ? [principal] : [principal, peer],
      deadlineAt: request.deadlineAt,
      ...(access ?? {
        grants: { renameThread: connection.capabilities.includes("turn_control") },
        threads: decideThreadAuthority({ actor: principal, directAdmin: false, canOperate: true, fullThreadAccess: true }),
        origin: () => undefined,
      }),
    }, request.params as RenameThread);
  });
}
