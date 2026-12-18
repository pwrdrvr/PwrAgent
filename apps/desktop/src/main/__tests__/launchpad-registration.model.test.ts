import { expect, it, vi } from "vitest";
import { withCodexEnvironmentOptions } from "../app-server/codex-environment-config";
import { resetLaunchpadAfterMaterialize, restoreReleasedLaunchpad } from "../app-server/thread-launchpad-helpers";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { createTempStateDb, openInMemoryStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

it.each(["register", "remove"] as const)("submit observes the last %s and preserves a replacement", async (decision) => {
  const db = openInMemoryStateDb();
  try {
    const overlayStore = new SqliteOverlayStore(db);
    for (const replace of [false, true]) {
      const submitted = {
        directoryKey: "directory:/repo", directoryLabel: "repo", directoryKind: "directory" as const,
        backend: "codex" as const, executionMode: "default" as const, workMode: "local" as const,
        registeredAt: decision === "remove" ? 1 : undefined, prompt: "submit", createdAt: 1, updatedAt: 1,
      };
      await overlayStore.upsertDirectoryLaunchpad(submitted);
      if (decision === "remove") await overlayStore.removeDirectoryRegistration(submitted);
      else await overlayStore.upsertDirectoryLaunchpad({ ...submitted, registeredAt: 2 });
      const registeredAt = decision === "register" ? 2 : undefined;
      if (replace) await overlayStore.upsertDirectoryLaunchpad({ ...submitted, registeredAt, prompt: "next", updatedAt: 3 });
      await resetLaunchpadAfterMaterialize({
        launchpad: withCodexEnvironmentOptions(submitted, [{ id: "dev", name: "Dev", actions: [], sourcePath: "/repo/dev" }]),
        overlayStore, defaultPrAutoDispatchEnabled: false, resolveDefaults: async () => submitted,
      });
      const stored = await overlayStore.getDirectoryLaunchpad(submitted);
      expect(stored?.registeredAt).toBe(registeredAt);
      expect(stored?.prompt).toBe(replace ? "next" : registeredAt ? "" : undefined);
    }
  } finally {
    db.close();
  }
});

it("recovers a hidden draft after release deletes its row", async () => {
  const db = openInMemoryStateDb();
  try {
    const overlayStore = new SqliteOverlayStore(db);
    const launchpad = {
      directoryKey: "directory:/hidden", directoryKind: "directory" as const, directoryLabel: "hidden",
      backend: "codex" as const, executionMode: "default" as const, workMode: "local" as const,
      hiddenFromDirectoryList: true as const, prompt: "recover", createdAt: 1, updatedAt: 1,
    };
    await overlayStore.upsertDirectoryLaunchpad(launchpad);
    const release = await resetLaunchpadAfterMaterialize({
      overlayStore, launchpad, defaultPrAutoDispatchEnabled: false, resolveDefaults: async () => launchpad,
    });
    expect(await overlayStore.getDirectoryLaunchpad(launchpad)).toBeUndefined();
    await restoreReleasedLaunchpad(overlayStore, launchpad, release);
    expect(await overlayStore.getDirectoryLaunchpad(launchpad)).toMatchObject({ prompt: "recover", hiddenFromDirectoryList: true });
    expect(overlayStore.readNavigationQueryDirectories([]).directories).toEqual([]);
  } finally {
    db.close();
  }
});

it.each(["register", "remove"] as const)("release and rollback respect a concurrent %s from a second connection", async (decision) => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const temp = createTempStateDb("launchpad-registration-");
  const db = StateDb.open(temp.dbPath);
  const peerDb = StateDb.open(temp.dbPath);
  try {
    const overlayStore = new SqliteOverlayStore(db);
    const peer = new SqliteOverlayStore(peerDb);
    for (const phase of ["release", "rollback"] as const) {
      for (const replace of [false, true]) {
        const launchpad = {
          directoryKey: `directory:/repo/${phase}/${replace}`, directoryLabel: "repo", directoryKind: "directory" as const,
          backend: "codex" as const, executionMode: "default" as const, workMode: "local" as const,
          codexEnvironmentId: "local", prompt: "send", updatedAt: 1, createdAt: 1,
          registeredAt: decision === "remove" ? 1 : undefined,
        };
        await overlayStore.upsertDirectoryLaunchpad(launchpad);
        const change = async () => {
          const current = await peer.getDirectoryLaunchpad(launchpad);
          if (decision === "remove") await peer.removeDirectoryRegistration(launchpad);
          else await peer.upsertDirectoryLaunchpad({ ...current!, registeredAt: 2 });
          if (replace) await peer.upsertDirectoryLaunchpad({
            ...launchpad, registeredAt: decision === "register" ? 2 : undefined,
            agent: { name: "Next" }, updatedAt: Date.now() + 1,
          });
        };
        if (phase === "release" && decision === "remove") await change();
        const release = await resetLaunchpadAfterMaterialize({
          overlayStore, launchpad, defaultPrAutoDispatchEnabled: false,
          resolveDefaults: async () => {
            if (phase === "release" && decision === "register") await change();
            return launchpad;
          },
        });
        if (phase === "rollback") await change();
        const { writes } = await measureSqliteWrites(() => restoreReleasedLaunchpad(overlayStore, launchpad, release));
        expectSqliteWriteBudget(replace
          ? { writes, scenario: "launchpad-rollback-replacement", note: "A failed start leaves a replacement draft untouched. Zero commits." }
          : { writes, scenario: "launchpad-rollback-restore", note: "Restore the sole draft after a failed start in one commit. About 0.8 MB/day at 100 failed starts/day." });
        const stored = await peer.getDirectoryLaunchpad(launchpad);
        expect(stored?.registeredAt).toBe(decision === "register" ? 2 : undefined);
        expect(stored?.prompt).toBe("send");
        if (decision === "remove" && !replace) {
          expect(peer.readNavigationQueryDirectories([]).directories.map((directory) => directory.key)).not.toContain(launchpad.directoryKey);
        }
        expect(stored?.agent?.name).toBe(replace ? "Next" : undefined);
      }
    }
  } finally {
    peerDb.close();
    db.close();
    removeTempStateDbDir(temp.tempDir);
    vi.unstubAllEnvs();
  }
});
