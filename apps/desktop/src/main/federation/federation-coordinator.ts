import { LegacyV2Engine } from "./legacy-thread-engine";
import { Pwf3Engine } from "./pwf3-thread-engine";
import type { FederationThreadReadData, FederationThreadReadRequest } from "./federation-thread-read";
import type { DirectoryChange, DirectoryRow, DirectorySink } from "@pwragent/owner-core/owner-directory";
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

// Supplied only at composition. A resolver returns a live authenticated
// binding or undefined before execution. A thrown error is terminal.
export type EngineResolver = () => FederationProtocolEngine | undefined;
export type OwnerEngineProvider = (target: FederationRemoteTarget) => FederationProtocolEngine | undefined;

interface RemoteEngines {
  available: EngineResolver;
  legacy(): LegacyV2Engine;
}

// Selection ends before execution. A refusal or failure from the selected
// engine cannot trigger another attempt via a different protocol.
export class FederationCoordinator {
  static bind<C extends ConstructorParameters<typeof Pwf3Engine>[0]>(ports: {
    preferred?: EngineResolver;
    client(): C | undefined;
    rpc(): ConstructorParameters<typeof LegacyV2Engine>[0];
    prepare?: ConstructorParameters<typeof LegacyV2Engine>[1];
    turns?(client: C, compatibility: TurnEngine): TurnEngine | undefined;
    history?(client: C): HistoryEngine | undefined;
    pageSize?: number;
  }): RemoteEngines {
    const legacy = () => new LegacyV2Engine(ports.rpc(), ports.prepare);
    return {
      legacy,
      available() {
        const selected = ports.preferred?.();
        if (selected) return selected;
        const client = ports.client();
        return client && new Pwf3Engine(client, ports.pageSize,
          ports.turns?.(client, legacy().turns), ports.history?.(client));
      },
    };
  }

  // Inbound streams bind once per engine, not once per viewer. Each
  // adapter indexes its authenticated interests and owns wire translation.
  static directory(scope: Omit<DirectorySink, "deliver">, engines: {
    native(): DirectoryEngine | undefined;
    legacy(): DirectoryEngine;
  }): DirectorySink {
    const engine = engines.native() ?? engines.legacy();
    return { ...scope, deliver: (change, snapshot) => engine.publish(change, snapshot) };
  }

  static select(target: FederationTarget | undefined, ports: {
    local(): FederationProtocolEngine;
    remote(target: FederationRemoteTarget): { protocolEngine(): FederationProtocolEngine };
  }): FederationProtocolEngine {
    return target && isRemoteFederationTarget(target) ? ports.remote(target).protocolEngine() : ports.local();
  }

  static sidebar(request: FederationNavigationPageRequest, engines: RemoteEngines) {
    return request.consumer === "main-sidebar" && request.query.kind === "lens"
      ? this.remote(engines) : engines.legacy();
  }

  static remote(engines: RemoteEngines): FederationProtocolEngine {
    return engines.available() ?? engines.legacy();
  }
}
