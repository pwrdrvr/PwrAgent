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

it("opens the next sheet and New Chat on what a phone last started, but never on its access", async () => {
  await withStore(async (store, remember) => {
    const before: Partial<NavigationLaunchpadDefaults> = { backend: "codex", executionMode: "full-access" };
    await store.setLaunchpadDefaults(before);
    await remember("claude", { model: "m2", reasoningEffort: "xhigh", fastMode: false, workMode: "worktree" });
    await remember("codex", { model: "m2", reasoningEffort: "low", fastMode: true });
    const defaults = await store.getLaunchpadDefaults();
    // The computer keeps its own provider and access.
    expect(defaults).toMatchObject({ ...before, model: "m2", reasoningEffort: "low", fastMode: true, workMode: "worktree" });
    const [codex, claude] = both.map(provider => describeLaunch(provider, defaults));
    expect(codex).toMatchObject({ model: "m2", speed: "fast" });
    expect(codex!.models[1]).toMatchObject({ id: "m2", effort: "low" });
    expect(claude!.models[1]).toMatchObject({ id: "m2", effort: "xhigh" });
    // A model without a level of its own must not keep the last one's.
    await remember("codex", { model: "m1", reasoningEffort: undefined, fastMode: undefined });
    expect(await store.getLaunchpadDefaults()).toMatchObject({ model: "m1" });
    expect((await store.getLaunchpadDefaults()).fastMode).toBeUndefined();
  });
});

it("budgets remembering a phone's settings", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  await withStore(async (store, remember) => {
    await store.getLaunchpadDefaults();
    const { writes } = await measureSqliteWrites(async () => {
      await remember("codex", { model: "m1", reasoningEffort: "high", fastMode: true, workMode: "worktree" });
      for (let i = 0; i < 20; i++) await remember("codex", { model: "m2", reasoningEffort: "low", fastMode: false, workMode: "worktree" });
    });
    expectSqliteWriteBudget({
      scenario: "phone-new-thread-settings",
      writes,
      note: "Two phone starts on new settings, then 19 more on the same: 2 commits, one defaults row each; repeats write nothing. ~8 KB WAL per changed start; 100 starts/day on changing settings projects ~0.8 MB/day, no idle writes.",
    });
  });
});
