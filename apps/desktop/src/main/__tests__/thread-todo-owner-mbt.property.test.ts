import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind, AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { AcpSessionStore } from "@pwragent/sqlite-storage/acp-session-store";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { MockBackendClient } from "./helpers/backend-registry-fixture";

const harness = vi.hoisted(() => ({
  cards: [] as ThreadTodo[],
  registry: undefined as ReturnType<typeof createDesktopBackendRegistry> | undefined,
  overlayStore: undefined as SqliteOverlayStore | undefined,
}));

vi.mock("../app-server/backend-registry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app-server/backend-registry")>();
  return {
    ...actual,
    getDesktopBackendRegistry: () => {
      if (!harness.registry) throw new Error("Test registry not installed.");
      return harness.registry;
    },
  };
});
vi.mock("../storage/desktop-overlay-store", () => ({
  getDesktopOverlayStore: () => {
    if (!harness.overlayStore) throw new Error("Test overlay store not installed.");
    return harness.overlayStore;
  },
}));
vi.mock("../thread-todos/thread-todo-runtime", () => ({
  getThreadTodoService: () => ({
    list: (request: { backend?: AppServerBackendKind; threadId?: string; status?: string } = {}) =>
      harness.cards.filter((card) =>
        (!request.backend || card.backend === request.backend)
        && (!request.threadId || card.threadId === request.threadId)
        && (!request.status || request.status === "all" || card.status === request.status)),
    withDispatchDefaults: async (todos: ThreadTodo[]) => todos,
    mergeMethodPreferences: () => ({}),
  }),
  listThreadTodoProjects: vi.fn(),
  listThreadTodoProjectCandidates: vi.fn(),
  raiseThreadTodoPlan: vi.fn(),
  setThreadTodoProject: vi.fn(),
  getThreadTodoFeed: vi.fn(),
}));
vi.mock("../thread-reviews/thread-review-runtime", () => ({
  getThreadReviewService: () => ({ list: () => [] }),
}));

import { localThreadTodoOperations } from "../thread-todos/thread-todo-operations";

const CLAUDE_ID = "00000000-0000-4000-8000-000000000101";
const CODEX_ID = "codex-mbt-1";
const ACP_ID = "acp-mbt-1";

type TargetBackend = "codex" | "claude" | "acp:grok";

type Command =
  | { kind: "rename"; name: string }
  | { kind: "overlayTitle"; name: string }
  | { kind: "providerCatchUp" }
  | { kind: "archive" }
  | { kind: "unarchive" }
  | { kind: "tombstone" }
  | { kind: "clearTombstone" }
  | { kind: "setManaged"; managed: boolean; grouped: boolean }
  | { kind: "pendingStart"; title: string }
  | { kind: "clearPendingStart" }
  | { kind: "warmCache"; variant: "all" | "codex" | "claude" | "filtered" | "limited" | "resolveThread" | "incomplete" | "incompleteSidebar" }
  | { kind: "invalidateCache" }
  | { kind: "check" };

type Scenario = {
  backend: TargetBackend;
  listingLags: boolean;
  startsPending: boolean;
  commands: Command[];
};

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("rename" as const), name: fc.constantFrom("Alpha", "Beta", "Gamma") }),
  fc.record({ kind: fc.constant("overlayTitle" as const), name: fc.constantFrom("Overlay One", "Overlay Two") }),
  fc.constant({ kind: "providerCatchUp" as const }),
  fc.constant({ kind: "archive" as const }),
  fc.constant({ kind: "unarchive" as const }),
  fc.constant({ kind: "tombstone" as const }),
  fc.constant({ kind: "clearTombstone" as const }),
  fc.record({ kind: fc.constant("setManaged" as const), managed: fc.boolean(), grouped: fc.boolean() }),
  fc.record({ kind: fc.constant("pendingStart" as const), title: fc.constantFrom("Pending Title", "Starter") }),
  fc.constant({ kind: "clearPendingStart" as const }),
  fc.record({
    kind: fc.constant("warmCache" as const),
    variant: fc.constantFrom(
      "all" as const,
      "codex" as const,
      "claude" as const,
      "filtered" as const,
      "limited" as const,
      "resolveThread" as const,
      "incomplete" as const,
      "incompleteSidebar" as const,
    ),
  }),
  fc.constant({ kind: "invalidateCache" as const }),
  fc.constant({ kind: "check" as const }),
);

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  backend: fc.constantFrom<TargetBackend>("codex", "claude", "acp:grok"),
  listingLags: fc.boolean(),
  startsPending: fc.boolean(),
  commands: fc.array(commandArb, { minLength: 1, maxLength: 18, size: "max" }),
});

