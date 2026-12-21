import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import {
  ONBOARDING_COMPLETE_CODEX_BOOTSTRAP_CHANNEL,
  SETTINGS_MANAGED_GIT_ACTION_CHANNEL,
  SETTINGS_READ_CHANNEL,
  SETTINGS_READ_MESSAGING_CHANNEL,
  SETTINGS_REFRESH_CODEX_DISCOVERY_CHANNEL,
  SETTINGS_REFRESH_GIT_DISCOVERY_CHANNEL,
  SETTINGS_WRITE_CONFIG_CHANNEL,
} from "../../shared/ipc";
import { getOwnerHostServices } from "../owner-host";
import { disposeOwnerServices, disposeOwnerServicesSync, prepareOwnerShutdown, startOwnerServices } from "../owner-services";
import { broadcastAgentEvent } from "../shell/ipc/agent-ipc";
import { disposeSettingsIpcHandlers, registerSettingsIpcHandlers } from "../shell/ipc/settings";
import { getDesktopOverlayStore } from "../storage/desktop-overlay-store";
import { disposeAppState } from "../storage/desktop-state-lifecycle";

const registryError = vi.hoisted(() => vi.fn());
vi.mock("../log", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../log")>();
  return {
    ...actual,
    getMainLogger: (scope: string) => {
      const logger = actual.getMainLogger(scope);
      return scope === "pwragent:backend-registry" ? { ...logger, error: registryError } : logger;
    },
  };
});

