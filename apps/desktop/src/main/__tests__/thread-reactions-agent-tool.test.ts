import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { MAX_THREAD_REACTIONS } from "@pwragent/shared/thread-reactions";
import {
  buildPwrAgentThreadReactionToolDefinition,
  parseManageThreadReactionsToolArgs,
} from "@pwragent/agent-tools/pwragent-thread-reaction-tools";
import { PWRAGENT_AUTO_APPROVED_SELF_GOVERNED_TOOLS } from "../agent-tools/pwragent-host-approved-tools";
import {
  buildPwrAgentThreadToolRouter,
  type PwrAgentThreadInspectionHandler,
} from "../agent-tools/pwragent-thread-agent-tools";
import {
  handlePwrAgentThreadDynamicToolCall,
  isPwrAgentThreadDynamicToolCall,
} from "../agent-tools/pwragent-thread-codex-tools";
import { searchPwrAgentTools } from "../agent-tools/pwragent-tool-search";
import { pwragentToolSkipsAgentApproval } from "../app-server/acp-host-tool-approval";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import { getDesktopAppServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { claudeAllowedTools } from "../claude/claude-permissions";
import { createFederatedThreadReactionsHandler } from "../federation/federated-thread-reactions-service";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import {
  measureSqliteWrites,
  resetSqliteWriteMetrics,
  SQLITE_WRITE_METRICS_ENV,
} from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { CountingBackendClient } from "./fixtures/thread-read-harness";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const serviceBindings = vi.hoisted(() => ({
  registry: undefined as DesktopBackendRegistry | undefined,
  overlayStore: undefined as SqliteOverlayStore | undefined,
}));

vi.mock("../app-server/backend-registry", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../app-server/backend-registry")>()),
  getDesktopBackendRegistry: () => serviceBindings.registry,
  getExistingDesktopBackendRegistry: () => serviceBindings.registry,
}));
vi.mock("../storage/desktop-overlay-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../storage/desktop-overlay-store")>()),
  getDesktopOverlayStore: () => serviceBindings.overlayStore,
}));

const openRegistries: DesktopBackendRegistry[] = [];
const openDbs: Array<{ db: StateDb; tempDir: string }> = [];

afterEach(async () => {
  await Promise.all(openRegistries.splice(0).map((registry) => registry.close()));
  for (const { db, tempDir } of openDbs.splice(0)) {
    db.close();
    removeTempStateDbDir(tempDir);
  }
  serviceBindings.registry = undefined;
  serviceBindings.overlayStore = undefined;
  resetAppServerServiceForTests();
  vi.unstubAllEnvs();
});

function makeThreadSummary(
  id: string,
  overrides: Partial<AppServerThreadSummary> = {},
): AppServerThreadSummary {
  return {
    id,
    title: `Thread ${id}`,
    titleSource: "explicit",
    source: "codex",
    updatedAt: 5_000,
    linkedDirectories: [],
    ...overrides,
  };
}

function setupLocalHarness(threads: AppServerThreadSummary[]) {
  const temp = createTempStateDb("pwragent-thread-reactions-");
  const db = StateDb.open(temp.dbPath);
  openDbs.push({ db, tempDir: temp.tempDir });
  const overlayStore = new SqliteOverlayStore(db);
  const codexClient = new CountingBackendClient(threads);
  const registry = createDesktopBackendRegistry({
    codexClient: codexClient as never,
    overlayStore,
  });
  openRegistries.push(registry);
  serviceBindings.registry = registry;
  serviceBindings.overlayStore = overlayStore;
  const appServerService = getDesktopAppServerService();

  registry.setAgentThreadActions({
    archiveThread: vi.fn(),
    setThreadPin: vi.fn(),
    markThreadSeen: vi.fn(),
    mutateThreadReactions: async (request) =>
      await appServerService.mutateThreadReactions(request),
  });

  const events: AgentEvent[] = [];
  registry.onEvent((event) => {
    events.push(event);
  });

  const callReactions = async (
    args: Record<string, unknown>,
    context: { backend?: "codex"; threadId?: string; turnId?: string } = {},
  ) =>
    await registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
      operation: "manage_thread_reactions",
      context: {
        backend: context.backend ?? "codex",
        threadId: context.threadId ?? "caller-thread",
        ...(context.turnId ? { turnId: context.turnId } : {}),
      },
      args: args as never,
    });

  return { db, dbPath: temp.dbPath, overlayStore, registry, appServerService, events, callReactions };
}