function threadIdFor(backend: TargetBackend): string {
  return backend === "claude" ? CLAUDE_ID : backend === "codex" ? CODEX_ID : ACP_ID;
}

async function replay(scenario: Scenario): Promise<void> {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "pwragent-todo-mbt-"));
  const state = StateDb.open(":memory:");
  const overlayStore = new SqliteOverlayStore(state);
  const acpSessionStore = new AcpSessionStore(state);
  const claudeStore = new ClaudeSessionStore(path.join(tempDir, "claude-sessions"));
  const threadId = threadIdFor(scenario.backend);

  // Ground-truth provider & overlay model state.
  // Codex threads start with a derived prompt title (not a competing explicit rename).
  let activeOnProvider = !(scenario.backend === "codex" && scenario.startsPending);
  let everArchived = false;
  let everRenamed = false;
  let providerListedTitle = "Initial prompt";
  let providerListedSource: "derived" | "explicit" = "derived";
  let expectedTitle = "Initial prompt";
  let overlayTitle: string | undefined;
  let tombstoned = false;
  let managed = false;
  let grouped = false;
  let pendingTitle: string | undefined = scenario.backend === "codex" && scenario.startsPending
    ? "Initial prompt"
    : undefined;
  let codexFailing = false;

  const codexClient = new MockBackendClient({
    threads: [],
  });
  vi.spyOn(codexClient, "listThreads").mockImplementation(async (params) => {
    if (codexFailing) throw new Error("Transient Codex list failure");
    if (params?.archived) return [];
    const rows: AppServerThreadSummary[] = [
      {
        id: "codex-other",
        source: "codex",
        title: "Other Codex",
        titleSource: "explicit",
        createdAt: 1,
        updatedAt: 50,
        linkedDirectories: [],
      },
    ];
    if (scenario.backend === "codex" && activeOnProvider) {
      rows.push({
        id: CODEX_ID,
        source: "codex",
        title: providerListedTitle,
        titleSource: providerListedSource,
        createdAt: 1,
        updatedAt: 100,
        linkedDirectories: [],
      });
    }
    return rows;
  });

  const registry = createDesktopBackendRegistry({
    codexClient,
    overlayStore,
    acpSessionStore,
    providerThreadSnapshotStore: null,
    retainedOwnerThreadStorage: null,
    messagingStore: null,
    threadTitleGenerationService: null,
    pdfToolMcpServer: null,
    resolveCodexRuntimeCommand: async () => ({ command: "/fixture/codex" }),
    discoverLocalAcpAgents: async () => [],
    claudeBackendOptions: { store: claudeStore },
  });
  harness.registry = registry;
  harness.overlayStore = overlayStore;

  const upsertOverlay = state.raw.prepare(
    "INSERT OR REPLACE INTO threads(thread_id, payload) VALUES (?, ?)",
  );
  const deleteOverlay = state.raw.prepare(
    "DELETE FROM threads WHERE thread_id = ?",
  );

  const writeAcp = () => {
    acpSessionStore.upsertSession({
      backendId: "acp:grok",
      sessionId: ACP_ID,
      title: expectedTitle,
      executionMode: "default",
      status: "idle",
      createdAt: 1,
      updatedAt: 100,
      ...(activeOnProvider ? {} : { archivedAt: 200 }),
    });
  };
  const writeClaude = async () => {
    await claudeStore.save({
      thread: {
        id: CLAUDE_ID,
        source: "claude",
        title: expectedTitle,
        titleSource: "explicit",
        createdAt: 1,
        updatedAt: 100,
        ...(activeOnProvider ? {} : { archivedAt: 200 }),
        linkedDirectories: [],
      },
      cwd: "/workspace",
    });
  };

  if (scenario.backend === "acp:grok") writeAcp();
  if (scenario.backend === "claude") await writeClaude();
  if (scenario.backend === "codex" && scenario.startsPending) {
    (registry as unknown as { pendingStartedThreads: Map<string, AppServerThreadSummary> })
      .pendingStartedThreads.set(buildThreadIdentityKey("codex", CODEX_ID), {
        id: CODEX_ID,
        source: "codex",
        title: "Initial prompt",
        titleSource: "derived",
        createdAt: 1,
        updatedAt: 100,
        linkedDirectories: [],
      });
  }

  const card: ThreadTodo = {
    id: "todo-1",
    backend: scenario.backend,
    threadId,
    kind: "reminder",
    status: "open",
    title: "Check owner",
    createdAt: 10,
    updatedAt: 10,
  };
  harness.cards = [card];

  const emitBackendNotification = async (backend: TargetBackend, notification: Parameters<typeof codexClient.emit>[0]) => {
    if (backend === "codex") {
      await codexClient.emit(notification);
    } else {
      await (registry as unknown as {
        emit(event: { backend: AppServerBackendKind; notification: unknown }): Promise<void>;
      }).emit({ backend, notification });
    }
  };

  const syncOverlay = () => {
    const childKey = buildThreadIdentityKey(scenario.backend, threadId);
    if (managed) {
      upsertOverlay.run("codex:mbt-parent", JSON.stringify({
        backend: "codex",
        threadId: "mbt-parent",
        extraLinkedDirectories: [],
        subAgents: [{ monitorId: "worker", monitorThreadId: threadId, backend: scenario.backend }],
      }));
    } else {
      state.raw.exec("DELETE FROM thread_sub_agents;");
      deleteOverlay.run("codex:mbt-parent");
    }

    const storageKey = scenario.backend === "acp:grok" ? `acp%3Agrok:${threadId}` : childKey;
    const payload: Record<string, unknown> = {
      backend: scenario.backend,
      threadId,
      extraLinkedDirectories: [],
    };
    if (scenario.backend === "codex" && tombstoned) {
      payload.archiveTombstonedAt = 999;
    }
    if (scenario.backend === "codex" && overlayTitle !== undefined) {
      payload.title = overlayTitle;
      payload.titleSource = "explicit";
    }
    if (grouped) {
      payload.handoffOrigin = {
        groupingMode: "subthread",
        sourceBackend: "codex",
        sourceThreadId: "mbt-parent",
        seedMode: "clean",
        createdAt: 1,
        workspace: { mode: "none", git: { kind: "none" } },
      };
    }
    if (Object.keys(payload).length > 3) {
      upsertOverlay.run(storageKey, JSON.stringify(payload));
    } else {
      deleteOverlay.run(storageKey);
    }
  };

  const check = async (label: string) => {
    const actual = await localThreadTodoOperations.listTodos({
      status: "open",
      backend: scenario.backend,
      threadId,
    });
    const fullOracle = await localThreadTodoOperations.listTodos({
      status: "open",
    });

    const isManagedHidden = managed && !grouped;
    const isCodexTombstoned = scenario.backend === "codex" && tombstoned;
    const isActive = scenario.backend === "codex"
      ? (activeOnProvider || pendingTitle !== undefined) && !isCodexTombstoned
      : activeOnProvider;
    const expectedVisible = isActive && !isManagedHidden;

    // Single-thread path MUST match full-inventory unscoped path!
    expect({
      label,
      singleThread: actual.todos.map((t) => [t.id, t.threadTitle]),
    }).toEqual({
      label,
      singleThread: fullOracle.todos.map((t) => [t.id, t.threadTitle]),
    });

    if (!expectedVisible) {
      expect({ label, todos: actual.todos }).toEqual({ label, todos: [] });
    } else {
      expect({
        label,
        count: actual.todos.length,
        title: actual.todos[0]?.threadTitle,
      }).toEqual({
        label,
        count: 1,
        title: expectedTitle,
      });
    }
  };

  try {
    for (const [index, cmd] of scenario.commands.entries()) {
      const step = `${index}:${cmd.kind}`;
      switch (cmd.kind) {
        case "rename": {
          if (!activeOnProvider && pendingTitle === undefined) continue;
          // Exclude competing explicit provider titles when modeling a lagging listing
          // (withObservedThreadName intentionally lets a different explicit provider name win).
          if (scenario.backend === "codex" && scenario.listingLags && providerListedSource === "explicit") continue;
          everRenamed = true;
          expectedTitle = cmd.name;
          if (scenario.backend === "codex") {
            if (overlayTitle !== undefined) {
              overlayTitle = cmd.name;
              syncOverlay();
            }
            if (!scenario.listingLags) {
              providerListedTitle = cmd.name;
              providerListedSource = "explicit";
            }
            await codexClient.emit({
              method: "thread/name/updated",
              params: { threadId: CODEX_ID, threadName: cmd.name, titleSource: "explicit" },
            });
          } else if (scenario.backend === "claude") {
            await writeClaude();
            await emitBackendNotification("claude", {
              method: "thread/name/updated",
              params: { threadId: CLAUDE_ID, threadName: cmd.name, titleSource: "explicit" },
            });
          } else {
            writeAcp();
            await emitBackendNotification("acp:grok", {
              method: "thread/name/updated",
              params: { threadId: ACP_ID, threadName: cmd.name, titleSource: "explicit" },
            });
          }
          break;
        }
        case "overlayTitle": {
          if (scenario.backend !== "codex" || (!activeOnProvider && pendingTitle === undefined)) continue;
          if (scenario.listingLags && providerListedSource === "explicit") continue;
          // Simulate an overlay title written alongside a Codex rename.
          everRenamed = true;
          overlayTitle = cmd.name;
          syncOverlay();
          if (!scenario.listingLags) {
            providerListedTitle = cmd.name;
            providerListedSource = "explicit";
          }
          await codexClient.emit({
            method: "thread/name/updated",
            params: { threadId: CODEX_ID, threadName: cmd.name, titleSource: "explicit" },
          });
          expectedTitle = cmd.name;
          break;
        }
        case "providerCatchUp": {
          if (scenario.backend !== "codex") continue;
          if (pendingTitle !== undefined && !activeOnProvider) {
            activeOnProvider = true;
            providerListedTitle = pendingTitle;
            providerListedSource = everRenamed ? "explicit" : "derived";
          }
          if (everRenamed) {
            providerListedTitle = expectedTitle;
            providerListedSource = "explicit";
          }
          break;
        }
        case "archive": {
          if (!activeOnProvider) continue;
          activeOnProvider = false;
          everArchived = true;
          if (scenario.backend === "codex") {
            pendingTitle = undefined;
            (registry as unknown as { pendingStartedThreads: Map<string, AppServerThreadSummary> })
              .pendingStartedThreads.delete(buildThreadIdentityKey("codex", CODEX_ID));
            await codexClient.emit({ method: "thread/archived", params: { threadId: CODEX_ID } });
          } else if (scenario.backend === "claude") {
            await writeClaude();
            await emitBackendNotification("claude", { method: "thread/archived", params: { threadId: CLAUDE_ID } });
          } else {
            writeAcp();
            await emitBackendNotification("acp:grok", { method: "thread/archived", params: { threadId: ACP_ID } });
          }
          break;
        }
        case "unarchive": {
          if (activeOnProvider || !everArchived) continue;
          activeOnProvider = true;
          tombstoned = false;
          if (scenario.backend === "codex") {
            await codexClient.emit({ method: "thread/unarchived", params: { threadId: CODEX_ID } });
          } else if (scenario.backend === "claude") {
            await writeClaude();
            await emitBackendNotification("claude", { method: "thread/unarchived", params: { threadId: CLAUDE_ID } });
          } else {
            writeAcp();
            await emitBackendNotification("acp:grok", { method: "thread/unarchived", params: { threadId: ACP_ID } });
          }
          break;
        }
        case "tombstone": {
          if (scenario.backend !== "codex") continue;
          tombstoned = true;
          syncOverlay();
          // Real tombstone writes occur inside archiveThread, which invalidates the thread list cache.
          (registry as unknown as { invalidateThreadListCache(backend?: AppServerBackendKind): void })
            .invalidateThreadListCache("codex");
          break;
        }
        case "clearTombstone": {
          if (scenario.backend !== "codex") continue;
          tombstoned = false;
          syncOverlay();
          (registry as unknown as { invalidateThreadListCache(backend?: AppServerBackendKind): void })
            .invalidateThreadListCache("codex");
          break;
        }
        case "setManaged": {
          managed = cmd.managed;
          grouped = cmd.grouped;
          syncOverlay();
          break;
        }
        case "pendingStart": {
          // Only a brand-new thread not yet listed on the provider enters pendingStartedThreads.
          if (scenario.backend !== "codex" || activeOnProvider || pendingTitle !== undefined || everArchived || everRenamed) continue;
          pendingTitle = cmd.title;
          expectedTitle = overlayTitle ?? cmd.title;
          (registry as unknown as { pendingStartedThreads: Map<string, AppServerThreadSummary> })
            .pendingStartedThreads.set(buildThreadIdentityKey("codex", CODEX_ID), {
              id: CODEX_ID,
              source: "codex",
              title: cmd.title,
              titleSource: "derived",
              createdAt: 1,
              updatedAt: 100,
              linkedDirectories: [],
            });
          break;
        }
        case "clearPendingStart": {
          if (scenario.backend !== "codex" || pendingTitle === undefined) continue;
          pendingTitle = undefined;
          (registry as unknown as { pendingStartedThreads: Map<string, AppServerThreadSummary> })
            .pendingStartedThreads.delete(buildThreadIdentityKey("codex", CODEX_ID));
          (registry as unknown as { invalidateThreadListCache(backend?: AppServerBackendKind): void })
            .invalidateThreadListCache("codex");
          break;
        }
        case "warmCache": {
          if (cmd.variant === "all") {
            await registry.listThreads({ callerReason: "navigation-snapshot", enrichDirectories: true });
          } else if (cmd.variant === "codex") {
            await registry.listThreads({ backend: "codex", enrichDirectories: false });
          } else if (cmd.variant === "claude") {
            await registry.listThreads({ backend: "claude" });
          } else if (cmd.variant === "filtered") {
            await registry.listThreads({ backend: "codex", filter: "Other", enrichDirectories: false });
          } else if (cmd.variant === "limited") {
            await registry.listThreads({ backend: "codex", limit: 1, enrichDirectories: false });
          } else if (cmd.variant === "resolveThread") {
            await registry.resolveThread({ backend: "codex", threadId: "codex-other" });
          } else if (cmd.variant === "incomplete") {
            codexFailing = true;
            await registry.listThreads({ backend: "codex", enrichDirectories: false }).catch(() => []);
            codexFailing = false;
            await registry.listThreads({ callerReason: "navigation-snapshot", enrichDirectories: true });
          } else if (cmd.variant === "incompleteSidebar") {
            codexFailing = true;
            await registry.listThreads({ callerReason: "navigation-snapshot", enrichDirectories: true }).catch(() => []);
            codexFailing = false;
            await registry.listThreads({ backend: "codex", enrichDirectories: false, forceRefresh: true });
          }
          break;
        }
        case "invalidateCache": {
          await codexClient.emit({
            method: "turn/completed",
            params: { threadId: "codex-other", turnId: "t-1", turn: { id: "t-1", status: "completed", output: [] } },
          });
          break;
        }
        case "check": {
          await check(step);
          break;
        }
      }
    }
    await check("final");
  } finally {
    harness.registry = undefined;
    harness.overlayStore = undefined;
    harness.cards = [];
    vi.restoreAllMocks();
    await registry.close();
    state.close();
    rmSync(tempDir, { recursive: true, force: true });
  }
}

