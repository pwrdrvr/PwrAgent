import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AppServerThreadActivityEntry,
  AppServerThreadReplay,
} from "@pwragent/shared/contracts/normalized-app-server";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { conditionalThreadRead } from "../app-server/conditional-thread-read";
import { readThreadForPeer } from "../federation/federation-owner-thread-reads";
import {
  materializeFederationThreadRead,
  projectFederationThreadRead,
} from "../federation/federation-thread-read";
import {
  resetDesktopOverlayStoreForTests,
  setDesktopOverlayStoreForTests,
} from "../storage/desktop-overlay-store";
import * as appState from "../state/app-state";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

let db: StateDb;
let tempDir: string;

beforeEach(() => {
  const fixture = createTempStateDb("acp-deferred-activity-");
  tempDir = fixture.tempDir;
  db = StateDb.open(fixture.dbPath);
  vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
});

afterEach(() => {
  resetDesktopOverlayStoreForTests();
  vi.restoreAllMocks();
  db.close();
  removeTempStateDbDir(tempDir);
});

function buildStubCodexClient() {
  return {
    close: vi.fn(async () => undefined),
    getStatus: vi.fn(() => "running"),
    listThreads: vi.fn(async () => []),
    onNotification: vi.fn(() => () => undefined),
    onServerRequest: vi.fn(() => () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    readThread: vi.fn(async () => ({
      entries: [],
      messages: [],
      pagination: { supportsPagination: true, hasPreviousPage: false },
      threadStatus: "idle" as const,
    })),
  };
}

describe("ACP/Antigravity deferred activity details over Federation", () => {
  it("defers large completed Antigravity activities (including in active turns) and hydrates them on demand", async () => {
    const store = new SqliteOverlayStore(db);
    setDesktopOverlayStoreForTests(store);

    const largeOutput = "PASS test line\n".repeat(400);
    const activeTurn = {
      id: "pending:ag-thread-1:1700000000000",
      status: "in_progress" as const,
      startedAt: 1700000000000,
    };
    const completedActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "call_15855702195294638312",
      summary: "Run verification suite",
      status: "completed",
      createdAt: 1700000001000,
      turn: activeTurn,
      details: [{
        id: "call_15855702195294638312",
        kind: "command",
        label: "Run verification suite",
        command: {
          displayCommand: "pnpm test",
          rawCommand: "pnpm test",
          output: largeOutput,
        },
      }],
    };
    const streamingActivity: AppServerThreadActivityEntry = {
      type: "activity",
      id: "call_in_progress",
      summary: "Still running",
      status: "in_progress",
      createdAt: 1700000002000,
      turn: activeTurn,
      details: [{
        id: "call_in_progress",
        kind: "command",
        label: "Still running",
        command: {
          displayCommand: "pnpm build",
          rawCommand: "pnpm build",
          output: largeOutput,
        },
      }],
    };
    const replay: AppServerThreadReplay = {
      entries: [
        { type: "message", id: "user-1", role: "user", text: "Run checks", turn: activeTurn },
        completedActivity,
        streamingActivity,
      ],
      messages: [{ id: "user-1", role: "user", text: "Run checks" }],
      pagination: { supportsPagination: true, hasPreviousPage: false },
      threadStatus: "active",
    };

    const registry = createDesktopBackendRegistry({
      codexClient: buildStubCodexClient() as never,
      overlayStore: store,
      messagingStore: null,
    });
    const internals = registry as unknown as {
      acpBackend: {
        getSession: (backendId: string, sessionId: string) => unknown;
        readReplay: (backendId: string, sessionId: string) => Promise<AppServerThreadReplay>;
      };
    };
    vi.spyOn(internals.acpBackend, "getSession").mockReturnValue({
      sessionId: "ag-thread-1",
      backendId: "acp:antigravity",
      cwd: "/tmp/workspace",
      status: "active",
      createdAt: "2026-12-07T20:00:00.000Z",
      updatedAt: "2026-12-07T20:01:00.000Z",
    });
    const readReplaySpy = vi.spyOn(internals.acpBackend, "readReplay").mockResolvedValue(replay);

    const transcriptPage = await readThreadForPeer(registry, {
      backend: "acp:antigravity",
      threadId: "ag-thread-1",
      display: { resource: "transcript", deferActivityDetails: true, deferReasoningBodies: true },
      viewOnly: true,
    });
    const wire = projectFederationThreadRead(conditionalThreadRead(transcriptPage, ""));
    const materialized = materializeFederationThreadRead(wire);

    const deferredEntry = materialized.replay.entries.find(
      (entry): entry is AppServerThreadActivityEntry =>
        entry.type === "activity" && entry.id === completedActivity.id,
    );
    const liveEntry = materialized.replay.entries.find(
      (entry): entry is AppServerThreadActivityEntry =>
        entry.type === "activity" && entry.id === streamingActivity.id,
    );
    expect(deferredEntry?.detailsRef).toMatchObject({
      backend: "acp:antigravity",
      threadId: "ag-thread-1",
      turnId: activeTurn.id,
      entryId: completedActivity.id,
    });
    expect(deferredEntry?.details[0]?.command?.output).toBeUndefined();
    expect(liveEntry?.detailsRef).toBeUndefined();
    expect(liveEntry?.details[0]?.command?.output).toBe(largeOutput);

    // Hydrate the deferred activity on demand via display.resource = "activity"
    const hydrated = await readThreadForPeer(registry, {
      backend: "acp:antigravity",
      threadId: "ag-thread-1",
      display: {
        resource: "activity",
        activity: {
          turnId: deferredEntry!.detailsRef!.turnId,
          entryId: deferredEntry!.detailsRef!.entryId,
        },
      },
      viewOnly: true,
    });
    expect(hydrated.replay.entries).toHaveLength(1);
    const restored = hydrated.replay.entries[0] as AppServerThreadActivityEntry;
    expect(restored.id).toBe(completedActivity.id);
    expect(restored.detailsRef).toBeUndefined();
    expect(restored.details[0]?.command?.output).toBe(largeOutput);

    // Even if a cold reload re-infers the turn ID (pending: -> inferred:), unique entryId still resolves.
    readReplaySpy.mockResolvedValue({
      ...replay,
      entries: replay.entries.map((entry) => ({
        ...entry,
        turn: { id: "inferred:user-1", status: "completed" as const },
      })),
    });
    const hydratedAfterReload = await readThreadForPeer(registry, {
      backend: "acp:antigravity",
      threadId: "ag-thread-1",
      display: {
        resource: "activity",
        activity: {
          turnId: activeTurn.id,
          entryId: completedActivity.id,
        },
      },
      viewOnly: true,
    });
    expect((hydratedAfterReload.replay.entries[0] as AppServerThreadActivityEntry).details[0]?.command?.output).toBe(largeOutput);

    // Missing entry produces a clean reload error.
    await expect(
      readThreadForPeer(registry, {
        backend: "acp:antigravity",
        threadId: "ag-thread-1",
        display: {
          resource: "activity",
          activity: { turnId: activeTurn.id, entryId: "call_missing" },
        },
        viewOnly: true,
      }),
    ).rejects.toThrow(/Activity details are no longer available/);
  });

  it.each([
    "acp:gemini",
    "acp:grok",
    "acp:kimi",
    "acp:qwen",
  ] as const)("defers and hydrates activity details on demand for %s", async (backend) => {
    const store = new SqliteOverlayStore(db);
    setDesktopOverlayStoreForTests(store);

    const largeOutput = `${backend} command output line\n`.repeat(300);
    const turn = {
      id: `pending:${backend}:1`,
      status: "completed" as const,
      startedAt: 1700000000000,
      completedAt: 1700000005000,
    };
    const activity: AppServerThreadActivityEntry = {
      type: "activity",
      id: `call_${backend.slice(4)}_1`,
      summary: "Run check",
      status: "completed",
      createdAt: 1700000001000,
      turn,
      details: [{
        id: `call_${backend.slice(4)}_1:detail`,
        kind: "command",
        label: "Run check",
        command: {
          displayCommand: "pnpm test",
          rawCommand: "pnpm test",
          output: largeOutput,
        },
      }],
    };
    const replay: AppServerThreadReplay = {
      entries: [activity],
      messages: [],
      pagination: { supportsPagination: true, hasPreviousPage: false },
      threadStatus: "idle",
    };

    const registry = createDesktopBackendRegistry({
      codexClient: buildStubCodexClient() as never,
      overlayStore: store,
      messagingStore: null,
    });
    const acpBackend = (registry as unknown as {
      acpBackend: {
        getSession: (backendId: string, sessionId: string) => unknown;
        readReplay: (backendId: string, sessionId: string) => Promise<AppServerThreadReplay>;
      };
    }).acpBackend;
    vi.spyOn(acpBackend, "getSession").mockReturnValue({
      sessionId: `thread-${backend.slice(4)}`,
      backendId: backend,
      cwd: "/tmp/project",
      status: "idle",
      createdAt: "2026-12-07T20:00:00.000Z",
      updatedAt: "2026-12-07T20:01:00.000Z",
    });
    vi.spyOn(acpBackend, "readReplay").mockResolvedValue(replay);

    const initial = await readThreadForPeer(registry, {
      backend,
      threadId: `thread-${backend.slice(4)}`,
      display: { resource: "transcript", deferActivityDetails: true, deferReasoningBodies: true },
      viewOnly: true,
    });
    const deferred = initial.replay.entries[0] as AppServerThreadActivityEntry;
    expect(deferred.detailsRef).toMatchObject({
      backend,
      threadId: `thread-${backend.slice(4)}`,
      turnId: turn.id,
      entryId: activity.id,
    });
    expect(deferred.details[0]?.command?.output).toBeUndefined();

    const hydrated = await readThreadForPeer(registry, {
      backend,
      threadId: `thread-${backend.slice(4)}`,
      display: {
        resource: "activity",
        activity: {
          turnId: deferred.detailsRef!.turnId,
          entryId: deferred.detailsRef!.entryId,
        },
      },
      viewOnly: true,
    });
    expect(hydrated.replay.entries).toHaveLength(1);
    expect((hydrated.replay.entries[0] as AppServerThreadActivityEntry).details[0]?.command?.output).toBe(largeOutput);
  });
});
