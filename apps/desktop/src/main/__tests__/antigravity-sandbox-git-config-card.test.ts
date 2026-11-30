import { rmSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import * as appState from "../state/app-state";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { installThreadTodoRuntime, resetThreadTodoServiceForTests } from "../thread-todos/thread-todo-runtime";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import {
  createAcpAgentStoreMock,
  createAcpSessionStoreMock,
  createOverlayStoreMock,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";
import { createTempStateDb } from "./sqlite-test-utils";

describe("Antigravity sandboxed Git config card writes", () => {
  const threadId = "antigravity-thread";

  function commandCompleted(itemId: string, path: string) {
    return {
      backend: "acp:antigravity" as const,
      notification: {
        method: "item/completed" as const,
        params: {
          threadId,
          turnId: "turn-1",
          item: {
            type: "commandExecution",
            id: itemId,
            status: "failed",
            aggregatedOutput: `fatal: unable to access '${path}': Operation not permitted\n`,
          },
        },
      },
    };
  }

  // Rule: one card per thread and unreadable file per app run, and that card
  // is the only SQLite write the failure costs. Git hits the same include on
  // every command a reviewer runs.
  it("writes the first card once and nothing for repeats", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { tempDir, dbPath } = createTempStateDb("pwragent-sandbox-git-config-card-");
    const stateDb = StateDb.open(dbPath);
    vi.spyOn(appState, "getAppStateDb").mockReturnValue(stateDb);
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({ threads: [] }),
      overlayStore: createOverlayStoreMock(),
      acpAgentStore: createAcpAgentStoreMock([]),
      acpSessionStore: createAcpSessionStoreMock([]),
    });
    installThreadTodoRuntime({
      registry,
      broadcast: () => {},
      listProjects: async () => [],
      readDefaultMergeMethod: () => "squash",
      feed: { loadOwners: async () => [], managedThreadKeys: () => new Set(), onDelta: () => {} },
    });
    const cards = () => new ThreadTodoStore(stateDb).list({ backend: "acp:antigravity", threadId, status: "open" });
    try {
      const first = await measureSqliteWrites(async () => {
        await registry.publishLocalEvent(commandCompleted("cmd-1", "/Users/me/.gitconfig-work"));
        await vi.waitFor(() => expect(cards()).toHaveLength(1));
      });
      expectSqliteWriteBudget({ scenario: "antigravity-sandboxed-git-config-card",
        note: "First sandboxed Git config failure for one thread and file: one to-do card (~24 KB WAL). At most once per thread and file per app run: ~0.25 MB/day at 10 affected threads/day; repeats write nothing.",
        writes: first.writes,
      });

      const repeats = await measureSqliteWrites(async () => {
        for (const itemId of ["cmd-2", "cmd-3", "cmd-4"]) {
          await registry.publishLocalEvent(commandCompleted(itemId, "/Users/me/.gitconfig-work"));
        }
      });
      expect(repeats.writes.commits).toBe(0);
      expect(cards()).toHaveLength(1);
    } finally {
      await registry.close();
      resetThreadTodoServiceForTests();
      vi.restoreAllMocks();
      stateDb.close();
      rmSync(tempDir, { recursive: true, force: true });
      vi.unstubAllEnvs();
    }
  });
});
