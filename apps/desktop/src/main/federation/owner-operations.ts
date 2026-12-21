import type { FederationThreadReadData, FederationThreadReadRequest } from "./federation-thread-read";
import type { DirectoryChange, DirectoryRow } from "@pwragent/owner-core/owner-directory";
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

/** What a viewer hears when the owning instance cannot reorder its queue. */
export const QUEUED_TURN_REORDER_UNSUPPORTED_MESSAGE =
  "Update PwrAgent on the owning instance to reorder its queued messages.";

/** What a viewer hears when the owning instance has no project Forge Automation. */
export const PROJECT_FORGE_AUTOMATION_UNSUPPORTED_MESSAGE =
  "Update PwrAgent on the owning instance to change its project Forge Automation.";

/** What a viewer hears when the owning instance cannot pause its queue. */
export const QUEUED_TURN_PAUSE_UNSUPPORTED_MESSAGE =
  "Update PwrAgent on the owning instance to pause its queued messages.";
