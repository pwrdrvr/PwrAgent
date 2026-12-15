import { EventEmitter } from "node:events";
import type { BrowserWindow, WebContents } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodexEnvironmentSetupProgressEvent } from "@pwragent/shared/contracts/agent";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type { ThreadEvacuationSnapshot } from "@pwragent/shared/contracts/thread-instance-handoff";
import type { AntigravitySetupRequest, AntigravitySetupResult } from "../../shared/antigravity-setup";
import type { CodexUserUpdateState } from "../../shared/codex-user-update";
import type { GrokSetupRequest, GrokSetupResult } from "../../shared/grok-setup";
import type { OpenCodeSetupRequest, OpenCodeSetupResult } from "../../shared/opencode-setup";
import {
  ANTIGRAVITY_SETUP_CHANNEL,
  CODEX_ENVIRONMENT_SETUP_PROGRESS_CHANNEL,
  CODEX_USER_UPDATE_EVENT_CHANNEL,
  CODEX_USER_UPDATE_READ_CHANNEL,
  CODEX_USER_UPDATE_START_CHANNEL,
  FEDERATION_EVACUATION_CANCEL_CHANNEL,
  FEDERATION_EVACUATION_RETRY_FAILED_CHANNEL,
  FEDERATION_EVACUATION_SNAPSHOT_CHANNEL,
  FEDERATION_EVACUATION_START_CHANNEL,
  FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL,
  GROK_SETUP_CHANNEL,
  MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL,
  OPENCODE_SETUP_CHANNEL,
} from "../../shared/ipc";
import type {
  ManagedRuntimeId,
  ManagedRuntimePhase,
  ManagedRuntimeProgress,
} from "../../shared/managed-runtime-progress";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";

type MockSender = {
  sender: EventEmitter & { id: number };
  senderFrame: { parent: null | object } | null;
};
type AnyHandler = (event: MockSender | undefined, ...args: unknown[]) => unknown;

const mock = vi.hoisted(() => ({
  handlers: new Map<string, AnyHandler>(),
  openExternal: vi.fn(async () => undefined),
  grokRead: vi.fn(),
  grokCheck: vi.fn(),
  grokInstall: vi.fn(),
  antigravityRead: vi.fn(),
  antigravityCheck: vi.fn(),
  antigravityInstall: vi.fn(),
  antigravitySignInStart: vi.fn(),
  opencodeRead: vi.fn(),
  opencodeCheck: vi.fn(),
  opencodeInstall: vi.fn(),
  fromWebContents: vi.fn(),
  codexListener: undefined as ((state: CodexUserUpdateState) => void) | undefined,
  codexReadState: vi.fn<() => Promise<CodexUserUpdateState>>(),
  codexStartUpdate: vi.fn<(offerId: string) => Promise<CodexUserUpdateState>>(),
  codexDispose: vi.fn(),
  evacuationOnUpdate: undefined as ((snapshot: ThreadEvacuationSnapshot) => void) | undefined,
  evacuationStart: vi.fn(),
  evacuationCancel: vi.fn(),
  evacuationRetryFailed: vi.fn(),
  evacuationSnapshot: vi.fn(),
  evacuationDispose: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { isPackaged: true },
  BrowserWindow: { fromWebContents: mock.fromWebContents },
  clipboard: { writeText: vi.fn() },
  ipcMain: {
    handle: (channel: string, handler: AnyHandler) => {
      mock.handlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      mock.handlers.delete(channel);
    },
  },
  shell: { openExternal: mock.openExternal },
}));

vi.mock("../acp/grok-managed-runtime", () => ({
  checkLatestGrokRelease: mock.grokCheck,
  installManagedGrokRuntime: mock.grokInstall,
  readManagedGrokStatus: mock.grokRead,
}));

vi.mock("../acp/antigravity-managed-runtime", () => ({
  checkLatestAntigravityRelease: mock.antigravityCheck,
  installManagedAntigravityRuntime: mock.antigravityInstall,
  readManagedAntigravityStatus: mock.antigravityRead,
}));

