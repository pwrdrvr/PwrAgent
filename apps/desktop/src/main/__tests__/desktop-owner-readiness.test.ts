import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { SETTINGS_READ_CHANNEL, SETTINGS_READ_MESSAGING_CHANNEL } from "../../shared/ipc";
import { getOwnerHostServices } from "../owner-host";
import { disposeOwnerServices, disposeOwnerServicesSync, prepareOwnerShutdown, startOwnerServices } from "../owner-services";
import { broadcastAgentEvent } from "../shell/ipc/agent-ipc";
import { disposeSettingsIpcHandlers, registerSettingsIpcHandlers } from "../shell/ipc/settings";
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

const handlers = new Map<string, () => Promise<unknown>>();
vi.mock("electron", () => ({
  app: { getVersion: () => "0.0.0" },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: () => Promise<unknown>) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

it("finishes an admitted settings read and stops renderer delivery when its owner shuts down", async () => {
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
    registerSettingsIpcHandlers();
    const read = handlers.get(SETTINGS_READ_CHANNEL)!;
    const expected = { snapshot: { runtime: { messaging: { disabled: true, overrideActive: true } } } };
    await expect(read()).resolves.toMatchObject(expected);
    await owner.registry.publishLocalEvent(invalidated);
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ notification: invalidated.notification }));

    // Hold each real projection at its asynchronous return to the IPC handler.
    const fullProjection = owner.settings.readSettingsProjection.bind(owner.settings);
    const messagingProjection = owner.settings.readMessagingProjection.bind(owner.settings);
    vi.spyOn(owner.settings, "readSettingsProjection").mockImplementationOnce(async () => {
      const snapshot = await fullProjection();
      await finishRead.promise;
      return snapshot;
    });
    vi.spyOn(owner.settings, "readMessagingProjection").mockImplementationOnce(async () => {
      const snapshot = await messagingProjection();
      await finishRead.promise;
      return snapshot;
    });
    const fullRead = read();
    const messagingRead = handlers.get(SETTINGS_READ_MESSAGING_CHANNEL)!();
    prepareOwnerShutdown();
    disposeSettingsIpcHandlers();
    disposeOwnerServicesSync({ releaseFederationLease: false });
    const shutdown = disposeOwnerServices("before-quit");
    await afterRuntimes.promise;
    registryError.mockClear();
    broadcast.mockClear();
    await owner.registry.publishLocalEvent(invalidated);
    // The registry catches listener exceptions and continues delivering to the others.
    expect.soft(registryError.mock.calls).toEqual([]);
    expect.soft(broadcast).not.toHaveBeenCalled();
    finishRead.resolve();
    await Promise.all([
      expect(fullRead).resolves.toMatchObject(expected),
      expect(messagingRead).resolves.toMatchObject({ snapshot: { runtime: expected.snapshot.runtime.messaging } }),
    ]);
    finishShutdown.resolve();
    await shutdown;
  } finally {
    finishRead.resolve();
    finishShutdown.resolve();
    await disposeOwnerServices("fixture-cleanup");
    disposeOwnerServicesSync();
    disposeAppState();
    vi.unstubAllEnvs();
  }
});
