import { setImmediate } from "node:timers/promises";
import type {
  AppServerApprovalPolicy,
  AppServerBackendKind,
  AppServerListSkillsResponse,
  AppServerNotification,
  AppServerPendingRequestNotification,
  AppServerReviewDelivery,
  AppServerReviewTarget,
  AppServerReadThreadResponse,
  AppServerThreadSummary,
  AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { AppServerCollaborationModeRequest } from "@pwragent/shared/contracts/agent";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import { ReplayController } from "./replay-controller";
import {
  asInitializeResult,
  asSkillList,
  asThreadList,
  asThreadReplay,
  type ReplayFixture,
  type ReplayStepOverride,
} from "../../testing/replay-fixture";

type InitializeResult = {
  serverInfo?: {
    name?: string;
    version?: string;
  };
  methods?: string[];
};

const REPLAY_CODEX_MODELS: BackendModelOption[] = [
  {
    id: "gpt-5.5",
    label: "GPT-5.5",
    current: true,
    supportsReasoning: true,
    supportsFast: true,
    supportsSteering: true,
  },
  {
    id: "gpt-5.4",
    label: "GPT-5.4",
    supportsReasoning: true,
    supportsFast: true,
    supportsSteering: true,
  },
  {
    id: "gpt-5.4-mini",
    label: "GPT-5.4-Mini",
    supportsReasoning: true,
    supportsFast: true,
    supportsSteering: true,
  },
  {
    id: "gpt-5.2",
    label: "GPT-5.2",
    supportsReasoning: true,
    supportsSteering: true,
  },
];

export class ReplayClient {
  private readonly notificationListeners = new Set<
    (notification: AppServerNotification) => void | Promise<void>
  >();
  private readonly requestListeners = new Set<
    (
      request: AppServerPendingRequestNotification
    ) => Promise<unknown> | unknown
  >();
  private initializeResult?: InitializeResult;
  private initializePromise?: Promise<InitializeResult>;
  private lastStartTurnParams?: {
    threadId: string;
    input: AppServerTurnInputItem[];
    cwd?: string;
    model?: string;
    approvalPolicy?: AppServerApprovalPolicy;
    sandbox?: string;
    collaborationMode?: AppServerCollaborationModeRequest;
    serviceTier?: string;
    reasoningEffort?: string;
    fastMode?: boolean;
  };
  private lastStartReviewParams?: {
    threadId: string;
    target: AppServerReviewTarget;
    delivery?: AppServerReviewDelivery;
  };
  private lastRenameThreadParams?: {
    threadId: string;
    name: string;
  };
  private readonly interruptTurnCalls: Array<{
    threadId: string;
    turnId: string;
  }> = [];

  constructor(
    private readonly controller: ReplayController,
    private readonly backend: AppServerBackendKind,
    private readonly models: BackendModelOption[] = REPLAY_CODEX_MODELS,
  ) {}

  static fromFixture(fixture: ReplayFixture): ReplayClient {
    return new ReplayClient(
      new ReplayController(fixture),
      fixture.metadata.backend,
      fixture.metadata.models ?? REPLAY_CODEX_MODELS,
    );
  }

  async close(): Promise<void> {
    return;
  }

  async getInitializeResult(): Promise<InitializeResult> {
    return await this.ensureInitialized();
  }

  async listThreads(_params?: {
    archived?: boolean;
    filter?: string;
  }): Promise<AppServerThreadSummary[]> {
    await this.ensureInitialized();
    if (_params?.archived) {
      const archivedList = this.controller.tryConsumeResponse("thread/list", {
        archived: true,
      });
      return archivedList ? asThreadList(archivedList.result) : [];
    }
    return asThreadList(this.controller.consumeResponse("thread/list").result);
  }

  /** Fixtures record provider metadata in their ordered listing responses.
   * A metadata-only read observes that same state without consuming a transcript. */
  async readThreadSummary(threadId: string): Promise<AppServerThreadSummary> {
    const rows = await this.listThreads();
    const thread = rows.find((row) => row.id === threadId);
    if (!thread) throw new Error(`Replay has no provider summary for thread ${threadId}`);
    return thread;
  }

  async listSkills(_params?: {
    cwd?: string;
    cwds?: string[];
  }): Promise<AppServerListSkillsResponse["data"]> {
    await this.ensureInitialized();
    return asSkillList(this.controller.consumeResponse("skills/list").result);
  }

  async listModels(): Promise<BackendModelOption[]> {
    await this.ensureInitialized();
    return this.models;
  }

  onNotification(
    listener: (notification: AppServerNotification) => void | Promise<void>
  ): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  onRequest(
    listener: (
      request: AppServerPendingRequestNotification
    ) => Promise<unknown> | unknown
  ): () => void {
    this.requestListeners.add(listener);
    return () => {
      this.requestListeners.delete(listener);
    };
  }

  async readThread(params?: {
    threadId: string;
    before?: string;
    limit?: number;
  }): Promise<AppServerReadThreadResponse["replay"]> {
    await this.ensureInitialized();
    return asThreadReplay(this.controller.consumeResponse("thread/read", {
      threadId: params?.threadId,
      before: params?.before,
    }).result);
  }

  async archiveThread(_params: {
    threadId: string;
  }): Promise<{ threadId: string }> {
    await this.ensureInitialized();
    return this.controller.consumeResponse("thread/archive").result as {
      threadId: string;
    };
  }

  async startThread(_params?: {
    cwd?: string;
    model?: string;
    approvalPolicy?: AppServerApprovalPolicy;
    sandbox?: string;
    serviceTier?: string;
    reasoningEffort?: string;
    fastMode?: boolean;
  }): Promise<{ threadId: string }> {
    await this.ensureInitialized();
    return this.controller.consumeResponse("thread/start").result as {
      threadId: string;
    };
  }

  async startTurn(params: {
    threadId: string;
    input: AppServerTurnInputItem[];
    cwd?: string;
    model?: string;
    approvalPolicy?: AppServerApprovalPolicy;
    sandbox?: string;
    collaborationMode?: AppServerCollaborationModeRequest;
    serviceTier?: string;
    reasoningEffort?: string;
    fastMode?: boolean;
  }): Promise<{ threadId: string; turnId: string }> {
    await this.ensureInitialized();
    this.lastStartTurnParams = params;
    return this.controller.consumeResponse("turn/start").result as {
      threadId: string;
      turnId: string;
    };
  }

  async steerTurn(_params: {
    threadId: string;
    expectedTurnId: string;
    input: AppServerTurnInputItem[];
  }): Promise<{ threadId: string; turnId: string }> {
    await this.ensureInitialized();
    return this.controller.consumeResponse("turn/steer").result as { threadId: string; turnId: string };
  }

  async startReview(params: {
    threadId: string;
    target: AppServerReviewTarget;
    delivery?: AppServerReviewDelivery;
  }): Promise<{ threadId: string; reviewThreadId: string; turnId: string }> {
    await this.ensureInitialized();
    this.lastStartReviewParams = params;
    return this.controller.consumeResponse("review/start").result as {
      threadId: string;
      reviewThreadId: string;
      turnId: string;
    };
  }

  async interruptTurn(params: {
    threadId: string;
    turnId: string;
  }): Promise<{ threadId: string; turnId: string }> {
    await this.ensureInitialized();
    this.interruptTurnCalls.push({
      threadId: params.threadId,
      turnId: params.turnId,
    });
    return this.controller.consumeResponse("turn/interrupt").result as {
      threadId: string;
      turnId: string;
    };
  }

  async setThreadPermissions(params: {
    threadId: string;
  }): Promise<{ threadId: string }> {
    await this.ensureInitialized();
    return { threadId: params.threadId };
  }

  async renameThread(params: {
    threadId: string;
    name: string;
  }): Promise<{ threadId: string }> {
    await this.ensureInitialized();
    this.lastRenameThreadParams = params;
    // Optional for older fixtures; a scripted response admits post-rename
    // listings only after the provider has accepted the rename.
    this.controller.tryConsumeResponse("thread/name/set");
    return { threadId: params.threadId };
  }

  async updateThreadWorkspace(params: {
    threadId: string;
    cwd: string;
  }): Promise<{ threadId: string }> {
    await this.ensureInitialized();
    return { threadId: params.threadId };
  }

  async advance(params: {
    stepId?: string;
    override?: ReplayStepOverride;
  } = {}): Promise<void> {
    const step = this.controller.advance(params);
    if (step.kind === "notification") {
      for (const listener of this.notificationListeners) {
        await listener(step.notification);
      }
      return;
    }

    // Interactive listeners can wait for an operator response after advance returns.
    const { method, params: { requestId } } = step.request;
    const pendingListeners = [...this.requestListeners];
    for (const listener of pendingListeners) {
      void Promise.resolve(listener(step.request))
        .then(() => {
          this.controller.completeRequestStep(step);
        })
        .catch((error: unknown) => {
          console.error(
            `Replay request ${requestId} (${method}) failed`,
            error instanceof Error ? error.stack ?? error.message : error,
          );
        });
    }
  }

  getPendingRequest(): AppServerPendingRequestNotification | undefined {
    return this.controller.getPendingRequest()?.request;
  }

  getLastStartTurnParams():
    | {
        threadId: string;
        input: AppServerTurnInputItem[];
        cwd?: string;
        model?: string;
        approvalPolicy?: AppServerApprovalPolicy;
        sandbox?: string;
        collaborationMode?: AppServerCollaborationModeRequest;
        serviceTier?: string;
        reasoningEffort?: string;
        fastMode?: boolean;
      }
    | undefined {
    return this.lastStartTurnParams;
  }

  getLastStartReviewParams():
    | {
        threadId: string;
        target: AppServerReviewTarget;
        delivery?: AppServerReviewDelivery;
      }
    | undefined {
    return this.lastStartReviewParams;
  }

  getLastRenameThreadParams():
    | {
        threadId: string;
        name: string;
      }
    | undefined {
    return this.lastRenameThreadParams;
  }

  getInterruptTurnCalls(): Array<{
    threadId: string;
    turnId: string;
  }> {
    return [...this.interruptTurnCalls];
  }

  async respondToPendingRequest(requestId: string): Promise<void> {
    const step = this.controller.requirePendingRequest(requestId);
    await setImmediate();
    this.controller.completeRequestStep(step);
  }

  private async ensureInitialized(): Promise<InitializeResult> {
    if (this.initializeResult) {
      return this.initializeResult;
    }

    if (!this.initializePromise) {
      this.initializePromise = Promise.resolve(
        asInitializeResult(this.controller.consumeResponse("initialize").result)
      ).then((result) => {
        this.initializeResult = result;
        return result;
      });
    }

    return await this.initializePromise;
  }
}