vi.mock("../acp/opencode-managed-runtime", () => ({
  checkLatestOpenCodeRelease: mock.opencodeCheck,
  installManagedOpenCodeRuntime: mock.opencodeInstall,
  readManagedOpenCodeStatus: mock.opencodeRead,
}));

vi.mock("../acp/antigravity-sign-in", () => ({
  AntigravitySignIn: class {
    start = mock.antigravitySignInStart;
  },
  ANTIGRAVITY_SIGN_IN_TIMEOUT_MS: 300_000,
}));

vi.mock("../codex-user-update", () => ({
  CodexUserUpdateService: class {
    subscribe(listener: (state: CodexUserUpdateState) => void) {
      mock.codexListener = listener;
      return () => {
        if (mock.codexListener === listener) mock.codexListener = undefined;
      };
    }

    readState = mock.codexReadState;
    startUpdate = mock.codexStartUpdate;
    dispose = mock.codexDispose;
  },
  fetchLatestCodexVersion: vi.fn(),
}));

vi.mock("../federation/thread-evacuation-service", () => ({
  ThreadEvacuationService: class {
    constructor(options: { onUpdate: (snapshot: ThreadEvacuationSnapshot) => void }) {
      mock.evacuationOnUpdate = options.onUpdate;
    }

    start = mock.evacuationStart;
    cancel = mock.evacuationCancel;
    retryFailed = mock.evacuationRetryFailed;
    snapshot = mock.evacuationSnapshot;
    isRunning = () => false;
    dispose = mock.evacuationDispose;
  },
}));

vi.mock("../app-server/backend-registry", () => ({
  getDesktopBackendRegistry: () => ({
    invalidateProviderRuntimeSelections: vi.fn(async () => undefined),
    holdThreadForMove: vi.fn(),
  }),
}));

vi.mock("../federation/federation-runtime", () => ({
  getDesktopFederationRuntime: () => ({
    summarizeForHandoff: vi.fn(),
    handoffInstanceThread: vi.fn(),
  }),
}));

vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({
    readCodexUpdateTarget: vi.fn(async () => undefined),
    resolveCodexSpawnEnvAsync: vi.fn(async () => ({})),
  }),
}));

vi.mock("../shell/window", async () => await vi.importActual("../shell/federation-window-registry"));

import { registerFederationWindowWebContents } from "../shell/federation-window-registry";
import { broadcastCodexEnvironmentSetupProgress } from "../shell/ipc/agent-ipc";
import { registerAntigravitySetupIpc } from "../shell/ipc/antigravity-setup";
import {
  disposeCodexUserUpdateIpc,
  registerCodexUserUpdateIpc,
} from "../shell/ipc/codex-user-update";
import {
  disposeThreadEvacuationIpc,
  registerThreadEvacuationIpc,
} from "../shell/ipc/federation-thread-evacuation";
import { registerGrokSetupIpc } from "../shell/ipc/grok-setup";
import { registerOpenCodeSetupIpc } from "../shell/ipc/opencode-setup";
import { broadcastManagedRuntimeProgress } from "../shell/managed-runtime-progress-broadcast";
import {
  WINDOW_KIND_MAIN,
  _resetWindowChannelsForTests,
  registerWindowChannels,
} from "../shell/window-channels";

const ATTEMPT_ID = "99999999-9999-4999-9999-999999999999";
const PEER_A: FederationRemoteTarget = { scope: "remote", instanceId: "pwr_peer_a" };
const PEER_B: FederationRemoteTarget = { scope: "remote", instanceId: "pwr_peer_b" };