const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
vi.mock("electron", () => ({
  app: { getVersion: () => "0.0.0" },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

it("finishes admitted settings requests without starting work or delivering events after owner shutdown", async ({ onTestFinished }) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "pwragent-owner-readiness-"));
  vi.stubEnv("PWRAGENT_HOME", root);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  vi.stubEnv("PWRAGENT_DISABLE_MESSAGING", "1");
  const afterRuntimes = Promise.withResolvers<void>();
  const finishShutdown = Promise.withResolvers<void>();
  const finishRead = Promise.withResolvers<void>();
  const host = getOwnerHostServices();
  const broadcast = vi.fn(broadcastAgentEvent);
  const owner = await startOwnerServices({ ...host, renderer: { ...host.renderer, agentEvent: broadcast } }, {
    bootMode: "active-profile",
    startedAt: Date.now(),
    shutdown: {
      closeAppServerIpc: async () => {
        afterRuntimes.resolve();
        await finishShutdown.promise;
      },
    },
  });
  const invalidated: AgentEvent = {
    backend: "codex",
    notification: { method: "navigation/invalidated", params: { sourceMethod: "directory/projectCheckouts/updated" } },
  };
  try {
    const launchpads = getDesktopOverlayStore();
    await owner.settings.writeConfigPatchTargeted({ models: { providerDefaults: { codex: { model: "gpt-6-sol", reasoningEffortsByModel: {} } } } });
    await launchpads.upsertDirectoryLaunchpad({
      directoryKey: "directory:/repo", directoryKind: "directory", directoryLabel: "Repo",
      backend: "codex", executionMode: "default", workMode: "local", prompt: "draft",
      model: "gpt-6-sol", createdAt: 1, updatedAt: 1,
    });
    const patchWritten = vi.fn(owner.onConfigPatchWritten);
    registerSettingsIpcHandlers(undefined, { isOwnerRunning: owner.isRunning, onConfigPatchWritten: patchWritten });
    const read = handlers.get(SETTINGS_READ_CHANNEL)!;
    const expected = { snapshot: { runtime: { messaging: { disabled: true, overrideActive: true } } } };
    await expect(read()).resolves.toMatchObject(expected);
    await owner.registry.publishLocalEvent(invalidated);
    // Navigation invalidation is an immediate event, outside a flushed text batch.
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ notification: invalidated.notification }), false);

    // Hold each real projection at its asynchronous return to the IPC handler.
    const fullProjection = owner.settings.readSettingsProjection.bind(owner.settings);
    const messagingProjection = owner.settings.readMessagingProjection.bind(owner.settings);
    const persistedWrite = Promise.withResolvers<void>();
    const writePatch = owner.settings.writeConfigPatchTargeted.bind(owner.settings);
    vi.spyOn(owner.settings, "writeConfigPatchTargeted").mockImplementationOnce(async (...args) => {
      const update = await writePatch(...args);
      persistedWrite.resolve();
      await finishRead.promise;
      return update;
    });
    vi.spyOn(owner.settings, "readSettingsProjection").mockImplementation(async () => {
      const snapshot = await fullProjection();
      await finishRead.promise;
      return snapshot;
    });
    vi.spyOn(owner.settings, "readMessagingProjection").mockImplementationOnce(async () => {
      const snapshot = await messagingProjection();
      await finishRead.promise;
      return snapshot;
    });
    const responseSnapshot = await fullProjection();
    const heldDiscovery = async () => {
      await finishRead.promise;
      return responseSnapshot;
    };
    vi.spyOn(owner.settings, "refreshGitDiscovery").mockImplementation(heldDiscovery);
    vi.spyOn(owner.settings, "refreshCodexDiscovery").mockImplementation(heldDiscovery);
    vi.spyOn(owner.settings, "managedGitAction").mockImplementation(async () => ({ snapshot: await heldDiscovery() }));
    const snapshotReplies = Promise.allSettled([
      handlers.get(SETTINGS_WRITE_CONFIG_CHANNEL)!({}, {
        patch: { models: { providerDefaults: { codex: { model: "gpt-6.1-sol", reasoningEffortsByModel: {} } } } },
      }),
      handlers.get(SETTINGS_REFRESH_GIT_DISCOVERY_CHANNEL)!(),
      handlers.get(SETTINGS_REFRESH_CODEX_DISCOVERY_CHANNEL)!({}, { discoveryIntent: "settings-user-action" }),
      handlers.get(SETTINGS_MANAGED_GIT_ACTION_CHANNEL)!({}, { action: "check" }),
    ]);
    await persistedWrite.promise;
    const onboarding = handlers.get(ONBOARDING_COMPLETE_CODEX_BOOTSTRAP_CHANNEL)!({}, { connect: true });
    const fullRead = read();
    const messagingRead = handlers.get(SETTINGS_READ_MESSAGING_CHANNEL)!();
    prepareOwnerShutdown();
    let writesDrained = false;
    const draining = disposeSettingsIpcHandlers().then(() => { writesDrained = true; });
    await Promise.resolve();
    expect.soft(writesDrained).toBe(false);
    expect.soft([...handlers.keys()]).toEqual([]);
    expect.soft(await launchpads.getDirectoryLaunchpad({ directoryKey: "directory:/repo" }))
      .toMatchObject({ model: "gpt-6.1-sol", prompt: "draft" });
    disposeOwnerServicesSync({ releaseFederationLease: false });
    const shutdown = disposeOwnerServices("before-quit");
    await afterRuntimes.promise;
    registryError.mockClear();
    broadcast.mockClear();
    await owner.registry.publishLocalEvent(invalidated);
    // The registry catches listener exceptions and continues delivering to the others.
    expect.soft(registryError.mock.calls).toEqual([]);
    expect.soft(broadcast).not.toHaveBeenCalled();
    const listThreads = vi.spyOn(owner.registry, "listThreads").mockResolvedValueOnce([]);
    patchWritten.mockClear();
    finishRead.resolve();
    await Promise.all([
      expect(onboarding).resolves.toMatchObject({ ...expected, connectInitiated: false }),
      expect(fullRead).resolves.toMatchObject(expected),
      expect(messagingRead).resolves.toMatchObject({ snapshot: { runtime: expected.snapshot.runtime.messaging } }),
    ]);
    await draining;
    expect(writesDrained).toBe(true);
    expect(listThreads).not.toHaveBeenCalled();
    expect(patchWritten).not.toHaveBeenCalled();
    for (const result of await snapshotReplies) {
      if (result.status === "rejected") throw result.reason;
      expect(result.value).toMatchObject(expected);
    }
    finishShutdown.resolve();
    await shutdown;
  } finally {
    finishRead.resolve();
    finishShutdown.resolve();
    await disposeOwnerServices("fixture-cleanup");
    disposeOwnerServicesSync();
    disposeAppState();
  }
});