describe("To-do owner resolution cross-layer MBT", () => {
  // Pinned counterexample from MBT run #2: once a newer complete Codex inventory
  // succeeds, older incomplete cache entries from an earlier transient failure must
  // not keep hiding recovered Codex threads across listing variants.
  it.each(["incomplete", "incompleteSidebar"] as const)(
    "recovers superseded incomplete Codex cache entries (%s)",
    async (variant) => {
      await replay({
        backend: "codex",
        listingLags: false,
        startsPending: false,
        commands: [{ kind: "warmCache", variant }],
      });
    },
  );

  // Guard against defeating INCOMPLETE_THREAD_LIST_REUSE_WINDOW_MS while Codex stays down.
  it("preserves incomplete-list backoff without hammering Codex during an active outage", async () => {
    const state = StateDb.open(":memory:");
    const overlayStore = new SqliteOverlayStore(state);
    const codexClient = new MockBackendClient({ threads: [] });
    const listSpy = vi.spyOn(codexClient, "listThreads").mockRejectedValue(new Error("codex unavailable"));
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      providerThreadSnapshotStore: null,
      retainedOwnerThreadStorage: null,
      messagingStore: null,
      threadTitleGenerationService: null,
      pdfToolMcpServer: null,
      discoverLocalAcpAgents: async () => [],
      resolveCodexRuntimeCommand: async () => ({ command: "/fixture/codex" }),
    });
    harness.registry = registry;
    harness.overlayStore = overlayStore;
    try {
      await registry.listThreads({ callerReason: "navigation-snapshot", enrichDirectories: true }).catch(() => []);
      const callsAfterInitialFailure = listSpy.mock.calls.length;
      expect(callsAfterInitialFailure).toBeGreaterThan(0);

      harness.cards = [{
        id: "todo-outage",
        backend: "codex",
        threadId: CODEX_ID,
        kind: "reminder",
        status: "open",
        title: "Wait for recovery",
        createdAt: 10,
        updatedAt: 10,
      }];

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const single = await localThreadTodoOperations.listTodos({
          status: "open",
          backend: "codex",
          threadId: CODEX_ID,
        });
        expect(single.todos).toEqual([]);
      }
      expect(listSpy.mock.calls.length).toBe(callsAfterInitialFailure);
    } finally {
      harness.registry = undefined;
      harness.overlayStore = undefined;
      harness.cards = [];
      vi.restoreAllMocks();
      await registry.close();
      state.close();
    }
  });

  // Pinned regression for Wiggle #3: a stale explicit overlay title on a pending
  // Codex thread must not override an unacknowledged local rename event.
  it("preserves an unacknowledged local rename over a stale explicit overlay title on a pending Codex thread", async () => {
    const state = StateDb.open(":memory:");
    const overlayStore = new SqliteOverlayStore(state);
    const codexClient = new MockBackendClient({ threads: [] });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      providerThreadSnapshotStore: null,
      retainedOwnerThreadStorage: null,
      messagingStore: null,
      threadTitleGenerationService: null,
      pdfToolMcpServer: null,
      discoverLocalAcpAgents: async () => [],
    });
    harness.registry = registry;
    harness.overlayStore = overlayStore;
    try {
      await codexClient.emit({
        method: "thread/name/updated",
        params: { threadId: CODEX_ID, threadName: "Latest Operator Rename", titleSource: "explicit" },
      });
      state.raw.prepare("INSERT OR REPLACE INTO threads(thread_id, payload) VALUES (?, ?)").run(
        `codex:${CODEX_ID}`,
        JSON.stringify({
          backend: "codex",
          threadId: CODEX_ID,
          extraLinkedDirectories: [],
          title: "Stale Overlay Explicit",
          titleSource: "explicit",
        }),
      );
      (registry as unknown as { pendingStartedThreads: Map<string, AppServerThreadSummary> })
        .pendingStartedThreads.set(buildThreadIdentityKey("codex", CODEX_ID), {
          id: CODEX_ID,
          source: "codex",
          title: "Starter",
          titleSource: "derived",
          createdAt: 1,
          updatedAt: 100,
          linkedDirectories: [],
        });
      harness.cards = [{
        id: "todo-pending-rename",
        backend: "codex",
        threadId: CODEX_ID,
        kind: "reminder",
        status: "open",
        title: "Check pending rename",
        createdAt: 10,
        updatedAt: 10,
      }];

      const response = await localThreadTodoOperations.listTodos({
        status: "open",
        backend: "codex",
        threadId: CODEX_ID,
      });
      expect(response.todos.map((todo) => todo.threadTitle)).toEqual(["Latest Operator Rename"]);
    } finally {
      harness.registry = undefined;
      harness.overlayStore = undefined;
      harness.cards = [];
      vi.restoreAllMocks();
      await registry.close();
      state.close();
    }
  });

  // Pinned regression for lingering pendingStartedThreads (e.g. forked threads waiting
  // on cwd sync) after the provider has already reported a newer title and cache cleared.
  it("projects the remembered provider title over a lingering non-explicit pending placeholder after cache invalidation", async () => {
    const state = StateDb.open(":memory:");
    const overlayStore = new SqliteOverlayStore(state);
    const codexClient = new MockBackendClient({
      threads: [{
        id: CODEX_ID,
        source: "codex",
        title: "Provider Learned Title",
        titleSource: "derived",
        createdAt: 1,
        updatedAt: 100,
        linkedDirectories: [{ id: "/other", path: "/other", kind: "local", label: "other" }],
      }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      providerThreadSnapshotStore: null,
      retainedOwnerThreadStorage: null,
      messagingStore: null,
      threadTitleGenerationService: null,
      pdfToolMcpServer: null,
      discoverLocalAcpAgents: async () => [],
    });
    harness.registry = registry;
    harness.overlayStore = overlayStore;
    try {
      (registry as unknown as { pendingStartedThreads: Map<string, AppServerThreadSummary> })
        .pendingStartedThreads.set(buildThreadIdentityKey("codex", CODEX_ID), {
          id: CODEX_ID,
          source: "codex",
          title: "Placeholder Fork Title",
          titleSource: "derived",
          createdAt: 1,
          updatedAt: 100,
          linkedDirectories: [{ id: "/expected", path: "/expected", kind: "local", label: "expected" }],
        });
      // Warm listing observes the provider title into threadInfoStore, while leaving
      // pendingStartedThreads in place because the workspace cwd has not synced yet.
      await registry.listThreads({ backend: "codex", enrichDirectories: false });
      // Invalidate threadListCache (e.g. turn/completed).
      await codexClient.emit({
        method: "turn/completed",
        params: { threadId: CODEX_ID, turnId: "t-1", turn: { id: "t-1", status: "completed", output: [] } },
      });
      harness.cards = [{
        id: "todo-lingering-pending",
        backend: "codex",
        threadId: CODEX_ID,
        kind: "reminder",
        status: "open",
        title: "Check lingering pending",
        createdAt: 10,
        updatedAt: 10,
      }];

      const response = await localThreadTodoOperations.listTodos({
        status: "open",
        backend: "codex",
        threadId: CODEX_ID,
      });
      expect(response.todos.map((todo) => todo.threadTitle)).toEqual(["Provider Learned Title"]);
    } finally {
      harness.registry = undefined;
      harness.overlayStore = undefined;
      harness.cards = [];
      vi.restoreAllMocks();
      await registry.close();
      state.close();
    }
  });

  // Pinned counterexample from 250-run MBT soak: a newly registered pending-start
  // title must not be overwritten by an older remembered threadInfoStore title.
  it("preserves a replaced pending-start title over an older remembered title", async () => {
    await replay({
      backend: "codex",
      listingLags: false,
      startsPending: true,
      commands: [
        { kind: "invalidateCache" },
        { kind: "clearPendingStart" },
        { kind: "pendingStart", title: "Pending Title" },
        { kind: "check" },
      ],
    });
  });

  // Pinned regression for review finding #1: getCachedThreadSummary (unrestricted
  // archived/requireFresh) must still find archived and newer cached Codex rows even
  // when a complete active Codex entry appears earlier in threadListCache.
  it("getCachedThreadSummary finds archived and newer cached Codex rows behind an active complete cache", async () => {
    const state = StateDb.open(":memory:");
    const overlayStore = new SqliteOverlayStore(state);
    const activeThreads: AppServerThreadSummary[] = [{
      id: CODEX_ID,
      source: "codex",
      title: "Active Codex",
      titleSource: "derived",
      createdAt: 1,
      updatedAt: 100,
      linkedDirectories: [],
    }];
    const archivedThreads: AppServerThreadSummary[] = [{
      id: "codex-archived-search",
      source: "codex",
      title: "Archived Search Hit",
      titleSource: "explicit",
      createdAt: 1,
      updatedAt: 90,
      archivedAt: 95,
      linkedDirectories: [],
    }];
    const codexClient = new MockBackendClient({ threads: activeThreads });
    vi.spyOn(codexClient, "listThreads").mockImplementation(async (params) => (
      params?.archived ? archivedThreads : activeThreads
    ));
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      providerThreadSnapshotStore: null,
      retainedOwnerThreadStorage: null,
      messagingStore: null,
      threadTitleGenerationService: null,
      pdfToolMcpServer: null,
      discoverLocalAcpAgents: async () => [],
    });
    try {
      // Populate complete active Codex cache first.
      await registry.listThreads({ backend: "codex", enrichDirectories: false });
      // Populate an archived Codex search cache entry (which does not write to threadInfoStore).
      await registry.listThreadSearchCandidates({ backend: "codex", archived: true });
      expect(registry.getCachedThreadSummary({
        backend: "codex",
        threadId: "codex-archived-search",
      })?.title).toBe("Archived Search Hit");

      // Expire the active complete cache entry and add a newer active search entry
      // whose observationSequence did not advance latestCompleteCodexInventory.
      const cacheMap = (registry as unknown as {
        threadListCache: Map<string, { archived: boolean; completeCodexInventory?: boolean; expiresAt?: number }>;
      }).threadListCache;
      for (const entry of cacheMap.values()) {
        if (!entry.archived && entry.completeCodexInventory) {
          entry.expiresAt = Date.now() - 1_000;
        }
      }
      activeThreads.push({
        id: "codex-newer-search",
        source: "codex",
        title: "Newer Search Hit",
        titleSource: "explicit",
        createdAt: 2,
        updatedAt: 200,
        linkedDirectories: [],
      });
      await registry.listThreadSearchCandidates({ backend: "codex", archived: false });
      expect(registry.getCachedThreadSummary({
        backend: "codex",
        threadId: "codex-newer-search",
      })?.title).toBe("Newer Search Hit");
    } finally {
      vi.restoreAllMocks();
      await registry.close();
      state.close();
    }
  });

  // Pinned regression for review finding #2: refreshing a lingering pendingStartedThreads
  // entry during listThreads must preserve locally configured metadata and explicit/observed renames.
  it("preserves pending-start local metadata and renames when withPendingStartedThreads sees a raw provider row", async () => {
    const state = StateDb.open(":memory:");
    const overlayStore = new SqliteOverlayStore(state);
    const codexClient = new MockBackendClient({
      threads: [{
        id: CODEX_ID,
        source: "codex",
        title: "Lagging Provider Title",
        titleSource: "derived",
        createdAt: 1,
        updatedAt: 250,
        linkedDirectories: [{ id: "/parent-old", path: "/parent-old", kind: "local", label: "parent-old" }],
      }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore,
      providerThreadSnapshotStore: null,
      retainedOwnerThreadStorage: null,
      messagingStore: null,
      threadTitleGenerationService: null,
      pdfToolMcpServer: null,
      discoverLocalAcpAgents: async () => [],
    });
    try {
      const pendingMap = (registry as unknown as {
        pendingStartedThreads: Map<string, AppServerThreadSummary>;
      }).pendingStartedThreads;
      const key = buildThreadIdentityKey("codex", CODEX_ID);
      const tokenMiserOverride = true;
      pendingMap.set(key, {
        id: CODEX_ID,
        source: "codex",
        title: "Operator Fork Rename",
        titleSource: "explicit",
        createdAt: 1,
        updatedAt: 100,
        executionMode: "auto",
        model: "gpt-5.4",
        reasoningEffort: "high",
        serviceTier: "fast",
        fastMode: true,
        ...(tokenMiserOverride !== undefined ? { tokenMiserEnabled: tokenMiserOverride } : {}),
        linkedDirectories: [{ id: "/expected", path: "/expected", kind: "local", label: "expected" }],
      });

      await registry.listThreads({ backend: "codex", enrichDirectories: false });

      const stored = pendingMap.get(key);
      expect(stored).toMatchObject({
        title: "Operator Fork Rename",
        titleSource: "explicit",
        executionMode: "auto",
        model: "gpt-5.4",
        reasoningEffort: "high",
        serviceTier: "fast",
        fastMode: true,
        tokenMiserEnabled: true,
      });
    } finally {
      vi.restoreAllMocks();
      await registry.close();
      state.close();
    }
  });

  it("matches full-inventory listing across renames, archives, tombstones, managed membership, and cache variants", async () => {
    await fc.assert(fc.asyncProperty(scenarioArb, replay), {
      numRuns: 5,
    });
  });
});