/** Compile-time exhaustive request matrix over all AntigravitySetupRequest actions. */
const ALL_ANTIGRAVITY_REQUESTS_MAP = {
  read: { action: "read" },
  install: { action: "install" },
  "install-guide": { action: "install-guide" },
  "refresh-billing-mode": { action: "refresh-billing-mode" },
  "check-update": { action: "check-update", force: true },
  "check-plan": { action: "check-plan", force: true },
  start: { action: "start", attemptId: ATTEMPT_ID },
  wait: { action: "wait", attemptId: ATTEMPT_ID },
  cancel: { action: "cancel", attemptId: ATTEMPT_ID },
  reopen: { action: "reopen", attemptId: ATTEMPT_ID },
  "copy-link": { action: "copy-link", attemptId: ATTEMPT_ID },
  submit: { action: "submit", attemptId: ATTEMPT_ID, code: "oauth-code-123" },
} as const satisfies Record<AntigravitySetupRequest["action"], AntigravitySetupRequest>;

/** Compile-time exhaustive request matrix over all GrokSetupRequest actions. */
const ALL_GROK_REQUESTS_MAP = {
  read: { action: "read" },
  install: { action: "install" },
  "install-guide": { action: "install-guide" },
  "check-update": { action: "check-update", force: true },
  "read-external-update": { action: "read-external-update" },
  "update-external": { action: "update-external" },
} as const satisfies Record<GrokSetupRequest["action"], GrokSetupRequest>;

/** Compile-time exhaustive request matrix over all OpenCodeSetupRequest actions. */
const ALL_OPENCODE_REQUESTS_MAP = {
  read: { action: "read" },
  install: { action: "install" },
  "install-guide": { action: "install-guide" },
  "check-update": { action: "check-update", force: true },
} as const satisfies Record<OpenCodeSetupRequest["action"], OpenCodeSetupRequest>;

/** Compile-time exhaustive runtime & phase matrices for managed runtime broadcasts. */
const ALL_MANAGED_RUNTIME_IDS_MAP = {
  codex: true,
  "openai-codex": true,
  grok: true,
  git: true,
  antigravity: true,
  opencode: true,
} as const satisfies Record<ManagedRuntimeId, true>;

const ALL_MANAGED_RUNTIME_PHASES_MAP = {
  idle: true,
  checking: true,
  downloading: true,
  verifying: true,
  unpacking: true,
  activating: true,
  ready: true,
  failed: true,
} as const satisfies Record<ManagedRuntimePhase, true>;

const cleanupRegistry: Array<() => void> = [];
let nextWindowId = 90_000;

function registerTestWindow(options: {
  channels: readonly string[];
  federationTarget?: FederationRemoteTarget;
  registerInFederationRegistry?: FederationRemoteTarget;
  destroyed?: boolean;
}) {
  const id = nextWindowId++;
  const send = vi.fn();
  const webContents = Object.assign(new EventEmitter(), {
    id,
    isDestroyed: () => options.destroyed === true,
    send,
  }) as unknown as WebContents;
  const win = Object.assign(new EventEmitter(), {
    webContents,
    isDestroyed: () => options.destroyed === true,
    isFocused: () => false,
  }) as unknown as BrowserWindow;
  if (options.registerInFederationRegistry) {
    cleanupRegistry.push(
      registerFederationWindowWebContents(id, options.registerInFederationRegistry),
    );
  }
  registerWindowChannels(win, WINDOW_KIND_MAIN, options.channels, options.federationTarget);
  return { id, win, webContents, send };
}

function makeSenderEvent(
  id: number,
  frameMode: "main" | "subframe" | "missing",
): MockSender {
  return {
    sender: Object.assign(new EventEmitter(), { id }),
    senderFrame:
      frameMode === "missing"
        ? null
        : frameMode === "subframe"
          ? { parent: { id: 1 } }
          : { parent: null },
  };
}

afterEach(() => {
  disposeCodexUserUpdateIpc();
  disposeThreadEvacuationIpc();
  while (cleanupRegistry.length > 0) {
    cleanupRegistry.pop()?.();
  }
  _resetWindowChannelsForTests();
  mock.handlers.clear();
  mock.codexListener = undefined;
  mock.evacuationOnUpdate = undefined;
  vi.clearAllMocks();
});

