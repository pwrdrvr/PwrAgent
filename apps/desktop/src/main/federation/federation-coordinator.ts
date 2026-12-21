import type { FederationThreadReadData, FederationThreadReadRequest } from "./federation-thread-read";
import type { DirectoryChange, DirectoryRow, DirectorySink } from "@pwragent/owner-core/owner-directory";
import type { OwnerTranscripts, TranscriptSink } from "@pwragent/owner-core/owner-transcripts";
import { isRemoteFederationTarget, type FederationRemoteTarget, type FederationTarget } from "@pwragent/shared/contracts/federation";
import type { NavigationQueueProjection, NavigationQueueProjectionRequest, FederationNavigationPageRequest, FederationNavigationPageResult, NavigationSelectedDetailRequest, NavigationSelectedDetailResponse } from "@pwragent/shared/contracts/navigation";
import type { FederationRpcRequestOptions } from "./federation-rpc";
import type { RenameThread } from "@pwragent/owner-core/owner-capabilities";
import type { RenameThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";

import type { FederationStartTurnRequest } from "./federation-turn-ingress";
import type { StartTurnResponse } from "@pwragent/shared/contracts/agent";
import type { DurableTurnReceipt, FederationSubmitDurableTurnRequest, FederationGetDurableTurnRequest } from "@pwragent/shared/contracts/durable-turn-requests";

export interface TurnEngine {
  start(request: FederationStartTurnRequest & { mountCreatedThreads?: false }): Promise<StartTurnResponse>;
  submit(request: FederationSubmitDurableTurnRequest): Promise<DurableTurnReceipt>;
  get(request: FederationGetDurableTurnRequest): Promise<DurableTurnReceipt | null>;
}

// Like transcripts, a directory is bound to a transport lifetime rather
// than to each backend RPC facade for that peer.
export interface DirectoryEngine {
  publish(change: DirectoryChange, snapshot: () => IterableIterator<DirectoryRow>): void;
}

export type HistoryEngine = (request: FederationThreadReadRequest) => Promise<FederationThreadReadData>;

export interface FederationProtocolEngine {
  history: HistoryEngine;
  readonly turns: TurnEngine;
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
  // Inbound streams bind once per engine, not once per viewer. Each
  // adapter indexes its authenticated interests and owns wire translation.
  static directory(scope: Omit<DirectorySink, "deliver">, engines: {
    native(): DirectoryEngine | undefined;
    legacy(): DirectoryEngine;
  }): DirectorySink {
    const engine = engines.native() ?? engines.legacy();
    return { ...scope, deliver: (change, snapshot) => engine.publish(change, snapshot) };
  }

  static subscribeTranscript(host: OwnerTranscripts, engine: TranscriptSink) {
    return host.subscribe(engine);
  }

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
