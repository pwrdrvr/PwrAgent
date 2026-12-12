import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadPermissionTransition } from "@pwragent/shared/contracts/navigation";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import {
  createTempStateDb,
  openInMemoryStateDb,
  removeTempStateDbDir,
} from "./sqlite-test-utils";

let stateDb: StateDb;
let store: SqliteOverlayStore;

function buildTransition(
  overrides: Partial<ThreadPermissionTransition>,
): ThreadPermissionTransition {
  return {
    id: "01HV0000000000000000000001",
    fromExecutionMode: "default",
    toExecutionMode: "full-access",
    status: "queued",
    occurredAt: 1000,
    queueId: "queue-1",
    ...overrides,
  };
}

beforeEach(() => {
  stateDb = openInMemoryStateDb();
  store = new SqliteOverlayStore(stateDb);
});

afterEach(() => {
  vi.useRealTimers();
  stateDb.close();
});

it("preserves an explicitly empty checkout inventory when the execution mode changes", async () => {
  const identity = { backend: "codex" as const, threadId: "frozen" };
  await store.setThreadExecutionMode({ ...identity, executionMode: "default", codexCapabilityToolNames: ["tool_search"] });
  await store.setThreadExecutionMode({ ...identity, executionMode: "auto" });
  expect(await new SqliteOverlayStore(stateDb).getThreadOverlayState(identity)).toMatchObject({
    codexCapabilityToolNames: ["tool_search"], codexCheckoutToolsRecorded: true,
  });
});

describe("SqliteOverlayStore — permission transition log", () => {
  it("appends a transition entry that getThreadOverlayState surfaces", async () => {
    await store.appendPermissionTransition({
      backend: "codex",
      threadId: "thread-1",
      transition: buildTransition({ id: "entry-1", status: "queued" }),
    });

    const overlay = await store.getThreadOverlayState({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(overlay?.permissionTransitionLog).toEqual([
      buildTransition({ id: "entry-1", status: "queued" }),
    ]);
  });

  it("evicts the oldest entry when 101 transitions are appended", async () => {
    for (let index = 0; index < 101; index += 1) {
      await store.appendPermissionTransition({
        backend: "codex",
        threadId: "thread-1",
        transition: buildTransition({
          id: `entry-${index}`,
          occurredAt: 1000 + index,
        }),
      });
    }

    const overlay = await store.getThreadOverlayState({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(overlay?.permissionTransitionLog).toHaveLength(100);
    expect(overlay?.permissionTransitionLog?.[0]?.id).toBe("entry-1");
    expect(overlay?.permissionTransitionLog?.[99]?.id).toBe("entry-100");
  });

  it("does NOT persist queued execution-mode fields across reopen", async () => {
    const { dbPath, tempDir } = createTempStateDb(
      "pwragent-permission-transitions-test-",
    );
    stateDb.close();
    stateDb = StateDb.open(dbPath);
    store = new SqliteOverlayStore(stateDb);

    try {
      // Seed an overlay with executionMode + a transition log entry, then
      // simulate the registry-memory queue by writing the queue fields
      // through setThreadExecutionMode + a side-channel manipulation that
      // we'd never do in real code — except we DON'T have a public
      // setter for queue fields, so the only way to verify persistence
      // semantics is to confirm the ThreadOverlayState read does not
      // resurrect queue fields after reopen, even when an
      // appendPermissionTransition has happened in between.
      await store.setThreadExecutionMode({
        backend: "codex",
        threadId: "thread-1",
        executionMode: "default",
      });
      await store.appendPermissionTransition({
        backend: "codex",
        threadId: "thread-1",
        transition: buildTransition({ id: "entry-1", status: "applied" }),
      });
      stateDb.close();

      const reopened = StateDb.open(dbPath);
      const reopenedStore = new SqliteOverlayStore(reopened);
      try {
        const overlay = await reopenedStore.getThreadOverlayState({
          backend: "codex",
          threadId: "thread-1",
        });
        // Transition log persists.
        expect(overlay?.permissionTransitionLog).toEqual([
          buildTransition({ id: "entry-1", status: "applied" }),
        ]);
        // Queue fields, even if they leaked into the in-memory state at
        // some point, are never serialized — they reset to undefined on
        // reopen.
        expect(overlay?.queuedExecutionMode).toBeUndefined();
        expect(overlay?.queuedExecutionModeAt).toBeUndefined();
      } finally {
        reopened.close();
      }
    } finally {
      stateDb.close();
      removeTempStateDbDir(tempDir);
      stateDb = openInMemoryStateDb();
      store = new SqliteOverlayStore(stateDb);
    }
  });

  it("scopes the log per (backend, threadId)", async () => {
    await store.appendPermissionTransition({
      backend: "codex",
      threadId: "thread-1",
      transition: buildTransition({ id: "codex-1" }),
    });
    await store.appendPermissionTransition({
      backend: "acp:grok",
      threadId: "thread-1",
      transition: buildTransition({ id: "grok-1" }),
    });

    const codex = await store.getThreadOverlayState({
      backend: "codex",
      threadId: "thread-1",
    });
    const grok = await store.getThreadOverlayState({
      backend: "acp:grok",
      threadId: "thread-1",
    });

    expect(codex?.permissionTransitionLog?.map((entry) => entry.id)).toEqual([
      "codex-1",
    ]);
    expect(grok?.permissionTransitionLog?.map((entry) => entry.id)).toEqual([
      "grok-1",
    ]);
  });

  it("repairs a stale ACP overlay from authoritative session metadata", async () => {
    await store.setThreadExecutionMode({
      backend: "acp:grok",
      threadId: "thread-1",
      executionMode: "default",
      updatedAt: 1000,
    });
    const thread: AppServerThreadSummary = {
      id: "thread-1",
      title: "Grok thread",
      titleSource: "explicit",
      source: "acp:grok",
      linkedDirectories: [],
      updatedAt: 2000,
      executionMode: "full-access",
    };

    const snapshot = await store.reconcileNavigationSnapshot({
      backend: "acp:grok",
      fetchedAt: 2000,
      threads: [thread],
    });

    expect(snapshot.threads[0]?.executionMode).toBe("full-access");
    await expect(
      store.getThreadOverlayState({
        backend: "acp:grok",
        threadId: "thread-1",
      }),
    ).resolves.toMatchObject({
      executionMode: "full-access",
    });
  });

  it("does not replace a newer ACP mode with an older navigation snapshot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2000);
    await store.setThreadExecutionMode({
      backend: "acp:grok",
      threadId: "thread-1",
      executionMode: "full-access",
    });
    const staleThread: AppServerThreadSummary = {
      id: "thread-1",
      title: "Grok thread",
      titleSource: "explicit",
      source: "acp:grok",
      linkedDirectories: [],
      updatedAt: 1000,
      executionMode: "default",
    };

    const snapshot = await store.reconcileNavigationSnapshot({
      backend: "acp:grok",
      fetchedAt: 3000,
      threads: [staleThread],
    });

    expect(snapshot.threads[0]?.executionMode).toBe("full-access");
    await expect(
      store.getThreadOverlayState({
        backend: "acp:grok",
        threadId: "thread-1",
      }),
    ).resolves.toMatchObject({
      executionMode: "full-access",
    });
  });
});
