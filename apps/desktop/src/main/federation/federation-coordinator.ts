import { isRemoteFederationTarget, type FederationRemoteTarget, type FederationTarget } from "@pwragent/shared/contracts/federation";
import type { NavigationQueueProjection, NavigationQueueProjectionRequest, FederationNavigationPageRequest, FederationNavigationPageResult, NavigationSelectedDetailRequest, NavigationSelectedDetailResponse } from "@pwragent/shared/contracts/navigation";
import type { FederationRpcRequestOptions } from "./federation-rpc";
import type { RenameThread } from "@pwragent/owner-core/owner-capabilities";
import type { RenameThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";

export interface FederationProtocolEngine {
  sidebar(request: FederationNavigationPageRequest,
    options?: FederationRpcRequestOptions): Promise<FederationNavigationPageResult>;
  queue(request: NavigationQueueProjectionRequest,
    options?: FederationRpcRequestOptions): Promise<NavigationQueueProjection>;
  selectedDetail(request: NavigationSelectedDetailRequest,
    options?: FederationRpcRequestOptions): Promise<NavigationSelectedDetailResponse>;
  renameThread(request: RenameThread): Promise<RenameThreadResponse>;
}

// Selection ends before execution. A refusal or failure from the selected
// engine cannot trigger another attempt via a different protocol.
export class FederationCoordinator {
  static select(target: FederationTarget | undefined, ports: {
    local(): FederationProtocolEngine;
    remote(target: FederationRemoteTarget): { protocolEngine(): FederationProtocolEngine };
  }): FederationProtocolEngine {
    return target && isRemoteFederationTarget(target) ? ports.remote(target).protocolEngine() : ports.local();
  }

  static sidebar(request: FederationNavigationPageRequest, engines: {
    native(): FederationProtocolEngine | undefined;
    legacy(): FederationProtocolEngine;
  }) {
    return request.consumer === "main-sidebar" && request.query.kind === "lens"
      ? this.remote(engines) : engines.legacy();
  }

  static remote(engines: {
    native(): FederationProtocolEngine | undefined;
    legacy(): FederationProtocolEngine;
  }): FederationProtocolEngine {
    return engines.native() ?? engines.legacy();
  }
}
