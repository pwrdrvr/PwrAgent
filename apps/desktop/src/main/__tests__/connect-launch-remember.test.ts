import { afterEach, expect, it, vi } from "vitest";
import type { NavigationLaunchpadDefaults } from "@pwragent/shared/contracts/navigation";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { SqliteOverlayStore } from "@pwragent/sqlite-storage/overlay-store-sqlite";
import { ThreadDirectoryService } from "../app-server/thread-directory-service";
import { describeLaunch, type LaunchProvider } from "../federation/connect-launch";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

afterEach(() => vi.unstubAllEnvs());

const levels = ["low", "medium", "high", "xhigh"];
const available = (["default", "auto", "full-access"] satisfies ThreadExecutionMode[])
  .map(mode => ({ mode, label: mode, available: true }));

/** A phone's start as the profile remembers it. */
async function withStore(run: (store: SqliteOverlayStore, remember: ThreadDirectoryService["rememberPhoneLaunchSettings"]) => Promise<void>) {
  const temp = createTempStateDb("connect-launch-");
  const db = StateDb.open(temp.dbPath);
  const store = new SqliteOverlayStore(db);
  const service = { context: { stores: { launchpads: store } } } as unknown as ThreadDirectoryService;
  try {
    await run(store, (...args) => ThreadDirectoryService.prototype.rememberPhoneLaunchSettings.apply(service, args));
  } finally {
    db.close();
    removeTempStateDbDir(temp.tempDir);
  }
}
const both: LaunchProvider[] = (["codex", "claude"] as const).map(kind => ({ kind, label: kind, executionModes: available,
  launchpadOptions: { models: ["m1", "m2"].map(id => ({ id, supportsReasoning: true, reasoningEfforts: levels, supportsFast: true })) } }));

it("opens the next sheet and New Chat on what a phone last started, its access included", async () => {
  await withStore(async (store, remember) => {
    const before: Partial<NavigationLaunchpadDefaults> = { backend: "codex", executionMode: "auto" };
    await store.setLaunchpadDefaults(before);
    await remember("claude", { executionMode: "full-access", model: "m2", reasoningEffort: "xhigh", fastMode: false, workMode: "worktree" });
    // The computer keeps its own provider and that one's access.
    expect(await store.getLaunchpadDefaults()).toMatchObject(before);
    await remember("codex", { executionMode: "default", model: "m2", reasoningEffort: "low", fastMode: true });
    const defaults = await store.getLaunchpadDefaults();
    expect(defaults).toMatchObject({ backend: "codex", executionMode: "default", model: "m2", reasoningEffort: "low", fastMode: true, workMode: "worktree" });
    const [codex, claude] = both.map(provider => describeLaunch(provider, defaults));
    expect(codex).toMatchObject({ model: "m2", speed: "fast", opens: "default" });
    expect(claude).toMatchObject({ opens: "full-access" });
    expect(codex!.models[1]).toMatchObject({ id: "m2", effort: "low" });
    expect(claude!.models[1]).toMatchObject({ id: "m2", effort: "xhigh" });
    // A model without a level of its own must not keep the last one's.
    await remember("codex", { executionMode: "default", model: "m1", reasoningEffort: undefined, fastMode: undefined });
    expect(await store.getLaunchpadDefaults()).toMatchObject({ model: "m1" });
    expect((await store.getLaunchpadDefaults()).fastMode).toBeUndefined();
  });
});

const project = (environmentId: string | undefined, key = "directory:/work") => ({ key, label: "App", path: "/work", environmentId });
const settings = { executionMode: "default" as const, model: "m1", reasoningEffort: "high", fastMode: false };

it("opens the project on the environment a phone chose, and changes nothing else that is written there", async () => {
  await withStore(async (store, remember) => {
    // A project that New Chat never opened stays out of the lists.
    await remember("codex", settings, project("web", "directory:/new"));
    expect(await store.getDirectoryLaunchpad({ directoryKey: "directory:/new" }))
      .toMatchObject({ codexEnvironmentId: "web", codexEnvironmentExecutionTarget: "local", hiddenFromDirectoryList: true, prompt: "" });
    // None is the same as no row.
    await remember("codex", settings, project(undefined));
    expect(await store.getDirectoryLaunchpad({ directoryKey: "directory:/work" })).toBeUndefined();
    const draft = { directoryKey: "directory:/work", directoryKind: "directory" as const, directoryLabel: "App", directoryPath: "/work",
      backend: "claude" as const, executionMode: "auto" as const, workMode: "worktree" as const, prompt: "Half a thought", settingsTouchedAt: 1,
      codexEnvironmentId: "web", codexEnvironmentActionId: "dev", createdAt: 1, updatedAt: 1 };
    await store.mutateDirectoryLaunchpad("directory:/work", () => draft);
    await remember("codex", settings, project("web"));
    expect(await store.getDirectoryLaunchpad({ directoryKey: "directory:/work" })).toMatchObject(draft);
    await remember("codex", settings, project(undefined));
    const { codexEnvironmentId, codexEnvironmentActionId, updatedAt, ...rest } = draft;
    const after = (await store.getDirectoryLaunchpad({ directoryKey: "directory:/work" }))!;
    expect(after).toMatchObject(rest);
    expect([after.codexEnvironmentId, after.codexEnvironmentActionId]).toEqual([undefined, undefined]);
    expect([codexEnvironmentId, codexEnvironmentActionId]).toEqual(["web", "dev"]);
    expect(after.updatedAt).toBeGreaterThan(updatedAt);
  });
});

it("budgets remembering a phone's settings", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  await withStore(async (store, remember) => {
    await store.getLaunchpadDefaults();
    const { writes } = await measureSqliteWrites(async () => {
      await remember("codex", { executionMode: "auto", model: "m1", reasoningEffort: "high", fastMode: true, workMode: "worktree" }, project("web"));
      for (let i = 0; i < 20; i++) {
        await remember("codex", { executionMode: "full-access", model: "m2", reasoningEffort: "low", fastMode: false, workMode: "worktree" }, project("ios"));
      }
    });
    expectSqliteWriteBudget({
      scenario: "phone-new-thread-settings",
      writes,
      note: "Two phone starts on new settings, then 19 more on the same: 2 commits, one defaults row and one project row each; repeats write nothing. ~8 KB WAL per changed start; 100 starts/day on changing settings projects ~0.8 MB/day, no idle writes.",
    });
  });
});
