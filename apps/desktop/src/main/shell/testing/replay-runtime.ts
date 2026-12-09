import fs from "node:fs";
import { setImmediate } from "node:timers/promises";
import { app } from "electron";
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
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  mainBoundaryTripwire,
  type BoundaryTripwireSnapshot,
} from "@pwragent/shared/boundary-tripwire";
import type { AppServerCollaborationModeRequest } from "@pwragent/shared/contracts/agent";
import type { BackendModelOption } from "@pwragent/shared/contracts/backend";
import { ReplayClient } from "./replay-client";
import type { ReplayFixture, ReplayStepOverride } from "../../testing/replay-fixture";
import { validateReplayFixture } from "../../testing/replay-fixture";
import { gitSubprocessDiagnostics } from "../../diagnostics/git-subprocess-diagnostics";
import { listingDiagnostics } from "../../diagnostics/listing-diagnostics";

const REPLAY_FIXTURE_PATH_ENV = "PWRAGENT_REPLAY_FIXTURE_PATH";

type ReplayDriver = {
  advance(params?: {
    backend?: AppServerBackendKind;
    executionMode?: ThreadExecutionMode;
    stepId?: string;
    override?: ReplayStepOverride;
  }): Promise<void>;
  getLastStartTurn(params?: {
    backend?: AppServerBackendKind;
    executionMode?: ThreadExecutionMode;
  }):
    | {
        threadId: string;
        input: AppServerTurnInputItem[];
        model?: string;
        collaborationMode?: AppServerCollaborationModeRequest;
        serviceTier?: string;
        reasoningEffort?: string;
        fastMode?: boolean;
      }
    | undefined;
  getLastStartReview(params?: {
    backend?: AppServerBackendKind;
    executionMode?: ThreadExecutionMode;
  }):
    | {
        threadId: string;
        target: AppServerReviewTarget;
        delivery?: AppServerReviewDelivery;
      }
    | undefined;
  getLastRenameThread(params?: {
    backend?: AppServerBackendKind;
    executionMode?: ThreadExecutionMode;
  }):
    | {
        threadId: string;
        name: string;
      }
    | undefined;
  getInterruptTurnCalls(params?: {
    backend?: AppServerBackendKind;
    executionMode?: ThreadExecutionMode;
  }): Array<{
    threadId: string;
    turnId: string;
  }>;
  getPendingRequest(params?: {
    backend?: AppServerBackendKind;
    executionMode?: ThreadExecutionMode;
  }): AppServerPendingRequestNotification | undefined;
  respondToPendingRequest(params: {
    backend?: AppServerBackendKind;
    executionMode?: ThreadExecutionMode;
    requestId: string;
  }): Promise<void>;
};

type ReplayRuntimeClient = {
  advance?(params?: {
    stepId?: string;
    override?: ReplayStepOverride;
  }): Promise<void>;
  close(): Promise<void>;
  getPendingRequest?(): AppServerPendingRequestNotification | undefined;
  getLastStartTurnParams?():
    | {
        threadId: string;
        input: AppServerTurnInputItem[];
        model?: string;
        collaborationMode?: AppServerCollaborationModeRequest;
        serviceTier?: string;
        reasoningEffort?: string;
        fastMode?: boolean;
      }
    | undefined;
  getLastStartReviewParams?():
    | {
        threadId: string;
        target: AppServerReviewTarget;
        delivery?: AppServerReviewDelivery;
      }
    | undefined;
  getLastRenameThreadParams?():
    | {
        threadId: string;
        name: string;
      }
    | undefined;
  getInterruptTurnCalls?(): Array<{
    threadId: string;
    turnId: string;
  }>;
  getInitializeResult(): Promise<{
    serverInfo?: {
      name?: string;
      version?: string;
    };
    methods?: string[];
  }>;
  listThreads(params?: {
    archived?: boolean;
    filter?: string;
  }): Promise<AppServerThreadSummary[]>;
  listSkills(params?: {
    cwd?: string;
    cwds?: string[];
  }): Promise<AppServerListSkillsResponse["data"]>;
  listModels?(): Promise<BackendModelOption[]>;
  onNotification(
    listener: (notification: AppServerNotification) => void | Promise<void>
  ): () => void;
  onRequest(
    listener: (
      request: AppServerPendingRequestNotification
    ) => Promise<unknown> | unknown
  ): () => void;
  readThread(params: {
    threadId: string;
    before?: string;
    limit?: number;
  }): Promise<AppServerReadThreadResponse["replay"]>;
  archiveThread?(params: {
    threadId: string;
  }): Promise<{ threadId: string }>;
  startThread(params: {
    cwd?: string;
    model?: string;
    approvalPolicy?: AppServerApprovalPolicy;
    sandbox?: string;
    serviceTier?: string;
    reasoningEffort?: string;
    fastMode?: boolean;
  }): Promise<{ threadId: string }>;
  startTurn(params: {
    threadId: string;
    input: AppServerTurnInputItem[];
    model?: string;
    collaborationMode?: AppServerCollaborationModeRequest;
    serviceTier?: string;
    reasoningEffort?: string;
    fastMode?: boolean;
  }): Promise<{ threadId: string; turnId: string }>;
  startReview(params: {
    threadId: string;
    target: AppServerReviewTarget;
    delivery?: AppServerReviewDelivery;
  }): Promise<{ threadId: string; reviewThreadId: string; turnId: string }>;
  interruptTurn(params: {
    threadId: string;
    turnId: string;
  }): Promise<{ threadId: string; turnId: string }>;
  renameThread?(params: {
    threadId: string;
    name: string;
  }): Promise<{ threadId: string }>;
  updateThreadWorkspace?(params: {
    threadId: string;
    cwd: string;
  }): Promise<{ threadId: string }>;
  respondToPendingRequest?(requestId: string): Promise<void>;
};

