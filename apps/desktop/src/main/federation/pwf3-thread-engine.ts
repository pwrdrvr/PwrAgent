import type { TranscriptSink } from "@pwragent/owner-core/owner-transcripts";
import { randomUUID } from "node:crypto";
import type { RenameThread } from "@pwragent/owner-core/owner-capabilities";
import type { Dispatch, Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import type { NavigationQueueProjectionRequest, FederationNavigationPageRequest, FederationNavigationPageResult, NavigationSelectedDetailRequest } from "@pwragent/shared/contracts/navigation";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { Pwf3DesktopNavigation, type Reader } from "./pwf3-desktop-navigation";
import type { FederationRpcRequestOptions } from "./federation-rpc";
import type { DirectoryEngine, FederationProtocolEngine, HistoryEngine, TurnEngine } from "./federation-coordinator";

type RenameCommand = Omit<Extract<Dispatch, { tag: "thread.rename" }>, "owner" | "payloadHash">;

export class Pwf3Engine implements FederationProtocolEngine {
  static directory(port: { publish(change: Parameters<DirectoryEngine["publish"]>[0], encoded: Map<string, Uint8Array>): void },
    encoded: Map<string, Uint8Array>): DirectoryEngine {
    return { publish: change => port.publish(change, encoded) };
  }

  static transcript(watched: (backend: string, threadId: string) => boolean, deliver: TranscriptSink["deliver"]): TranscriptSink {
    return {
      interested(event) {
        const { params } = event.notification;
        return !event.federationLocalOnly && !event.federationTarget && "threadId" in params
          && typeof params.threadId === "string" && watched(event.backend, params.threadId);
      },
      deliver,
    };
  }

  constructor(private readonly client: {
    dispatch?(command: RenameCommand): Promise<Receipt>;
    peer?: string;
    navigation?: Reader;
    workspacePage?(request: FederationNavigationPageRequest, options?: FederationRpcRequestOptions): Promise<FederationNavigationPageResult>;
  },
    private readonly defaultPageSize = 50, private readonly turnPort?: TurnEngine,
    private readonly historyPort?: HistoryEngine) {}

  get history(): HistoryEngine {
    if (!this.historyPort) throw Object.assign(new Error("History unavailable"), { code: WireErrorCode.ERR_UPGRADE_REQUIRED });
    return this.historyPort;
  }

  get turns(): TurnEngine {
    if (!this.turnPort) throw Object.assign(new Error("Turns unavailable"), { code: WireErrorCode.ERR_UPGRADE_REQUIRED });
    return this.turnPort;
  }

  async sidebar(request: FederationNavigationPageRequest, options?: FederationRpcRequestOptions) {
    const { peer, navigation } = this.client;
    if (request.query.kind === "lens") {
      if (!navigation || !peer) throw Object.assign(new Error("Sidebar unavailable"), { code: WireErrorCode.ERR_UPGRADE_REQUIRED });
      return new Pwf3DesktopNavigation(navigation, peer, options).page({ ...request, pageSize: request.pageSize ?? this.defaultPageSize });
    }
    if (!this.client.workspacePage) throw Object.assign(new Error("Sidebar unavailable"), { code: WireErrorCode.ERR_UPGRADE_REQUIRED });
    return this.client.workspacePage(request, options);
  }

  async queue(request: NavigationQueueProjectionRequest, options?: FederationRpcRequestOptions) {
    const { peer, navigation } = this.client;
    if (!navigation || !peer) throw Object.assign(new Error("Queue unavailable"), { code: WireErrorCode.ERR_UPGRADE_REQUIRED });
    const deadlineAt = request.deadlineAt === undefined ? options?.deadlineAt
      : Math.min(request.deadlineAt, options?.deadlineAt ?? Infinity);
    if (deadlineAt !== undefined && (!Number.isFinite(deadlineAt) || deadlineAt <= Date.now())) {
      throw Object.assign(new Error("Queue deadline expired"), { code: WireErrorCode.ERR_DEADLINE_EXCEEDED });
    }
    return new Pwf3DesktopNavigation(navigation, peer, { ...options, deadlineAt }).queue(request);
  }

  async selectedDetail(request: NavigationSelectedDetailRequest, options?: FederationRpcRequestOptions) {
    const { peer, navigation } = this.client;
    if (!navigation || !peer) throw Object.assign(new Error("Detail unavailable"), { code: WireErrorCode.ERR_UPGRADE_REQUIRED });
    return new Pwf3DesktopNavigation(navigation, peer, options).selected(request);
  }

  async renameThread({ backend, threadId, name, expectedName }: RenameThread) {
    if (!this.client.dispatch) throw Object.assign(new Error("Rename unavailable"), { code: WireErrorCode.ERR_UPGRADE_REQUIRED });
    const result = await this.client.dispatch({
      tag: "thread.rename", requestId: randomUUID(), createdAtMs: BigInt(Date.now()),
      target: { backend, threadId }, typedInput: { title: name, ...(expectedName !== undefined && { expectedName }) },
    });
    if (result.outcome !== "completed") throw new Error("Rename was not confirmed.");
    return { backend, threadId, renamedAt: Number(result.updatedAtMs) };
  }
}