describe("exhaustive remote-viewer IPC & broadcast isolation matrix", () => {
  it("exhaustively verifies broadcastManagedRuntimeProgress across all 6 runtimes × 8 phases × 4 window states", () => {
    const localWin = registerTestWindow({
      channels: [MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL],
    });
    const destroyedLocalWin = registerTestWindow({
      channels: [MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL],
      destroyed: true,
    });
    const viewerByTarget = registerTestWindow({
      channels: [MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL],
      federationTarget: PEER_A,
    });
    const viewerByRegistry = registerTestWindow({
      channels: [MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL],
      registerInFederationRegistry: PEER_A,
    });

    const runtimes = Object.keys(ALL_MANAGED_RUNTIME_IDS_MAP) as ManagedRuntimeId[];
    const phases = Object.keys(ALL_MANAGED_RUNTIME_PHASES_MAP) as ManagedRuntimePhase[];
    let checked = 0;

    for (const runtime of runtimes) {
      for (const phase of phases) {
        const event: ManagedRuntimeProgress = {
          runtime,
          phase,
          tag: "1.2.3",
          updatedAt: 100 + checked,
        };
        localWin.send.mockClear();
        destroyedLocalWin.send.mockClear();
        viewerByTarget.send.mockClear();
        viewerByRegistry.send.mockClear();

        broadcastManagedRuntimeProgress(event);

        expect(localWin.send).toHaveBeenCalledExactlyOnceWith(
          MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL,
          event,
        );
        expect(destroyedLocalWin.send).not.toHaveBeenCalled();
        expect(viewerByTarget.send).not.toHaveBeenCalled();
        expect(viewerByRegistry.send).not.toHaveBeenCalled();
        checked += 1;
      }
    }
    expect(checked).toBe(48);
  });

  it("exhaustively verifies all 11 AntigravitySetupRequest actions across remote viewer, subframe, and missing-frame senders", async () => {
    mock.antigravityRead.mockResolvedValue({
      status: "installed",
      runtime: { command: "/local/agy", version: "1.5.15" },
    });
    mock.antigravityCheck.mockResolvedValue({ latestVersion: "1.5.16", checkedAt: 100 });
    mock.antigravityInstall.mockResolvedValue({ command: "/local/agy-new", version: "1.5.16" });
    mock.fromWebContents.mockReturnValue({ isFocused: () => true, isVisible: () => true });
    const refresh = vi.fn(async () => undefined);
    const readBillingStatus = vi.fn(() => ({
      billingMode: "consumer_oauth" as const,
      source: "sign_in" as const,
      detectedAt: 100,
      canRefresh: true,
    }));
    const refreshBillingStatus = vi.fn(async () => ({
      billingMode: "api_billing" as const,
      source: "cli_probe" as const,
      detectedAt: 200,
      canRefresh: true,
    }));

    const dispose = registerAntigravitySetupIpc({
      refresh,
      readBillingStatus,
      refreshBillingStatus,
    });
    try {
      const handler = mock.handlers.get(ANTIGRAVITY_SETUP_CHANNEL)!;
      const viewerId = nextWindowId++;
      cleanupRegistry.push(registerFederationWindowWebContents(viewerId, PEER_A));

      const blockedSenders = [
        { label: "remote-viewer", event: makeSenderEvent(viewerId, "main"), expectedMessage: "A remote window cannot update this machine's Antigravity." },
        { label: "subframe", event: makeSenderEvent(nextWindowId++, "subframe"), expectedMessage: "Antigravity setup requires the main window." },
        { label: "missing-frame", event: makeSenderEvent(nextWindowId++, "missing"), expectedMessage: "Antigravity setup requires the main window." },
      ] as const;

      const allRequests = Object.values(ALL_ANTIGRAVITY_REQUESTS_MAP);
      for (const request of allRequests) {
        for (const { label, event, expectedMessage } of blockedSenders) {
          const result = (await handler(event, request)) as AntigravitySetupResult;
          expect(result, `${request.action} from ${label}`).toEqual({
            ok: false,
            message: expectedMessage,
          });
        }
      }
      expect(mock.antigravityRead).not.toHaveBeenCalled();
      expect(mock.antigravityCheck).not.toHaveBeenCalled();
      expect(mock.antigravityInstall).not.toHaveBeenCalled();
      expect(mock.antigravitySignInStart).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
      expect(readBillingStatus).not.toHaveBeenCalled();
      expect(refreshBillingStatus).not.toHaveBeenCalled();
      expect(mock.openExternal).not.toHaveBeenCalled();

      // Positive control: local main frame succeeds on read.
      const localResult = (await handler(
        makeSenderEvent(nextWindowId++, "main"),
        ALL_ANTIGRAVITY_REQUESTS_MAP.read,
      )) as AntigravitySetupResult;
      expect(localResult.ok).toBe(true);
      expect(mock.antigravityRead).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
    expect(mock.handlers.has(ANTIGRAVITY_SETUP_CHANNEL)).toBe(false);
  });

  it("exhaustively verifies all 6 GrokSetupRequest actions across remote viewer, subframe, and missing-frame senders", async () => {
    mock.grokRead.mockResolvedValue({
      status: "installed",
      runtime: { command: "/local/grok", version: "1.0.103" },
    });
    mock.grokCheck.mockResolvedValue({ latestVersion: "1.0.104", checkedAt: 100 });
    mock.grokInstall.mockResolvedValue({ command: "/local/grok-new", version: "1.0.104" });
    const refresh = vi.fn(async () => undefined);
    const readTarget = vi.fn(() => ({
      command: "/local/xai/grok",
      record: { backendId: "acp:grok", registryId: "grok", version: "1.0.103" } as Partial<AcpInstalledAgentRecord> as AcpInstalledAgentRecord,
    }));
    const plan = vi.fn(async () => ({
      canRunUpdate: true,
      upgradeCommand: "grok update",
      invocation: { file: "/local/xai/grok", args: ["update"], env: {} },
    }));
    const run = vi.fn(async () => ({
      ok: true as const,
      version: "1.0.104",
      update: { status: "up-to-date" as const, checkedAt: 200, currentVersion: "1.0.104", latestVersion: "1.0.104" },
    }));
    const record = vi.fn();

    const dispose = registerGrokSetupIpc({
      refresh,
      externalUpdate: {
        readTarget,
        resolveEnv: async () => ({}),
        record,
        plan,
        run,
      },
    });
    try {
      const handler = mock.handlers.get(GROK_SETUP_CHANNEL)!;
      const viewerId = nextWindowId++;
      cleanupRegistry.push(registerFederationWindowWebContents(viewerId, PEER_A));

      const blockedSenders = [
        { label: "remote-viewer", event: makeSenderEvent(viewerId, "main"), expectedMessage: "A remote window cannot update this machine's Grok." },
        { label: "subframe", event: makeSenderEvent(nextWindowId++, "subframe"), expectedMessage: "Grok Build setup requires the main window." },
        { label: "missing-frame", event: makeSenderEvent(nextWindowId++, "missing"), expectedMessage: "Grok Build setup requires the main window." },
      ] as const;

      for (const request of Object.values(ALL_GROK_REQUESTS_MAP)) {
        for (const { label, event, expectedMessage } of blockedSenders) {
          const result = (await handler(event, request)) as GrokSetupResult;
          expect(result, `${request.action} from ${label}`).toEqual({
            ok: false,
            message: expectedMessage,
          });
        }
      }
      expect(mock.grokRead).not.toHaveBeenCalled();
      expect(mock.grokCheck).not.toHaveBeenCalled();
      expect(mock.grokInstall).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
      expect(readTarget).not.toHaveBeenCalled();
      expect(plan).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
      expect(mock.openExternal).not.toHaveBeenCalled();

      // Positive control: local main frame succeeds on read.
      const localResult = (await handler(
        makeSenderEvent(nextWindowId++, "main"),
        ALL_GROK_REQUESTS_MAP.read,
      )) as GrokSetupResult;
      expect(localResult.ok).toBe(true);
      expect(mock.grokRead).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
    expect(mock.handlers.has(GROK_SETUP_CHANNEL)).toBe(false);
  });

  it("exhaustively verifies all 4 OpenCodeSetupRequest actions across remote viewer, subframe, and missing-frame senders", async () => {
    mock.opencodeRead.mockResolvedValue({
      status: "installed",
      runtime: { command: "/local/opencode", version: "1.4.2" },
    });
    mock.opencodeCheck.mockResolvedValue({ latestVersion: "1.4.3", checkedAt: 100 });
    mock.opencodeInstall.mockResolvedValue({ command: "/local/opencode-new", version: "1.4.3" });
    const refresh = vi.fn(async () => undefined);

    const dispose = registerOpenCodeSetupIpc({ refresh });
    try {
      const handler = mock.handlers.get(OPENCODE_SETUP_CHANNEL)!;
      const viewerId = nextWindowId++;
      cleanupRegistry.push(registerFederationWindowWebContents(viewerId, PEER_A));

      const blockedSenders = [
        { label: "remote-viewer", event: makeSenderEvent(viewerId, "main"), expectedMessage: "A remote window cannot update this machine's OpenCode." },
        { label: "subframe", event: makeSenderEvent(nextWindowId++, "subframe"), expectedMessage: "OpenCode setup requires the main window." },
        { label: "missing-frame", event: makeSenderEvent(nextWindowId++, "missing"), expectedMessage: "OpenCode setup requires the main window." },
      ] as const;

      for (const request of Object.values(ALL_OPENCODE_REQUESTS_MAP)) {
        for (const { label, event, expectedMessage } of blockedSenders) {
          const result = (await handler(event, request)) as OpenCodeSetupResult;
          expect(result, `${request.action} from ${label}`).toEqual({
            ok: false,
            message: expectedMessage,
          });
        }
      }
      expect(mock.opencodeRead).not.toHaveBeenCalled();
      expect(mock.opencodeCheck).not.toHaveBeenCalled();
      expect(mock.opencodeInstall).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
      expect(mock.openExternal).not.toHaveBeenCalled();

      // Positive control: local main frame succeeds on read.
      const localResult = (await handler(
        makeSenderEvent(nextWindowId++, "main"),
        ALL_OPENCODE_REQUESTS_MAP.read,
      )) as OpenCodeSetupResult;
      expect(localResult.ok).toBe(true);
      expect(mock.opencodeRead).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
    expect(mock.handlers.has(OPENCODE_SETUP_CHANNEL)).toBe(false);
  });

  it("exhaustively verifies Codex user-update IPC invoke and broadcast isolation", async () => {
    const offerState: CodexUserUpdateState = {
      offerId: "offer-1",
      offer: {
        installedVersion: "0.172.0",
        latestVersion: "0.173.0",
        installer: "homebrew",
        upgradeCommand: "brew upgrade --cask codex",
        canRunUpdate: true,
      },
    };
    mock.codexReadState.mockResolvedValue(offerState);
    mock.codexStartUpdate.mockResolvedValue({
      ...offerState,
      run: {
        id: 1,
        phase: "updating",
        installer: "homebrew",
        fromVersion: "0.172.0",
        targetVersion: "0.173.0",
        startedAt: 1,
        updatedAt: 2,
      },
    });

    registerCodexUserUpdateIpc({ refreshTargetVersion: vi.fn(async () => undefined) });

    const localWin = registerTestWindow({ channels: [CODEX_USER_UPDATE_EVENT_CHANNEL] });
    const destroyedWin = registerTestWindow({ channels: [CODEX_USER_UPDATE_EVENT_CHANNEL], destroyed: true });
    const viewerByTarget = registerTestWindow({ channels: [CODEX_USER_UPDATE_EVENT_CHANNEL], federationTarget: PEER_A });
    const viewerByRegistry = registerTestWindow({
      channels: [CODEX_USER_UPDATE_EVENT_CHANNEL],
      registerInFederationRegistry: PEER_A,
    });

    // Broadcast isolation
    mock.codexListener?.(offerState);
    expect(localWin.send).toHaveBeenCalledExactlyOnceWith(CODEX_USER_UPDATE_EVENT_CHANNEL, offerState);
    expect(destroyedWin.send).not.toHaveBeenCalled();
    expect(viewerByTarget.send).not.toHaveBeenCalled();
    expect(viewerByRegistry.send).not.toHaveBeenCalled();

    // Invoke isolation: remote viewer gets empty read & throws on start
    const readHandler = mock.handlers.get(CODEX_USER_UPDATE_READ_CHANNEL)!;
    const startHandler = mock.handlers.get(CODEX_USER_UPDATE_START_CHANNEL)!;
    const viewerEvent = makeSenderEvent(viewerByRegistry.id, "main");
    const localEvent = makeSenderEvent(localWin.id, "main");

    await expect(readHandler(viewerEvent)).resolves.toEqual({});
    expect(mock.codexReadState).not.toHaveBeenCalled();
    await expect(startHandler(viewerEvent, "offer-1")).rejects.toThrow(
      "A remote window cannot update this machine's Codex.",
    );
    expect(mock.codexStartUpdate).not.toHaveBeenCalled();

    // Local sender validates offerId type and succeeds when valid
    await expect(startHandler(localEvent, 123)).rejects.toThrow(
      "Check for a Codex update before starting it.",
    );
    expect(mock.codexStartUpdate).not.toHaveBeenCalled();
    await expect(readHandler(localEvent)).resolves.toEqual(offerState);
    await expect(startHandler(localEvent, "offer-1")).resolves.toMatchObject({ offerId: "offer-1" });
    expect(mock.codexStartUpdate).toHaveBeenCalledExactlyOnceWith("offer-1");
  });

  it("exhaustively verifies thread evacuation IPC invoke and broadcast isolation", () => {
    const snapshot: ThreadEvacuationSnapshot = {
      evacuationId: "evac-1",
      targetInstanceId: "pwr_peer_a",
      targetLabel: "Peer A",
      phase: "done",
      quitWhenDone: false,
      startedAt: 1,
      threads: [],
    };
    mock.evacuationSnapshot.mockReturnValue(snapshot);
    mock.evacuationStart.mockReturnValue(snapshot);
    mock.evacuationRetryFailed.mockReturnValue(snapshot);

    registerThreadEvacuationIpc();

    const localWin = registerTestWindow({ channels: [FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL] });
    const viewerByTarget = registerTestWindow({
      channels: [FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL],
      federationTarget: PEER_A,
    });
    const viewerByRegistry = registerTestWindow({
      channels: [FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL],
      registerInFederationRegistry: PEER_A,
    });

    // Broadcast isolation
    mock.evacuationOnUpdate?.(snapshot);
    expect(localWin.send).toHaveBeenCalledExactlyOnceWith(
      FEDERATION_EVACUATION_UPDATED_EVENT_CHANNEL,
      snapshot,
    );
    expect(viewerByTarget.send).not.toHaveBeenCalled();
    expect(viewerByRegistry.send).not.toHaveBeenCalled();

    // Invoke isolation across all 4 evacuation channels
    const viewerEvent = makeSenderEvent(viewerByRegistry.id, "main");
    const localEvent = makeSenderEvent(localWin.id, "main");

    expect(mock.handlers.get(FEDERATION_EVACUATION_SNAPSHOT_CHANNEL)?.(viewerEvent)).toBeNull();
    expect(mock.evacuationSnapshot).not.toHaveBeenCalled();
    expect(() => mock.handlers.get(FEDERATION_EVACUATION_START_CHANNEL)?.(viewerEvent, { targetInstanceId: "pwr_peer_a", threads: [] })).toThrow(
      "A remote window cannot evacuate this machine's threads.",
    );
    expect(() => mock.handlers.get(FEDERATION_EVACUATION_CANCEL_CHANNEL)?.(viewerEvent, { evacuationId: "evac-1" })).toThrow(
      "A remote window cannot cancel this machine's thread evacuation.",
    );
    expect(() => mock.handlers.get(FEDERATION_EVACUATION_RETRY_FAILED_CHANNEL)?.(viewerEvent, { evacuationId: "evac-1" })).toThrow(
      "A remote window cannot retry this machine's thread evacuation.",
    );
    expect(mock.evacuationStart).not.toHaveBeenCalled();
    expect(mock.evacuationCancel).not.toHaveBeenCalled();
    expect(mock.evacuationRetryFailed).not.toHaveBeenCalled();

    // Positive controls for local window
    expect(mock.handlers.get(FEDERATION_EVACUATION_SNAPSHOT_CHANNEL)?.(localEvent)).toEqual(snapshot);
    expect(mock.handlers.get(FEDERATION_EVACUATION_START_CHANNEL)?.(localEvent, { targetInstanceId: "pwr_peer_a", threads: [] })).toEqual(snapshot);
    mock.handlers.get(FEDERATION_EVACUATION_CANCEL_CHANNEL)?.(localEvent, { evacuationId: "evac-1" });
    expect(mock.handlers.get(FEDERATION_EVACUATION_RETRY_FAILED_CHANNEL)?.(localEvent, { evacuationId: "evac-1" })).toEqual(snapshot);
    expect(mock.evacuationStart).toHaveBeenCalledTimes(1);
    expect(mock.evacuationCancel).toHaveBeenCalledExactlyOnceWith("evac-1");
    expect(mock.evacuationRetryFailed).toHaveBeenCalledExactlyOnceWith("evac-1");
  });

  it("exhaustively scopes broadcastCodexEnvironmentSetupProgress across local and multi-peer remote viewer windows", () => {
    const localWin = registerTestWindow({ channels: [CODEX_ENVIRONMENT_SETUP_PROGRESS_CHANNEL] });
    const destroyedWin = registerTestWindow({
      channels: [CODEX_ENVIRONMENT_SETUP_PROGRESS_CHANNEL],
      destroyed: true,
    });
    const viewerPeerA = registerTestWindow({
      channels: [CODEX_ENVIRONMENT_SETUP_PROGRESS_CHANNEL],
      federationTarget: PEER_A,
    });
    const viewerPeerB = registerTestWindow({
      channels: [CODEX_ENVIRONMENT_SETUP_PROGRESS_CHANNEL],
      federationTarget: PEER_B,
    });

    const baseEvent: Omit<CodexEnvironmentSetupProgressEvent, "federationTarget"> = {
      directoryKey: "directory:/repo",
      environmentId: "env-1",
      environmentName: "Setup",
      command: "pnpm install",
      phase: "started",
      at: 1000,
    };

    const cases: Array<{
      label: string;
      event: CodexEnvironmentSetupProgressEvent;
      expectedRecipients: Array<ReturnType<typeof registerTestWindow>>;
    }> = [
      {
        label: "local event (undefined target)",
        event: { ...baseEvent },
        expectedRecipients: [localWin],
      },
      {
        label: "local event (explicit local target)",
        event: { ...baseEvent, federationTarget: { scope: "local" } },
        expectedRecipients: [localWin],
      },
      {
        label: "remote event for Peer A",
        event: { ...baseEvent, federationTarget: PEER_A },
        expectedRecipients: [localWin, viewerPeerA],
      },
      {
        label: "remote event for Peer B",
        event: { ...baseEvent, federationTarget: PEER_B },
        expectedRecipients: [localWin, viewerPeerB],
      },
    ];

    const allWindows = [localWin, destroyedWin, viewerPeerA, viewerPeerB];
    for (const testCase of cases) {
      for (const win of allWindows) win.send.mockClear();
      broadcastCodexEnvironmentSetupProgress(testCase.event);
      for (const win of allWindows) {
        if (testCase.expectedRecipients.includes(win)) {
          expect(win.send, testCase.label).toHaveBeenCalledExactlyOnceWith(
            CODEX_ENVIRONMENT_SETUP_PROGRESS_CHANNEL,
            testCase.event,
          );
        } else {
          expect(win.send, testCase.label).not.toHaveBeenCalled();
        }
      }
    }
  });
});
