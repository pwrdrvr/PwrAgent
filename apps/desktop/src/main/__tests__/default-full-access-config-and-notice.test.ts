import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { DesktopProviderModelDefaults } from "@pwragent/shared/contracts/settings";
import {
  createTestDesktopBackendRegistry as createDesktopBackendRegistry,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { DesktopConfigStore } from "../settings/config-store/desktop-config-store";
import { handleDismissLaunchpadAccessNotice } from "../shell/ipc/launchpad-access-notice";
import * as desktopSettingsSingleton from "../settings/desktop-settings-singleton";
import * as desktopOverlayStoreSingleton from "../storage/desktop-overlay-store";
import { openStarMapManagerThread } from "../star-map/star-map-manager-thread";

describe("Default Full Access config evolution, Keep Auto notice, and Star Map Antigravity cap", () => {
  it("honors explicit Default in config.toml on a fresh DB and across Codex -> Claude provider switch (Blocker 4 / B5)", async () => {
    const stateDb = openInMemoryStateDb();
    const store = new SqliteOverlayStore(stateDb);
    const providerDefaults: Record<string, DesktopProviderModelDefaults> = {
      codex: { reasoningEffortsByModel: {}, executionMode: "default" },
      claude: { reasoningEffortsByModel: {}, executionMode: "default" },
    };
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore: store,
      resolveProviderModelDefaults: () => providerDefaults,
      claudeBackendOptions: {
        inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in" }),
      },
    });
    try {
      const ensured = await registry.ensureDirectoryLaunchpad({
        directoryKey: "directory:/fresh-repo",
        directoryKind: "directory",
        directoryLabel: "Fresh Repo",
        directoryPath: "/fresh-repo",
      });
      expect(ensured.defaults.executionMode).toBe("default");
      expect(ensured.launchpad.executionMode).toBe("default");

      const switched = await registry.updateDirectoryLaunchpad({
        directoryKey: "directory:/fresh-repo",
        patch: { backend: "claude" },
      });
      expect(switched.launchpad.backend).toBe("claude");
      expect(switched.launchpad.executionMode).toBe("default");
      expect(switched.launchpad.providerSettings?.claude?.executionMode).toBeUndefined();
    } finally {
      await registry.close();
      stateDb.close();
    }
  });

  it("Keep Auto writes auto for Codex/Claude/Grok and default for Antigravity without widening explicit Default or erasing saved models, and Use Full Access everywhere syncs all four providers even when already in config", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-keep-auto-"));
    const configPath = path.join(tempDir, "config.toml");
    const stateDb = openInMemoryStateDb();
    const overlayStore = new SqliteOverlayStore(stateDb);
    const configStore = new DesktopConfigStore({
      configPath,
      applyProviderModelDefaults: (previous, next) => {
        overlayStore.applyProviderModelDefaults(previous, next);
      },
    });

    try {
      await configStore.write(
        {
          models: {
            providerDefaults: {
              codex: {
                model: "gpt-5.6-sol",
                reasoningEffortsByModel: { "gpt-5.6-sol": "high" },
              },
              claude: {
                reasoningEffortsByModel: {},
                executionMode: "default",
              },
            },
          },
        },
        ["models"],
      );
      await overlayStore.upsertDirectoryLaunchpad({
        directoryKey: "directory:/locked-default",
        directoryKind: "directory",
        directoryLabel: "Locked Default",
        directoryPath: "/locked-default",
        backend: "codex",
        executionMode: "default",
        workMode: "local",
        prompt: "",
        createdAt: 1,
        updatedAt: 1,
      });
      stateDb.setMeta("launchpad_full_access_notice", "pending");

      const configSpy = vi
        .spyOn(desktopSettingsSingleton, "getDesktopConfigStore")
        .mockReturnValue(configStore);
      const settingsSpy = vi
        .spyOn(desktopSettingsSingleton, "getDesktopSettingsService")
        .mockReturnValue({
          readModelsConfig: () => configStore.read("models"),
        } as unknown as ReturnType<typeof desktopSettingsSingleton.getDesktopSettingsService>);
      const overlaySpy = vi
        .spyOn(desktopOverlayStoreSingleton, "getDesktopOverlayStore")
        .mockReturnValue(overlayStore);

      try {
        await handleDismissLaunchpadAccessNotice({ choice: "keep-auto" });
      } finally {
        configSpy.mockRestore();
        settingsSpy.mockRestore();
        overlaySpy.mockRestore();
      }

      const modelsConfig = configStore.read("models");
      expect(modelsConfig.providerDefaults?.codex).toEqual({
        model: "gpt-5.6-sol",
        reasoningEffortsByModel: { "gpt-5.6-sol": "high" },
        executionMode: "auto",
      });
      // Explicit Default stays Default (never widened to Auto).
      expect(modelsConfig.providerDefaults?.claude).toEqual({
        reasoningEffortsByModel: {},
        executionMode: "default",
      });
      // Grok gets Auto; Antigravity (no Auto) gets Default.
      expect(modelsConfig.providerDefaults?.["acp:grok"]).toEqual({
        reasoningEffortsByModel: {},
        executionMode: "auto",
      });
      expect(modelsConfig.providerDefaults?.["acp:antigravity"]).toEqual({
        reasoningEffortsByModel: {},
        executionMode: "default",
      });

      const project = await overlayStore.getDirectoryLaunchpad({
        directoryKey: "directory:/locked-default",
      });
      expect(project?.executionMode).toBe("default");
      expect(overlayStore.isLaunchpadAutoAccessNoticePending()).toBe(false);

      // Now test "use-full-access-everywhere" when Codex ALREADY has `full-access`
      // in config.toml while `/locked-default` is still saved at `default`.
      await configStore.write(
        {
          models: {
            providerDefaults: {
              ...modelsConfig.providerDefaults,
              codex: {
                model: "gpt-5.6-sol",
                reasoningEffortsByModel: { "gpt-5.6-sol": "high" },
                executionMode: "full-access",
              },
            },
          },
        },
        ["models"],
        undefined,
        undefined,
        { skipProviderDefaultLaunchpadSync: true },
      );
      stateDb.setMeta("launchpad_full_access_notice", "pending");
      const configSpy2 = vi
        .spyOn(desktopSettingsSingleton, "getDesktopConfigStore")
        .mockReturnValue(configStore);
      const settingsSpy2 = vi
        .spyOn(desktopSettingsSingleton, "getDesktopSettingsService")
        .mockReturnValue({
          readModelsConfig: () => configStore.read("models"),
        } as unknown as ReturnType<typeof desktopSettingsSingleton.getDesktopSettingsService>);
      const overlaySpy2 = vi
        .spyOn(desktopOverlayStoreSingleton, "getDesktopOverlayStore")
        .mockReturnValue(overlayStore);
      try {
        await handleDismissLaunchpadAccessNotice({ choice: "use-full-access-everywhere" });
      } finally {
        configSpy2.mockRestore();
        settingsSpy2.mockRestore();
        overlaySpy2.mockRestore();
      }

      const afterEverywhere = configStore.read("models");
      expect(afterEverywhere.providerDefaults?.codex?.executionMode).toBe("full-access");
      expect(afterEverywhere.providerDefaults?.codex?.model).toBe("gpt-5.6-sol");
      expect(afterEverywhere.providerDefaults?.claude?.executionMode).toBe("full-access");
      expect(afterEverywhere.providerDefaults?.["acp:grok"]?.executionMode).toBe("full-access");
      expect(afterEverywhere.providerDefaults?.["acp:antigravity"]?.executionMode).toBe("full-access");
      const syncedProject = await overlayStore.getDirectoryLaunchpad({
        directoryKey: "directory:/locked-default",
      });
      expect(syncedProject?.executionMode).toBe("full-access");
      expect(overlayStore.isLaunchpadAutoAccessNoticePending()).toBe(false);
    } finally {
      configStore.dispose();
      stateDb.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("caps Star Map manager on Antigravity to Default instead of invalid Auto (Should-fix 2)", async () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-starmap-ag-"));
    const startThread = vi.fn(async (params: { backend: string; executionMode?: string }) => ({
      backend: params.backend as "acp:antigravity",
      threadId: "star-map-ag-1",
      executionMode: (params.executionMode ?? "default") as "default",
    }));
    const renameThread = vi.fn(async () => ({}));
    const setStarMapManagerThread = vi.fn();
    const fakeOverlayStore = {
      getStarMapManagerThread: () => undefined,
      getLaunchpadDefaults: async () => ({
        backend: "acp:antigravity" as const,
        executionMode: "full-access" as const,
        providerSettings: {},
      }),
      setStarMapManagerThread,
      setThreadOverlayState: vi.fn(),
      getThreadOverlayState: vi.fn(async () => undefined),
    };
    const fakeRegistry = {
      listBackends: async () => ({
        fetchedAt: 1,
        backends: [
          {
            kind: "acp:antigravity" as const,
            label: "Antigravity",
            available: true,
            methods: [],
            executionModes: [
              { mode: "default" as const, label: "Default", available: true, isDefault: true },
              { mode: "full-access" as const, label: "Full Access", available: true },
            ],
            capabilities: {
              listThreads: true,
              createThread: true,
              resumeThread: true,
              renameThread: true,
              readThread: true,
              startTurn: true,
              interruptTurn: true,
              steerTurn: false,
              transcriptPagination: false,
              toolUse: true,
              approvalRequests: true,
              multiDirectoryThreads: false,
            },
          },
        ],
      }),
      startThread,
      renameThread,
    };

    try {
      const result = await openStarMapManagerThread(
        {},
        {
          overlayStore: fakeOverlayStore as never,
          registry: fakeRegistry as never,
          workspaceDir: () => workspaceDir,
        },
      );
      expect(result).toEqual({
        status: "ready",
        backend: "acp:antigravity",
        threadId: "star-map-ag-1",
        created: true,
      });
      expect(startThread).toHaveBeenCalledWith(
        expect.objectContaining({
          backend: "acp:antigravity",
          executionMode: "default",
        }),
      );
    } finally {
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});
