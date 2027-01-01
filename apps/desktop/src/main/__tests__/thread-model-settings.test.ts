import { providerPickerValue } from "@pwragent/shared/provider-picker";
import { expect, it, vi } from "vitest";
import { ThreadModelSettings, type ThreadModelSettingsHost } from "../app-server/thread-model-settings";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { PerKeyAsyncLock } from "../util/per-key-async-lock";
import { openInMemoryStateDb } from "./sqlite-test-utils";

it("lets an earlier manual selection settle before marking an older migration as acknowledged", async () => {
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  const identity = { backend: "codex" as const, threadId: "fixture" };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const resolveModelSettings = vi.fn<ThreadModelSettingsHost["resolveModelSettings"]>(async (_backend, settings) => {
    entered.resolve();
    await release.promise;
    return settings;
  });
  const publishedEfforts: Array<string | undefined> = [];
  const owner = new ThreadModelSettings(store, {}, {
    acquireClientForSession: async () => { throw new Error("No ACP session expected"); },
    getInstalledAgent: () => undefined,
    getSession: () => undefined,
  }, {
    resolveCodexModelProvidersFn: () => [],
    resolveProviderModelDefaultsFn: () => ({}),
    resolveProviderThreadModelMigrationsFn: () => ({
      [providerPickerValue("codex", "fixture-current")]: {
        revision: "fixture-revision", model: "fixture-migration", createdAt: 1,
      },
    }),
  }, async ({ notification }) => {
    if (notification.method !== "thread/modelSettings/updated") return;
    publishedEfforts.push((await store.getThreadOverlayState(identity))?.reasoningEffort);
  }, () => ({
    findThreadForWorkspaceHandoff: async () => undefined,
    getBackendLaunchpadOptions: async () => undefined,
    resolveModelSettings,
    threadHasActiveTurn: () => false,
    getActiveTurnForThread: () => undefined,
    acpSessionPromptLocks: new PerKeyAsyncLock(),
    threadInfoStore: { getSummary: () => undefined },
  }));
  const operations: Promise<unknown>[] = [];
  try {
    await store.setThreadModelSettings({ ...identity, model: "fixture-current", reasoningEffort: "low" });
    const manual = owner.setThreadModelSettings({ ...identity, reasoningEffort: "high" });
    operations.push(manual);
    await entered.promise;
    const migration = owner.applyThreadModelMigration({ ...identity, threadCreatedAt: 0 });
    operations.push(migration);
    release.resolve();
    await expect(manual).resolves.toMatchObject({ model: "fixture-current", reasoningEffort: "high" });
    await expect(migration).resolves.toMatchObject({
      model: "fixture-current", reasoningEffort: "high",
      status: "acknowledged-manual-change", revision: "fixture-revision",
    });
    expect(await store.getThreadOverlayState(identity)).toMatchObject({
      model: "fixture-current", reasoningEffort: "high", modelMigrationRevision: "fixture-revision",
    });
    expect(publishedEfforts).toEqual(["high"]);
  } finally {
    release.resolve();
    await Promise.allSettled(operations);
    db.close();
  }
});

it("reports status unavailable when an ACP thread migration targets a model absent from the catalog", async () => {
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  const identity = { backend: "acp:antigravity" as const, threadId: "fixture-agy" };
  const owner = new ThreadModelSettings(store, {}, {
    acquireClientForSession: async () => { throw new Error("No ACP session expected"); },
    getInstalledAgent: () => undefined,
    getSession: () => undefined,
  }, {
    resolveCodexModelProvidersFn: () => [],
    resolveProviderModelDefaultsFn: () => ({}),
    resolveProviderThreadModelMigrationsFn: () => ({
      "acp:antigravity": {
        revision: "rev-2",
        model: "gemini-4-argon",
        createdAt: 100,
      },
    }),
  }, async () => {}, () => ({
    findThreadForWorkspaceHandoff: async () => undefined,
    getBackendLaunchpadOptions: async () => ({
      models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", current: true }],
    }),
    resolveModelSettings: async (_backend, settings) => settings,
    threadHasActiveTurn: () => false,
    getActiveTurnForThread: () => undefined,
    acpSessionPromptLocks: new PerKeyAsyncLock(),
    threadInfoStore: { getSummary: () => undefined },
  }));
  try {
    await store.setThreadModelSettings({ ...identity, model: "gemini-3.8-flash", reasoningEffort: "high" });
    await expect(owner.applyThreadModelMigration({
      ...identity,
      threadCreatedAt: 50,
    })).resolves.toMatchObject({
      status: "unavailable",
      model: "gemini-4-argon",
    });
  } finally {
    db.close();
  }
});