describe("manage_thread_reactions MCP tool contract, discovery, and approval", () => {
  it("advertises identical schemas on unified dynamic tools and MCP, excludes frozen pwragent_threads, and forwards turnId", async () => {
    const handler: PwrAgentThreadInspectionHandler = vi.fn(async () => ({
      ok: true as const,
      data: {
        threadReactions: {
          action: "add" as const,
          backend: "codex" as const,
          threadId: "thread-1",
          reactions: ["👀"],
          previousReactions: [],
          changed: true,
          dryRun: false,
          added: ["👀"],
        },
      },
    }));

    const router = buildPwrAgentThreadToolRouter(handler);
    const namespace = router.buildDynamicToolSpecs()[0];
    if (!namespace || namespace.type !== "namespace") throw new Error("Expected namespace");
    const dynamic = namespace.tools.find((tool) => tool.name === "manage_thread_reactions");
    const mcp = router.buildMcpTools().find((tool) => tool.name === "manage_thread_reactions");
    expect(dynamic).toBeDefined();
    expect(mcp).toBeDefined();
    expect(mcp?.inputSchema).toEqual(dynamic?.inputSchema);
    expect(mcp?.annotations).toEqual({ readOnlyHint: false });

    const standalone = buildPwrAgentThreadReactionToolDefinition(handler);
    expect(standalone.inputSchema).toEqual(mcp?.inputSchema);
    expect(standalone.description).toEqual(mcp?.description);

    // Unavailable handler fails cleanly.
    const unavailable = buildPwrAgentThreadReactionToolDefinition(undefined);
    await expect(
      unavailable.dispatch({ action: "get" }, { backend: "codex", threadId: "t1", transport: "mcp" }),
    ).resolves.toMatchObject({ ok: false, code: "internal_error" });

    // Forwards turnId for RBAC checks.
    const args = { action: "add", emoji: "👀" };
    await router.handleMcpToolCall({
      backend: "codex",
      threadId: "thread-1",
      turnId: "turn-42",
      tool: "manage_thread_reactions",
      args,
    });
    expect(handler).toHaveBeenCalledExactlyOnceWith({
      operation: "manage_thread_reactions",
      context: { backend: "codex", threadId: "thread-1", turnId: "turn-42" },
      args,
    });

    // Frozen pwragent_threads namespace never advertises or accepts manage_thread_reactions.
    expect(
      buildPwrAgentThreadToolRouter(handler, { namespace: "pwragent_threads" })
        .buildMcpTools()
        .some((tool) => tool.name === "manage_thread_reactions"),
    ).toBe(false);
    expect(
      isPwrAgentThreadDynamicToolCall({
        namespace: "pwragent_threads",
        tool: "manage_thread_reactions",
      }),
    ).toBe(false);
    const legacyCall = await handlePwrAgentThreadDynamicToolCall({
      backend: "codex",
      handler: vi.fn(),
      call: {
        threadId: "thread-1",
        turnId: "turn-1",
        callId: "call-1",
        namespace: "pwragent_threads",
        tool: "manage_thread_reactions",
        arguments: { action: "get" },
      },
    });
    expect(legacyCall.success).toBe(false);
  });

  it("stays operator-gated on ACP and Claude because it can target other threads", () => {
    expect(PWRAGENT_AUTO_APPROVED_SELF_GOVERNED_TOOLS).not.toContain("manage_thread_reactions");
    expect(
      pwragentToolSkipsAgentApproval({
        name: "manage_thread_reactions",
        annotations: { readOnlyHint: false },
      }),
    ).toBe(false);
    const allowed = claudeAllowedTools({
      [PWRAGENT_TOOL_NAMESPACE]: { type: "http", url: "http://127.0.0.1/mcp" },
    });
    expect(allowed).not.toContain(`mcp__${PWRAGENT_TOOL_NAMESPACE}__manage_thread_reactions`);
  });

  it("is discoverable through tool_search by name and emoji/reaction queries", () => {
    const router = buildPwrAgentThreadToolRouter(undefined);
    const catalog = router.buildDynamicToolSpecs();
    for (const query of ["manage_thread_reactions", "emoji reactions", "react to thread", "clear thread reactions"]) {
      const matches = searchPwrAgentTools(catalog, query, 5);
      expect(
        matches.some((match) => match.name === "manage_thread_reactions"),
        `query: ${query}`,
      ).toBe(true);
    }
  });

  it("validates arguments strictly in parseManageThreadReactionsToolArgs", () => {
    const caller = { backend: "codex" as const, threadId: "caller-1" };
    expect(parseManageThreadReactionsToolArgs({ action: "get" }, caller)).toMatchObject({
      ok: true,
      value: { action: "get", backend: "codex", threadId: "caller-1", targetsCaller: true, dryRun: false },
    });
    expect(parseManageThreadReactionsToolArgs({ action: "add", emoji: "👀" }, caller)).toMatchObject({
      ok: true,
      value: { mutation: { action: "add", emojis: ["👀"] } },
    });
    expect(parseManageThreadReactionsToolArgs({ action: "set", emojis: [] }, caller)).toMatchObject({
      ok: true,
      value: { mutation: { action: "set", emojis: [] } },
    });

    for (const bad of [
      null,
      [],
      {},
      { action: "toggle", emoji: "👀" },
      { action: "get", extra: 1 },
      { action: "get", emoji: "👀" },
      { action: "clear", emojis: ["👀"] },
      { action: "add" },
      { action: "add", emojis: [] },
      { action: "remove", emojis: [] },
      { action: "add", emoji: "👀", emojis: ["🚀"] },
      { action: "add", emoji: "bug" },
      { action: "add", emoji: ":eyes:" },
      { action: "add", emoji: "👀🚀" },
      { action: "add", emoji: "👀", instanceId: "peer-1" },
      { action: "add", emoji: "👀", threadId: "t2", instanceId: "peer-1", includeRemote: false },
      { action: "add", emoji: "👀", backend: "unknown-backend" },
      { action: "add", emoji: "👀", threadId: "   " },
      { action: "add", emoji: "👀", dryRun: "yes" },
      {
        action: "set",
        emojis: Array.from({ length: MAX_THREAD_REACTIONS + 1 }, (_, i) => String.fromCodePoint(0x1f150 + i)),
      },
    ]) {
      expect(parseManageThreadReactionsToolArgs(bad, caller).ok, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe("manage_thread_reactions local execution, broadcast parity, and SQLite write budget", () => {
  it("reads, adds, removes, sets, clears, previews with dryRun, surfaces in get_thread_status, and broadcasts thread/reactions/updated only on change", async () => {
    const { registry, events, callReactions } = setupLocalHarness([
      makeThreadSummary("caller-thread"),
      makeThreadSummary("child-thread"),
    ]);

    // 1. Initial get returns empty with zero broadcasts.
    const initial = await callReactions({ action: "get" });
    expect(initial).toEqual({
      ok: true,
      data: {
        threadReactions: {
          action: "get",
          backend: "codex",
          threadId: "caller-thread",
          reactions: [],
          changed: false,
          dryRun: false,
        },
      },
    });
    expect(events.filter((e) => e.notification.method === "thread/reactions/updated")).toHaveLength(0);

    // 2. dryRun previews without writing or broadcasting.
    const preview = await callReactions({ action: "add", emojis: ["👀", "🚀"], dryRun: true });
    expect(preview).toEqual({
      ok: true,
      data: {
        threadReactions: {
          action: "add",
          backend: "codex",
          threadId: "caller-thread",
          reactions: ["👀", "🚀"],
          previousReactions: [],
          changed: true,
          dryRun: true,
          added: ["👀", "🚀"],
        },
      },
    });
    expect(events.filter((e) => e.notification.method === "thread/reactions/updated")).toHaveLength(0);
    expect(await callReactions({ action: "get" })).toMatchObject({
      ok: true,
      data: { threadReactions: { reactions: [] } },
    });

    // 3. add appends reactions and emits one thread/reactions/updated broadcast.
    const added = await callReactions({ action: "add", emojis: ["👀", "❤️"] });
    expect(added).toEqual({
      ok: true,
      data: {
        threadReactions: {
          action: "add",
          backend: "codex",
          threadId: "caller-thread",
          reactions: ["👀", "❤️"],
          previousReactions: [],
          changed: true,
          dryRun: false,
          added: ["👀", "❤️"],
        },
      },
    });
    expect(
      events.filter((e) => e.notification.method === "thread/reactions/updated").map((e) => e.notification.params),
    ).toEqual([{ threadId: "caller-thread", reactions: ["👀", "❤️"] }]);

    // 4. get_thread_status and search_threads surface the thread's reactions.
    const status = await registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
      operation: "get_thread_status",
      context: { backend: "codex", threadId: "caller-thread" },
      args: {},
    });
    expect(status.ok && "thread" in status.data && status.data.thread.reactions).toEqual(["👀", "❤️"]);

    const searched = await registryModules(registry).threadInspectionTools.handleThreadInspectionRequest({
      operation: "search_threads",
      context: { backend: "codex", threadId: "caller-thread" },
      args: { query: "caller-thread", includeRemote: false },
    });
    expect(
      searched.ok
        && "threads" in searched.data
        && searched.data.threads.find((thread) => thread.threadId === "caller-thread")?.reactions,
    ).toEqual(["👀", "❤️"]);

    // 5. Idempotent add with variation-selector equivalent does not broadcast.
    events.length = 0;
    const repeat = await callReactions({ action: "add", emoji: "❤" });
    expect(repeat).toMatchObject({
      ok: true,
      data: { threadReactions: { reactions: ["👀", "❤️"], changed: false } },
    });
    expect(events.filter((e) => e.notification.method === "thread/reactions/updated")).toHaveLength(0);

    // 6. remove with variation-selector equivalent removes stored form and broadcasts once.
    const removed = await callReactions({ action: "remove", emoji: "❤" });
    expect(removed).toMatchObject({
      ok: true,
      data: {
        threadReactions: {
          reactions: ["👀"],
          previousReactions: ["👀", "❤️"],
          changed: true,
          removed: ["❤️"],
        },
      },
    });
    expect(
      events.filter((e) => e.notification.method === "thread/reactions/updated").map((e) => e.notification.params),
    ).toEqual([{ threadId: "caller-thread", reactions: ["👀"] }]);

    // 7. set replaces reactions on a targeted sibling/child local thread.
    events.length = 0;
    const childSet = await callReactions({
      action: "set",
      backend: "codex",
      threadId: "child-thread",
      emojis: ["🚀", "✅"],
    });
    expect(childSet).toMatchObject({
      ok: true,
      data: {
        threadReactions: {
          threadId: "child-thread",
          reactions: ["🚀", "✅"],
          changed: true,
          added: ["🚀", "✅"],
        },
      },
    });
    expect(
      events.filter((e) => e.notification.method === "thread/reactions/updated").map((e) => e.notification.params),
    ).toEqual([{ threadId: "child-thread", reactions: ["🚀", "✅"] }]);

    // 8. clear removes all reactions and emits once; repeating clear emits zero events.
    events.length = 0;
    const cleared = await callReactions({ action: "clear", backend: "codex", threadId: "child-thread" });
    expect(cleared).toMatchObject({
      ok: true,
      data: {
        threadReactions: {
          threadId: "child-thread",
          reactions: [],
          previousReactions: ["🚀", "✅"],
          changed: true,
          removed: ["🚀", "✅"],
        },
      },
    });
    const clearedAgain = await callReactions({ action: "clear", backend: "codex", threadId: "child-thread" });
    expect(clearedAgain).toMatchObject({
      ok: true,
      data: { threadReactions: { reactions: [], changed: false } },
    });
    expect(events.filter((e) => e.notification.method === "thread/reactions/updated")).toHaveLength(1);

    // 9. Owner-relative instanceId stays local and never hits federation.
    registry.setLocalFederationInstanceId(() => "local-instance-1");
    const federatedSpy = vi.fn();
    registry.setFederatedThreadReactionsHandler(federatedSpy);
    const ownerRelative = await callReactions({
      action: "get",
      instanceId: "local-instance-1",
    });
    expect(ownerRelative).toMatchObject({
      ok: true,
      data: { threadReactions: { threadId: "caller-thread", reactions: ["👀"] } },
    });
    expect(federatedSpy).not.toHaveBeenCalled();

    // 10. Non-existent local thread with includeRemote: false returns not_found.
    const missing = await callReactions({
      action: "get",
      backend: "codex",
      threadId: "no-such-thread",
      includeRemote: false,
    });
    expect(missing).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("respects overlay row write budgets (0 commits on reads/dryRun/no-ops, 1 commit per change, retaining rowid and overflow chain)", async () => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { db, overlayStore, callReactions } = setupLocalHarness([
      makeThreadSummary("large-thread"),
    ]);
    db.raw.pragma("wal_autocheckpoint = 0");

    // Seed an 11 KB existing overlay row + neighboring row outside measurement,
    // mirroring overlay-row-write-cost.test.ts.
    const seededState = {
      backend: "codex",
      threadId: "large-thread",
      executionMode: "default",
      extraLinkedDirectories: [],
      directoryPath: "/contrived/project",
      lastSeenAt: 1_800_000_000_000,
      lastSeenUpdatedAt: 1_800_000_000_000,
      handoffOrigin: { groupingMode: "subthread", sourceBackend: "codex", sourceThreadId: "parent" },
      padding: "",
    };
    seededState.padding = "x".repeat(11_000 - Buffer.byteLength(JSON.stringify(seededState)));
    db.raw
      .prepare("INSERT INTO threads(thread_id, directory_path, last_seen_at, payload) VALUES (?, ?, ?, ?)")
      .run("codex:large-thread", seededState.directoryPath, seededState.lastSeenAt, JSON.stringify(seededState));
    await overlayStore.setThreadReaction({
      backend: "codex",
      threadId: "neighbor-thread",
      emoji: "👀",
      present: true,
    });

    const rowid = () => db.raw.prepare("SELECT rowid FROM threads WHERE thread_id = ?").get("codex:large-thread");
    const generation = () => db.raw.prepare("SELECT generation FROM thread_navigation_relationship_generation").get();
    const initialRowid = rowid();
    const initialGeneration = generation();
    db.raw.pragma("wal_checkpoint(TRUNCATE)");
    resetSqliteWriteMetrics();

    const { writes } = await measureSqliteWrites(async () => {
      // Read -> 0 commits
      await callReactions({ action: "get", threadId: "large-thread" });
      // dryRun preview -> 0 commits
      await callReactions({ action: "add", threadId: "large-thread", emojis: ["👀", "🚀"], dryRun: true });
      // 1) Multi-emoji add -> 1 commit
      await callReactions({ action: "add", threadId: "large-thread", emojis: ["👀", "🚀", "❤️"] });
      // Idempotent variation-selector add -> 0 commits
      await callReactions({ action: "add", threadId: "large-thread", emoji: "❤" });
      // 2) Remove variation-selector variant -> 1 commit
      await callReactions({ action: "remove", threadId: "large-thread", emoji: "❤" });
      // Idempotent remove absent emoji -> 0 commits
      await callReactions({ action: "remove", threadId: "large-thread", emoji: "🔥" });
      // 3) Replace with set -> 1 commit
      await callReactions({ action: "set", threadId: "large-thread", emojis: ["🚀", "👀"] });
      // Idempotent set repeat -> 0 commits
      await callReactions({ action: "set", threadId: "large-thread", emojis: ["🚀", "👀"] });
      // 4) Clear all reactions -> 1 commit
      await callReactions({ action: "clear", threadId: "large-thread" });
      // Idempotent clear repeat -> 0 commits
      await callReactions({ action: "clear", threadId: "large-thread" });
    });

    expect(rowid()).toEqual(initialRowid);
    expect(generation()).toEqual(initialGeneration);
    expect(writes.commits).toBe(4);
    expect(writes.statements).toBe(4);
    expect(writes.rowsChanged).toBe(4);
    expectSqliteWriteBudget({
      scenario: "thread-reactions-agent-tool",
      note: "Four changing manage_thread_reactions calls (multi-add, remove, set, clear) plus six reads/dry-runs/idempotent repeats on an 11 KB overlay row: 4 commits total (0 on reads/dry-run/no-ops), preserving rowid and navigation relationship generation. Explicit agent calls (~20/day ≈ 0.3 MB/day).",
      writes,
    });
  });
});

describe("manage_thread_reactions Federation ownership, parity, and RBAC scope", () => {
  it("rechecks remote RBAC scope when instanceId is omitted and target resolves remotely", async () => {
    const { registry, callReactions } = setupLocalHarness([
      makeThreadSummary("caller-thread"),
    ]);
    const remoteHandler = vi.fn();
    registry.setFederatedThreadReactionsHandler(remoteHandler);
    registry.setMessagingAgentToolService({
      checkDynamicToolPermission: (check: { arguments?: Record<string, unknown> | null }) =>
        check.arguments?.includeRemote === true
          ? { allowed: false, permission: "federation.remote_control" }
          : { allowed: true },
    } as never);

    const refused = await callReactions(
      { action: "add", backend: "codex", threadId: "remote-only-thread", emoji: "👀" },
      { turnId: "turn-msg-1" },
    );
    expect(refused).toMatchObject({ ok: false, error: { code: "forbidden" } });
    expect(remoteHandler).not.toHaveBeenCalled();
  });

  it("reads and mutates remote peer reactions via canonical setThreadReaction with capability enforcement and variation-selector parity", async () => {
    const peerTarget = { scope: "remote" as const, instanceId: "peer-west" };
    let peerReactions = ["👀", "❤️", "🔥"];
    const setThreadReaction = vi.fn(async (request: { emoji: string; present: boolean }) => {
      // Simulate an older peer comparing by exact string equality.
      const filtered = peerReactions.filter((e) => e !== request.emoji);
      peerReactions = request.present ? [...filtered, request.emoji] : filtered;
      return {
        backend: "codex" as const,
        threadId: "remote-thread-1",
        reactions: [...peerReactions],
      };
    });

    let capabilities: string[] = ["thread_detail", "thread_navigation"];
    const fakeRuntime = {
      connectedPeerTargets: () => [
        { target: peerTarget, label: "West Mac", capabilities },
      ],
      remoteBackend: () => ({
        resolveThread: async () => ({
          thread: makeThreadSummary("remote-thread-1"),
        }),
        setThreadReaction,
      }),
      remoteNavigationSelectedDetail: async () => ({
        protocol: 2 as const,
        readiness: "ready" as const,
        identity: "present" as const,
        ref: { backend: "codex" as const, threadId: "remote-thread-1", ownerInstanceId: "peer-west" },
        thread: {
          ...makeThreadSummary("remote-thread-1"),
          inbox: { unread: false },
          reactions: [...peerReactions],
        },
      }),
    };

    const handler = createFederatedThreadReactionsHandler({
      runtime: () => fakeRuntime as never,
    });

    // 1. Remote get reads reactions without calling setThreadReaction.
    const read = await handler({
      backend: "codex",
      threadId: "remote-thread-1",
      instanceId: "peer-west",
      dryRun: false,
    });
    expect(read).toEqual({
      instanceId: "peer-west",
      instanceLabel: "West Mac",
      reactions: ["👀", "❤️", "🔥"],
      changed: false,
    });
    expect(setThreadReaction).not.toHaveBeenCalled();

    // 2. Remote dryRun computes diff without calling setThreadReaction.
    const dryRun = await handler({
      backend: "codex",
      threadId: "remote-thread-1",
      instanceId: "peer-west",
      mutation: { action: "remove", emojis: ["❤"] },
      dryRun: true,
    });
    expect(dryRun).toMatchObject({
      reactions: ["👀", "🔥"],
      previousReactions: ["👀", "❤️", "🔥"],
      changed: true,
      removed: ["❤️"],
    });
    expect(setThreadReaction).not.toHaveBeenCalled();

    // 3. Remote remove with "❤" sends stored "❤️" so even older exact-match peers remove it!
    const removed = await handler({
      backend: "codex",
      threadId: "remote-thread-1",
      instanceId: "peer-west",
      mutation: { action: "remove", emojis: ["❤"] },
      dryRun: false,
    });
    expect(setThreadReaction).toHaveBeenCalledExactlyOnceWith(
      {
        backend: "codex",
        threadId: "remote-thread-1",
        emoji: "❤️",
        present: false,
      },
      { deadlineAt: expect.any(Number) },
    );
    expect(removed?.reactions).toEqual(["👀", "🔥"]);

    // 4. Remote set sends minimal diff (removes 🔥, appends 🚀; keeps 👀 in place).
    setThreadReaction.mockClear();
    const replaced = await handler({
      backend: "codex",
      threadId: "remote-thread-1",
      instanceId: "peer-west",
      mutation: { action: "set", emojis: ["👀", "🚀"] },
      dryRun: false,
    });
    expect(setThreadReaction.mock.calls).toEqual([
      [
        { backend: "codex", threadId: "remote-thread-1", emoji: "🔥", present: false },
        { deadlineAt: expect.any(Number) },
      ],
      [
        { backend: "codex", threadId: "remote-thread-1", emoji: "🚀", present: true },
        { deadlineAt: expect.any(Number) },
      ],
    ]);
    expect(replaced?.reactions).toEqual(["👀", "🚀"]);

    // 5. Missing thread_navigation refuses remote resolution (reads and mutations).
    capabilities = ["thread_detail"];
    await expect(
      handler({
        backend: "codex",
        threadId: "remote-thread-1",
        instanceId: "peer-west",
        mutation: { action: "clear" },
        dryRun: false,
      }),
    ).rejects.toThrow(/thread_navigation/);

    // 6. Missing thread_detail refuses reads and mutations.
    capabilities = ["thread_navigation"];
    await expect(
      handler({
        backend: "codex",
        threadId: "remote-thread-1",
        instanceId: "peer-west",
        dryRun: false,
      }),
    ).rejects.toThrow(/thread_detail/);
  });
});
