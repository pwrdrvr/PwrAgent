import { EventEmitter } from "node:events";
import fc from "fast-check";
import type { BrowserWindow, WebContents } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AntigravitySetupRequest, AntigravitySetupResult } from "../../shared/antigravity-setup";
import type { GrokSetupRequest, GrokSetupResult } from "../../shared/grok-setup";
import type { OpenCodeSetupRequest, OpenCodeSetupResult } from "../../shared/opencode-setup";
import {
  ANTIGRAVITY_SETUP_CHANNEL,
  CODEX_USER_UPDATE_EVENT_CHANNEL,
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
  senderFrame: { parent: null };
};
type AnyHandler = (event: MockSender, request: unknown) => Promise<unknown>;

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
}));

vi.mock("electron", () => ({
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

vi.mock("../shell/window", async () => await vi.importActual("../shell/federation-window-registry"));

import { registerFederationWindowWebContents } from "../shell/federation-window-registry";
import { registerAntigravitySetupIpc } from "../shell/ipc/antigravity-setup";
import { registerGrokSetupIpc } from "../shell/ipc/grok-setup";
import { registerOpenCodeSetupIpc } from "../shell/ipc/opencode-setup";
import { mainWindowEventChannels } from "../shell/main-window-channels";
import { broadcastManagedRuntimeProgress } from "../shell/managed-runtime-progress-broadcast";
import {
  WINDOW_KIND_MAIN,
  _resetWindowChannelsForTests,
  registerWindowChannels,
} from "../shell/window-channels";

const ATTEMPT_ID = "99999999-9999-4999-9999-999999999999";

const grokRequestArb: fc.Arbitrary<GrokSetupRequest> = fc.oneof(
  fc.constant({ action: "read" as const }),
  fc.record({ action: fc.constant("check-update" as const), force: fc.boolean() }),
  fc.constant({ action: "install" as const }),
  fc.constant({ action: "read-external-update" as const }),
  fc.constant({ action: "update-external" as const }),
  fc.constant({ action: "install-guide" as const }),
);

const antigravityRequestArb: fc.Arbitrary<AntigravitySetupRequest> = fc.oneof(
  fc.constant({ action: "read" as const }),
  fc.record({ action: fc.constant("check-update" as const), force: fc.boolean() }),
  fc.constant({ action: "install" as const }),
  fc.constant({ action: "refresh-billing-mode" as const }),
  fc.constant({ action: "install-guide" as const }),
  fc.constant({ action: "start" as const, attemptId: ATTEMPT_ID }),
  fc.constant({ action: "cancel" as const, attemptId: ATTEMPT_ID }),
  fc.constant({ action: "submit" as const, attemptId: ATTEMPT_ID, code: "code-123" }),
  fc.constant({ action: "reopen" as const, attemptId: ATTEMPT_ID }),
  fc.constant({ action: "copy-link" as const, attemptId: ATTEMPT_ID }),
  fc.constant({ action: "wait" as const, attemptId: ATTEMPT_ID }),
);

const opencodeRequestArb: fc.Arbitrary<OpenCodeSetupRequest> = fc.oneof(
  fc.constant({ action: "read" as const }),
  fc.record({ action: fc.constant("check-update" as const), force: fc.boolean() }),
  fc.constant({ action: "install" as const }),
  fc.constant({ action: "install-guide" as const }),
);

const runtimeIdArb = fc.constantFrom<ManagedRuntimeId>(
  "codex",
  "openai-codex",
  "grok",
  "git",
  "antigravity",
  "opencode",
);

const progressPhaseArb = fc.constantFrom<ManagedRuntimePhase>(
  "idle",
  "checking",
  "downloading",
  "verifying",
  "unpacking",
  "activating",
  "ready",
  "failed",
);

const progressEventArb: fc.Arbitrary<ManagedRuntimeProgress> = fc.record({
  runtime: runtimeIdArb,
  phase: progressPhaseArb,
  tag: fc.constantFrom("1.0.104", "1.5.16", "0.160.0"),
  updatedAt: fc.integer({ min: 1, max: 1_000_000 }),
});

const cleanupRegistry: Array<() => void> = [];

function createSender(id: number): MockSender {
  return {
    sender: Object.assign(new EventEmitter(), { id }),
    senderFrame: { parent: null },
  };
}

function registerViewer(id: number, instanceId: string): MockSender {
  const sender = createSender(id);
  cleanupRegistry.push(
    registerFederationWindowWebContents(id, { scope: "remote", instanceId }),
  );
  return sender;
}

afterEach(() => {
  while (cleanupRegistry.length > 0) {
    cleanupRegistry.pop()?.();
  }
  _resetWindowChannelsForTests();
  mock.handlers.clear();
  vi.clearAllMocks();
});

describe("remote federation viewer harness-update isolation", () => {
  it("property: every Grok setup action from a remote viewer is refused without touching local Grok", async () => {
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
      let nextId = 100;
      await fc.assert(
        fc.asyncProperty(
          fc.array(grokRequestArb, { minLength: 1, maxLength: 8 }),
          async (requests) => {
            const viewer = registerViewer(nextId++, "pwr_m4_mini");
            for (const request of requests) {
              const result = (await handler(viewer, request)) as GrokSetupResult;
              expect(result.ok).toBe(false);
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
          },
        ),
        { numRuns: 30 },
      );
    } finally {
      dispose();
    }
  });

  it("property: every Antigravity setup action from a remote viewer is refused without touching local Antigravity", async () => {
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
      let nextId = 2000;
      await fc.assert(
        fc.asyncProperty(
          fc.array(antigravityRequestArb, { minLength: 1, maxLength: 8 }),
          async (requests) => {
            const viewer = registerViewer(nextId++, "pwr_m4_mini");
            for (const request of requests) {
              const result = (await handler(viewer, request)) as AntigravitySetupResult;
              expect(result.ok).toBe(false);
            }
            expect(mock.antigravityRead).not.toHaveBeenCalled();
            expect(mock.antigravityCheck).not.toHaveBeenCalled();
            expect(mock.antigravityInstall).not.toHaveBeenCalled();
            expect(mock.antigravitySignInStart).not.toHaveBeenCalled();
            expect(refresh).not.toHaveBeenCalled();
            expect(readBillingStatus).not.toHaveBeenCalled();
            expect(refreshBillingStatus).not.toHaveBeenCalled();
            expect(mock.openExternal).not.toHaveBeenCalled();
          },
        ),
        { numRuns: 30 },
      );
    } finally {
      dispose();
    }
  });

  it("property: every OpenCode setup action from a remote viewer is refused without touching local OpenCode", async () => {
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
      let nextId = 3000;
      await fc.assert(
        fc.asyncProperty(
          fc.array(opencodeRequestArb, { minLength: 1, maxLength: 8 }),
          async (requests) => {
            const viewer = registerViewer(nextId++, "pwr_m4_mini");
            for (const request of requests) {
              const result = (await handler(viewer, request)) as OpenCodeSetupResult;
              expect(result.ok).toBe(false);
            }
            expect(mock.opencodeRead).not.toHaveBeenCalled();
            expect(mock.opencodeCheck).not.toHaveBeenCalled();
            expect(mock.opencodeInstall).not.toHaveBeenCalled();
            expect(refresh).not.toHaveBeenCalled();
            expect(mock.openExternal).not.toHaveBeenCalled();
          },
        ),
        { numRuns: 30 },
      );
    } finally {
      dispose();
    }
  });

  it("property: managed runtime progress broadcasts never reach federation viewers and viewers do not subscribe", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 16 }),
        fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }),
        progressEventArb,
        (instanceId, windowIsViewer, event) => {
          _resetWindowChannelsForTests();
          while (cleanupRegistry.length > 0) {
            cleanupRegistry.pop()?.();
          }
          const viewerChannels = mainWindowEventChannels({ scope: "remote", instanceId });
          expect(viewerChannels).not.toContain(MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL);
          expect(viewerChannels).not.toContain(CODEX_USER_UPDATE_EVENT_CHANNEL);

          const sentByWindow: Array<{ isViewer: boolean; send: ReturnType<typeof vi.fn> }> = [];
          windowIsViewer.forEach((isViewer, index) => {
            const id = 5000 + index;
            const send = vi.fn();
            const webContents = Object.assign(new EventEmitter(), {
              id,
              isDestroyed: () => false,
              send,
            }) as unknown as WebContents;
            const win = Object.assign(new EventEmitter(), {
              webContents,
            }) as unknown as BrowserWindow;
            if (isViewer) {
              cleanupRegistry.push(
                registerFederationWindowWebContents(id, { scope: "remote", instanceId }),
              );
            }
            // Even if a viewer were mistakenly subscribed to the channel, the
            // broadcaster itself must still exclude federation viewer windows.
            registerWindowChannels(
              win,
              WINDOW_KIND_MAIN,
              [MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL],
              isViewer ? { scope: "remote", instanceId } : undefined,
            );
            sentByWindow.push({ isViewer, send });
          });

          broadcastManagedRuntimeProgress(event);

          for (const entry of sentByWindow) {
            if (entry.isViewer) {
              expect(entry.send).not.toHaveBeenCalled();
            } else {
              expect(entry.send).toHaveBeenCalledExactlyOnceWith(
                MANAGED_RUNTIME_PROGRESS_EVENT_CHANNEL,
                event,
              );
            }
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});