declare global {
   
  var __PWRAGENT_REPLAY_DRIVER__: ReplayDriver | undefined;
  var __PWRAGENT_E2E_MAIN_PROCESS_TIMING__: (() => {
    listings: ReturnType<typeof listingDiagnostics.snapshot>;
    git: ReturnType<typeof gitSubprocessDiagnostics.snapshot>;
  }) | undefined;
  var __PWRAGENT_E2E_MAIN_BOUNDARY_TRIPWIRES__: (() => BoundaryTripwireSnapshot) | undefined;
}

export function createReplayClientsFromEnv():
  | {
      codexClient: ReplayRuntimeClient;
      defaultBackend: AppServerBackendKind;
    }
  | undefined {
  const fixturePath = process.env[REPLAY_FIXTURE_PATH_ENV]?.trim();
  // The activation benchmark uses a live provider with the same content-free
  // diagnostics as a replay. Both are read only through Electron's test driver.
  const recordTimings = process.env.PWRAGENT_E2E_MAIN_PROCESS_TIMING === "1"
    || (fixturePath && process.env.PWRAGENT_E2E === "1");
  if (recordTimings && app?.isPackaged === false) {
    listingDiagnostics.setEnabled(true, "replay");
    globalThis.__PWRAGENT_E2E_MAIN_PROCESS_TIMING__ = () => ({
      listings: listingDiagnostics.snapshot(),
      git: gitSubprocessDiagnostics.snapshot(),
    });
  }
  if (process.env.PWRAGENT_E2E === "1" && app?.isPackaged === false) {
    globalThis.__PWRAGENT_E2E_MAIN_BOUNDARY_TRIPWIRES__ = () => mainBoundaryTripwire.snapshot();
  }
  if (!fixturePath) return undefined;

  const fixture = loadReplayFixture(fixturePath);
  const clients = createReplayClients(fixture);

  // Note: the driver API still accepts `executionMode` on every method
  // for E2E backward-compat with existing replay specs. After the
  // single-instance collapse the param is ignored — there is only one
  // codex replay client serving both modes.
  // Playwright can enter the driver through the Node inspector during a
  // synchronous SQLite callback. Dispatch mutations on a fresh event-loop task.
  globalThis.__PWRAGENT_REPLAY_DRIVER__ = {
    advance: async (params) => {
      await setImmediate();
      const client = getReplayClient(clients, {
        backend: params?.backend,
      });
      await client.advance?.({
        stepId: params?.stepId,
        override: params?.override,
      });
    },
    getPendingRequest: (params) => {
      const client = getReplayClient(clients, {
        backend: params?.backend,
      });
      return client.getPendingRequest?.();
    },
    getLastStartTurn: (params) => {
      const client = getReplayClient(clients, {
        backend: params?.backend,
      });
      return client.getLastStartTurnParams?.();
    },
    getLastStartReview: (params) => {
      const client = getReplayClient(clients, {
        backend: params?.backend,
      });
      return client.getLastStartReviewParams?.();
    },
    getLastRenameThread: (params) => {
      const client = getReplayClient(clients, {
        backend: params?.backend,
      });
      return client.getLastRenameThreadParams?.();
    },
    getInterruptTurnCalls: (params) => {
      const client = getReplayClient(clients, {
        backend: params?.backend,
      });
      return client.getInterruptTurnCalls?.() ?? [];
    },
    respondToPendingRequest: async (params) => {
      const client = getReplayClient(clients, {
        backend: params.backend,
      });
      await client.respondToPendingRequest?.(params.requestId);
    }
  };

  return clients;
}

function createReplayClients(fixture: ReplayFixture): {
  codexClient: ReplayRuntimeClient;
  defaultBackend: AppServerBackendKind;
} {
  return {
    codexClient: ReplayClient.fromFixture(fixture),
    defaultBackend: "codex",
  };
}

function getReplayClient(
  clients: {
    codexClient: ReplayRuntimeClient;
    defaultBackend: AppServerBackendKind;
  },
  params: {
    backend?: AppServerBackendKind;
  }
): ReplayRuntimeClient {
  const backend = params.backend ?? clients.defaultBackend;
  if (backend !== "codex") {
    throw new Error(`ACP backend ${backend} is not available through app-server replay fixtures`);
  }

  return clients.codexClient;
}

function loadReplayFixture(filePath: string): ReplayFixture {
  const contents = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(contents) as ReplayFixture;
  validateReplayFixture(parsed);
  return parsed;
}
