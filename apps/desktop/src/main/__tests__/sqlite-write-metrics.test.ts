import { buildThreadIncidentSummary } from "@pwragent/shared/thread-incident-summary";
import { savingsSignalsSql } from "@pwragent/sqlite-storage/automation-savings-store";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import type { Query as ClaudeQuery, SDKMessage as ClaudeMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerThreadReplay,
  AppServerThreadSummary,
  AppServerThreadMessageOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { StarMapWorkspaceSnapshot } from "@pwragent/shared/contracts/star-map";
import type { TaskMonitorUsageSnapshot } from "@pwragent/shared/contracts/task-monitor-tools";
import type { ThreadSubAgentSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadUsageLineRecord } from "@pwragent/shared/token-usage-pricing";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import { buildTurnUsageActivityEntryFromLine } from "@pwragent/shared/thread-usage-display";
import { DEFAULT_THREAD_ARCHIVE_POLICY } from "@pwragent/shared/thread-archive-policy";
import { projectActiveThreadSubAgents } from "@pwragent/shared/subagent-visibility";
import type { AutomationRunSourceMetadata } from "@pwragent/shared/contracts/automations";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import { AcpBackendAdapter, type AcpSessionMetadata } from "../app-server/acp-backend-adapter";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { runGitCommand } from "../app-server/git-executable";
import { CodexEnvironmentHydrationStore } from "../storage/codex-environment-hydration-store";
import type { CodexEnvironmentCommandRunner } from "../app-server/codex-environment-runtime";
import { ensureStarMapIntakeLaunchpad } from "../app-server/star-map-intake";
import { AutomationStore } from "../storage/automation-store";
import { AutomationScheduler } from "../automations/automation-scheduler";
import { DesktopAutomationService } from "../automations/desktop-automation-service";
import { RuntimeLeaseManager } from "../runtime-lease-manager";
import { DurableTurnRequestService } from "@pwragent/owner-core/durable-turn-request-service";
import { SqliteDurableTurnRequestStore } from "../storage/durable-turn-request-store";
import { canonicalDurableTurnRequest } from "@pwragent/shared/durable-turn-request";
import { createHash, randomUUID } from "node:crypto";
import { ScheduledThreadActionService } from "../scheduled-actions/scheduled-thread-action-service";
import { ScheduledThreadActionStore } from "../storage/scheduled-thread-action-store";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { McpCredentialVault } from "../mcp-connections/mcp-credential-vault";
import { McpConnectionBrokerDiscovery } from "../mcp-connections/mcp-connection-broker-discovery";
import { McpConnectionRegistry } from "../mcp-connections/mcp-connection-registry";
import { McpConnectionGatewayService } from "../mcp-connections/mcp-connection-gateway-service";
import {
  AppRuntimeInstanceStore,
  RUNTIME_LEASE_DEAD_OWNER_GRACE_MS,
} from "../state/app-runtime-instance-store";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { DbBackedSafeStorageSecretStore } from "../state/secret-store-sqlite";
import {
  measureSqliteWrites,
  readSqliteWriteMetrics,
  resetSqliteWriteMetrics,
  SQLITE_WRITE_METRICS_ENV,
} from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { messagingNewThreadHarness } from "./fixtures/messaging-new-thread-harness";
import { createAcpAgentStoreMock, createAcpSessionStoreMock } from "./helpers/backend-registry-fixture";
import { ComposerDraftRecoveryStore } from "../state/composer-draft-recovery-store";
import { StateDb } from "../state/state-db";
import { deleteAgentPreset, listAgentPresets, saveAgentPreset } from "@pwragent/sqlite-storage/agent-preset-store";
import { createTempStateDb } from "./sqlite-test-utils";
import { partitionFederationCollection } from "../federation/federation-collection-reads";
import {
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
  FederationRemoteBackendClient,
  registerFederationBackendHandlers,
  type FederationBackendOperations,
} from "../federation/federation-backend-bridge";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { generateFederationIdentityKeyPair } from "../federation/federation-identity";

// Keep the real Git runner by default. Replay verified observations at its
// boundary so fixture budgets do not depend on platform-specific launchers.
const gitCommand = vi.hoisted(() => vi.fn<typeof import("../app-server/git-executable").runGitCommand>());
vi.mock("../app-server/git-executable", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../app-server/git-executable")>();
  gitCommand.mockImplementation(actual.runGitCommand);
  return { ...actual, runGitCommand: gitCommand };
});

// Record a missing fixture seam without launching the SDK's real Git probes.
const sdkGetSessionInfo = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>(),
  getSessionInfo: sdkGetSessionInfo,
}));

let stateDb: StateDb;
let store: SqliteOverlayStore;
let tempDir: string;
const isolatedGitKeys = /^(?:PWRAGENT_GIT_PATH|GIT_(?:DIR|WORK_TREE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|INDEX_FILE|NAMESPACE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG.*))$/i;
let savedGitEnv: Map<string, string>;

const ALERTING_TOOL_OUTPUT_POLICY = {
  outputCapHitsEnabled: true,
  repeatedLargeOutputsEnabled: true,
  repeatedLargeOutputMinimumCalls: 5,
  repeatedLargeOutputMinimumPercent: 50,
  repeatedQueuedChecksEnabled: true,
};

beforeEach(() => {
  savedGitEnv = new Map();
  for (const [key, value] of Object.entries(process.env)) {
    if (isolatedGitKeys.test(key) && value !== undefined) {
      savedGitEnv.set(key, value);
      delete process.env[key];
    }
  }
  process.env[SQLITE_WRITE_METRICS_ENV] = "1";
  const fixture = createTempStateDb("pwragent-write-metrics-");
  tempDir = fixture.tempDir;
  // A write budget records WAL growth, which only a real file has.
  stateDb = StateDb.open(fixture.dbPath);
  store = new SqliteOverlayStore(stateDb);
  // The collector is process-wide and this file asserts on exact counts, so
  // each test starts from zero. Ordinary test files do not do this — the
  // vitest setup resets once per file so the report attributes a whole file.
  resetSqliteWriteMetrics();
});

afterEach(() => {
  try {
    gitCommand.mockClear();
    delete process.env[SQLITE_WRITE_METRICS_ENV];
    stateDb.close();
    rmSync(tempDir, { recursive: true, force: true });
    try { expect(sdkGetSessionInfo).not.toHaveBeenCalled(); }
    finally { sdkGetSessionInfo.mockClear(); }
  } finally {
    for (const key of Object.keys(process.env)) {
      if (isolatedGitKeys.test(key)) delete process.env[key];
    }
    for (const [key, value] of savedGitEnv) process.env[key] = value;
  }
});

describe("incident evidence", () => {
  function fixture(alerts = true) {
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store,
      resolveToolOutputAlertPolicy: () => ({
        ...ALERTING_TOOL_OUTPUT_POLICY, outputCapHitsEnabled: alerts, repeatedLargeOutputsEnabled: alerts,
      }),
    });
    const ledger = registryModules(registry).threadUsageLedger;
    const thread = { backend: "codex" as const, threadId: "incident-thread" };
    const send = (method: string, fields: object) => ledger.recordToolInvocationAccounting({
      backend: thread.backend, notification: { method, params: { threadId: thread.threadId, turnId: "t", ...fields } },
    } as AgentEvent);
    const read = () => store.readThreadToolAccounting(thread);
    return {
      send, read, registry,
      complete: (id: string, command: string, size = 0, status = "completed") => send("item/completed", {
        item: { id, type: "commandExecution", command, status, aggregatedOutput: "x".repeat(size) },
      }),
      stream: (itemId: string, size: number) => send("item/commandExecution/outputDelta", { itemId, delta: "x".repeat(size) }),
      finish: () => send("turn/completed", { turn: { id: "t", status: "completed" } }),
      summary: async (reader = store) => buildThreadIncidentSummary({ ...thread, accounting: await reader.readThreadToolAccounting(thread) }),
    };
  }

  it("projects all five shell checks at the first polling alert", async () => {
    const f = fixture();
    let at = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => at);
    try {
      const { writes } = await measureSqliteWrites(async () => {
        for (let i = 0; i < 5; i++) {
          at += 20_000;
          await f.complete(String(i), "sleep 20");
        }
      });
      expect((await f.read()).alerts).toHaveLength(1);
      expect(await f.summary()).toMatchObject({ pollingInvocationCount: 5 });
      await f.finish();
      const settled = await new SqliteOverlayStore(stateDb).readThreadToolAccounting({ backend: "codex", threadId: "incident-thread" });
      expect(settled.invocations.map(row => row.laterTripCount).sort()).toEqual([0, 1, 2, 3, 4]);
      expectSqliteWriteBudget({ scenario: "shell-poll-incident", note: "Five shell polls, one incident", writes });
    } finally { clock.mockRestore(); await f.registry.close(); }
  });

  it("counts later routine trips once, live and after the turn closes", async () => {
    const f = fixture();
    try {
      await f.complete("big", "pwd", 40_000);
      for (let i = 0; i < 10; i++) await f.complete(String(i), "pwd");
      await f.complete("9", "pwd");
      expect(await f.summary()).toMatchObject({ replayedTokens: 100_000 });
      const { writes } = await measureSqliteWrites(f.finish);
      expect(await f.summary(new SqliteOverlayStore(stateDb))).toMatchObject({ replayedTokens: 100_000 });
      expect((await f.read()).invocations).toHaveLength(1);
      expectSqliteWriteBudget({ scenario: "incident-turn-summary", note: "One settled incident turn, ten later calls", writes });
    } finally { await f.registry.close(); }
  });

  it("counts small procedure outcomes without inventing adjacency between incidents", async () => {
    const f = fixture();
    try {
      await f.complete("a", "rg needle", 41_000);
      await f.complete("b", "pwd");
      await f.complete("c", "sed -n 1p", 41_000);
      // Sparse live incidents cannot establish adjacency, even before settlement.
      expect(stateDb.raw.prepare(savingsSignalsSql).all({ 1: 0, 2: Date.now() }))
        .not.toContainEqual(expect.objectContaining({ source: "procedure" }));
      await f.complete("d", "pwd");
      await f.complete("e", "rg needle", 4);
      await f.complete("f", "sed -n 1p", 40);
      const { writes } = await measureSqliteWrites(f.finish);
      const rows = stateDb.raw.prepare(savingsSignalsSql).all({ 1: 0, 2: Date.now() }) as Array<{ source: string }>;
      expect(rows.filter(row => row.source === "procedure")).toEqual([
        expect.objectContaining({ slug: "rg_then_sed", tokens: 10, success: 1 }),
      ]);
      expectSqliteWriteBudget({ scenario: "tool-procedure-summary", note: "One summary per turn with procedure evidence", writes });
    } finally { await f.registry.close(); }
  });

  it("settles one failed family and its exact retry without retaining commands", async () => {
    const f = fixture();
    try {
      const { writes } = await measureSqliteWrites(async () => {
        await f.complete("a", "pnpm test /private/example", 0, "failed");
        await f.complete("b", "pnpm test /private/example");
        await f.complete("b", "pnpm test /private/example");
        await f.finish();
        await f.finish();
      });
      expect((await f.read()).invocations).toEqual([]);
      const rows = stateDb.raw.prepare(savingsSignalsSql).all({ 1: 0, 2: Date.now() }) as Array<{ source: string }>;
      expect(rows.filter(row => row.source === "tool")).toEqual([
        expect.objectContaining({ slug: "pnpm-test", success: 0, retries: 1, tokens: 0 }),
      ]);
      expect(JSON.stringify(stateDb.raw.prepare("SELECT * FROM thread_tool_turn_summaries").all()))
        .not.toContain("private");
      expectSqliteWriteBudget({ scenario: "tool-family-retry", note: "One failed family and its repeated completion", writes });
    } finally { await f.registry.close(); }
  });

  it("keeps a successful single tool completion and settlement write-free", async () => {
    const f = fixture();
    try {
      const { writes } = await measureSqliteWrites(async () => {
        await f.complete("a", "pnpm test /private/example");
        await f.finish();
      });
      expectSqliteWriteBudget({ scenario: "tool-family-success", note: "One ordinary successful family with settlement", writes });
    } finally { await f.registry.close(); }
  });

  it("retains small failed procedures once without writing command history", async () => {
    const f = fixture();
    try {
      const { writes } = await measureSqliteWrites(async () => {
        await f.complete("a", "rg private-needle", 4);
        await f.complete("b", "sed -n 1p", 40, "failed");
        await f.complete("b", "sed -n 1p", 40, "failed");
        await f.finish();
        await f.finish();
      });
      expect((await f.read()).invocations).toEqual([]);
      const rows = stateDb.raw.prepare(savingsSignalsSql).all({ 1: 0, 2: Date.now() }) as Array<{ source: string }>;
      expect(rows.filter(row => row.source === "procedure")).toEqual([
        expect.objectContaining({ slug: "rg_then_sed", tokens: 10, success: 0 }),
      ]);
      expect(JSON.stringify(stateDb.raw.prepare("SELECT * FROM thread_tool_turn_summaries").all()))
        .not.toContain("private-needle");
      expectSqliteWriteBudget({ scenario: "small-procedure-turn", note: "One aggregate for small commands and duplicate events", writes });
    } finally { await f.registry.close(); }
  });

  it("keeps command metadata from start through a streamed alert and sparse completion", async () => {
    const f = fixture();
    const at = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(at);
    try {
      await f.send("item/started", { item: { type: "commandExecution", id: "cmd", command: "rg needle", processId: "123" } });
      expect((await f.read()).invocations).toEqual([]);
      clock.mockReturnValue(at + 1000);
      await f.stream("cmd", 41_000);
      const expected = { normalizedCommand: "rg needle", category: "search", processId: "123", startedAt: at };
      expect((await f.read()).invocations[0]).toMatchObject(expected);
      await f.complete("cmd", "");
      expect((await f.read()).invocations[0]).toMatchObject({ ...expected, status: "completed", outputChars: 41_000 });
    } finally { clock.mockRestore(); await f.registry.close(); }
  });

  it.each(["stream", "completion"])("orders a peer completion after a delayed %s alert", async (trigger) => {
    const f = fixture();
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const persist = store.persistThreadToolInvocationBoundary.bind(store);
    const boundary = vi.spyOn(store, "persistThreadToolInvocationBoundary").mockImplementationOnce(async params => {
      started.resolve();
      await gate.promise;
      return persist(params);
    });
    try {
      await f.stream("small", 10);
      for (let i = 0; i < 4; i++) await f.stream(String(i), 20_100);
      const alert = trigger === "stream" ? f.stream("4", 20_100) : f.complete("4", "pwd", 20_100);
      await started.promise;
      const completion = f.complete("0", "pwd", 21_000);
      expect(boundary).toHaveBeenCalledTimes(1);
      gate.resolve();
      await Promise.all([alert, completion]);
      const { invocations } = await f.read();
      expect(invocations.map(row => row.itemId).sort()).toEqual(["0", "1", "2", "3", "4"]);
      expect(invocations.find(row => row.itemId === "0")).toMatchObject({ status: "completed", outputChars: 21_000 });
    } finally {
      gate.resolve();
      boundary.mockRestore();
      await f.registry.close();
    }
  });

  it("budgets a deterministic large wait with output alerts disabled", async () => {
    const f = fixture(false);
    try {
      const { writes } = await measureSqliteWrites(() => f.send("item/completed", {
        item: { id: "wait", type: "functionCall", name: "wait", status: "completed", functionCallOutput: "x".repeat(41_000) },
      }));
      const result = await f.read();
      expect(result.alerts).toEqual([]);
      expect(result.invocations).toEqual([expect.objectContaining({ noisy: true, outputChars: 41_000 })]);
      expectSqliteWriteBudget({ scenario: "deterministic-large-wait", note: "One flagged wait with live banners disabled", writes });
    } finally { await f.registry.close(); }
  });
});

it("budgets stack lead transfer and the unread notice watermark", async () => {
  const first = { backend: "codex" as const, threadId: "lead" };
  const second = { backend: "codex" as const, threadId: "layer" };
  await store.updateThreadMetadata(first, { stackLead: ["fixture", "other"] });
  await store.updateThreadMetadata(second, { seenUpdatedAt: 100 });
  const transfer = await measureSqliteWrites(() => store.setStackLead("fixture", second));
  expect((await store.getThreadMetadata(first))?.stackLead).toEqual(["other"]);
  expect((await store.getThreadMetadata(second))?.stackLead).toEqual(["fixture"]);
  expectSqliteWriteBudget({ scenario: "stack-lead-transfer", writes: transfer.writes,
    note: "A stack lead transfer edits both owner overlays in one commit." });
  const notice = await measureSqliteWrites(() => store.markStackUpdateUnread(second, 100));
  expect((await store.getThreadMetadata(second))?.seenUpdatedAt).toBe(99);
  expectSqliteWriteBudget({ scenario: "stack-notice-unread", writes: notice.writes,
    note: "One commit moves the watermark for a previously read thread. Already unread threads need no write." });
  const replay = await measureSqliteWrites(() => {
    store.setStackLead("fixture", second);
    store.markStackUpdateUnread(second, 100);
  });
  expectSqliteWriteBudget({ scenario: "stack-owner-metadata-replay", writes: replay.writes,
    note: "Restart replay of a lead transfer and an unread notice makes no additional commits." });
  const move = await measureSqliteWrites(() => store.moveStackLead("fixture", "new-bottom"));
  expect((await store.getThreadMetadata(second))?.stackLead).toEqual(["new-bottom"]);
  expectSqliteWriteBudget({ scenario: "stack-lead-root-migration", writes: move.writes,
    note: "A surviving stack keeps its lead in one SQLite commit. At 30 removals/day and 12,360 WAL bytes each, about 0.37 MB/day." });
  const recoveredMove = await measureSqliteWrites(() => store.moveStackLead("fixture", "new-bottom"));
  expect(recoveredMove.writes.commits).toBe(0);
});

it("budgets registration of a provider-accepted stack thread after restart", async () => {
  const child = { backend: "claude" as const, threadId: "accepted-stack-thread" };
  const lead = { backend: "codex" as const, threadId: "stack-lead" };
  const registry = createDesktopBackendRegistry({
    codexClient: createStubBackendClient(), overlayStore: store,
    agentToolMcpServer: null, pdfToolMcpServer: null,
  });
  try {
    const register = () => registry.registerStackLayerThread(child, lead, tempDir);
    const { writes } = await measureSqliteWrites(register);
    expect(await store.getThreadOverlayState(child)).toMatchObject({ parentThreadId: lead.threadId, parentThreadBackend: lead.backend });
    expectSqliteWriteBudget({ scenario: "stack-child-registration-recovery", writes,
      note: "One parent registration through the normal storage path; replay with the same parent makes no commits." });
    expect((await measureSqliteWrites(register)).writes.commits).toBe(0);
  } finally {
    await registry.close();
  }
});

describe("sqlite write metrics", () => {
  it("budgets opening and paging the messaging Agent preset picker", async () => {
    const real = await messagingNewThreadHarness({ dbPath: path.join(tempDir, "preset-messaging.db"), maxActions: 8 });
    try {
      real.backend.listAgentPresets = () => Array.from({ length: 16 }, (_, index) => ({
        id: `preset-${index}`, name: `Fixture preset ${index}`, mcpConnectionIds: [], availableInMessaging: true,
      }));
      await real.command("agent", ["--new"]);
      await real.click("browse:select-project", { directoryKey: real.directory.key, path: real.directory.path!, label: real.directory.label });
      const opened = await measureSqliteWrites(() => real.click("browse:new:preset"));
      expect(real.latest()).toMatchObject({ title: "Start from an Agent preset" });
      expectSqliteWriteBudget({ scenario: "messaging-agent-preset-picker-open", note: "One picker open, 57,680 WAL bytes or 0.58 MB/day at 10 opens/day.", writes: opened.writes });
      const paged = await measureSqliteWrites(() => real.choose("browse:new:preset", "presetPage", "1"));
      expect(real.latest()).toMatchObject({ title: "Start from an Agent preset", body: expect.stringContaining("Fixture preset 4") });
      expectSqliteWriteBudget({ scenario: "messaging-agent-preset-picker-page", note: "One page change, 41,200 WAL bytes or 0.41 MB/day at 10 pages/day.", writes: paged.writes });
    } finally { await real.close(); }
  });

  it("budgets explicit Agent preset changes and read-only listing", async () => {
    const { result: preset, writes: save } = await measureSqliteWrites(() => saveAgentPreset(stateDb, {
      name: "Release reviewer",
      instructions: "Check the change log.",
      mcpConnectionIds: ["docs"],
    }));
    expectSqliteWriteBudget({ scenario: "agent-preset-save", note: "One explicit preset save.", writes: save });

    const { writes: remove } = await measureSqliteWrites(() => {
      listAgentPresets(stateDb);
      deleteAgentPreset(stateDb, preset.id);
      deleteAgentPreset(stateDb, preset.id);
    });
    expectSqliteWriteBudget({ scenario: "agent-preset-delete", note: "One explicit delete. Listing and retrying the delete commit nothing.", writes: remove });
  });

  it("budgets Claude branch adoption and unchanged Git monitoring", async () => {
    const cwd = path.join(tempDir, "repo");
    mkdirSync(cwd);
    const config = path.join(tempDir, "gitconfig");
    writeFileSync(config, "");
    const git = (args: string[]) => runGitCommand(cwd, [
      "-c", "core.hooksPath=" + path.join(tempDir, "empty-hooks"),
      "-c", "commit.gpgsign=false", "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.invalid", ...args,
    ], { env: { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" } });
    await git(["init", "-b", "main"]);
    await git(["commit", "--allow-empty", "-m", "init"]);
    await git(["switch", "--detach", "HEAD"]);
    const threadId = "a1111111-1111-4111-8111-111111111111";
    const identity = { backend: "claude" as const, threadId };
    const sessions = new ClaudeSessionStore(path.join(tempDir, "claude"));
    await sessions.save({ cwd, thread: {
      id: threadId, source: "claude", title: "Branch budget", titleSource: "explicit", projectKey: cwd,
      linkedDirectories: [{ id: cwd, path: cwd, label: "repo", kind: "local" }],
    } });
    await store.setThreadExpectedBranch({ ...identity, branch: "HEAD" });
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(), overlayStore: store,
      agentToolMcpServer: null, pdfToolMcpServer: null, claudeBackendOptions: { store: sessions },
    });
    const start = (turnId: string) => registry.publishLocalEvent({ backend: "claude", notification: {
      method: "turn/started", params: { threadId, turnId, turn: { id: turnId, status: "in_progress" } },
    } });
    const complete = (turnId: string) => registry.publishLocalEvent({ backend: "claude", notification: {
      method: "turn/completed", params: { threadId, turnId, turn: { id: turnId, status: "completed", output: [] } },
    } });
    try {
      await registry.listThreads({ backend: "claude" });
      await start("changed");
      await git(["switch", "-c", "fix/agent-branch"]);
      const adopted = await measureSqliteWrites(() => complete("changed"));
      expect(await store.getThreadOverlayState(identity)).toMatchObject({
        gitBranch: "fix/agent-branch", observedGitBranch: "fix/agent-branch",
      });
      expectSqliteWriteBudget({ scenario: "provider-branch-adoption",
        note: "One turn-end branch change: 1 commit, ~16.5 KB WAL; ~1.65 MB/day at 100 changes/day; unchanged turns write zero.", writes: adopted.writes });

      await git(["switch", "-c", "fix/external-branch"]);
      const observed = await measureSqliteWrites(() => registry.refreshThreadDirectoryRelationship(identity));
      expect(await store.getThreadOverlayState(identity)).toMatchObject({
        gitBranch: "fix/agent-branch", observedGitBranch: "fix/external-branch",
      });
      expectSqliteWriteBudget({ scenario: "provider-branch-observation",
        note: "One hover/timer branch change preserves the expected named branch: 1 commit, ~16.5 KB WAL; ~1.65 MB/day at 100 changes/day; idle writes zero.", writes: observed.writes });

      const idleEvents: AgentEvent[] = [];
      registry.onEvent((event) => { idleEvents.push(event); });
      const probeStart = gitCommand.mock.calls.length;
      const idle = await measureSqliteWrites(async () => {
        // Ordinary branch refs now use filesystem observations. Exercise all
        // 100 real refreshes without paying platform-specific launcher costs.
        for (let index = 0; index < 100; index++) await registry.refreshThreadDirectoryRelationship(identity);
      });
      expect(gitCommand.mock.calls.slice(probeStart)).toEqual([]);
      expect(await store.getThreadOverlayState(identity)).toMatchObject({
        gitBranch: "fix/agent-branch", observedGitBranch: "fix/external-branch",
      });
      expect(idleEvents).toEqual([]);
      expectSqliteWriteBudget({ scenario: "provider-branch-unchanged-refreshes",
        note: "100 unchanged hover/timer observations; zero commits, 0 MB/day while idle", writes: idle.writes });
      await git(["switch", "fix/agent-branch"]);
      await registry.refreshThreadDirectoryRelationship(identity);
      // The fixture must observe the switch back after the unchanged refreshes.
      expect(await store.getThreadOverlayState(identity)).toMatchObject({
        gitBranch: "fix/agent-branch", observedGitBranch: "fix/agent-branch",
      });
      await start("unchanged");
      const unchangedTurn = await measureSqliteWrites(() => complete("unchanged"));
      expectSqliteWriteBudget({ scenario: "provider-branch-unchanged-turn",
        note: "one turn ending on the same branch; zero commits", writes: unchangedTurn.writes });
    } finally { await registry.close(); }
  });

  it("budgets a Details branch switch", async () => {
    const cwd = path.join(tempDir, "repo");
    mkdirSync(cwd);
    const config = path.join(tempDir, "gitconfig");
    writeFileSync(config, "");
    const git = (args: string[]) => runGitCommand(cwd, [
      "-c", "core.hooksPath=" + path.join(tempDir, "empty-hooks"),
      "-c", "commit.gpgsign=false", "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.invalid", ...args,
    ], { env: { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" } });
    await git(["init", "-b", "main"]);
    await git(["commit", "--allow-empty", "-m", "init"]);
    await git(["branch", "topic"]);
    const threadId = "a2222222-2222-4222-8222-222222222222";
    const identity = { backend: "claude" as const, threadId };
    const sessions = new ClaudeSessionStore(path.join(tempDir, "claude"));
    await sessions.save({ cwd, thread: {
      id: threadId, source: "claude", title: "Switch budget", titleSource: "explicit", projectKey: cwd,
      linkedDirectories: [{ id: cwd, path: cwd, label: "repo", kind: "local" }],
    } });
    await store.setThreadExpectedBranch({ ...identity, branch: "main" });
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(), overlayStore: store,
      agentToolMcpServer: null, pdfToolMcpServer: null, claudeBackendOptions: { store: sessions },
    });
    try {
      await registry.listThreads({ backend: "claude" });
      const switched = await measureSqliteWrites(() => registry.switchThreadBranch({ ...identity, branch: "topic" }));
      expect((await git(["branch", "--show-current"])).stdout.trim()).toBe("topic");
      expect(await store.getThreadOverlayState(identity)).toMatchObject({
        gitBranch: "topic", observedGitBranch: "topic",
      });
      expectSqliteWriteBudget({ scenario: "details-branch-switch",
        note: "One operator branch switch from the Details rail: the expected-branch overlay write. Operator-paced; ~0.3 MB/day at 20 switches/day; nothing on idle.", writes: switched.writes });
    } finally { await registry.close(); }
  });

  it.each([false, true])("steers Claude once per request and dispatches queued input only after completion (causal messaging=%s)", async (causal) => {
    const run = gitCommand.getMockImplementation()!;
    // This fixture is not a Git repository. Queue completion must wait on the
    // fake Claude result, not on an unrelated native Windows Git startup.
    gitCommand.mockImplementation(async (cwd, args, options) => {
      if (cwd === tempDir && args.join(" ") === "rev-parse --abbrev-ref HEAD") {
        return { stdout: "", stderr: "" };
      }
      return await run(cwd, args, options);
    });
    const finish = Promise.withResolvers<void>();
    const prompts: SDKUserMessage[] = [];
    const queries: Array<{ resume?: string }> = [];
    const events: AgentEvent[] = [];
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(), overlayStore: store,
      agentToolMcpServer: null, pdfToolMcpServer: null,
      claudeBackendOptions: {
        store: new ClaudeSessionStore(path.join(tempDir, "claude")),
        getSessionInfo: async () => undefined,
        inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in" }),
        discoverModels: async () => [],
        query: ({ prompt, options = {} }) => {
          const first = queries.length === 0;
          queries.push(options);
          if (typeof prompt === "string") throw new Error("Expected streaming input");
          const input = prompt[Symbol.asyncIterator]();
          async function* messages(): AsyncGenerator<ClaudeMessage> {
            prompts.push((await input.next()).value);
            yield { type: "system", subtype: "init", session_id: options.sessionId ?? options.resume } as ClaudeMessage;
            if (first) {
              await finish.promise;
              prompts.push((await input.next()).value);
            }
            yield { type: "result", subtype: "success", is_error: false,
              user_message_uuid: prompts.at(-1)?.uuid,
            } as ClaudeMessage;
          }
          return Object.assign(messages(), { close: () => { finish.resolve(); } }) as unknown as ClaudeQuery;
        },
      },
    });
    registry.onEvent((event) => { events.push(event); });
    try {
      const { threadId } = await registry.startThread({ backend: "claude", cwd: tempDir, executionMode: "default" });
      const identity = { backend: "claude" as const, threadId };
      const causalMessagingSource = { ownerId: "1".repeat(64), requestId: "2".repeat(64), surfaceSelector: "3".repeat(64) };
      const started = await registry.startTurn({ ...identity, input: [{ type: "text", text: "Start" }],
        ...(causal ? { messageOrigin: { kind: "messaging" as const, causalMessagingSource } } : {}) });
      await vi.waitFor(() => expect(prompts).toHaveLength(1));
      // Keep terminal accounting and setup outside the per-steer write budget.
      await vi.waitFor(() => expect(events.some((event) => event.notification.method === "backend/providerStatus/updated")).toBe(true));
      expect(await registry.submitTurn({ ...identity, input: [{ type: "text", text: "Next queued task" }] }))
        .toMatchObject({ status: "queued" });
      const request = { ...identity, expectedTurnId: started.turnId, requestId: "steer-fixture",
        input: [{ type: "text" as const, text: "Focus on the PR" }] };
      const origin = { kind: "agent" as const, sourceThread: { backend: "codex" as const, threadId: "sender", title: "Sender" },
        ...(causal ? { causalMessagingSource } : {}) };
      const { writes } = await measureSqliteWrites(async () => {
        expect(await registry.steerTurn(request, origin)).toMatchObject({ disposition: "steered", turnId: started.turnId });
        expect(await registry.steerTurn(request, origin)).toMatchObject({ disposition: "steered", turnId: started.turnId });
      });
      expectSqliteWriteBudget({ scenario: causal ? "messaging-causal-steer" : "claude-steer",
        note: causal ? "One attributed Claude steer updates its current turn's causal reference once; one idempotent retry adds no writes. No history traversal or timer writes."
          : "one steer with agent origin plus one idempotent retry; no timer writes", writes });
      if (causal) {
        expect(await registry.readCausalMessagingContext({ ...identity, turnId: started.turnId })).toEqual({ causalMessagingSource });
        expect((await store.readThreadMessageOrigins({ ...identity, messageIds: [`user:${started.turnId}`] }))[`user:${started.turnId}`]?.kind).toBe("messaging");
      }
      expect(queries).toHaveLength(1);
      expect(prompts).toHaveLength(1);
      finish.resolve();
      await vi.waitFor(() => expect(events.filter((event) => event.notification.method === "turn/completed")).toHaveLength(2));
      expect(queries).toHaveLength(2);
      expect(queries[1].resume).toBe(threadId);
      expect(prompts.map((prompt) => prompt.message.content)).toEqual([
        [{ type: "text", text: "Start" }], [{ type: "text", text: "Focus on the PR" }], [{ type: "text", text: "Next queued task" }],
      ]);
      expect(prompts[1].priority).toBe("next");
      const replay = await registry.readThread(identity);
      expect(replay.replay.messages.find((message) => message.text === "Focus on the PR")?.origin).toEqual(origin);
      expect(registry.getActiveTurnForThread(identity)).toBeUndefined();
    } finally {
      finish.resolve();
      try { await registry.close(); }
      finally { gitCommand.mockImplementation(run); }
    }
  });

  it("budgets Claude result accounting independently of context updates and preserves provider pricing", async () => {
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(), overlayStore: store,
      agentToolMcpServer: null, pdfToolMcpServer: null,
    });
    const internal = registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    };
    const target = { backend: "claude" as const, threadId: "claude-usage-fixture" };
    try {
      const { writes } = await measureSqliteWrites(async () => {
        for (let index = 0; index < 100; index += 1) {
          await internal.emit({ backend: "claude", notification: {
            method: "thread/contextWindow/updated", params: {
              threadId: target.threadId, turnId: "turn", usedTokens: 1000 + index, modelContextWindow: 200_000,
            },
          } });
        }
        await internal.emit({ backend: "claude", notification: {
          method: "thread/tokenUsage/updated", params: {
            threadId: target.threadId, turnId: "turn", model: "claude-opus-5-5",
            tokenUsage: { last: { inputTokens: 350, cachedInputTokens: 200, cacheWriteInputTokens: 50, outputTokens: 20, totalTokens: 370 }, claudeCostUSD: 0.123456 },
          },
        } });
        await registryModules(registry).threadUsageLedger.flushLiveThreadUsageLines();
      });
      const pricing = await store.readThreadPricing(target);
      expect(pricing.lines).toHaveLength(1);
      expect(pricing.lines[0]).toMatchObject({
        provider: "anthropic", pricingBasis: "provider-reported", priceStatus: "priced",
        totalCostMicros: 123456, inputTokens: 350, cachedInputTokens: 200, cacheWriteInputTokens: 50,
        outputTokens: 20, turnUsageAttributed: true,
      });
      const entry = buildTurnUsageActivityEntryFromLine({ line: pricing.lines[0], turn: { id: "turn", status: "completed" } });
      expect(entry?.details.find((detail) => detail.id.endsWith("-cost"))?.label).toContain("provider estimate");
      expect(entry?.details.some((detail) => detail.id.endsWith("-input-cost") || detail.id.endsWith("-output-cost"))).toBe(false);
      expectSqliteWriteBudget({ scenario: "claude-result-usage", note: "100 context updates plus one result usage event and ledger flush; context does not write SQLite; 1 commit/turn, measured 65,920 bytes: ~6.6 MB/day at 100 turns/day, zero idle writes", writes });
    } finally { await registry.close(); }
  });

  it.each([
    ["completed", true],
    ["failed", true],
    ["completed", false],
  ] as const)("budgets Antigravity %s turn settlement with reported usage=%s", async (status, reportsUsage) => {
    const backend = "acp:antigravity";
    const model = "gemini-4-neon";
    const now = Date.UTC(2026, 10, 23);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const promptResult = Promise.withResolvers<unknown>();
    const transport = new FakeAcpAgentTransport({
      "session/new": { sessionId: "antigravity-usage", models: { currentModelId: model, availableModels: [{ modelId: model }] } },
      "session/prompt": promptResult.promise,
    });
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(), overlayStore: store,
      agentToolMcpServer: null, pdfToolMcpServer: null,
      acpAgentStore: createAcpAgentStoreMock([{
        backendId: backend, registryId: "antigravity", name: "Antigravity",
        distributionKind: "local", distributionSource: "agy",
        installStatus: "installed", authStatus: "not-required", verificationStatus: "not-applicable",
        allowlistRuleId: "local-antigravity-cli", installedAt: now, updatedAt: now,
        runtimeCapabilities: {
          schemaVersion: 1, status: "discovered", checkedAt: now,
          models: { currentModelId: model, availableModels: [{ id: model }] },
        },
        launchDescriptor: { backendId: backend, registryId: "antigravity", distributionKind: "local", command: "agy", args: [], env: {} },
      }]),
      // Isolate accounting from the session metadata writes that predate usage support.
      acpSessionStore: createAcpSessionStoreMock([]),
      acpRolloutStore: null,
      createAcpTransport: () => transport,
    });
    const terminal = Promise.withResolvers<string>();
    registry.onEvent(({ notification }) => {
      if (notification.method === "turn/completed" || notification.method === "turn/failed") {
        terminal.resolve(notification.method);
      }
    });
    try {
      const { threadId } = await registry.startThread({
        backend, cwd: tempDir, executionMode: "default", acpRuntime: { currentModelId: model },
      });
      const { turnId } = await registry.startTurn({ backend, threadId, input: [{ type: "text", text: "Hello" }] });
      const { writes } = await measureSqliteWrites(async () => {
        if (status === "completed") {
          transport.emitSessionUpdate(threadId, {
            sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" },
          });
        }
        promptResult.resolve({
          stopReason: status === "completed" ? "end_turn" : "max_tokens",
          ...(reportsUsage ? {
            usage: { inputTokens: 100, cachedReadTokens: 20, cachedWriteTokens: 10, outputTokens: 5, thoughtTokens: 4 },
          } : {}),
        });
        expect(await terminal.promise).toBe(`turn/${status}`);
      });
      const pricing = await store.readThreadPricing({ backend, threadId });
      const usageLines = pricing.lines.filter((line) => line.source === "live" && line.turnId === turnId);
      expect(usageLines).toHaveLength(reportsUsage ? 1 : 0);
      if (reportsUsage) {
        expect(usageLines[0]).toMatchObject({
          turnId, completedAt: now, model, provider: "google", priceStatus: "priced",
          inputTokens: 130, cacheWriteInputTokens: 10, outputTokens: 5, totalCostMicros: 408,
        });
      }
      expectSqliteWriteBudget({
        scenario: `antigravity-${status}-${reportsUsage ? "with-usage" : "without-usage"}`,
        note: reportsUsage
          ? "One Antigravity prompt settlement with usage. Usage adds one commit and 78,280 WAL bytes over the completion baseline, or 7.83 MB/day at 100 turns/day."
          : "One Antigravity prompt settlement without usage. Terminal accounting makes no writes.",
        writes,
      });
    } finally {
      promptResult.resolve({ stopReason: "cancelled" });
      clock.mockRestore();
      await registry.close();
    }
  });

  it("budgets a Claude turn's live usage reports at one commit each", async () => {
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(), overlayStore: store,
      agentToolMcpServer: null, pdfToolMcpServer: null,
    });
    const internal = registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    };
    const target = { backend: "claude" as const, threadId: "claude-live-usage-fixture" };
    const report = (step: number) => internal.emit({ backend: "claude", notification: {
      method: "thread/tokenUsage/updated", params: {
        threadId: target.threadId, turnId: "turn", model: "claude-opus-5-5",
        tokenUsage: { last: { inputTokens: 350 * step, cachedInputTokens: 200 * step, cacheWriteInputTokens: 50,
          outputTokens: 20 * step, totalTokens: 370 * step }, claudeCostUSD: 0.1 * step },
      },
    } });
    try {
      const { writes } = await measureSqliteWrites(async () => {
        // Three reports 30 seconds apart while the turn runs, then the result's.
        for (let step = 1; step <= 4; step += 1) {
          await report(step);
          await registryModules(registry).threadUsageLedger.flushLiveThreadUsageLines();
        }
      });
      const pricing = await store.readThreadPricing(target);
      expect(pricing.lines).toHaveLength(1);
      expect(pricing.lines[0]).toMatchObject({ totalCostMicros: 400_000, outputTokens: 80 });
      expectSqliteWriteBudget({ scenario: "claude-live-turn-usage", note: "Three live reports and the result, each in its own flush window. One commit per changed report. At one report every 30 seconds, the measured mix projects about 3.1 MB of WAL per streaming hour.", writes });
    } finally { await registry.close(); }
  });

  it("budgets Claude creation and operator mode changes without repeat-selection writes", async () => {
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(), overlayStore: store,
      agentToolMcpServer: null, pdfToolMcpServer: null,
      claudeBackendOptions: {
        store: new ClaudeSessionStore(path.join(tempDir, "claude")),
        inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in" }),
      },
    });
    try {
      const { result, writes: creation } = await measureSqliteWrites(async () =>
        await registry.startThread({ backend: "claude", cwd: tempDir, executionMode: "default" }));
      expectSqliteWriteBudget({ scenario: "claude-thread-creation", note: "One Claude thread creation through the registry, including one pre-baseline creation record. SDK transcripts and resume metadata use files.", writes: creation });
      const target = { backend: "claude" as const, threadId: result.threadId, executionMode: "auto" as const };
      const { writes } = await measureSqliteWrites(async () => {
        await registry.setThreadExecutionMode(target);
        for (let i = 0; i < 100; i++) await registry.setThreadExecutionMode(target);
      });
      expectSqliteWriteBudget({ scenario: "claude-permission-selection", note: "one operator mode selection; 100 duplicate selections add no writes", writes });
    } finally { await registry.close(); }
  });

  it("shows Claude's own sub-agents as harness cards and in the thread list's tray, never in Actions", async () => {
    const run = gitCommand.getMockImplementation()!;
    // This fixture is not a Git repository; keep native Git startup out of the turn.
    gitCommand.mockImplementation(async (cwd, args, options) => {
      if (cwd === tempDir && args.join(" ") === "rev-parse --abbrev-ref HEAD") {
        return { stdout: "", stderr: "" };
      }
      return await run(cwd, args, options);
    });
    const progressGate = Promise.withResolvers<void>();
    const progressDone = Promise.withResolvers<void>();
    const finishGate = Promise.withResolvers<void>();
    const events: AgentEvent[] = [];
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(), overlayStore: store,
      agentToolMcpServer: null, pdfToolMcpServer: null,
      claudeBackendOptions: {
        store: new ClaudeSessionStore(path.join(tempDir, "claude")),
        getSessionInfo: async () => undefined,
        inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in" }),
        discoverModels: async () => [],
        query: ({ prompt, options = {} }) => {
          if (typeof prompt === "string") throw new Error("Expected streaming input");
          const input = prompt[Symbol.asyncIterator]();
          async function* messages(): AsyncGenerator<ClaudeMessage> {
            await input.next();
            yield { type: "system", subtype: "init", session_id: options.sessionId ?? options.resume } as ClaudeMessage;
            yield { type: "assistant", parent_tool_use_id: null, message: {
              id: "spawn", content: [{ type: "tool_use", id: "tool-agent", name: "Agent", input: { description: "Audit the SDK" } }],
            } } as ClaudeMessage;
            yield { type: "system", subtype: "task_started", task_id: "agent-1", tool_use_id: "tool-agent",
              description: "Audit the SDK", task_type: "local_agent", subagent_type: "general-purpose",
              is_backgrounded: true } as ClaudeMessage;
            yield { type: "user", parent_tool_use_id: null, tool_use_result: { status: "async_launched", agentId: "agent-1" },
              message: { content: [{ type: "tool_result", tool_use_id: "tool-agent", content: "Async agent launched." }] } } as ClaudeMessage;
            yield { type: "result", subtype: "success", is_error: false, result: "waiting" } as ClaudeMessage;
            await progressGate.promise;
            for (let index = 0; index < 20; index += 1) {
              yield { type: "system", subtype: "task_progress", task_id: "agent-1", tool_use_id: "tool-agent",
                description: "Audit the SDK", usage: { total_tokens: index, tool_uses: index, duration_ms: index },
                last_tool_name: "Grep" } as ClaudeMessage;
            }
            progressDone.resolve();
            await finishGate.promise;
            yield { type: "system", subtype: "task_notification", task_id: "agent-1", tool_use_id: "tool-agent",
              status: "completed", output_file: "", summary: "Audit done" } as ClaudeMessage;
          }
          return Object.assign(messages(), { close: () => { finishGate.resolve(); } }) as unknown as ClaudeQuery;
        },
      },
    });
    registry.onEvent((event) => { events.push(event); });
    const panel = async (threadId: string) => ({
      counts: await store.readThreadSubAgentLensCounts({ backend: "claude", threadId, visibleSince: 0 }),
      cards: await store.listThreadSubAgentLensPage({
        backend: "claude", threadId, lens: "harness", limit: 20, offset: 0, visibleSince: 0,
      }),
    });
    const tray = async (threadId: string) =>
      (await registry.listThreads({ backend: "claude", forceRefresh: true }))
        .find((thread) => thread.id === threadId)?.codexNativeSubAgents;
    try {
      const { threadId } = await registry.startThread({ backend: "claude", cwd: tempDir, executionMode: "default" });
      await registry.startTurn({ backend: "claude", threadId, input: [{ type: "text", text: "Audit" }] });
      await vi.waitFor(async () => expect((await panel(threadId)).cards).toHaveLength(1));

      // Running: a harness card, a working tray row, and no Actions row.
      expect(await panel(threadId)).toMatchObject({
        counts: { harness: 1, pwragent: 0, "token-miser": 0 },
        cards: [{ monitorId: "claude-native:agent-1", task: "Audit the SDK", status: "running",
          backend: "claude", agentName: "general-purpose" }],
      });
      expect(await tray(threadId)).toEqual([expect.objectContaining({
        threadId: "claude-native:agent-1", title: "Audit the SDK", threadStatus: "active", agentNickname: "general-purpose",
      })]);
      expect((await registry.listBackgroundTerminals({ backend: "claude", threadId })).terminals).toEqual([]);
      // Waiting For still lists it: Claude takes another turn when it ends.
      expect(registry.listBackendTaskWakes({ backend: "claude", threadId })).toEqual([expect.objectContaining({
        processId: "agent-1", kind: "agent", command: "Audit the SDK", background: true,
      })]);
      expect(events.filter((event) => event.notification.method === "thread/backgroundTasks/updated")
        .flatMap((event) => (event.notification.params as { tasks: unknown[] }).tasks)).toEqual([]);
      expect(events.some((event) => event.notification.method === "thread/subAgents/updated")).toBe(true);

      // Progress is a live view; it never writes the card.
      const progress = await measureSqliteWrites(async () => {
        progressGate.resolve();
        await progressDone.promise;
      });
      expectSqliteWriteBudget({ scenario: "claude-subagent-progress",
        note: "20 progress reports from one running Claude sub-agent; progress stays in memory, zero commits", writes: progress.writes });

      finishGate.resolve();
      await vi.waitFor(async () => expect((await panel(threadId)).cards[0]?.status).toBe("success"));
      expect((await panel(threadId)).cards[0]).toMatchObject({
        monitorId: "claude-native:agent-1", outcome: "success", lastMessage: "Audit done", completedAt: expect.any(Number),
      });
      expect(await tray(threadId)).toEqual([expect.objectContaining({
        threadId: "claude-native:agent-1", threadStatus: "idle",
      })]);
      await vi.waitFor(() => expect(registry.listBackendTaskWakes({ backend: "claude", threadId })).toEqual([]));
    } finally {
      // A failed assertion must not leave the fake session parked on a gate,
      // or closing it hangs and hides the failure behind a timeout.
      progressGate.resolve();
      finishGate.resolve();
      await registry.close();
    }
  });

  it("budgets one commit when a Claude sub-agent starts and one when it ends", async () => {
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(), overlayStore: store,
      agentToolMcpServer: null, pdfToolMcpServer: null,
    });
    const internal = registryModules(registry).subAgentMonitorService;
    const card = { monitorId: "claude-native:agent-1", taskId: "agent-1", task: "Audit the SDK", agentName: "Explore", startedAt: 1 };
    try {
      const { writes } = await measureSqliteWrites(async () => {
        await internal.recordClaudeSubAgents({ threadId: "claude-thread", subAgents: [{ ...card, status: "running" }] });
        await internal.recordClaudeSubAgents({ threadId: "claude-thread", subAgents: [{ ...card, status: "success", lastMessage: "Done" }] });
        // A card that ended keeps its end; a late report writes nothing.
        await internal.recordClaudeSubAgents({ threadId: "claude-thread", subAgents: [{ ...card, status: "running" }] });
      });
      expect(await store.getThreadSubAgent({ backend: "claude", threadId: "claude-thread", monitorId: card.monitorId }))
        .toMatchObject({ status: "success", outcome: "success", lastMessage: "Done" });
      expectSqliteWriteBudget({ scenario: "claude-subagent-cards",
        note: "one Claude sub-agent's start and end, then a late report: 2 commits per sub-agent, ~24.7 KB WAL each; ~1 MB/day at 20 sub-agents/day, ~10 MB/day at 200; zero idle", writes });
    } finally { await registry.close(); }
  });

  it("budgets real streamed ACP native sub-agent writes (Antigravity coalesced launch/settle and Grok zero-write progress)", async () => {
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(), overlayStore: store,
      agentToolMcpServer: null, pdfToolMcpServer: null,
    });
    const internal = registryModules(registry).subAgentMonitorService;
    const buildAgent = (backendId: "acp:antigravity" | "acp:grok", registryId: string): AcpInstalledAgentRecord => ({
      backendId,
      registryId,
      name: registryId,
      version: "1.0.70",
      installStatus: "installed",
      authStatus: "authenticated",
      distributionKind: "local",
      distributionSource: registryId,
      verificationStatus: "not-applicable",
      allowlistRuleId: `local-${registryId}`,
      launchDescriptor: {
        backendId,
        registryId,
        distributionKind: "local",
        command: `/opt/example/${registryId}`,
        args: [],
        env: {},
      },
      installedAt: 1_000,
      updatedAt: 1_000,
    });

    // 1. Antigravity: 4 parallel invoke_subagent tool_calls coalesced into 1 launch commit
    //    + 1 turn-settlement commit (2 commits total) driven through AcpBackendAdapter.
    let resolveAgPrompt!: (value: { stopReason: string }) => void;
    const agTransport = new FakeAcpAgentTransport({ "session/new": { sessionId: "ag-thread" } });
    const agBaseRequest = agTransport.request.bind(agTransport);
    agTransport.request = async (method, params, timeoutMs) => {
      if (method === "session/prompt") {
        agTransport.requests.push({ method, params, timeoutMs });
        return await new Promise((resolve) => {
          resolveAgPrompt = resolve as (value: { stopReason: string }) => void;
        });
      }
      return await agBaseRequest(method, params, timeoutMs);
    };
    const agAgent = buildAgent("acp:antigravity", "antigravity");
    const agSessions = new Map<string, AcpSessionMetadata>();
    const agAdapter = new AcpBackendAdapter({
      captureStores: [],
      discoverLocalAcpAgents: async () => [],
      acpAgentStore: {
        getInstalledAgent: (id) => (id === "acp:antigravity" ? agAgent : undefined),
        listInstalledAgents: () => [agAgent],
        upsertInstalledAgent: () => {},
      },
      acpSessionStore: {
        getSession: (_backendId, sessionId) => agSessions.get(sessionId),
        listSessions: () => [...agSessions.values()],
        upsertSession: (metadata) => { agSessions.set(metadata.sessionId, metadata); },
      },
      createAcpTransport: () => agTransport,
      emit: async () => {},
      handleServerRequest: async () => ({}),
      recordSubAgents: async (params) => { await internal.recordAcpSubAgents(params); },
    });

    // 2. Grok: 25 streamed subagent_progress ticks through AcpBackendAdapter write 0 commits.
    let resolveGrokPrompt!: (value: { stopReason: string }) => void;
    const grokTransport = new FakeAcpAgentTransport({ "session/new": { sessionId: "grok-thread" } });
    const grokBaseRequest = grokTransport.request.bind(grokTransport);
    grokTransport.request = async (method, params, timeoutMs) => {
      if (method === "session/prompt") {
        grokTransport.requests.push({ method, params, timeoutMs });
        return await new Promise((resolve) => {
          resolveGrokPrompt = resolve as (value: { stopReason: string }) => void;
        });
      }
      return await grokBaseRequest(method, params, timeoutMs);
    };
    const grokAgent = buildAgent("acp:grok", "grok");
    const grokSessions = new Map<string, AcpSessionMetadata>();
    const grokAdapter = new AcpBackendAdapter({
      captureStores: [],
      discoverLocalAcpAgents: async () => [],
      acpAgentStore: {
        getInstalledAgent: (id) => (id === "acp:grok" ? grokAgent : undefined),
        listInstalledAgents: () => [grokAgent],
        upsertInstalledAgent: () => {},
      },
      acpSessionStore: {
        getSession: (_backendId, sessionId) => grokSessions.get(sessionId),
        listSessions: () => [...grokSessions.values()],
        upsertSession: (metadata) => { grokSessions.set(metadata.sessionId, metadata); },
      },
      createAcpTransport: () => grokTransport,
      emit: async () => {},
      handleServerRequest: async () => ({}),
      recordSubAgents: async (params) => { await internal.recordAcpSubAgents(params); },
    });

    try {
      const agClient = await agAdapter.getClient("acp:antigravity");
      const agSession = await agClient.startSession({ cwd: "/tmp/ag-budget", executionMode: "default" });
      await agClient.startPrompt({ sessionId: agSession.sessionId, prompt: "Audit four repos", turnId: "ag-turn-1" });

      const agMeasured = await measureSqliteWrites(async () => {
        for (const index of [1, 2, 3, 4]) {
          agTransport.emitSessionUpdate(agSession.sessionId, {
            sessionUpdate: "tool_call",
            toolCallId: `call-${index}`,
            name: "invoke_subagent",
            title: "Run invoke_subagent",
            status: "in_progress",
            args: { Role: `Auditor ${index}`, TypeName: "research", Prompt: `Audit repo ${index}` },
          });
          agTransport.emitSessionUpdate(agSession.sessionId, {
            sessionUpdate: "tool_call_update",
            toolCallId: `call-${index}`,
            status: "completed",
            rawOutput: { conversationId: `10000000-aaaa-4bbb-8ccc-ddddddddddd${index}` },
          });
        }
        const monitorIds = [1, 2, 3, 4].map((index) => `acp-native:call-${index}`);
        await vi.waitFor(async () => {
          const cards = await store.getThreadSubAgents({
            backend: "acp:antigravity",
            threadId: agSession.sessionId,
            monitorIds,
          });
          expect(cards).toHaveLength(4);
          expect(cards.every((c) => c.status === "running")).toBe(true);
        });

        agTransport.emitSessionUpdate(agSession.sessionId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Finished auditing all four repos." },
        });
        resolveAgPrompt({ stopReason: "end_turn" });

        await vi.waitFor(async () => {
          const cards = await store.getThreadSubAgents({
            backend: "acp:antigravity",
            threadId: agSession.sessionId,
            monitorIds,
          });
          expect(cards).toHaveLength(4);
          expect(cards.every((c) => c.status === "success")).toBe(true);
          expect(cards.every((c) => c.monitorThreadId?.endsWith(c.monitorId.slice(-1)))).toBe(true);
        });
      });

      expect(await store.readThreadSubAgentLensCounts({
        backend: "acp:antigravity",
        threadId: agSession.sessionId,
        visibleSince: 0,
      })).toEqual({ harness: 4, pwragent: 0, "token-miser": 0 });
      expectSqliteWriteBudget({
        scenario: "acp-subagent-cards",
        note: "four parallel Antigravity invoke_subagent session/updates coalesced into 1 launch commit + 1 turn-settlement commit through AcpBackendAdapter (2 commits total; ~1.0 MB/day at 20 batches/day, zero progress/idle writes)",
        writes: agMeasured.writes,
      });

      const grokClient = await grokAdapter.getClient("acp:grok");
      const grokSession = await grokClient.startSession({ cwd: "/tmp/grok-budget", executionMode: "default" });
      await grokClient.startPrompt({ sessionId: grokSession.sessionId, prompt: "Research docs", turnId: "grok-turn-1" });
      grokTransport.emitSessionUpdate(grokSession.sessionId, {
        sessionUpdate: "subagent_spawned",
        subagent_id: "grok-sa-budget-1",
        subagent_type: "Explore",
        description: "Research docs",
        model: "grok-4.7",
      });
      await vi.waitFor(async () => {
        const stored = await store.getThreadSubAgent({
          backend: "acp:grok",
          threadId: grokSession.sessionId,
          monitorId: "acp-native:grok-sa-budget-1",
        });
        expect(stored?.status).toBe("running");
      });

      const progressMeasured = await measureSqliteWrites(async () => {
        for (let tick = 1; tick <= 25; tick += 1) {
          grokTransport.emitSessionUpdate(grokSession.sessionId, {
            sessionUpdate: "subagent_progress",
            subagent_id: "grok-sa-budget-1",
            tool_calls: tick,
            tokens_used: tick * 500,
          });
        }
        // Wait past the 25ms coalescing window so any regressed scheduled flush fires inside measurement.
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      expectSqliteWriteBudget({
        scenario: "acp-subagent-progress",
        note: "25 streamed Grok subagent_progress ticks through AcpBackendAdapter; progress stays in memory, zero commits",
        writes: progressMeasured.writes,
      });

      grokTransport.emitSessionUpdate(grokSession.sessionId, {
        sessionUpdate: "subagent_finished",
        subagent_id: "grok-sa-budget-1",
        status: "completed",
        output: "Done",
      });
      grokTransport.emitSessionUpdate(grokSession.sessionId, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Done." },
      });
      resolveGrokPrompt({ stopReason: "end_turn" });
      await vi.waitFor(async () => {
        const stored = await store.getThreadSubAgent({
          backend: "acp:grok",
          threadId: grokSession.sessionId,
          monitorId: "acp-native:grok-sa-budget-1",
        });
        expect(stored?.status).toBe("success");
      });
    } finally {
      await agAdapter.close();
      await grokAdapter.close();
      await registry.close();
    }
  });

  it("persists a federated bulk dismissal in one commit and retains the original cards", async () => {
    const identity = { backend: "codex", threadId: "parent" } as const;
    const otherIdentity = { ...identity, backend: "claude" } as const;
    const failures: ThreadSubAgentSummary[] = Array.from({ length: 102 }, (_, index) => ({
      monitorId: `monitor-${index}`, task: `Task ${index}`, createdAt: index + 1, updatedAt: index + 1,
      status: index % 2 === 0 ? "failed" : "failure", completedAt: index + 1,
    }));
    const running: ThreadSubAgentSummary = { ...failures[0]!, monitorId: "running", status: "running", completedAt: undefined };
    const newFailure = { ...failures[0]!, monitorId: "new-failure" };
    await store.upsertThreadSubAgents({ ...identity, subAgents: failures });
    await store.upsertThreadSubAgents({ ...otherIdentity, subAgents: [failures[0]!] });
    // Simulate existing cards written before this schema change.
    stateDb.raw.exec("DROP TABLE thread_sub_agent_failure_dismissals");
    const dbPath = path.join(tempDir, "state.db");
    StateDb.open(dbPath).close();
    const request = { ...identity, attempts: [...failures, running].map(({ monitorId, createdAt }) => ({
      monitorId, attemptId: String(createdAt),
    })) };

    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(), overlayStore: store,
      agentToolMcpServer: null, pdfToolMcpServer: null,
    });
    const events = vi.fn();
    const unsubscribe = registry.onEvent(events);
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    const backend = { dismissFailedSubAgents: registry.dismissFailedSubAgents.bind(registry) };
    registerFederationBackendHandlers({ router, backend: backend as FederationBackendOperations });
    const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    const client = new FederationRemoteBackendClient(rpc);
    const connect = (capabilities: Parameters<typeof router.registerConnection>[0]["capabilities"]) =>
      router.registerConnection({ peerId: "viewer", capabilities, sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    try {
      await registry["subAgentStartupReconciliation"];
      await store.upsertThreadSubAgent({ ...identity, subAgent: running });
      connect(["thread_detail"]);
      await expect(client.dismissFailedSubAgents(request)).rejects.toThrow();
      expect(projectActiveThreadSubAgents(await store.listActiveThreadSubAgents(identity))).toHaveLength(103);
      await store.upsertThreadSubAgent({ ...identity, subAgent: newFailure });
      connect(["thread_detail", "turn_control"]);

      const { writes } = await measureSqliteWrites(async () => {
        await expect(client.dismissFailedSubAgents(request)).resolves.toEqual({ dismissedCount: 102 });
      });
      expectSqliteWriteBudget({ scenario: "failed-subagent-bulk-dismissal",
        note: "One operator dismissal of 102 failures: 4,120 bytes per click, ~0.04 MB/day at 10 such dismissals/day, zero idle writes.", writes });
      expect(events.mock.calls.map(([event]) => event.notification)).toEqual([
        { method: "thread/subAgentFailures/dismissed", params: { threadId: "parent" } },
      ]);
      const retry = await measureSqliteWrites(() => client.dismissFailedSubAgents(request));
      expect(retry.result).toEqual({ dismissedCount: 0 });
      // Metrics count the implicit transaction even when UPDATE changes no rows.
      expect(retry.writes).toMatchObject({ rowsChanged: 0, walBytes: 0 });
      expect(events).toHaveBeenCalledOnce();

      // An update from the provider can replace the card body after dismissal.
      const revised = { ...failures[0]!, updatedAt: 200, lastMessage: "Final result" };
      await store.upsertThreadSubAgent({ ...identity, subAgent: revised });
      const reopened = StateDb.open(dbPath);
      try {
        const reopenedStore = new SqliteOverlayStore(reopened);
        const active = projectActiveThreadSubAgents(await reopenedStore.listActiveThreadSubAgents(identity));
        expect(active.map((card) => card.monitorId).sort()).toEqual([newFailure.monitorId, running.monitorId].sort());
        expect(await reopenedStore.listThreadSubAgents(identity)).toHaveLength(104);
        expect(await reopenedStore.getThreadSubAgent({ ...identity, monitorId: revised.monitorId })).toEqual(revised);
        expect(await reopenedStore.listActiveThreadSubAgents(otherIdentity)).toEqual([failures[0]]);
      } finally { reopened.close(); }
    } finally {
      unsubscribe();
      await registry.close();
    }
  });

  it("budgets the origin a to-do card's Start thread records on its first prompt", async () => {
    const run = gitCommand.getMockImplementation()!;
    // This fixture is not a Git repository; keep native Git startup out of the budget.
    gitCommand.mockImplementation(async (cwd, args, options) => {
      if (cwd === tempDir && args.join(" ") === "rev-parse --abbrev-ref HEAD") {
        return { stdout: "", stderr: "" };
      }
      return await run(cwd, args, options);
    });
    const finish = Promise.withResolvers<void>();
    const prompts: SDKUserMessage[] = [];
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(), overlayStore: store,
      agentToolMcpServer: null, pdfToolMcpServer: null,
      claudeBackendOptions: {
        store: new ClaudeSessionStore(path.join(tempDir, "claude")),
        getSessionInfo: async () => undefined,
        inspectInstallation: async () => ({ executable: "/fixture/claude", authStatus: "signed-in" }),
        discoverModels: async () => [],
        query: ({ prompt, options = {} }) => {
          if (typeof prompt === "string") throw new Error("Expected streaming input");
          const input = prompt[Symbol.asyncIterator]();
          async function* messages(): AsyncGenerator<ClaudeMessage> {
            prompts.push((await input.next()).value);
            yield { type: "system", subtype: "init", session_id: options.sessionId ?? options.resume } as ClaudeMessage;
            // The turn stays open, so its completion stays outside the budget.
            await finish.promise;
            yield { type: "result", subtype: "success", is_error: false,
              user_message_uuid: prompts.at(-1)?.uuid,
            } as ClaudeMessage;
          }
          return Object.assign(messages(), { close: () => { finish.resolve(); } }) as unknown as ClaudeQuery;
        },
      },
    });
    try {
      const { threadId } = await registry.startThread({ backend: "claude", cwd: tempDir, executionMode: "default" });
      const identity = { backend: "claude" as const, threadId };
      const origin: AppServerThreadMessageOrigin = {
        kind: "agent",
        sourceThread: { backend: "codex", threadId: "raising-thread", title: "Raising thread" },
        threadTodo: { id: "todo-1", title: "Rewrite the CLI" },
      };
      const { result: started, writes } = await measureSqliteWrites(async () =>
        await registry.startTurn({ ...identity, input: [{ type: "text", text: "Rewrite the CLI" }], messageOrigin: origin }));
      expectSqliteWriteBudget({ scenario: "thread-todo-start-origin",
        note: "One to-do Start thread click: the started thread's first prompt with its to-do origin. The origin row is the only write the card adds; ~1.2 MB/day at 100 starts, zero idle writes.",
        writes });
      const messageId = `user:${started.turnId}`;
      expect((await store.readThreadMessageOrigins({ ...identity, messageIds: [messageId] }))[messageId]).toEqual(origin);
      await vi.waitFor(() => expect(prompts).toHaveLength(1));
    } finally {
      finish.resolve();
      try { await registry.close(); }
      finally { gitCommand.mockImplementation(run); }
    }
  });

  it("keeps 24 hourly inactive-thread sweeps read-only", async () => {
    const thread: AppServerThreadSummary = {
      id: "recently-restored", title: "Restored thread", titleSource: "explicit", source: "codex", threadStatus: "notLoaded",
      linkedDirectories: [], updatedAt: Date.now() - 31 * 24 * 60 * 60_000,
    };
    await store.setThreadArchiveTombstone({ backend: "codex", threadId: thread.id, restoredAt: Date.now() });
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient({ threads: [thread] }), overlayStore: store,
      getThreadArchivePolicy: () => ({ ...DEFAULT_THREAD_ARCHIVE_POLICY, mode: "age" }),
    });
    try {
      const { writes } = await measureSqliteWrites(async () => {
        for (let hour = 0; hour < 24; hour++) await registry.sweepInactiveThreads();
      });
      expectSqliteWriteBudget({ scenario: "inactive-thread-sweep-idle-day", note: "24 hourly sweeps of an unchanged restored thread: read-only, 0 MB/day of SQLite writes.", writes });
      expect((await new SqliteOverlayStore(stateDb).getThreadOverlayState({ backend: "codex", threadId: thread.id }))?.archiveRestoredAt).toEqual(expect.any(Number));
    } finally { await registry.close(); }
  });

  it("budgets one operator thread archive and its restore boundary", async () => {
    const thread: AppServerThreadSummary = {
      id: "auto-archive-budget", title: "Stale thread", titleSource: "explicit", source: "codex", threadStatus: "notLoaded",
      linkedDirectories: [], updatedAt: Date.now() - 31 * 24 * 60 * 60_000,
    };
    let archived = false;
    const client = Object.assign(createStubBackendClient(), {
      listThreads: async (params?: { archived?: boolean }) => params?.archived === archived ? [thread] : [],
      readThreadSummary: async () => thread,
      archiveThread: async () => { archived = true; return { threadId: thread.id }; },
      restoreThread: async () => { archived = false; return { threadId: thread.id }; },
    });
    const registry = createDesktopBackendRegistry({
      codexClient: client, overlayStore: store, messagingStore: null,
      getThreadArchivePolicy: () => ({ ...DEFAULT_THREAD_ARCHIVE_POLICY, mode: "age" }),
    });
    try {
      const { writes } = await measureSqliteWrites(async () => {
        await registry.archiveThread({ backend: "codex", threadId: thread.id });
        expect(archived).toBe(true);
        await registry.restoreThread({ backend: "codex", threadId: thread.id });
        await registry.sweepInactiveThreads();
        expect(archived).toBe(false);
      });
      expectSqliteWriteBudget({ scenario: "thread-archive-restore", note: "One conversation the operator archived and restored: two boundary commits, retention observation and restore; the hourly sweep after it writes nothing.", writes });
    } finally { await registry.close(); }
  });

  it("applies a profile model default to many launchpads in one commit", async () => {
    const before = { model: "gpt-6-sol", reasoningEffortsByModel: { "gpt-6-sol": "high" } };
    const after = { model: "gpt-6.1-sol", reasoningEffortsByModel: { "gpt-6.1-sol": "low" } };
    await store.setLaunchpadDefaults({ backend: "codex", model: before.model, reasoningEffort: "high" });
    for (let i = 0; i < 100; i++) {
      await store.upsertDirectoryLaunchpad({
        directoryKey: `directory:/repo-${i}`, directoryKind: "directory", directoryLabel: `Repo ${i}`,
        backend: "codex", executionMode: "default", workMode: "local", prompt: "draft",
        model: before.model, reasoningEffort: "high", createdAt: 1, updatedAt: 1,
      });
    }
    const { writes } = await measureSqliteWrites(async () => {
      expect(store.applyProviderModelDefaults({ codex: before }, { codex: after })).toBe(100);
    });
    expect(writes.commits).toBe(1);
    expectSqliteWriteBudget({
      scenario: "profile-model-default-launchpads",
      note: "One profile model change updates 100 directory launchpads and learned defaults in one transaction.",
      writes,
    });
    const { writes: unchanged } = await measureSqliteWrites(async () => {
      expect(store.applyProviderModelDefaults({ codex: after }, { codex: after })).toBe(0);
    });
    expect(unchanged.commits).toBe(0);
  });

  it.each(["codex", "acp:kimi"] as const)("claims a %s monitor suggestion once per turn, durably, with no per-poll writes", async (backend) => {
    const target = { backend, threadId: "monitor-parent", turnId: "turn-1" };
    await store.setThreadMonitorJobSuggestions({ ...target, enabled: false });
    expect((await store.getThreadOverlayState(target))?.monitorJobSuggestionsEnabled).toBe(false);
    await store.setThreadMonitorJobSuggestions({ ...target, enabled: null });
    expect((await store.getThreadOverlayState(target))?.monitorJobSuggestionsEnabled).toBeUndefined();
    const { writes } = await measureSqliteWrites(async () => {
      expect(store.claimMonitorJobSuggestion(target)).toBe(true);
      for (let i = 0; i < 100; i++) expect(store.claimMonitorJobSuggestion(target)).toBe(false);
      const reopened = new SqliteOverlayStore(stateDb);
      expect(reopened.claimMonitorJobSuggestion(target)).toBe(false);
    });
    expectSqliteWriteBudget({ scenario: "monitor-job-suggestion-claim", note: "one durable claim per qualifying turn; 100 duplicate events and store reopen write nothing", writes });
    expect(store.claimMonitorJobSuggestion({ ...target, turnId: "turn-2" })).toBe(true);
  });

  it("persists Agent promotion and demotion only at the operator boundary", async () => {
    const identity = { backend: "codex" as const, threadId: "fixture-promoted" };
    const client = Object.assign(createStubBackendClient(), {
      readServerCapabilities: async () => ({ codeModeOutputReducer: { protocolVersion: 1 as const, dynamicToolsResumeField: "dynamicTools" as const } }),
      refreshThreadTools: vi.fn(async () => undefined),
    });
    const registry = createDesktopBackendRegistry({ codexClient: client, overlayStore: store });
    try {
      const { writes } = await measureSqliteWrites(async () => {
        await registry.setThreadAgent({ ...identity, agent: { name: "Fixture manager" } });
        const reopened = new SqliteOverlayStore(stateDb);
        expect((await reopened.getThreadOverlayState(identity))?.agent?.name).toBe("Fixture manager");
        await registry.setThreadAgent({ ...identity, agent: null });
        expect((await reopened.getThreadOverlayState(identity))?.agent).toBeUndefined();
      });
      expectSqliteWriteBudget({ scenario: "agent-designation-toggle", note: "one promotion plus one demotion; no per-turn, per-tool or idle writes", writes });
    } finally { await registry.close(); }
  });

  it.each([false, true])("budgets durable queued Agent changes without idle or retry writes (failure: %s)", async (fail) => {
    const identity = { backend: "codex" as const, threadId: "fixture-queued-agent" };
    const agent = { name: "Fixture manager" };
    const refreshThreadTools = vi.fn(async () => { if (fail) throw new Error("Fixture failure"); });
    const client = Object.assign(createStubBackendClient(), {
      readServerCapabilities: async () => ({ codeModeOutputReducer: { protocolVersion: 1 as const, dynamicToolsResumeField: "dynamicTools" as const } }),
      refreshThreadTools,
    });
    const registry = createDesktopBackendRegistry({ codexClient: client, overlayStore: store });
    const internals = registry as unknown as {
      threadHasActiveTurn: () => boolean;
      flushQueuedAgentChange: (threadId: string) => Promise<void>;
    };
    const active = vi.spyOn(internals, "threadHasActiveTurn").mockReturnValue(true);
    try {
      const { writes } = await measureSqliteWrites(async () => {
        await registry.setThreadAgent({ ...identity, agent });
        for (let i = 0; i < 100; i++) await registry.setThreadAgent({ ...identity, agent });
        const reopened = new SqliteOverlayStore(stateDb);
        expect((await reopened.getThreadOverlayState(identity))?.queuedAgentChange?.agent).toEqual(agent);
        expect((await reopened.getThreadOverlayState(identity))?.agent).toBeUndefined();
        active.mockReturnValue(false);
        for (let i = 0; i < 100; i++) await internals.flushQueuedAgentChange(identity.threadId);
        const result = await reopened.getThreadOverlayState(identity);
        if (fail) expect(result?.agent).toBeUndefined();
        else expect(result?.agent).toMatchObject(agent);
        expect(result?.queuedAgentChange?.error).toEqual(fail ? "Fixture failure" : undefined);
        expect(refreshThreadTools).toHaveBeenCalledOnce();
      });
      expectSqliteWriteBudget({
        scenario: fail ? "agent-designation-queue-failure" : "agent-designation-queue-apply",
        note: "one queue commit plus one apply/error commit; 100 duplicate requests and 100 idle boundaries add no writes",
        writes,
      });
    } finally { active.mockRestore(); await registry.close(); }
  });

  it("stores a Codex skill snapshot with the existing creation write and keeps it across resume", async () => {
    const target = { backend: "codex" as const, threadId: "profiled", executionMode: "default" as const };
    const codexSkillProfile = {
      profileId: "release",
      profileName: "Release prep",
      hiddenSkills: ["design-preview"],
    };
    const { writes: baseline } = await measureSqliteWrites(() =>
      store.setThreadExecutionMode({ ...target, threadId: "default-skills" }));
    const { writes: profiled } = await measureSqliteWrites(() =>
      store.setThreadExecutionMode({ ...target, codexSkillProfile }));
    expect(profiled.commits).toBe(baseline.commits);
    expect(profiled.statements).toBe(baseline.statements);
    const reopened = new SqliteOverlayStore(stateDb);
    const { writes: resumed } = await measureSqliteWrites(async () => {
      for (let turn = 0; turn < 10; turn++) {
        expect((await reopened.getThreadOverlayState(target))?.codexSkillProfile).toEqual(codexSkillProfile);
        await reopened.setThreadExecutionMode(target);
      }
    });
    expect(resumed.commits).toBe(0);
  });

  it("persists an operator Auto selection and audit entry without per-review writes", async () => {
    await store.setThreadExecutionMode({ backend: "codex", threadId: "auto-thread", executionMode: "default" });
    const { writes } = await measureSqliteWrites(async () => {
      await store.setThreadExecutionMode({ backend: "codex", threadId: "auto-thread", executionMode: "auto" });
      await store.appendPermissionTransition({ backend: "codex", threadId: "auto-thread", transition: {
        id: "auto-change", fromExecutionMode: "default", toExecutionMode: "auto", status: "applied", occurredAt: 1000,
      } });
    });
    expectSqliteWriteBudget({ scenario: "auto-access-selection", note: "one operator mode selection and permission audit; no per-review persistence", writes });
    expect((await store.getThreadOverlayState({ backend: "codex", threadId: "auto-thread" }))?.executionMode).toBe("auto");
  });

  it.each([false, true])("replaces project workspace and clears project runtime in one commit (external worktree: %s)", async (externalWorktree) => {
    const directory = {
      id: "pwragent-handoff:codex:move-project", label: "demo", path: "/demo",
      ...(externalWorktree
        ? { kind: "worktree" as const, worktreePath: "/claude-worktrees/demo/odd-name", worktreeOwnership: "external" as const }
        : { kind: "local" as const }),
    };
    await store.replaceWorkspaceLinkedDirectory({
      backend: "codex", threadId: "move-project", gitBranch: "old-branch",
      directory: { id: "pwragent-handoff:codex:move-project", label: "old", path: "/old", kind: "local" },
    });
    await store.setThreadCodexEnvironmentRuntime({
      backend: "codex", threadId: "move-project",
      codexEnvironmentRuntime: {
        environmentId: "old-env", environmentName: "Old project", executionTarget: "local",
        cwd: "/old", shellEnvironment: { PATH: "/old/bin" },
      },
    });
    const { writes } = await measureSqliteWrites(async () => {
      await store.replaceWorkspaceLinkedDirectory({
        backend: "codex", threadId: "move-project", gitBranch: "main", resetProjectState: true,
        directory,
      });
    });
    expectSqliteWriteBudget({
      scenario: "move-thread-project",
      note: "one operator project move replaces the workspace and clears project runtime atomically",
      writes,
    });
    const overlay = await store.getThreadOverlayState({ backend: "codex", threadId: "move-project" });
    expect(overlay?.codexEnvironmentRuntime).toBeUndefined();
    expect(overlay?.gitBranch).toBe("main");
    expect(overlay?.extraLinkedDirectories).toEqual([directory]);
    const reopenedStore = new SqliteOverlayStore(stateDb);
    expect((await reopenedStore.getThreadOverlayState({ backend: "codex", threadId: "move-project" }))?.extraLinkedDirectories)
      .toEqual([directory]);
  });

  it("finalizes usage in the successor transaction and ignores stale writes", async () => {
    const first: ThreadUsageLineRecord = {
      backend: "codex", provider: "openai", threadId: "sealed-thread",
      turnId: "turn-1", usageLineId: "sealed-line-1", source: "live",
      scope: "turn", status: "pending", turnUsageAttributed: true,
      createdAt: 1_800_000_000_000, currency: "USD", model: "gpt-5.5",
      inputTokens: 1_000, uncachedInputTokens: 1_000, cachedInputTokens: 0,
      outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 1_000,
      cumulativeTotalTokens: 1_000, priceStatus: "priced",
      totalCostMicros: 5_000, uncachedInputCostMicros: 5_000,
      cachedInputCostMicros: 0, outputCostMicros: 0,
    };
    await store.upsertThreadUsageLine({ line: first });
    const { writes } = await measureSqliteWrites(async () => {
      await store.upsertThreadUsageLine({ line: {
        ...first, turnId: "turn-2", usageLineId: "sealed-line-2",
        cumulativeTotalTokens: 2_000,
      } });
    });
    expectSqliteWriteBudget({
      scenario: "thread-usage-finalization",
      note: "one successor pricing flush finalizes its predecessor in the same transaction",
      writes,
    });
    const { writes: rejectedWrites } = await measureSqliteWrites(async () => {
      for (let index = 0; index < 100; index += 1) {
        await store.upsertThreadUsageLine({ line: {
          ...first, inputTokens: 100_000, uncachedInputTokens: 100_000,
          totalTokens: 100_000, cumulativeTotalTokens: 100_000,
        } });
      }
    });
    expectSqliteWriteBudget({
      scenario: "thread-usage-finalized-replays",
      note: "100 stale finalized-turn updates return durable rows without any SQLite commit",
      writes: rejectedWrites,
    });
    const enrichment = {
      ...first, source: "hydration" as const, usageLineId: "hydrated-replacement",
      completedAt: first.createdAt + 1_000, modelContextWindow: 258_400,
      inputTokens: 100_000, uncachedInputTokens: 100_000,
      totalTokens: 100_000, cumulativeTotalTokens: 100_000,
    };
    const { writes: enrichmentWrites } = await measureSqliteWrites(async () => {
      await store.upsertThreadUsageLine({ line: enrichment });
    });
    expectSqliteWriteBudget({
      scenario: "thread-usage-protected-enrichment",
      note: "one hydration fills missing protected-turn metadata while retaining its usage and price",
      writes: enrichmentWrites,
    });
    const { writes: repeatedEnrichmentWrites } = await measureSqliteWrites(async () => {
      for (let index = 0; index < 100; index += 1) {
        await store.upsertThreadUsageLine({ line: enrichment });
      }
    });
    expectSqliteWriteBudget({
      scenario: "thread-usage-protected-enrichment-replays",
      note: "100 repeated hydrations of already-filled metadata make no SQLite commit",
      writes: repeatedEnrichmentWrites,
    });
  });

  it("updates only the selected Codex endpoint's launchpads in one transaction", async () => {
    await store.setLaunchpadDefaults({ backend: "codex", model: "@mathos/old", executionMode: "auto" });
    for (let index = 0; index < 100; index += 1) {
      await store.upsertDirectoryLaunchpad({
        directoryKey: `directory:/endpoint-${index}`, directoryKind: "directory", directoryLabel: "Fixture",
        backend: "codex", model: index < 40 ? "@mathos/old" : index < 80 ? "gpt-old" : "@bonsai/old",
        executionMode: "auto", prompt: "unsent", workMode: "local", createdAt: 1, updatedAt: 1,
      });
    }
    const { writes } = await measureSqliteWrites(async () => {
      expect(store.applyProviderModelDefaults({
        "codex-provider:mathos": { model: "@mathos/old", reasoningEffortsByModel: {} },
      }, {
        "codex-provider:mathos": { model: "@mathos/new", reasoningEffortsByModel: { "@mathos/new": "high" } },
      })).toBe(40);
    });
    expectSqliteWriteBudget({
      scenario: "model-provider-default-launchpads",
      note: "One explicit endpoint-default Save updates 40 MathOS drafts and learned defaults in one commit; 60 OpenAI/Bonsai drafts and idle time add no writes. Ten Saves/day remain under 1 MB/day.",
      writes,
    });
    expect(await store.getDirectoryLaunchpad({ directoryKey: "directory:/endpoint-40" })).toMatchObject({ model: "gpt-old", updatedAt: 1 });
    expect(await store.getDirectoryLaunchpad({ directoryKey: "directory:/endpoint-80" })).toMatchObject({ model: "@bonsai/old", updatedAt: 1 });
  });

  it("converts legacy endpoint sticky defaults once without idle or repeated-read writes", async () => {
    const legacy = {
      backend: "codex", executionMode: "default", model: "@mathos/one",
      providerSettings: { codex: { model: "@mathos/one", executionMode: "default", reasoningEffortsByModel: { "@mathos/one": "high" } } },
    };
    const insert = stateDb.raw.prepare("INSERT OR REPLACE INTO launchpad_defaults(key, value) VALUES (?, ?)");
    for (const [key, value] of Object.entries(legacy)) insert.run(key, JSON.stringify(value));
    const { writes } = await measureSqliteWrites(async () => {
      const converted = await store.getLaunchpadDefaults();
      expect(converted.codexModelProviderId).toBe("mathos");
      expect(converted.providerSettings?.["codex-provider:mathos"]?.model).toBe("@mathos/one");
      await store.getLaunchpadDefaults();
      await store.getLaunchpadDefaults();
    });
    expectSqliteWriteBudget({
      scenario: "model-provider-legacy-sticky-defaults",
      note: "One legacy sticky-default conversion per profile, persisted in one commit; repeated reads and idle time add no writes (well under 0.1 MB once, not per day).",
      writes,
    });
  });

  it("budgets paged Star Map bootstrap and identical reconnects", async () => {
    const entries = Array.from({ length: 1001 }, (_, index) => ({
      instanceId: "owner_one",
      threadKey: `codex:thread-${index}`,
      dx: index % 2 ? null : index,
      dy: index % 2 ? null : index,
      updatedAt: 1000,
      by: "owner_one",
    }));
    const pages = partitionFederationCollection(entries);
    const { writes } = await measureSqliteWrites(async () => {
      for (const page of pages) await store.mergeStarMapArrangement(page);
    });
    expectSqliteWriteBudget({
      scenario: "federation-star-map-paged-bootstrap",
      note: "1001 new arrangement entries/tombstones in 11 bounded merge notifications",
      writes,
    });
    const reading = await measureSqliteWrites(async () => {
      const readEntries = [];
      let afterKey: string | undefined;
      do {
        const page = await store.readStarMapArrangementPage(afterKey);
        expect(page.entries.length).toBeLessThanOrEqual(100);
        readEntries.push(...page.entries);
        afterKey = page.nextKey;
      } while (afterKey !== undefined);
      expect(readEntries).toHaveLength(entries.length);
      expect(readEntries.filter((entry) => entry.dx === null)).toHaveLength(500);
    });
    expectSqliteWriteBudget({
      scenario: "federation-star-map-bootstrap-page-reads",
      note: "1001 arrangement entries including tombstones read in SQL pages; no writes",
      writes: reading.writes,
    });
    const reconnect = await measureSqliteWrites(async () => {
      for (const page of pages) {
        expect((await store.mergeStarMapArrangement(page)).accepted).toEqual([]);
      }
    });
    expectSqliteWriteBudget({
      scenario: "federation-star-map-unchanged-reconnect",
      note: "11 identical arrangement pages on reconnect; no changed rows or WAL",
      writes: reconnect.writes,
    });
  });

  it("keeps partial navigation search reconciliation read-only", async () => {
    const thread: AppServerThreadSummary = {
      id: "thread-search",
      title: "Federation search result",
      titleSource: "explicit",
      source: "codex",
      linkedDirectories: [],
      updatedAt: 1_000,
    };

    const { writes } = await measureSqliteWrites(async () => {
      await store.reconcileNavigationSnapshot({
        backend: "all",
        fetchedAt: 1_000,
        partial: true,
        threads: [thread],
      });
    });

    expectSqliteWriteBudget({
      note: "one owner-side bounded navigation search projection",
      scenario: "federated-navigation-search-projection",
      writes,
    });
  });

  it("attributes commits and rows to the table that took them", async () => {
    await store.upsertThreadToolInvocation({
      invocation: buildInvocation("tool-1"),
    });
    await store.upsertThreadToolInvocation({
      invocation: buildInvocation("tool-2"),
    });

    const metrics = readSqliteWriteMetrics();
    expect(metrics?.commits).toBe(2);
    expect(metrics?.rowsChanged).toBe(2);
    expect(
      metrics?.tables.find((table) => table.table === "thread_tool_invocations"),
    ).toMatchObject({ commits: 2, rowsChanged: 2, statements: 2 });
  });

  it("holds one explicit scheduled-action retry to its write budget", async () => {
    const actionStore = new ScheduledThreadActionStore(stateDb);
    actionStore.create({
      id: "held-retry-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 1_000,
      manualReleaseRequired: true,
      displayText: "Retry after outage",
      turn: { input: [{ type: "text", text: "Retry after outage" }] },
      now: 1_000,
    });
    const registry = {
      publishLocalEvent: vi.fn(async () => undefined),
      releaseQueuedTurnWithDisposition: vi.fn(async () => ({
        queueEntryId: "scheduled-turn:held-retry-1",
        disposition: "started" as const,
        turnId: "turn-retried",
      })),
      submitHeldTurn: vi.fn(async () => ({
        status: "held" as const,
        entry: {
          id: "scheduled-turn:held-retry-1",
          backend: "codex" as const,
          threadId: "thread-1",
          origin: "scheduled" as const,
          input: [{ type: "text" as const, text: "Retry after outage" }],
          createdAt: 2_000,
          manualReleaseRequired: true,
          holdReason: "Retry after outage",
        },
        position: 1,
      })),
    } as unknown as DesktopBackendRegistry;
    const service = new ScheduledThreadActionService({
      registry,
      store: actionStore,
      now: () => 2_000,
    });

    const { writes } = await measureSqliteWrites(async () => {
      await service.sendNow({ id: "held-retry-1" });
    });

    expect(actionStore.get("held-retry-1")).toMatchObject({
      status: "started",
      turnId: "turn-retried",
    });
    expectSqliteWriteBudget({
      note:
        "one operator-triggered held retry: claim, queue admission, and "
        + "successful turn start; no timer or automatic retry",
      scenario: "held-scheduled-action-retry",
      writes,
    });
  });

  it.each(["started", "failed", "cancelled"] as const)("completes a scheduled review to-do only when the owner reports started (%s)", async (status) => {
    // Keep the original card open through scheduling, restart and queueing.
    // The owner's terminal event is the oracle, including duplicate delivery.
    const actionStore = new ScheduledThreadActionStore(stateDb);
    const todos = new ThreadTodoService({ store: new ThreadTodoStore(stateDb), now: () => 2_000 });
    const thread = { backend: "codex" as const, threadId: "thread-1" };
    const { todo } = todos.add({ ...thread, input: {
      title: "Review the changes",
      action: { type: "start_review" },
      items: ["Check the worktree"],
    } });
    const listeners = new Set<(event: AgentEvent) => void | Promise<void>>();
    const registry = {
      onEvent: (listener: (event: AgentEvent) => void | Promise<void>) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      publishLocalEvent: vi.fn(async () => undefined),
      submitReview: vi.fn(async () => ({ status: "scheduled", pendingReviewId: "review-1", invokingTurnId: "busy-turn" })),
    } as unknown as DesktopBackendRegistry;
    const createScheduler = () => new ScheduledThreadActionService({
      registry,
      store: actionStore,
      now: () => 2_000,
      resolveStartedReviewTodo: (request) => todos.resolveStartedReview(request),
    });
    const scheduler = createScheduler();
    const { action } = await scheduler.create({
      ...thread,
      kind: "review",
      scheduledFor: 10_000,
      displayText: "Review the changes",
      review: { target: { type: "uncommittedChanges" }, todo: { id: todo.id, allowOpenItems: true } },
    });
    expect(action.status).toBe("scheduled");
    expect(todos.get(todo.id).status).toBe("open");
    await scheduler.update({
      id: action.id,
      scheduledFor: 12_000,
      review: { target: { type: "baseBranch", branch: "main" } },
    });

    const restarted = createScheduler();
    restarted.start();
    try {
      expect((await restarted.sendNow({ id: action.id })).action.status).toBe("queued");
      expect(todos.get(todo.id).status).toBe("open");
      const event: AgentEvent = {
        backend: thread.backend,
        notification: { method: "thread/reviewStart/updated", params: {
          threadId: thread.threadId,
          pendingReviewId: "review-1",
          status,
          ...(status === "started" ? { reviewTurnId: "review-turn" } : {}),
        } },
      };
      const deliver = () => Promise.all([...listeners].map((listener) => listener(event)));
      const { writes } = await measureSqliteWrites(deliver);
      expect(actionStore.get(action.id)?.status).toBe(status);
      expect(todos.get(todo.id).status).toBe(status === "started" ? "done" : "open");
      expect((await measureSqliteWrites(deliver)).writes.commits).toBe(0);
      if (status === "started") {
        expectSqliteWriteBudget({
          scenario: "scheduled-review-todo-start",
          note: "One owner-reported review start transitions the action and completes its linked to-do, about 3.30 MB/day at 100 starts/day.",
          writes,
        });
      }
    } finally {
      restarted.dispose();
    }
  });

  it("bounds owner writes when messaging admits a busy thread's review to-do", async () => {
    const thread = { backend: "codex" as const, threadId: "thread-1" };
    const todos = new ThreadTodoService({ store: new ThreadTodoStore(stateDb) });
    const { todo } = todos.add({ ...thread, input: { title: "Review", action: { type: "start_review" } } });
    let startImmediately = false;
    const registry = {
      publishLocalEvent: vi.fn(async () => undefined),
      submitReview: vi.fn(async ({ idempotencyKey }: { idempotencyKey: string }) => startImmediately ? {
        status: "started", response: { turnId: `turn-${idempotencyKey}` },
      } : ({
        status: "scheduled", pendingReviewId: `review-${idempotencyKey}`, invokingTurnId: "busy-turn",
      })),
    } as unknown as DesktopBackendRegistry;
    const store = new ScheduledThreadActionStore(stateDb);
    const otherDb = StateDb.open(stateDb.raw.name);
    const createScheduler = (db: StateDb) => new ScheduledThreadActionService({
      registry,
      store: new ScheduledThreadActionStore(db),
      now: () => 2_000,
      validateMessagingReviewTodo: (source) => new ThreadTodoService({ store: new ThreadTodoStore(db) }).validateMessagingReviewTodo(source),
      resolveStartedReviewTodo: (source) => new ThreadTodoService({ store: new ThreadTodoStore(db) }).resolveStartedReview(source),
    });
    const scheduler = createScheduler(stateDb);
    const otherScheduler = createScheduler(otherDb);
    const request = {
      ...thread,
      kind: "review" as const,
      origin: "messaging" as const,
      scheduledFor: 2_000,
      displayText: todo.title,
      review: { target: { type: "uncommittedChanges" as const }, todo: { id: todo.id } },
    };
    try {
      const { result, writes } = await measureSqliteWrites(async () => {
        const [first, second] = await Promise.allSettled([scheduler.create(request), otherScheduler.create(request)]);
        expect(first.status).toBe("fulfilled");
        expect(second).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("already") }) });
        if (first.status !== "fulfilled") throw first.reason;
        return first.value;
      });
      expect(result.action.status).toBe("queued");
      expect(todos.get(todo.id).status).toBe("open");
      expectSqliteWriteBudget({
        scenario: "messaging-review-todo-admission",
        note: "One operator dispatch creates, claims and queues the scheduled review. The source to-do resolves only when the review starts.",
        writes,
      });
      store.markFailed(result.action.id, "Review could not start", 2_001);
      const retry = await otherScheduler.create(request);
      expect(retry.action.id).not.toBe(result.action.id);
      expect(retry.action.status).toBe("queued");
      store.markCancelled(retry.action.id, 2_002);
      const afterCancel = await scheduler.create(request);
      expect(afterCancel.action.status).toBe("queued");
      store.markFailed(afterCancel.action.id, "Review could not start", 2_003);
      todos.resolve({ id: todo.id, status: "dismissed" });
      await expect(scheduler.create(request)).rejects.toThrow("no longer available to start");

      startImmediately = true;
      todos.resolve({ id: todo.id, status: "open" });
      const { result: started, writes: startWrites } = await measureSqliteWrites(() => scheduler.create(request));
      expect(started.action.status).toBe("started");
      expect(todos.get(todo.id).status).toBe("done");
      expectSqliteWriteBudget({
        scenario: "messaging-review-todo-immediate-start",
        note: "Admit and claim one review, then release the reservation and complete the to-do in one transaction.",
        writes: startWrites,
      });
      await expect(otherScheduler.create(request)).rejects.toThrow("no longer available to start");
      todos.resolve({ id: todo.id, status: "open" });
      const reopened = await otherScheduler.create(request);
      expect(reopened.action.status).toBe("started");
      expect(reopened.action.id).not.toBe(started.action.id);
      expect(todos.get(todo.id).status).toBe("done");
    } finally {
      scheduler.dispose();
      otherScheduler.dispose();
      otherDb.close();
    }
  });

  it("holds one queued scheduled action to its write budget", async () => {
    const actionStore = new ScheduledThreadActionStore(stateDb);
    actionStore.create({
      id: "queued-hold-1",
      backend: "codex",
      threadId: "thread-1",
      kind: "turn",
      origin: "desktop",
      scheduledFor: 1_000,
      displayText: "Wait through outage",
      turn: { input: [{ type: "text", text: "Wait through outage" }] },
      now: 1_000,
    });
    actionStore.claim("queued-hold-1", {
      now: 2_000,
      ownerId: "scheduler-1",
      leaseExpiresAt: 32_000,
    });
    actionStore.markQueued(
      "queued-hold-1",
      "scheduled-turn:queued-hold-1",
      2_001,
      "scheduler-1",
    );

    const { writes } = await measureSqliteWrites(() => {
      actionStore.markHeld(
        "queued-hold-1",
        "scheduled-turn:queued-hold-1",
        "Provider unavailable",
        3_000,
      );
    });

    expect(actionStore.get("queued-hold-1")).toMatchObject({
      status: "held",
      manualReleaseRequired: true,
    });
    expectSqliteWriteBudget({
      note:
        "one queued scheduled action durably held after its preceding turn "
        + "fails; one boundary transition, not a timer",
      scenario: "queued-scheduled-action-hold",
      writes,
    });
  });

  it("batches archived-thread scheduled action cancellations in one SQLite commit", async () => {
    const actionStore = new ScheduledThreadActionStore(stateDb);
    const now = 10_000;
    for (let i = 0; i < 12; i += 1) {
      actionStore.create({
        id: `archive-sched-${i}`,
        backend: "claude",
        threadId: "thread-archived-batch",
        kind: "turn",
        origin: "desktop",
        scheduledFor: now + 60_000 + i,
        displayText: `Scheduled ${i}`,
        turn: { input: [{ type: "text", text: `Scheduled ${i}` }] },
        now,
      });
    }
    actionStore.create({
      id: "archive-held-1",
      backend: "claude",
      threadId: "thread-archived-batch",
      kind: "turn",
      origin: "desktop",
      scheduledFor: now + 60_000,
      displayText: "Held turn",
      turn: { input: [{ type: "text", text: "Held turn" }] },
      now,
    });
    actionStore.claim("archive-held-1", { now, ownerId: "scheduler-1", leaseExpiresAt: now + 30_000 });
    actionStore.markQueued("archive-held-1", "scheduled-turn:archive-held-1", now, "scheduler-1");
    actionStore.markHeld("archive-held-1", "scheduled-turn:archive-held-1", "Previous turn failed", now + 1, "scheduler-1");

    actionStore.create({
      id: "archive-queued-1",
      backend: "claude",
      threadId: "thread-archived-batch",
      kind: "turn",
      origin: "desktop",
      scheduledFor: now + 60_000,
      displayText: "Queued turn",
      turn: { input: [{ type: "text", text: "Queued turn" }] },
      now,
    });
    actionStore.claim("archive-queued-1", { now, ownerId: "scheduler-1", leaseExpiresAt: now + 30_000 });
    actionStore.markQueued("archive-queued-1", "scheduled-turn:archive-queued-1", now, "scheduler-1");

    actionStore.create({
      id: "archive-notice-1",
      backend: "claude",
      threadId: "thread-archived-batch",
      kind: "notification",
      origin: "agent",
      scheduledFor: now + 60_000,
      displayText: "Operator reminder",
      notification: { title: "Reminder", body: "Keep reminder", urgency: "normal" },
      now,
    });

    const listeners = new Set<(event: AgentEvent) => void | Promise<void>>();
    const cancelQueuedTurn = vi.fn();
    const cancelPendingReview = vi.fn();
    const service = new ScheduledThreadActionService({
      store: actionStore,
      now: () => now + 5_000,
      registry: {
        onEvent: (listener: (event: AgentEvent) => void | Promise<void>) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
        publishLocalEvent: vi.fn(async () => {}),
        cancelQueuedTurn,
        cancelPendingReview,
      } as never,
    });
    service.start();
    await Promise.resolve();
    await service.evaluateDueActions();

    try {
      const emitArchived = async (threadId: string) => {
        const event: AgentEvent = {
          backend: "claude",
          notification: { method: "thread/archived", params: { threadId } },
        };
        await Promise.all([...listeners].map((listener) => listener(event)));
      };

      const { writes } = await measureSqliteWrites(async () => {
        await emitArchived("thread-archived-batch");
      });

      expect(actionStore.get("archive-sched-11")?.status).toBe("cancelled");
      expect(actionStore.get("archive-held-1")?.status).toBe("cancelled");
      expect(actionStore.get("archive-queued-1")?.status).toBe("cancelled");
      expect(actionStore.get("archive-notice-1")?.status).toBe("scheduled");
      expect(cancelQueuedTurn).toHaveBeenCalledWith("scheduled-turn:archive-held-1", "Scheduled action cancelled.");
      expect(cancelQueuedTurn).toHaveBeenCalledWith("scheduled-turn:archive-queued-1", "Scheduled action cancelled.");
      expect(writes.commits).toBe(1);
      expect(writes.statements).toBe(1);
      expectSqliteWriteBudget({
        note:
          "archiving a thread cancels all 14 unstarted scheduled/held/queued actions "
          + "in one SQLite transaction and one UPDATE statement; archiving a thread "
          + "with no pending actions writes nothing (~0 MB/day idle).",
        scenario: "archived-thread-scheduled-actions-cancel-batch",
        writes,
      });

      const emptyMeasurement = await measureSqliteWrites(async () => {
        await emitArchived("thread-archived-empty");
      });
      expect(emptyMeasurement.writes.commits).toBe(0);
      expect(emptyMeasurement.writes.statements).toBe(0);
      expect(emptyMeasurement.writes.rowsChanged).toBe(0);
    } finally {
      service.dispose();
    }
  });

  it("persists live Token Miser helper pricing and batches terminal cards", async () => {
    const threadId = "thread-token-miser";
    const subAgents = Array.from({ length: 9 }, (_, index) => ({
      monitorId: `system:token-miser:gate-${index}`,
      task: "Gate command output",
      status: "success" as const,
      createdAt: 1_800_000_000_000 + index,
      updatedAt: 1_800_000_000_000 + index,
      backend: "codex" as const,
      agentName: "Token Miser",
      outcome: "success" as const,
      completedAt: 1_800_000_000_000 + index,
    }));
    const lines: ThreadUsageLineRecord[] = subAgents.map((subAgent, index) => ({
      backend: "codex",
      cachedInputCostMicros: 0,
      cachedInputTokens: 0,
      createdAt: subAgent.createdAt,
      currency: "USD",
      inputTokens: 1_000,
      model: "gpt-5.6-luna",
      outputCostMicros: 0,
      outputTokens: 100,
      parentThreadId: threadId,
      priceStatus: "unpriced",
      provider: "openai",
      reasoningOutputTokens: 0,
      scope: "monitor",
      source: "monitor",
      sourceItemId: subAgent.monitorId,
      status: "finalized",
      threadId: `helper-thread-${index}`,
      totalCostMicros: 0,
      totalTokens: 1_100,
      turnId: `helper-turn-${index}`,
      uncachedInputCostMicros: 0,
      uncachedInputTokens: 1_000,
      usageLineId: `token-miser-line-${index}`,
    }));

    const { writes } = await measureSqliteWrites(async () => {
      await store.upsertThreadUsageLines({ lines });
      await store.upsertThreadSubAgents({
        backend: "codex",
        threadId,
        subAgents,
      });
    });

    expectSqliteWriteBudget({
      note:
        "nine finalized Token Miser helper lines persisted during the active "
        + "turn, plus one batched write of their nine gate-card rows at completion",
      scenario: "token-miser-turn-ledger",
      writes,
    });
  });

  it("records compaction markers and their attribution without extra commits", async () => {
    const threadId = "thread-compaction-writes";
    const { writes } = await measureSqliteWrites(async () => {
      // Two compactions in one turn, then the cold-replay usage line whose
      // attribution UPDATE must ride the existing usage-line transaction.
      for (const index of [0, 1]) {
        await store.recordThreadCompaction({
          compaction: {
            backend: "codex",
            compactionId: `codex:${threadId}:item-${index}`,
            itemId: `item-${index}`,
            observedAt: 1_800_000_000_000 + index,
            threadId,
            turnId: "turn-1",
            updatedAt: 1_800_000_000_000 + index,
          },
        });
      }
      await store.upsertThreadUsageLines({
        lines: [{
          backend: "codex",
          cachedInputCostMicros: 0,
          cachedInputTokens: 0,
          createdAt: 1_800_000_000_100,
          currency: "USD",
          inputTokens: 135_236,
          observedColdReplayCount: 1,
          observedColdReplayUncachedTokens: 135_236,
          outputCostMicros: 0,
          outputTokens: 0,
          priceStatus: "priced",
          provider: "openai",
          reasoningOutputTokens: 0,
          scope: "turn",
          source: "live",
          status: "finalized",
          threadId,
          totalCostMicros: 680_000,
          totalTokens: 135_236,
          turnId: "turn-1",
          uncachedInputCostMicros: 680_000,
          uncachedInputTokens: 135_236,
          usageLineId: `${threadId}:turn-1:live`,
        }],
      });
    });

    expectSqliteWriteBudget({
      note:
        "two compaction markers plus one cold-replay usage line whose "
        + "attribution rides the pricing-ledger transaction",
      scenario: "thread-compaction-markers",
      writes,
    });
  });

  it("updates retrieved Token Miser savings in one turn-boundary commit", async () => {
    const threadId = "thread-token-miser-retrieval";
    const subAgent = {
      monitorId: "system:token-miser:gate-retrieved",
      task: "Gate command output",
      status: "success" as const,
      createdAt: 1_800_000_000_000,
      updatedAt: 1_800_000_000_000,
      backend: "codex" as const,
      agentName: "Token Miser",
      outcome: "success" as const,
      completedAt: 1_800_000_000_000,
    };
    await store.upsertThreadSubAgent({
      backend: "codex",
      threadId,
      subAgent,
    });

    const { writes } = await measureSqliteWrites(async () => {
      await store.upsertThreadSubAgents({
        backend: "codex",
        threadId,
        subAgents: [{
          ...subAgent,
          tokenMiserAccounting: {
            currency: "USD",
            originalModel: "gpt-5.6-terra",
            baselineParentTokens: 6_000,
            baselineParentCostMicros: 12_000,
            gateModel: "gpt-5.6-luna",
            gateTotalTokens: 2_100,
            gateCostMicros: 520,
            revealedParentTokens: 1_225,
            revealedParentCostMicros: 2_450,
            savingsMicros: 9_030,
          },
        }],
      });
    });

    expectSqliteWriteBudget({
      note:
        "one previously gated output retrieved in a later parent turn, "
        + "updating its savings equation at the turn boundary",
      scenario: "token-miser-retrieval-ledger",
      writes,
    });
  });

  it("counts a batched transaction as one commit, not one per statement", () => {
    // Write amplification tracks commits, not statements: each implicit
    // transaction flushes its dirty pages plus every index they moved. A
    // report that counted statements would rank a batched migration as
    // expensive and a per-event write loop as cheap — exactly backwards.
    const insert = stateDb.raw.prepare(
      "INSERT INTO thread_tool_invocation_alerts (alert_id, backend, thread_id, "
        + "kind, severity, tool_name, message, suggested_prompt, invocation_count, "
        + "total_output_chars, estimated_output_tokens, average_interval_ms, "
        + "first_observed_at, last_observed_at, created_at, updated_at) "
        + "VALUES (?, 'codex', 'thread-1', 'noisy-polling', 'warning', "
        + "'write_stdin', 'm', 'p', 1, 1, 1, 1, 1, 1, 1, 1)",
    );
    stateDb.raw.transaction(() => {
      for (let index = 0; index < 50; index += 1) {
        insert.run(`batched-${index}`);
      }
    })();

    const metrics = readSqliteWriteMetrics();
    expect(metrics?.statements).toBe(50);
    expect(metrics?.commits).toBe(1);
  });

  it("persists one completed Star Map workspace gesture in one commit", async () => {
    const workspace: StarMapWorkspaceSnapshot = {
      version: 1,
      cards: [
        {
          key: "pwr_local::codex:thread-1",
          ownerInstanceId: "pwr_local",
          thread: {
            id: "thread-1",
            inbox: { inInbox: true },
            linkedDirectories: [],
            source: "codex",
            title: "A saved desk",
            titleSource: "derived",
          },
          geometry: {
            anchor: {
              kind: "thread",
              instanceId: "pwr_local",
              threadKey: "codex:thread-1",
            },
            dx: 24,
            dy: 12,
            fallbackRect: {
              left: 300,
              top: 200,
              width: 420,
              height: 520,
            },
          },
          contextOpen: true,
          terminalOpen: true,
          terminalHeight: 280,
        },
      ],
      views: { orbit: { x: -40, y: 60, scale: 0.8 } },
    };

    // The renderer card test pins raise + drag to one commit callback, and the
    // controller test "coalesces raising a non-top card and dragging it into
    // one write" pins that callback to one API call. This measured region is
    // the API call's database half: one row and one transaction, independent
    // of pointermove count. At an intentionally heavy 1,000 completed
    // actions/day, the observed ~8 KB WAL cost projects to about 8 MB/day;
    // ordinary use is far below that.
    const { writes } = await measureSqliteWrites(async () => {
      await store.writeStarMapWorkspace(workspace, 0);
    });

    expectSqliteWriteBudget({
      note: "one coalesced Star Map open/close/move/resize/toggle or camera gesture, feature-pinned to one API call and persisted as one atomic workspace row",
      scenario: "star-map-workspace-gesture",
      writes,
    });
  });

  it("persists one explicit history analysis in one transaction", async () => {
    const invocations = Array.from({ length: 25 }, (_, index) => ({
      ...buildInvocation(`history-tool-${index}`),
      findingId: `history-tool-${index}`,
      source: "history" as const,
    }));
    // This runs only on an explicit Analyze/Refresh action. Even at 20 manual
    // analyses per day, one commit each is 20 commits/day; findings scale the
    // statements inside the transaction, never the number of WAL flushes.
    const { writes } = await measureSqliteWrites(async () => {
      await store.persistThreadToolHistoryAnalysis({
        backend: "codex",
        coverage: {
          analyzedAt: 1_800_000_000_000,
          analyzerVersion: "1",
          completeness: "complete",
          entryCount: 50,
          invocationCount: invocations.length,
          missingOutputCount: 0,
          pageCount: 2,
          scannedThrough: "oldest-entry",
        },
        invocations,
        threadId: "thread-1",
      });
    });

    expectSqliteWriteBudget({
      note: "replace 25 deterministic history findings plus coverage metadata in one explicit analysis transaction",
      scenario: "tool-output-history-analysis",
      writes,
    });
  });

  it("holds each completed questionnaire transcript record to one commit", async () => {
    // This path runs once per completed questionnaire, never per streamed
    // event. At 100 questionnaires/day, one commit each is 100 commits/day;
    // the measured WAL below keeps the corresponding disk cost reviewable.
    const { writes } = await measureSqliteWrites(async () => {
      await store.appendQuestionnaireActivity({
        backend: "codex",
        threadId: "questionnaire-thread",
        activity: {
          id: "questionnaire:request-1",
          requestId: "request-1",
          threadId: "questionnaire-thread",
          turnId: "turn-1",
          itemId: "input-1",
          status: "submitted",
          createdAt: 1_800_000_000_000,
          updatedAt: 1_800_000_000_000,
          questions: [
            {
              id: "food",
              header: "Food",
              question: "What should breakfast feature?",
              isOther: true,
            },
          ],
          answers: {
            food: { answers: ["Waffles"] },
          },
        },
      });
    });

    expectSqliteWriteBudget({
      note: "persist one completed questionnaire transcript summary",
      scenario: "completed-questionnaire-transcript",
      writes,
    });
  });

  it("holds a thread rewind, and its undo, to one commit each", async () => {
    // An operator rewinds or undoes by hand, never per turn or per event.
    // At ~16 KB of WAL per commit, 100 rewinds and undos a day is ~1.6 MB.
    await store.appendTurnFailure({
      backend: "claude",
      threadId: "rewind-thread",
      failure: { id: "failure-1", turnId: "turn-1", error: "API error", occurredAt: 1_799_999_999_000 },
    });
    const { writes } = await measureSqliteWrites(async () => {
      await store.appendThreadRewind({
        backend: "claude",
        threadId: "rewind-thread",
        rewind: {
          id: "rewind-1",
          occurredAt: 1_800_000_000_000,
          removedTurnCount: 2,
          restoredFileCount: 2,
          undoable: true,
        },
      });
      await store.markThreadRewindUndone({
        backend: "claude",
        threadId: "rewind-thread",
        rewindId: "rewind-1",
        undoneAt: 1_800_000_060_000,
      });
    });

    expectSqliteWriteBudget({
      note: "One operator rewind recorded, then marked undone: one commit each, no per-turn or idle writes. ~16 KB per action: ~1.6 MB/day at 100 rewinds and undos/day, 0 MB/day idle.",
      scenario: "thread-rewind-and-undo",
      writes,
    });
    expect((await store.getThreadOverlayState({ backend: "claude", threadId: "rewind-thread" }))?.turnFailureLog)
      .toBeUndefined();
    expect((await store.getThreadOverlayState({ backend: "claude", threadId: "rewind-thread" }))?.rewindLog)
      .toEqual([{
        id: "rewind-1",
        occurredAt: 1_800_000_000_000,
        removedTurnCount: 2,
        restoredFileCount: 2,
        undoable: false,
        undoneAt: 1_800_000_060_000,
      }]);
  });

  it("keeps the transaction variants callable and counted", () => {
    // better-sqlite3 hangs .default/.deferred/.immediate/.exclusive off the
    // callable it returns, and they are not enumerable. The first version of
    // this wrapper copied with Object.assign and dropped them, so every
    // `tx.immediate(...)` caller died with "is not a function". Instrumentation
    // has to be invisible to the code it measures.
    const insert = stateDb.raw.prepare(
      "INSERT INTO thread_tool_invocations (invocation_id, backend, thread_id, "
        + "item_id, tool_name, category, status, observed_at, updated_at, "
        + "output_chars, output_lines, estimated_output_tokens, warning_lines, "
        + "error_lines, info_lines, debug_lines, output_truncated, noisy) "
        + "VALUES (?, 'codex', 't', 'i', 'commandExecution', 'shell', "
        + "'completed', 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0)",
    );
    const transaction = stateDb.raw.transaction((id: string) => {
      insert.run(id);
    });

    expect(typeof transaction.immediate).toBe("function");
    expect(typeof transaction.deferred).toBe("function");
    expect(typeof transaction.exclusive).toBe("function");

    transaction("plain");
    transaction.immediate("immediate");

    const metrics = readSqliteWriteMetrics();
    expect(metrics?.statements).toBe(2);
    expect(metrics?.commits).toBe(2);
  });

  it("budgets setup when an existing thread selects an environment", async () => {
    const environmentDir = path.join(tempDir, ".codex", "environments");
    mkdirSync(environmentDir, { recursive: true });
    writeFileSync(path.join(environmentDir, "environment.toml"),
      'version = 1\nname = "Fixture"\n[setup]\nscript = "fixture-setup"\n');
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient({ threads: [{
        id: "environment-thread", source: "codex", title: "Fixture",
        titleSource: "explicit", updatedAt: 1,
        linkedDirectories: [{ id: tempDir, kind: "local", label: "Fixture", path: tempDir }],
      }] }),
      overlayStore: store as never,
      codexEnvironmentHydrationStore: new CodexEnvironmentHydrationStore(stateDb),
      codexEnvironmentCommandRunner: async () => ({
        output: "ready", exitCode: 0, durationMs: 1,
        shellEnvironment: { PATH: "/fixture/node/bin:/usr/bin" },
      }),
    });
    try {
      const { writes } = await measureSqliteWrites(async () => {
        await registry.setCodexThreadEnvironment({
          backend: "codex", threadId: "environment-thread", environmentId: "environment",
        });
      });
      expectSqliteWriteBudget({
        note: "one existing-thread environment selection, including setup hydration and runtime persistence; no per-event writes",
        scenario: "existing-thread-environment-setup",
        writes,
      });
    } finally {
      await registry.close();
    }
  });

  it("budgets an agent-created thread that starts with a named environment", async () => {
    const environmentDir = path.join(tempDir, ".codex", "environments");
    mkdirSync(environmentDir, { recursive: true });
    writeFileSync(path.join(environmentDir, "environment.toml"),
      'version = 1\nname = "Fixture"\n[setup]\nscript = "fixture-setup"\n');
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
      codexEnvironmentHydrationStore: new CodexEnvironmentHydrationStore(stateDb),
      codexEnvironmentCommandRunner: async () => ({
        output: "ready", exitCode: 0, durationMs: 1,
        shellEnvironment: { PATH: "/fixture/node/bin:/usr/bin" },
      }),
      threadTitleGenerationService: null,
    });
    try {
      const { writes } = await measureSqliteWrites(async () => {
        // What handoff_task does for environment="Fixture" in the project checkout.
        await registry.startThread({
          backend: "codex",
          cwd: tempDir,
          workMode: "local",
          codexEnvironmentRuntime: {
            environmentId: "environment",
            environmentName: "Fixture",
            executionTarget: "local",
          },
          rerunCodexEnvironmentSetup: true,
        });
      });
      expectSqliteWriteBudget({
        note: "One agent-created thread with a named environment, including setup hydration, runtime persistence and one pre-baseline creation record.",
        scenario: "agent-thread-named-environment-start",
        writes,
      });
    } finally {
      await registry.close();
    }
  });

  describe("environment action output", () => {
    // One minute of a chatty action at the 500 ms snapshot throttle
    // (DETACHED_OUTPUT_SNAPSHOT_MS). Each snapshot is a full rolling 32,000-
    // character tail, which is what a long-running dev server produces.
    const SNAPSHOTS = 120;
    const snapshot = (index: number) => `snapshot ${index} `.padEnd(32_000, ".");
    const readRun = async () => (await store.getThreadOverlayState({
      backend: "codex", threadId: "action-thread",
    }))?.codexEnvironmentRuntime?.actionRuns?.[0];
    // Rows in sqlite that hold the last snapshot, read past the store.
    const storedLastSnapshot = () => (stateDb.raw
      .prepare("SELECT count(*) AS count FROM threads WHERE instr(payload, ?) > 0")
      .get(`snapshot ${SNAPSHOTS - 1} `) as { count: number }).count;

    async function createActionRegistry() {
      const environmentDir = path.join(tempDir, ".codex", "environments");
      mkdirSync(environmentDir, { recursive: true });
      writeFileSync(path.join(environmentDir, "environment.toml"),
        'version = 1\nname = "Fixture"\n[[actions]]\nname = "Dev"\ncommand = "fixture-dev"\n');
      const detached: { params?: Parameters<CodexEnvironmentCommandRunner>[0] } = {};
      const registry = createDesktopBackendRegistry({
        codexClient: createStubBackendClient({ threads: [{
          id: "action-thread", source: "codex", title: "Fixture",
          titleSource: "explicit", updatedAt: 1,
          linkedDirectories: [{ id: tempDir, kind: "local", label: "Fixture", path: tempDir }],
        }] }),
        overlayStore: store as never,
        codexEnvironmentHydrationStore: new CodexEnvironmentHydrationStore(stateDb),
        codexEnvironmentCommandRunner: async (params) => {
          if (params.mode === "detach") detached.params = params;
          return { output: "", exitCode: 0, durationMs: 1, pid: 4242 };
        },
      });
      const selected = await registry.setCodexThreadEnvironment({
        backend: "codex", threadId: "action-thread", environmentId: "environment",
      });
      const actionId = selected.codexEnvironmentRuntime?.actions?.[0]?.id;
      expect(actionId).toBeTruthy();
      const emitted: AgentEvent[] = [];
      registry.onEvent((event) => { emitted.push(event); });
      const start = () => registry.runCodexEnvironmentAction({
        backend: "codex", threadId: "action-thread", actionId: actionId!,
      });
      const print = async () => {
        for (let index = 0; index < SNAPSHOTS; index += 1) {
          detached.params?.onDetachedOutput?.({ output: snapshot(index) });
        }
        await vi.waitFor(async () => {
          expect((await readRun())?.output).toBe(snapshot(SNAPSHOTS - 1));
        }, { timeout: 10_000 });
        // Served from memory: the store read and the renderer event have the
        // tail, and sqlite does not.
        expect(emitted.at(-1)?.notification).toMatchObject({
          method: "thread/codexEnvironment/updated",
          params: { codexEnvironmentRuntime: { actionRuns: [{ output: snapshot(SNAPSHOTS - 1) }] } },
        });
        expect(storedLastSnapshot()).toBe(0);
      };
      return { detached, print, registry, start };
    }

    it("budgets one action run without a commit per output snapshot", async () => {
      const { detached, print, registry, start } = await createActionRegistry();
      try {
        const { writes } = await measureSqliteWrites(async () => {
          await start();
          await print();
          detached.params?.onDetachedExit?.({
            exitCode: 0, exitSignal: null, durationMs: 60_000, output: snapshot(SNAPSHOTS),
          });
          await vi.waitFor(async () => {
            expect(await readRun()).toMatchObject({ status: "exited", output: snapshot(SNAPSHOTS) });
          }, { timeout: 10_000 });
        });
        expectSqliteWriteBudget({
          note: `one environment action run: start, ${SNAPSHOTS} output snapshots (one minute at the 500 ms throttle, each a full 32,000-character tail) and exit`,
          scenario: "codex-environment-action-output",
          writes,
        });
      } finally {
        await registry.close();
      }
    });

    it("budgets the shutdown write of a running action's output", async () => {
      const { print, registry, start } = await createActionRegistry();
      try {
        await start();
        const { writes } = await measureSqliteWrites(async () => {
          await print();
          await registry.close();
        });
        expect(storedLastSnapshot()).toBe(1);
        expectSqliteWriteBudget({
          note: `${SNAPSHOTS} output snapshots from a running environment action, then app shutdown`,
          scenario: "codex-environment-action-output-shutdown",
          writes,
        });
      } finally {
        // close() is idempotent; this covers a failure before the measured close.
        await registry.close();
      }
    });
  });

  it("budgets demand-driven directory repair and unchanged refreshes", async () => {
    const cwd = path.join(tempDir, ".codex", "worktrees", "one", "repo");
    const thread: AppServerThreadSummary = {
      id: "directory-demand", source: "codex", title: "Demand", titleSource: "explicit",
      projectKey: cwd, linkedDirectories: [],
    };
    const client = Object.assign(createStubBackendClient({ threads: [thread] }), {
      enrichThreadDirectories: async () => [{ ...thread, linkedDirectories: [{
        id: tempDir, path: tempDir, worktreePath: cwd, label: "repo", kind: "worktree" as const,
      }] }],
    });
    const registry = createDesktopBackendRegistry({ codexClient: client, overlayStore: store as never });
    try {
      const { writes } = await measureSqliteWrites(() => registry.refreshThreadDirectoryRelationship({
        backend: "codex", threadId: thread.id,
      }));
      expectSqliteWriteBudget({ scenario: "directory-demand-first-repair",
        note: "one previously unknown directory relationship repaired on demand", writes });
      const { writes: unchanged } = await measureSqliteWrites(async () => {
        for (let index = 0; index < 100; index += 1) {
          await registry.refreshThreadDirectoryRelationship({ backend: "codex", threadId: thread.id });
        }
      });
      expectSqliteWriteBudget({ scenario: "directory-demand-unchanged-refreshes",
        note: "100 unchanged directory demand refreshes add no SQLite commits", writes: unchanged });
    } finally {
      await registry.close();
    }
  });

  it("budgets first-use Star Map intake launchpad initialization", async () => {
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
    });

    try {
      // Intake pays this once for a directory that has no saved launchpad;
      // later intakes reuse the persisted draft. Even an implausible 100 new
      // directory targets per day stays below 2 MB/day at the measured WAL
      // cost, and the commit count cannot scale with prompt or stream events.
      const { writes } = await measureSqliteWrites(async () => {
        await ensureStarMapIntakeLaunchpad(
          registry,
          {
            key: "directory:/repos/PwrSuiteLab",
            kind: "directory",
            label: "PwrSuiteLab",
            path: "/repos/PwrSuiteLab",
            counts: { total: 0, active: 0, unread: 0, review: 0 },
            pinnedRootCount: 0, unpinnedRootCount: 0, launchpadPresent: false,
          },
        );
      });

      expectSqliteWriteBudget({
        note: "initialize one missing directory launchpad for its first Star Map intake",
        scenario: "star-map-intake-launchpad-initialization",
        writes,
      });
    } finally {
      await registry.close();
    }
  });

  it("budgets a Codex thread creation with a Token Miser override", async () => {
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
    });

    try {
      const baseline = await measureSqliteWrites(async () => {
        await registry.startThread({
          backend: "codex",
          cwd: tempDir,
        });
      });
      const withOverride = await measureSqliteWrites(async () => {
        await registry.startThread({
          backend: "codex",
          cwd: tempDir,
          tokenMiserEnabled: true,
        });
      });

      // Both commands record their creation before the baseline. The
      // explicit Token Miser override costs one further commit.
      expect(withOverride.writes.commits).toBe(baseline.writes.commits + 1);
      expectSqliteWriteBudget({
        note:
          "One pre-baseline agent-command Codex thread creation with an explicit Token "
          + "Miser override. The override adds one commit to ordinary creation.",
        scenario: "agent-created-codex-thread-token-miser-override",
        writes: withOverride.writes,
      });
    } finally {
      await registry.close();
    }
  });

  it("keeps routine command streams out of SQLite while retaining incident evidence", async () => {
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store,
      resolveToolOutputAlertPolicy: () => ALERTING_TOOL_OUTPUT_POLICY,
    });
    const ledger = registryModules(registry).threadUsageLedger;
    const read = vi.spyOn(store, "readThreadToolAccounting");
    const recent = vi.spyOn(store, "readRecentThreadToolInvocations");
    const params = { threadId: "routine", turnId: "turn" };
    const send = (method: string, fields: object) => ledger.recordToolInvocationAccounting({
      backend: "codex", notification: { method, params: { ...params, ...fields } },
    } as AgentEvent);
    const complete = (id: string) => send("item/completed", {
      item: { id, type: "commandExecution", command: "pwd", status: "completed", exitCode: 0 },
    });
    try {
      const { writes } = await measureSqliteWrites(async () => {
        for (let index = 0; index < 32; index++) {
          const itemId = String(index);
          await send("item/commandExecution/outputDelta", { itemId, delta: "small" });
          await ledger.flushStreamedToolInvocationDeltas();
          await complete(itemId);
        }
      });
      expect(read).not.toHaveBeenCalled();
      expect(recent).not.toHaveBeenCalled();
      expectSqliteWriteBudget({
        scenario: "routine-tool-history",
        note: "Routine command streams, flushes and completions",
        writes,
      });
      const itemId = "incident";
      for (let chunk = 0; chunk < 3; chunk++) {
        await send("item/commandExecution/outputDelta", { itemId, delta: "x".repeat(16_000) });
        await ledger.flushStreamedToolInvocationDeltas();
      }
      await complete(itemId);
      const accounting = await store.readThreadToolAccounting({ backend: "codex", threadId: params.threadId });
      expect(accounting.alerts).toHaveLength(1);
      expect(accounting.invocations).toEqual([
        expect.objectContaining({ itemId, outputChars: 48_000, status: "completed" }),
      ]);
    } finally {
      read.mockRestore();
      recent.mockRestore();
      await registry.close();
    }
  });

  it("does not persist ordinary streamed output or its completion", async () => {
    // The regression guard for PR #1406. Tool accounting used to run one
    // implicit transaction per streamed 8 KiB chunk — 3,693 commits and 58 MB
    // of WAL for a single `find /`. Nothing caught it: every test over that
    // path uses a mocked overlay store, so no sqlite was involved.
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
      resolveToolOutputAlertPolicy: () => ALERTING_TOOL_OUTPUT_POLICY,
    });
    const emit = (registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    }).emit.bind(registry);

    // Everything above is setup and sits outside the measured region, so the
    // budget tracks the streaming path rather than the fixture.
    const { writes } = await measureSqliteWrites(async () => {
      for (let index = 0; index < 500; index += 1) {
        await emit({
          backend: "codex",
          notification: {
            method: "item/commandExecution/outputDelta",
            params: {
              threadId: "thread-1",
              turnId: "turn-1",
              itemId: "cmd-1",
              delta: `line ${index}\n`,
            },
          },
        } as AgentEvent);
      }
      await emit({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "cmd-1",
              type: "commandExecution",
              command: "find / -xdev",
              status: "completed",
              exitCode: 0,
            },
          },
        },
      } as AgentEvent);
    });

    expectSqliteWriteBudget({
      note: "500 streamed output deltas plus the completion for one command",
      scenario: "streamed-command-output",
      writes,
    });

    await registry.close();
  });

  it("persists a streamed large-output alert boundary in one commit", async () => {
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
      resolveToolOutputAlertPolicy: () => ALERTING_TOOL_OUTPUT_POLICY,
    });
    const emit = (registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    }).emit.bind(registry);

    const { writes } = await measureSqliteWrites(async () => {
      for (let index = 0; index < 5; index += 1) {
        await emit({
          backend: "codex",
          notification: {
            method: "item/commandExecution/outputDelta",
            params: {
              threadId: "thread-streaming-alert",
              turnId: "turn-1",
              itemId: `cmd-${index + 1}`,
              delta: "x".repeat(20_100),
            },
          },
        } as AgentEvent);
      }
    });

    expectSqliteWriteBudget({
      note: "five large streamed outputs and their first repeated-output alert",
      scenario: "streamed-large-output-alert-boundary",
      writes,
    });

    const accounting = await store.readThreadToolAccounting({
      backend: "codex",
      threadId: "thread-streaming-alert",
    });
    expect(accounting.alerts).toEqual([
      expect.objectContaining({
        kind: "large-output",
        invocationCount: 5,
        totalOutputChars: 100_500,
      }),
    ]);
    expect(accounting.invocations.map(row => row.itemId).sort()).toEqual(["cmd-1", "cmd-2", "cmd-3", "cmd-4", "cmd-5"]);
    for (const row of accounting.invocations) {
      expect(row).toMatchObject({ noisy: true, noisyReason: "large-output", outputChars: 20_100, status: "in_progress" });
    }

    await registry.close();
  });

  it.each(["missing", "reported", "late"])("bounds subAgentActivity metadata writes: %s", async (metadata) => {
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
    });
    const recordActivity = async (event: AgentEvent) =>
      await registryModules(registry).subAgentMonitorService.recordCodexNativeSubAgentActivity(event);
    const resolved = { model: "resolved-model", reasoningEffort: "high" };
    const activity = (kind: string, reported = metadata === "reported"): AgentEvent => ({
      backend: "codex",
      notification: {
        method: "item/completed",
        params: {
          threadId: "thread-parent",
          turnId: "turn-review",
          item: {
            type: "subAgentActivity",
            id: `activity-${kind}`,
            kind,
            agentThreadId: "worker-review",
            agentPath: "/root/review_savers",
            ...(reported ? resolved : {}),
          },
        },
      },
    } as AgentEvent);
    try {
      const { writes } = await measureSqliteWrites(async () => {
        await recordActivity(activity("started"));
        if (metadata === "late") {
          await recordActivity(activity("started", true));
          await recordActivity(activity("started", true));
        }
        for (let index = 0; index < 100; index += 1) {
          await recordActivity(activity("started"));
          await recordActivity(activity("interacted"));
        }
        await recordActivity(activity("completed"));
        await recordActivity(activity("completed"));
        await recordActivity(activity("started"));
      });
      expectSqliteWriteBudget({
        scenario: metadata === "late" ? "native-subagent-late-metadata" : "native-subagent-activity-boundaries",
        note: metadata === "late"
          ? "One worker start, a late resolved-metadata update, and completion; repeated reports write nothing. At 100 workers/day, three commits/worker project to approximately 8.7 MB/day with no idle writes."
          : "One native worker start and completion; duplicate and interaction reports write nothing. At 100 workers/day, two commits/worker project to approximately 4.1 MB/day with no idle writes.",
        writes,
      });
    } finally {
      await registry.close();
    }
  });

  it.each([
    ["in one burst", 0],
    ["a second or more apart", 1_100],
  ] as const)("holds native worker usage in memory until the worker's turn ends, updates %s", async (_case, gapMs) => {
    vi.useFakeTimers();
    const now = Date.now();
    await store.upsertThreadSubAgent({
      backend: "codex", threadId: "thread-parent",
      subAgent: {
        monitorId: "codex-native:worker-review", monitorThreadId: "worker-review",
        backend: "codex", task: "Review savers", status: "running", agentName: "review_savers",
        monitorTurnId: "turn-review", createdAt: now - 10_000, updatedAt: now - 1_000,
      },
    });
    // A path-based worker's card names no model; the first update reads it
    // from Codex. That is a protocol call and must not add a commit.
    const codexClient = Object.assign(createStubBackendClient() as object, {
      readThreadModelSettings: async () => ({ model: "gpt-5.5", reasoningEffort: "high" }),
    });
    const registry = createDesktopBackendRegistry({
      codexClient: codexClient as never,
      overlayStore: store as never,
    });
    const internal = registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    };
    const { subAgentMonitorService, threadUsageLedger } = registryModules(registry);
    subAgentMonitorService.setCodexNativeSubAgentParent("worker-review", "thread-parent");
    const usage = (total: number): AgentEvent => ({
      backend: "codex",
      notification: {
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "worker-review",
          turnId: "turn-worker",
          tokenUsage: {
            total: { inputTokens: total, cachedInputTokens: 0, outputTokens: 50 },
            last: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50 },
          },
        },
      },
    } as AgentEvent);
    const storedCard = async () => (await store.listThreadSubAgents({
      backend: "codex", threadId: "thread-parent",
    }))[0];
    try {
      const { writes } = await measureSqliteWrites(async () => {
        for (let index = 1; index <= 20; index += 1) {
          await internal.emit(usage(index * 1_000));
          if (gapMs > 0) {
            await vi.advanceTimersByTimeAsync(gapMs);
          }
        }
        // Before the turn ends sqlite has neither the card's usage nor the
        // line. The rail and the cost panel read through the live merges.
        expect((await storedCard())?.monitorUsage).toBeUndefined();
        expect((await store.readThreadPricing({ backend: "codex", threadId: "thread-parent" }))
          .lines.filter((line) => line.threadId === "worker-review")).toEqual([]);
        expect((await threadUsageLedger.readThreadPricingWithLiveTokenMiser({
          backend: "codex", threadId: "thread-parent",
        })).lines.find((line) => line.threadId === "worker-review")).toMatchObject({
          model: "gpt-5.5", priceStatus: "priced", inputTokens: 20_000,
        });
        expect(
          threadUsageLedger.mergeLiveTokenMiserSubAgents("thread-parent", [(await storedCard())!])[0],
        ).toMatchObject({
          preferredModel: "gpt-5.5",
          monitorUsage: { tokenUsage: expect.objectContaining({ inputTokens: 20_000 }) },
        });
        await internal.emit(buildTurnCompletedEvent("worker-review", "turn-worker"));
      });
      expect(await storedCard()).toMatchObject({
        status: "running",
        preferredModel: "gpt-5.5",
        monitorUsage: { tokenUsage: expect.objectContaining({ inputTokens: 20_000 }) },
      });
      const pricing = await store.readThreadPricing({ backend: "codex", threadId: "thread-parent" });
      expect(pricing.lines.find((line) => line.threadId === "worker-review")).toMatchObject({
        model: "gpt-5.5", priceStatus: "priced",
      });
      expectSqliteWriteBudget({
        scenario: gapMs > 0
          ? "native-subagent-usage-spaced"
          : "native-subagent-usage-burst",
        note: gapMs > 0
          ? "20 native worker usage updates a second or more apart, then the worker's turn end writes the line and the card; was 2 commits per update"
          : "20 native worker usage updates in one burst, then the worker's turn end writes the line and the card",
        writes,
      });
    } finally {
      vi.useRealTimers();
      await registry.close();
    }
  });

  describe("held native worker usage", () => {
    const seedRunningWorker = async () => {
      const now = Date.now();
      await store.upsertThreadSubAgent({
        backend: "codex", threadId: "thread-parent",
        subAgent: {
          monitorId: "codex-native:worker-review", monitorThreadId: "worker-review",
          backend: "codex", task: "Review savers", status: "running", agentName: "review_savers",
          monitorTurnId: "turn-review", createdAt: now - 10_000, updatedAt: now - 1_000,
        },
      });
    };
    const workerUsage = (total: number): AgentEvent => ({
      backend: "codex",
      notification: {
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "worker-review",
          turnId: "turn-worker",
          tokenUsage: {
            total: { inputTokens: total, cachedInputTokens: 0, outputTokens: 50 },
            last: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 50 },
          },
        },
      },
    } as AgentEvent);
    const createRegistry = (settings?: { model?: string }) => {
      const codexClient = Object.assign(createStubBackendClient() as object, {
        readThreadModelSettings: async () => settings,
      });
      const registry = createDesktopBackendRegistry({
        codexClient: codexClient as never,
        overlayStore: store as never,
      });
      const internal = registry as unknown as {
        emit(event: AgentEvent): Promise<void>;
      };
      registryModules(registry).subAgentMonitorService.setCodexNativeSubAgentParent("worker-review", "thread-parent");
      return { registry, internal };
    };
    const storedWorkerLine = async () =>
      (await store.readThreadPricing({ backend: "codex", threadId: "thread-parent" }))
        .lines.find((line) => line.threadId === "worker-review");

    it("writes usage that arrives after the worker's turn ended", async () => {
      await seedRunningWorker();
      const { registry, internal } = createRegistry({ model: "gpt-5.5" });
      try {
        await internal.emit(workerUsage(1_000));
        await internal.emit(buildTurnCompletedEvent("worker-review", "turn-worker"));
        expect(await storedWorkerLine()).toMatchObject({ inputTokens: 1_000 });
        // No later boundary will come for this report.
        await internal.emit(workerUsage(2_000));
        expect(await storedWorkerLine()).toMatchObject({ inputTokens: 2_000 });
      } finally {
        await registry.close();
      }
    });

    it("serves a running worker's held line to its own pricing read", async () => {
      await seedRunningWorker();
      const { registry, internal } = createRegistry({ model: "gpt-5.5" });
      try {
        await internal.emit(workerUsage(1_000));
        expect(await storedWorkerLine()).toBeUndefined();
        registryModules(registry).subAgentMonitorService.setCodexNativeSubAgentParent("worker-review", "flattened-parent");
        expect((await registryModules(registry).threadUsageLedger.readThreadPricingWithLiveTokenMiser({
          backend: "codex", threadId: "worker-review",
        })).lines.find((line) => line.scope === "monitor")).toMatchObject({
          threadId: "worker-review", inputTokens: 1_000,
        });
        const monitors = registryModules(registry).subAgentMonitorService;
        await monitors.persistLiveCodexNativeSubAgentUsage("worker-review");
        expect([...monitors.heldWorkerPricingLines("worker-review")]).toEqual([]);
        expect(await storedWorkerLine()).toMatchObject({ threadId: "worker-review", inputTokens: 1_000 });
      } finally {
        await registry.close();
      }
    });

    it("writes held usage at close", async () => {
      await seedRunningWorker();
      const { registry, internal } = createRegistry({ model: "gpt-5.5" });
      await internal.emit(workerUsage(1_000));
      expect(await storedWorkerLine()).toBeUndefined();
      await registry.close();
      expect(await storedWorkerLine()).toMatchObject({ inputTokens: 1_000, model: "gpt-5.5" });
      const [workerCard] = await store.listThreadSubAgents({ backend: "codex", threadId: "thread-parent" });
      expect(workerCard?.monitorUsage).toBeDefined();
    });

    it("repairs a model-less worker line once when discovery names the model", async () => {
      await seedRunningWorker();
      // Codex named no model while the worker ran, so its line was unpriced.
      const first = createRegistry(undefined);
      await first.internal.emit(workerUsage(1_000));
      await first.registry.close();
      expect(await storedWorkerLine()).toMatchObject({ priceStatus: "unpriced" });
      expect((await storedWorkerLine())?.model).toBeUndefined();

      const now = Date.now();
      const parent: AppServerThreadSummary = {
        id: "thread-parent", source: "codex", title: "Review audit",
        titleSource: "explicit", linkedDirectories: [], updatedAt: now,
      };
      const registry = createDesktopBackendRegistry({
        codexClient: createStubBackendClient({
          threads: [parent],
          nativeSubAgentThreads: [{
            ...parent, id: "worker-review", title: "Review savers", threadStatus: "active",
            model: "gpt-5.5", reasoningEffort: "high",
            codexNativeSubAgent: { parentThreadId: parent.id, agentPath: "/root/review_savers" },
          }],
        }),
        overlayStore: store as never,
      });
      try {
        // Startup ledger repairs are setup, not the discovery under measure.
        await (registry as unknown as { usageTurnStartupRepair: Promise<void> }).usageTurnStartupRepair;
        const { writes } = await measureSqliteWrites(async () => {
          await registry.listThreads({ backend: "codex", forceRefresh: true });
        });
        expect(await storedWorkerLine()).toMatchObject({ model: "gpt-5.5", priceStatus: "priced" });
        expectSqliteWriteBudget({
          scenario: "native-subagent-model-repair",
          note: "One worker's model-less usage line filled in place and its card given the model, once; repeated discovery writes nothing. At 100 legacy workers, approximately 7 MB once, then nothing.",
          writes,
        });
        const repeated = await measureSqliteWrites(async () => {
          await registry.listThreads({ backend: "codex", forceRefresh: true });
        });
        expect(repeated.writes.commits).toBe(0);
      } finally {
        await registry.close();
      }
    });
  });

  it("does not backfill a worker whose usage is live", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    // An earlier finished turn of the worker, which discovery can backfill
    // from when the card has no usage.
    await store.persistThreadUsageActivity({
      backend: "codex",
      threadId: "worker-review",
      activity: {
        type: "activity",
        id: "live-turn-usage-turn-old",
        createdAt: now - 5_000,
        summary: "Turn usage: 1,000 uncached in · 0 cached · 50 out (0 reasoning)",
        status: "completed",
        details: [],
        turn: { id: "turn-old", status: "completed", completedAt: now - 5_000 },
      },
    });
    await store.upsertThreadSubAgent({
      backend: "codex", threadId: "thread-parent",
      subAgent: {
        monitorId: "codex-native:worker-review", monitorThreadId: "worker-review",
        backend: "codex", task: "Review savers", status: "running", agentName: "review_savers",
        preferredModel: "gpt-5.5", preferredReasoningEffort: "high",
        monitorTurnId: "turn-review", createdAt: now - 10_000, updatedAt: now - 1_000,
      },
    });
    const parent: AppServerThreadSummary = {
      id: "thread-parent", source: "codex", title: "Review audit",
      titleSource: "explicit", linkedDirectories: [], updatedAt: now,
    };
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient({
        threads: [parent],
        nativeSubAgentThreads: [{
          ...parent, id: "worker-review", title: "Review savers", threadStatus: "active",
          model: "gpt-5.5", reasoningEffort: "high",
          codexNativeSubAgent: { parentThreadId: parent.id, agentPath: "/root/review_savers" },
        }],
      }),
      overlayStore: store as never,
    });
    const internal = registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    };
    registryModules(registry).subAgentMonitorService.setCodexNativeSubAgentParent("worker-review", "thread-parent");
    try {
      await internal.emit({
        backend: "codex",
        notification: {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "worker-review",
            turnId: "turn-worker",
            tokenUsage: {
              total: { inputTokens: 3_000, cachedInputTokens: 0, outputTokens: 50 },
              last: { inputTokens: 3_000, cachedInputTokens: 0, outputTokens: 50 },
            },
          },
        },
      } as AgentEvent);
      await vi.advanceTimersByTimeAsync(1_100);
      const { writes } = await measureSqliteWrites(async () => {
        await registry.listThreads({ backend: "codex", forceRefresh: true });
      });
      // The live usage is the worker's; discovery must not write a second,
      // differently keyed line or card usage beside it.
      expect(writes.commits).toBe(0);
      const pricing = await store.readThreadPricing({ backend: "codex", threadId: "thread-parent" });
      expect(pricing.lines.filter((line) => line.threadId === "worker-review")).toEqual([]);
    } finally {
      vi.useRealTimers();
      await registry.close();
    }
  });

  it.each([
    ["names no model", undefined, 0],
    ["names its model", "gpt-5.4-mini", 1],
  ] as const)("re-lists a model-less worker on each parent open, and writes at most once when Codex %s", async (_case, workerModel, expectedCommits) => {
    const now = Date.now();
    const parent: AppServerThreadSummary = {
      id: "thread-parent", source: "codex", title: "Review audit",
      titleSource: "explicit", linkedDirectories: [], updatedAt: now,
    };
    await store.upsertThreadSubAgent({
      backend: "codex", threadId: parent.id,
      subAgent: {
        monitorId: "codex-native:worker-review", monitorThreadId: "worker-review",
        backend: "codex", task: "Review savers", status: "success", outcome: "success",
        agentName: "review_savers", monitorTurnId: "turn-review",
        createdAt: now - 10_000, updatedAt: now - 1_000, completedAt: now - 1_000,
      },
    });
    const replay: AppServerThreadReplay = {
      threadStatus: "idle", messages: [],
      pagination: { supportsPagination: true, hasPreviousPage: false },
      entries: [{
        type: "activity", id: "completed-review", summary: "1 finished", status: "completed",
        turn: { id: "turn-review", status: "completed", completedAt: now - 1_000 },
        details: [{
          id: "completed-review", kind: "command", label: "review_savers finished",
          command: { displayCommand: "subAgentActivity completed /root/review_savers", subAgent: {
            backend: "codex", origin: "codex-native", operation: "complete",
            agents: [{ threadId: "worker-review", name: "review_savers", status: "completed" }],
          } },
        }],
      }],
    };
    const stub = createStubBackendClient({ replay, nativeSubAgentThreads: [{
      ...parent, id: "worker-review", threadStatus: "idle",
      ...(workerModel ? { model: workerModel } : {}),
      codexNativeSubAgent: { parentThreadId: parent.id, agentPath: "/root/review_savers" },
    }] }) as { listNativeSubAgentThreads: () => Promise<AppServerThreadSummary[]> };
    const listNativeSubAgentThreads = vi.spyOn(stub, "listNativeSubAgentThreads");
    const registry = createDesktopBackendRegistry({
      codexClient: stub as never,
      overlayStore: store as never,
    });
    const internal = registryModules(registry).subAgentMonitorService;
    try {
      const { writes } = await measureSqliteWrites(async () => {
        for (let index = 0; index < 3; index += 1) {
          await internal.restoreCodexNativeSubAgentsFromReplay(parent.id, replay);
        }
      });
      // The re-list is a protocol call per open until the card has a model.
      expect(listNativeSubAgentThreads).toHaveBeenCalledTimes(workerModel ? 1 : 3);
      // It must never become a database write per open.
      expect(writes.commits).toBe(expectedCommits);
    } finally {
      await registry.close();
    }
  });

  it.each(["replay", "status"] as const)("repairs a persisted native worker once from %s", async (source) => {
    const now = Date.now();
    const parent: AppServerThreadSummary = {
      id: "thread-parent", source: "codex", title: "Review audit",
      titleSource: "explicit", linkedDirectories: [], updatedAt: now,
    };
    await store.upsertThreadSubAgent({
      backend: "codex", threadId: parent.id,
      subAgent: {
        monitorId: "codex-native:worker-review", monitorThreadId: "worker-review",
        backend: "codex", task: "Review savers", status: "running", agentName: "Noether",
        preferredModel: "gpt-6-luna", preferredReasoningEffort: "high", monitorTurnId: "turn-review",
        createdAt: now - 10_000, updatedAt: now - 1_000, lastMessage: "Still running",
      },
    });
    const replay: AppServerThreadReplay = {
      threadStatus: "idle", entries: [], messages: [],
      pagination: { supportsPagination: true, hasPreviousPage: false },
    };
    if (source === "replay") {
      replay.entries.push({
        type: "activity", id: "interrupted-review", summary: "Worker interrupted", status: "completed",
        turn: { id: "turn-review", status: "completed", completedAt: now },
        details: [{
          id: "interrupted-review", kind: "command", label: "Interrupted review",
          command: { displayCommand: "closeAgent worker-review", subAgent: {
            backend: "codex", origin: "codex-native", operation: "close",
            agents: [{ threadId: "worker-review", name: "Noether", status: "interrupted" }],
          } },
        }],
      });
    }
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient({ replay, nativeSubAgentThreads: [{
        ...parent, id: "worker-review", threadStatus: "idle", model: "gpt-6-luna", reasoningEffort: "high",
        codexNativeSubAgent: { parentThreadId: parent.id, agentNickname: "Noether" },
      }] }),
      overlayStore: store as never,
    });
    const internal = registryModules(registry).subAgentMonitorService;
    const nativeCards = await store.listThreadSubAgentsByMonitorIdPrefix({
      backend: "codex", threadIds: [parent.id], monitorIdPrefix: "codex-native:",
    });
    try {
      const { writes } = await measureSqliteWrites(async () => {
        for (let index = 0; index < 3; index += 1) {
          if (source === "replay") await internal.restoreCodexNativeSubAgentsFromReplay(parent.id, replay);
          else await internal.reconcilePersistedCodexNativeSubAgents([parent], nativeCards);
        }
      });
      const [card] = await store.listThreadSubAgents({ backend: "codex", threadId: parent.id });
      expect(card?.status).toBe(source === "replay" ? "cancelled" : "success");
      expectSqliteWriteBudget({
        scenario: `native-subagent-${source}-repair`,
        note: "One persisted worker terminal correction; repeated recovery makes no commits. At 100 repairs/day, approximately 1.6 MB/day, with no idle writes.",
        writes,
      });
    } finally {
      await registry.close();
    }
  });

  it("backfills one discovered native sub-agent in two boundary writes", async () => {
    const nativeThreadId = "thread-epicurus";
    await store.persistThreadUsageActivity({
      backend: "codex",
      threadId: nativeThreadId,
      activity: {
        type: "activity",
        id: "live-turn-usage-turn-epicurus",
        createdAt: 1_800_000_000_000,
        summary:
          "Turn usage: 106,640 uncached in · 2,811,136 cached · 11,224 out (4,269 reasoning)",
        status: "completed",
        details: [],
        turn: {
          id: "turn-epicurus",
          status: "completed",
          completedAt: 1_800_000_000_000,
        },
      },
    });
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient({
        threads: [
          {
            id: "thread-parent",
            title: "Investigate the regression",
            titleSource: "explicit",
            linkedDirectories: [],
            source: "codex",
            updatedAt: 1_800_000_000_000,
            model: "gpt-5.6-sol",
          },
        ],
        nativeSubAgentThreads: [
          {
            id: nativeThreadId,
            title: "Audit settings discovery calls",
            titleSource: "explicit",
            linkedDirectories: [],
            source: "codex",
            createdAt: 1_799_999_900_000,
            updatedAt: 1_800_000_000_000,
            threadStatus: "idle",
            codexNativeSubAgent: {
              parentThreadId: "thread-parent",
              agentNickname: "Epicurus",
            },
          },
        ],
      }),
      overlayStore: store as never,
    });

    try {
      const { writes } = await measureSqliteWrites(async () => {
        await registry.listThreads({ backend: "codex" });
      });
      expectSqliteWriteBudget({
        // The repair happens once per native child: one parent pricing row and
        // one parent overlay card. At 100 repaired children/day, the measured
        // WAL projects to only a few MB/day and later snapshots write nothing.
        note:
          "one missing native child pricing row and parent sub-agent card discovered from the thread list",
        scenario: "native-subagent-discovery-backfill",
        writes,
      });

      const repeated = await measureSqliteWrites(async () => {
        await registry.listThreads({
          backend: "codex",
          forceRefresh: true,
        });
      });
      expect(repeated.writes.commits).toBe(0);
    } finally {
      await registry.close();
    }
  });

  it("repairs missing native sub-agent pricing in one boundary write", async () => {
    const nativeThreadId = "thread-epicurus-partial";
    await store.upsertThreadSubAgent({
      backend: "codex",
      threadId: "thread-parent-partial",
      subAgent: {
        monitorId: `codex-native:${nativeThreadId}`,
        task: "Audit partial pricing persistence",
        status: "success",
        createdAt: 1_799_999_900_000,
        updatedAt: 1_800_000_000_000,
        backend: "codex",
        monitorThreadId: nativeThreadId,
        monitorTurnId: "turn-epicurus-partial",
        agentName: "Epicurus",
        preferredModel: "gpt-5.6-sol",
        preferredReasoningEffort: "high",
        preferredFastMode: false,
        outcome: "success",
        completedAt: 1_800_000_000_000,
        monitorUsage: {
          model: "gpt-5.6-sol",
          fastMode: false,
          summary:
            "106,640 uncached in · 2,811,136 cached · 11,224 out (4,269 reasoning)",
          tokenUsage: {
            cachedInputTokens: 2_811_136,
            inputTokens: 2_917_776,
            outputTokens: 11_224,
            reasoningOutputTokens: 4_269,
            totalTokens: 2_933_269,
            uncachedInputTokens: 106_640,
          },
        },
      },
    });
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient({
        threads: [
          {
            id: "thread-parent-partial",
            title: "Investigate the partial write",
            titleSource: "explicit",
            linkedDirectories: [],
            source: "codex",
            updatedAt: 1_800_000_000_000,
          },
        ],
        nativeSubAgentThreads: [
          {
            id: nativeThreadId,
            title: "Audit partial pricing persistence",
            titleSource: "explicit",
            linkedDirectories: [],
            source: "codex",
            createdAt: 1_799_999_900_000,
            updatedAt: 1_800_000_000_000,
            threadStatus: "idle",
            codexNativeSubAgent: {
              parentThreadId: "thread-parent-partial",
              agentNickname: "Epicurus",
            },
          },
        ],
      }),
      overlayStore: store as never,
    });

    try {
      const { writes } = await measureSqliteWrites(async () => {
        await registry.listThreads({ backend: "codex" });
      });
      expectSqliteWriteBudget({
        note:
          "one missing native child pricing row repaired from its existing parent sub-agent card",
        scenario: "native-subagent-pricing-repair",
        writes,
      });

      const repeated = await measureSqliteWrites(async () => {
        await registry.listThreads({
          backend: "codex",
          forceRefresh: true,
        });
      });
      expect(repeated.writes.commits).toBe(0);
    } finally {
      await registry.close();
    }
  });

  it("holds five deferred checks and their first alert to one commit", async () => {
    vi.useFakeTimers();
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
      resolveToolOutputAlertPolicy: () => ALERTING_TOOL_OUTPUT_POLICY,
    });
    const emit = (registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    }).emit.bind(registry);

    try {
      const { writes } = await measureSqliteWrites(async () => {
        for (let index = 0; index < 5; index += 1) {
          vi.setSystemTime(1_800_000_000_000 + index * 30_000);
          await emit({
            backend: "codex",
            notification: {
              method: "item/completed",
              params: {
                threadId: "thread-1",
                turnId: "turn-1",
                item: {
                  id: `wait-${index + 1}`,
                  type: "functionCall",
                  name: "wait",
                  status: "completed",
                  arguments: {
                    cell_id: `cell-${index + 1}`,
                    yield_time_ms: 30_000,
                  },
                  functionCallOutput: "still running",
                },
              },
            },
          } as AgentEvent);
        }
      });

      expectSqliteWriteBudget({
        note: "five in-memory 30-second deferred checks and one persisted alert boundary",
        scenario: "deferred-check-alert",
        writes,
      });
    } finally {
      await registry.close();
      vi.useRealTimers();
    }
  });

  it("holds one capped structured MCP result and its alert to one commit", async () => {
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
      resolveToolOutputAlertPolicy: () => ALERTING_TOOL_OUTPUT_POLICY,
    });
    const emit = (registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    }).emit.bind(registry);

    const { writes } = await measureSqliteWrites(async () => {
      await emit({
        backend: "codex",
        notification: {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "mcp-1",
              type: "mcpToolCall",
              server: "playwright",
              tool: "browser_tabs",
              status: "completed",
              arguments: { action: "list" },
              result: {
                content: [{ type: "text", text: "x".repeat(40_100) }],
              },
            },
          },
        },
      } as AgentEvent);
    });

    expectSqliteWriteBudget({
      note: "one capped structured MCP result and its alert in one boundary",
      scenario: "structured-mcp-output-alert",
      writes,
    });

    await registry.close();
  });

  it("holds a burst of live token usage to one commit", async () => {
    vi.useFakeTimers();
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
    });
    const emit = (registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    }).emit.bind(registry);

    try {
      const { writes } = await measureSqliteWrites(async () => {
        // Fifty cumulative snapshots for each of ten concurrently active
        // turns. Only the last snapshot per usageLineId belongs in sqlite.
        for (let index = 0; index < 500; index += 1) {
          const turnIndex = index % 10;
          const observation = Math.floor(index / 10) + 1;
          const inputTokens = observation * 1_000 + turnIndex;
          await emit(buildLiveUsageEvent({
            inputTokens,
            threadId: `thread-${turnIndex}`,
            turnId: `turn-${turnIndex}`,
          }));
        }

        // A terminal notification is an explicit durability boundary. It
        // drains every pending turn, not only the terminal event's own turn.
        await emit(buildTurnCompletedEvent("thread-0", "turn-0"));
      });

      expectSqliteWriteBudget({
        note:
          "500 cumulative usage observations across 10 turns, then one terminal flush",
        scenario: "live-thread-token-usage",
        writes,
      });

      for (let turnIndex = 0; turnIndex < 10; turnIndex += 1) {
        const pricing = await store.readThreadPricing({
          backend: "codex",
          threadId: `thread-${turnIndex}`,
        });
        expect(pricing.lines).toHaveLength(1);
        expect(pricing.lines[0]).toMatchObject({
          inputTokens: 50_000 + turnIndex,
          threadId: `thread-${turnIndex}`,
          turnId: `turn-${turnIndex}`,
        });
        if (turnIndex === 0) {
          expect(pricing.lines[0]?.completedAt).toEqual(expect.any(Number));
        }
      }
    } finally {
      await registry.close();
      vi.useRealTimers();
    }
  });

  it.each([false, true])("bounds one ACP monitor lifecycle independently of heartbeat count (causal messaging=%s)", async (causal) => {
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
    });
    const monitorRecord: {
      causalContext?: Pick<AppServerThreadMessageOrigin, "causalMessagingSource" | "causalMessagingAmbiguous">;
      activeCommandCount: number;
      backend: "acp:kimi";
      createdAt: number;
      heartbeatIntervalSeconds: number;
      lastActivityAt: number;
      latestUsage?: TaskMonitorUsageSnapshot;
      monitorId: string;
      monitorThreadId: string;
      monitorTurnId: string;
      parentBackend: "acp:kimi";
      parentThreadId: string;
      persistedStatus?: string;
      pollIntervalSeconds: number;
      preferredModel: string;
      preferredReasoningEffort: string;
      startupTimeoutSeconds: number;
      task: string;
    } = {
      ...(causal ? { causalContext: { causalMessagingSource: { ownerId: "1".repeat(64), requestId: "2".repeat(64), surfaceSelector: "3".repeat(64) } } } : {}),
      activeCommandCount: 0,
      backend: "acp:kimi",
      createdAt: 1_800_000_000_000,
      heartbeatIntervalSeconds: 30,
      lastActivityAt: 1_800_000_000_000,
      monitorId: "monitor-write-budget",
      monitorThreadId: "monitor-thread",
      monitorTurnId: "monitor-turn",
      parentBackend: "acp:kimi",
      parentThreadId: "parent-thread",
      pollIntervalSeconds: 30,
      preferredModel: "kimi-lite",
      preferredReasoningEffort: "low",
      startupTimeoutSeconds: 45,
      task: "Wait for one bounded external operation.",
    };
    const internal = registry as unknown as {
      persistThreadMessageOrigin(params: { backend: "acp:kimi"; threadId: string; messageId: string; origin: AppServerThreadMessageOrigin }): Promise<void>;
    };
    const monitors = registryModules(registry).subAgentMonitorService as unknown as {
      completedTaskMonitorsByThread: Map<string, typeof monitorRecord>;
      injectTaskMonitorProgress(
        caller: {
          backend: "acp:kimi";
          threadId: string;
          turnId: string;
        },
        args: {
          monitorId: string;
          message: string;
          status: "running";
        },
      ): Promise<unknown>;
      persistTaskMonitorSubAgent(
        record: typeof monitorRecord,
        patch: Record<string, unknown>,
      ): Promise<void>;
      taskMonitorDelegations: Map<string, typeof monitorRecord>;
    };
    monitors.taskMonitorDelegations.set(monitorRecord.monitorId, monitorRecord);

    try {
      const { writes } = await measureSqliteWrites(async () => {
        // Every ACP monitor brief persists its origin, causal or not.
        await internal.persistThreadMessageOrigin({ backend: "acp:kimi", threadId: monitorRecord.monitorThreadId,
          messageId: `user:${monitorRecord.monitorTurnId}`, origin: { kind: "sub-agent", ...monitorRecord.causalContext } });
        await monitors.persistTaskMonitorSubAgent(monitorRecord, {
          status: "running",
        });
        // Four polls per minute for 30 minutes used to mean 120 sqlite
        // commits. Routine same-status heartbeats now stay transient.
        for (let index = 0; index < 120; index += 1) {
          await monitors.injectTaskMonitorProgress(
            {
              backend: "acp:kimi",
              threadId: monitorRecord.monitorThreadId,
              turnId: monitorRecord.monitorTurnId,
            },
            {
              monitorId: monitorRecord.monitorId,
              message: `Still waiting (${index + 1}).`,
              status: "running",
            },
          );
        }
        await monitors.persistTaskMonitorSubAgent(monitorRecord, {
          completedAt: 1_800_001_800_000,
          lastMessage: "External operation completed.",
          outcome: "success",
          status: "success",
        });
        monitors.taskMonitorDelegations.delete(monitorRecord.monitorId);
        monitors.completedTaskMonitorsByThread.set(
          "acp:kimi:monitor-thread",
          monitorRecord,
        );
        await registry.publishLocalEvent({
          backend: "acp:kimi",
          notification: {
            method: "thread/tokenUsage/updated",
            params: {
              threadId: monitorRecord.monitorThreadId,
              turnId: monitorRecord.monitorTurnId,
              model: monitorRecord.preferredModel,
              tokenUsage: {
                last_token_usage: {
                  input_tokens: 650,
                  cached_input_tokens: 150,
                  output_tokens: 40,
                  reasoning_output_tokens: 8,
                },
              },
            },
          },
        });
        await registry.publishLocalEvent({
          backend: "acp:kimi",
          notification: {
            method: "turn/completed",
            params: {
              threadId: monitorRecord.monitorThreadId,
              turnId: monitorRecord.monitorTurnId,
              turn: {
                id: monitorRecord.monitorTurnId,
                status: "completed",
                completedAt: 1_800_001_800_000,
                output: [],
              },
            },
          },
        });
      });

      expectSqliteWriteBudget({
        // Measured at five commits per completed monitor, independent of the
        // 120 heartbeats. At 100 monitors/day that is 500 commits/day; this
        // calibration observed about 160 KB per lifecycle, or about 16 MB/day.
        note: causal ? "One attributed ACP monitor origin plus lifecycle and final usage; 120 heartbeats add no commits. Provenance is one fixed reference captured at delegation."
          : "one ACP monitor start with its brief's origin, 120 transient heartbeats, completion, and final usage attribution",
        scenario: causal ? "messaging-causal-monitor-lifecycle" : "acp-task-monitor-lifecycle",
        writes,
      });
      expect(monitors.completedTaskMonitorsByThread.size).toBe(0);
    } finally {
      await registry.close();
    }
  });

  it.each([false, true])("bounds one Codex monitor recovery turn start (causal messaging=%s)", async (causal) => {
    const codexClient = Object.assign(createStubBackendClient() as object, {
      startTurn: async () => ({ threadId: "monitor-thread", turnId: "monitor-recovery-turn" }),
    });
    const registry = createDesktopBackendRegistry({
      codexClient: codexClient as never,
      overlayStore: store as never,
    });
    const monitorRecord = {
      ...(causal ? { causalContext: { causalMessagingSource: { ownerId: "1".repeat(64), requestId: "2".repeat(64), surfaceSelector: "3".repeat(64) } } } : {}),
      activeCommandCount: 0,
      backend: "codex" as const,
      createdAt: 1_800_000_000_000,
      heartbeatIntervalSeconds: 30,
      lastActivityAt: 1_800_000_000_000,
      monitorId: "monitor-write-budget",
      monitorThreadId: "monitor-thread",
      monitorTurnId: "monitor-turn",
      parentBackend: "codex" as const,
      parentThreadId: "parent-thread",
      parentTurnId: "parent-turn",
      pollIntervalSeconds: 30,
      preferredModel: "gpt-5.6-luna",
      preferredReasoningEffort: "low",
      startupTimeoutSeconds: 45,
      task: "Wait for one bounded external operation.",
    };
    const internal = registryModules(registry).subAgentMonitorService as unknown as {
      startTaskMonitorRecoveryTurn(params: {
        record: typeof monitorRecord;
        terminalStatus: "completed";
      }): Promise<void>;
    };

    try {
      const { writes } = await measureSqliteWrites(async () => {
        await internal.startTaskMonitorRecoveryTurn({ record: monitorRecord, terminalStatus: "completed" });
      });

      expect(monitorRecord.monitorTurnId).toBe("monitor-recovery-turn");
      expectSqliteWriteBudget({
        // A monitor makes at most one recovery attempt. At 100 recovered
        // messaging monitors/day, one ~12 KB commit each is about 1.2 MB/day.
        note: causal ? "One Codex monitor recovery turn delegated from a messaging turn writes its prompt origin in one commit; at most one recovery per monitor. ~12 KB each: ~1.2 MB/day at 100 recovered messaging monitors/day, 0 MB/day idle."
          : "A Codex monitor recovery turn with no messaging origin writes nothing.",
        scenario: causal ? "messaging-causal-codex-monitor-recovery" : "codex-task-monitor-recovery",
        writes,
      });
    } finally {
      await registry.close();
    }
  });

  it("repairs a thread pricing history in one transaction", async () => {
    for (let index = 0; index < 25; index += 1) {
      await store.upsertThreadUsageLine({
        line: buildUnpricedGrokUsageLine(index),
      });
    }
    stateDb.raw
      .prepare(
        `UPDATE thread_usage_lines
         SET model = 'grok-4.6-build'
         WHERE thread_id = 'thread-pricing-repair'`,
      )
      .run();
    resetSqliteWriteMetrics();

    const { writes } = await measureSqliteWrites(async () => {
      const pricing = await store.readThreadPricing({
        backend: "acp:grok",
        threadId: "thread-pricing-repair",
      });
      expect(pricing.lines).toHaveLength(25);
      expect(
        pricing.lines.every((line) => line.priceStatus === "priced"),
      ).toBe(true);
      await store.readThreadPricing({
        backend: "acp:grok",
        threadId: "thread-pricing-repair",
      });
    });

    expectSqliteWriteBudget({
      note:
        "one thread load lazily reprices 25 usage rows in ten-row progress batches; a second load is read-only",
      scenario: "thread-pricing-lazy-repair",
      writes,
    });
  });

  it("persists total-spend pending and acknowledgement without repeat writes", async () => {
    const alert = {
      alertId: "spend-alert:thread:codex:thread-spend-alert",
      createdAt: 1_800_000_000_000,
      currency: "USD" as const,
      kind: "thread-spend" as const,
      spendMicros: 30_000_000,
      threadId: "thread-spend-alert",
      thresholdMicros: 25_000_000,
    };
    const { writes } = await measureSqliteWrites(async () => {
      await store.setThreadSpendAlertPending({
        alert,
        backend: "codex",
        threadId: "thread-spend-alert",
      });
      await store.setThreadSpendAlertPending({
        alert,
        backend: "codex",
        threadId: "thread-spend-alert",
      });
      await store.acknowledgeThreadSpendAlert({
        acknowledgedAt: 1_800_000_000_001,
        alertId: alert.alertId,
        backend: "codex",
        threadId: "thread-spend-alert",
      });
      await store.acknowledgeThreadSpendAlert({
        acknowledgedAt: 1_800_000_000_002,
        alertId: alert.alertId,
        backend: "codex",
        threadId: "thread-spend-alert",
      });
    });

    expect(
      (await store.getThreadOverlayState({
        backend: "codex",
        threadId: "thread-spend-alert",
      }))?.threadSpendAlertedAt,
    ).toBe(1_800_000_000_001);
    expectSqliteWriteBudget({
      // Pending delivery and its acknowledgement each commit once. At about
      // 16 KB of WAL per commit, 100 newly expensive threads per day project
      // to roughly 3.2 MB/day, with no repeat writes.
      note:
        "one pending total-spend alert and one renderer acknowledgement; repeated updates and acknowledgements are read-only",
      scenario: "thread-spend-alert-boundary",
      writes,
    });
  });

  it("bounds writes for triggers the daily run limit skips while it holds an automation paused", async () => {
    const automationStore = new AutomationStore(stateDb);
    automationStore.createAutomation({
      id: "automation-daily-limit",
      backend: "codex",
      threadId: "thread-1",
      name: "Busy channel",
      taskPrompt: "Answer",
      schedule: { kind: "interval", every: 1, unit: "hours", anchorAt: 0 },
      dailyRunLimit: 1,
      now: 0,
    });
    automationStore.createRun({ id: "admitted", automationId: "automation-daily-limit", trigger: "manual", now: 0 });
    automationStore.markRunTerminal({ runId: "admitted", status: "completed", now: 1 });
    let now = 10;
    const timers: Array<() => void> = [];
    const scheduler = new AutomationScheduler({
      store: automationStore,
      runner: { async submitRun() { throw new Error("no run may start"); } },
      now: () => now,
      setTimer: ((callback: () => void) => {
        timers.push(callback);
        return 0;
      }) as unknown as typeof setTimeout,
      clearTimer: () => undefined,
    });

    const { writes } = await measureSqliteWrites(async () => {
      // The refused trigger pauses the automation and writes its marker.
      await scheduler.runNow("automation-daily-limit", now);
      const paused = automationStore.getAutomation("automation-daily-limit")!;
      // A flood inside one flush window only grows the count in memory.
      for (let index = 0; index < 100; index += 1) {
        now += 100;
        scheduler.recordSkipWhilePaused(paused, { trigger: "inbound_message", now });
      }
      // The window's timer writes the count once.
      for (const fire of timers.splice(0)) fire();
      now += 60_000;
      scheduler.recordSkipWhilePaused(paused, { trigger: "inbound_message", now });
    });
    expect(automationStore.getRun(
      `automation-daily-limit:automation-daily-limit:10`,
    )?.coalescedCount).toBe(102);
    expectSqliteWriteBudget({
      scenario: "automation-daily-limit-skips",
      note: "One pause at the daily run limit, then 101 skipped triggers: the pause, the first skip and one count write per minute. A channel flooding a paused automation costs at most one commit a minute (~1,440 commits, ~47 MB/day at the measured ~33 KB a commit), and nothing while no trigger arrives.",
      writes,
    });
  });

  it("bounds writes for a burst of inbound messages the hourly run cap drops", async () => {
    const automationStore = new AutomationStore(stateDb);
    const automation = automationStore.createAutomation({
      id: "automation-throttle",
      backend: "codex",
      threadId: "thread-1",
      name: "Busy channel",
      taskPrompt: "Answer",
      inboundCoalesceWindowMs: 0,
      maxRunsPerHour: 1,
      triggers: [{
        id: "trigger-inbound",
        kind: "inbound_message",
        conversation: { channel: "slack", conversationId: "C1" },
      }],
      now: 0,
    });
    // The hour's one allowed run has already started and finished.
    automationStore.createRun({ id: "admitted", automationId: automation.id, trigger: "inbound_message", now: 0 });
    automationStore.markRunTerminal({ runId: "admitted", status: "completed", now: 1 });
    let now = 10;
    const timers: Array<() => void> = [];
    const scheduler = new AutomationScheduler({
      store: automationStore,
      runner: { async submitRun() { throw new Error("no run may start"); } },
      now: () => now,
      setTimer: ((callback: () => void) => {
        timers.push(callback);
        return 0;
      }) as unknown as typeof setTimeout,
      clearTimer: () => undefined,
    });
    const source = (key: number) => ({
      kind: "messaging",
      sourceEventKey: `event-${key}`,
      receivedAt: now,
      matchedTriggerId: "trigger-inbound",
      actor: { platformUserId: "B1", isBot: true },
      conversation: { channel: "slack", conversationId: "C1" },
      message: { text: "ERROR" },
    }) as unknown as AutomationRunSourceMetadata;

    const { writes } = await measureSqliteWrites(async () => {
      // 100 dropped messages inside one minute: the first creates the hour's
      // marker, the rest only grow its count in memory.
      for (let index = 0; index < 100; index += 1) {
        now += 100;
        await scheduler.runFromInboundEvent({ automation, source: source(index), now });
      }
      // The window's timer writes the count once.
      for (const fire of timers.splice(0)) fire();
      // A drop a minute later is written at once.
      now += 60_000;
      await scheduler.runFromInboundEvent({ automation, source: source(100), now });
    });
    expect(automationStore.getRun("automation-throttle:automation-throttle:0")?.coalescedCount).toBe(101);
    expectSqliteWriteBudget({
      scenario: "automation-throttle-marker-burst",
      note: "100 inbound messages dropped by the hourly run cap within one minute, then one more a minute later: the marker's creation, one count write for the minute and one for the later drop. A channel flooding past the cap costs at most one commit a minute per automation (~1,440 commits, ~57 MB/day at the ~40 KB a commit measured here) instead of one per message (~86,400 commits, ~3.4 GB/day at one message a second).",
      writes,
    });
  });

  it("bounds automation lifecycle writes and ignores duplicate terminal outcomes", async () => {
    const automationStore = new AutomationStore(stateDb);
    automationStore.createAutomation({
      id: "automation-lifecycle",
      backend: "codex",
      threadId: "thread-1",
      name: "Check email",
      taskPrompt: "Check mail",
      schedule: { kind: "interval", every: 5, unit: "minutes" },
      now: 0,
    });
    automationStore.createRun({
      id: "run-1",
      automationId: "automation-lifecycle",
      trigger: "manual",
      now: 0,
    });

    const lifecycle = await measureSqliteWrites(() => {
      automationStore.markRunStarted({ runId: "run-1", backendTurnId: "turn-1", now: 100 });
      automationStore.markRunTerminal({ runId: "run-1", status: "completed", now: 1_000 });
      automationStore.markRunStarted({
        runId: "run-1",
        backendThreadId: "headless-1",
        backendTurnId: "turn-1",
        queueEntryId: "queue-1",
        now: 0,
      });
    });
    expectSqliteWriteBudget({
      scenario: "automation-run-lifecycle",
      note: "One start, one terminal outcome and one late identity acknowledgement: 4 boundary commits, ~86.5 KB/run or ~8.7 MB/day at 100 runs/day; 0 MB/day idle.",
      writes: lifecycle.writes,
    });

    const duplicates = await measureSqliteWrites(() => {
      for (let index = 0; index < 100; index += 1) {
        automationStore.markRunStarted({
          runId: "run-1",
          backendThreadId: "headless-1",
          backendTurnId: "turn-1",
          queueEntryId: "queue-1",
          now: 2_000 + index,
        });
        automationStore.markRunQueued({ runId: "run-1", queueEntryId: "queue-1", now: 2_000 + index });
        for (const status of ["completed", "failed", "cancelled", "skipped"] as const) {
          automationStore.markRunTerminal({ runId: "run-1", status, errorMessage: "Late", now: 2_000 + index });
        }
      }
    });
    expectSqliteWriteBudget({
      scenario: "automation-run-duplicate-lifecycle",
      note: "100 repeated started/queued acknowledgements and conflicting terminal outcomes: zero commits, 0 MB/day.",
      writes: duplicates.writes,
    });
    expect(automationStore.getRun("run-1")).toMatchObject({
      status: "completed",
      completedAt: 1_000,
      startedAt: 100,
      backendThreadId: "headless-1",
      backendTurnId: "turn-1",
      queueEntryId: "queue-1",
    });
  });

  it("reconciles a launch in one commit and writes nothing when no run was lost", async () => {
    const deadOwner = { instanceId: "runtime-v2-previous", processId: 4_242, startedAt: 1 };
    const liveOwner = { instanceId: "runtime-v2-live", processId: 4_243, startedAt: 2 };
    const previous = new AutomationStore(stateDb, { runOwner: deadOwner });
    const live = new AutomationStore(stateDb, { runOwner: liveOwner });
    const launching = new AutomationStore(stateDb);
    for (let index = 0; index < 5; index += 1) {
      previous.createAutomation({
        id: `automation-reconcile-${index}`,
        backend: "codex",
        threadId: `thread-${index}`,
        name: "Check email",
        taskPrompt: "Check mail",
        schedule: { kind: "interval", every: 5, unit: "minutes" },
        // Automations 0 to 2 missed a window while the app was closed.
        nextRunAt: index < 3 ? 500 : 50_000,
        now: 0,
      });
      const owner = index < 3 ? previous : live;
      owner.createRun({ id: `run-reconcile-${index}`, automationId: `automation-reconcile-${index}`, trigger: "manual", now: 0 });
      owner.markRunStarted({ runId: `run-reconcile-${index}`, backendTurnId: `turn-${index}`, now: 100 });
    }
    const input = {
      now: 1_000,
      isOwnerAlive: (owner: { instanceId: string }) => owner.instanceId === liveOwner.instanceId,
      nextRunAtByAutomationId: Object.fromEntries(
        Array.from({ length: 5 }, (_, index) => [`automation-reconcile-${index}`, 301_000]),
      ),
    };

    const recovery = await measureSqliteWrites(() => {
      expect(launching.reconcileStartup(input)).toMatchObject({
        liveOwnerRunCount: 2,
        rescheduledAutomationCount: 3,
      });
    });
    expectSqliteWriteBudget({
      scenario: "automation-startup-reconcile",
      note: "One launch after a crash that interrupted three running runs and missed three schedule windows, with two runs owned by a live instance: one commit however many runs were lost. One per launch, not per run or timer; 0 MB/day while running.",
      writes: recovery.writes,
    });

    // The next launch, or a second instance beside a live one.
    const idle = await measureSqliteWrites(() => {
      expect(launching.reconcileStartup({ ...input, now: 2_000 })).toEqual({
        interruptedRuns: [],
        resumedRuns: [],
        liveOwnerRunCount: 2,
        rescheduledAutomationCount: 0,
      });
    });
    expectSqliteWriteBudget({
      scenario: "automation-startup-reconcile-nothing-lost",
      note: "A launch with no dead owner's run and no missed schedule window, including a second instance beside a live one: zero commits, 0 MB/day.",
      writes: idle.writes,
    });
  });

  it("reports each interrupted run with the artifact writes a failed run makes", async () => {
    const previous = new AutomationStore(stateDb, {
      runOwner: { instanceId: "runtime-v2-previous", processId: 4_242, startedAt: 1 },
    });
    for (let index = 0; index < 2; index += 1) {
      previous.createAutomation({
        id: `automation-report-${index}`,
        backend: "codex",
        threadId: `thread-${index}`,
        name: "Check email",
        taskPrompt: "Check mail",
        schedule: { kind: "interval", every: 5, unit: "minutes" },
        nextRunAt: Date.now() + 60_000,
        now: 0,
      });
      previous.createRun({ id: `run-report-${index}`, automationId: `automation-report-${index}`, trigger: "manual", now: 0 });
      previous.markRunStarted({ runId: `run-report-${index}`, backendTurnId: `turn-${index}`, now: 100 });
    }
    const reported: string[] = [];
    const registry = {
      onEvent: () => () => undefined,
      publishLocalEvent: async (event: { notification: { method: string; params: { runId?: string } } }) => {
        if (event.notification.method === "automation/run/updated") {
          reported.push(event.notification.params.runId ?? "");
        }
      },
      setAutomationInspectionHandler: () => undefined,
    } as unknown as ConstructorParameters<
      typeof DesktopAutomationService
    >[0]["registry"];
    const service = new DesktopAutomationService({
      registry,
      store: new AutomationStore(stateDb),
      runOwnerLiveness: () => "dead",
    });
    try {
      const { writes } = await measureSqliteWrites(async () => {
        service.start();
        await vi.waitFor(() => expect(reported).toEqual(["run-report-0", "run-report-1"]));
      });
      expectSqliteWriteBudget({
        scenario: "automation-startup-interrupted-run-reports",
        note: "A whole launch that finds two interrupted runs: the one reconcile commit, then per run the artifact and action-result commits a failed run already makes. Per lost run, once; a launch that lost nothing stays at zero.",
        writes,
      });
    } finally {
      service.dispose();
    }
  });

  it("adopts multiple unstarted runs in a single startup commit", async () => {
    const previous = new AutomationStore(stateDb, {
      runOwner: { instanceId: "runtime-v2-previous", processId: 4_242, startedAt: 1 },
    });
    const owner = { instanceId: "runtime-v2-current", processId: 4_243, startedAt: 2 };
    const launching = new AutomationStore(stateDb, { runOwner: owner });
    previous.createAutomation({
      id: "automation-resume",
      backend: "codex",
      threadId: "thread-1",
      name: "Check email",
      taskPrompt: "Check mail",
      schedule: { kind: "interval", every: 5, unit: "minutes" },
      nextRunAt: 60_000,
      now: 0,
    });
    for (let index = 0; index < 3; index += 1) {
      previous.createRun({
        id: `resume-${index}`,
        automationId: "automation-resume",
        trigger: "manual",
        recoverOnRestart: true,
        now: index,
      });
    }
    const input = {
      now: 1_000,
      isOwnerAlive: (candidate: { instanceId: string }) => candidate.instanceId === owner.instanceId,
      resumeUnstartedRuns: true,
      nextRunAtByAutomationId: { "automation-resume": 301_000 },
    };
    const { writes } = await measureSqliteWrites(() => {
      const { resumedRuns, interruptedRuns } = launching.reconcileStartup(input);
      expect(resumedRuns).toHaveLength(3);
      expect(interruptedRuns).toEqual([]);
    });
    expectSqliteWriteBudget({
      scenario: "automation-startup-resume-unstarted-runs",
      note: "Three unstarted runs adopted and queued in one startup transaction.",
      writes,
    });
    const idle = await measureSqliteWrites(() => {
      expect(launching.reconcileStartup(input)).toMatchObject({ resumedRuns: [], liveOwnerRunCount: 3 });
    });
    expectSqliteWriteBudget({
      scenario: "automation-startup-resume-nothing-lost",
      note: "No unstarted run eligible for startup recovery and no schedule to adjust. Zero recurring writes.",
      writes: idle.writes,
    });

    const scheduler = new AutomationScheduler({
      store: launching,
      now: () => input.now,
      runner: {
        submitRun: async () => ({ status: "started", turnId: "turn-resumed", queueEntryId: "queue-resumed" }),
      },
    });
    const dispatch = await measureSqliteWrites(() => scheduler.startNextQueuedRun("automation-resume"));
    expect(launching.getRun("resume-0")).toMatchObject({ resumedAt: input.now, backendTurnId: "turn-resumed" });
    expectSqliteWriteBudget({
      scenario: "automation-startup-resume-dispatch",
      note: "One adopted run claims its lane and stores the provider acknowledgement.",
      writes: dispatch.writes,
    });
  });

  it.each([false, true])("budgets dispatch of a scheduled run (gate enabled: %s)", async (gated) => {
    let now = 0;
    const automationStore = new AutomationStore(stateDb);
    automationStore.createAutomation({
      id: "automation-dispatch",
      backend: "codex",
      threadId: "thread-1",
      name: "Check email",
      taskPrompt: "Check mail",
      gate: gated ? { command: "echo ready" } : undefined,
      schedule: { kind: "interval", every: 5, unit: "minutes" },
      nextRunAt: 300_000,
      now,
    });
    const scheduler = new AutomationScheduler({
      store: automationStore,
      now: () => now,
      runner: {
        submitRun: async () => ({ status: "started", turnId: "turn-1", queueEntryId: "queue-1" }),
      },
      gateRunner: {
        runGate: async ({ command }) => ({ status: "proceed", command, durationMs: 0, output: "ready" }),
      },
    });
    now = 300_000;
    const { writes } = await measureSqliteWrites(() => scheduler.evaluateDueAutomations());
    expect(automationStore.listRunsForAutomation("automation-dispatch")).toMatchObject([
      { status: "running", backendTurnId: "turn-1" },
    ]);
    expectSqliteWriteBudget({
      scenario: gated ? "automation-scheduled-gated-dispatch" : "automation-scheduled-dispatch",
      note: gated
        ? "Schedule advance and run creation, one dispatch claim before the shell gate, and provider acknowledgement."
        : "Schedule advance and run creation in one commit, followed by dispatch claim and provider acknowledgement.",
      writes,
    });
  });

  it("holds a burst of automation pricing snapshots to one run-usage write", async () => {
    vi.useFakeTimers();
    const automationStore = new AutomationStore(stateDb, { runHistoryLimit: 1 });
    const registryListeners: Array<(event: AgentEvent) => void | Promise<void>> = [];
    const registry = {
      canStartThreadTurnImmediately: () => true,
      getThreadAgentMetadata: async () => ({
        name: "Agent",
        instructionLineCount: 0,
        instructionsTooLong: false,
        updatedAt: 1,
      }),
      onEvent: (listener: (event: AgentEvent) => void | Promise<void>) => {
        registryListeners.push(listener);
        return () => {};
      },
      publishLocalEvent: async () => {},
      setAutomationInspectionHandler: () => {},
      startAutomationHeadlessTurn: async (params: {
        agentThreadId: string;
        automationRunId: string;
        backend: string;
      }) => ({
        backend: params.backend,
        headlessThreadId: "headless-1",
        queueEntryId: `headless:${params.automationRunId}`,
        threadId: params.agentThreadId,
        turnId: "turn-1",
      }),
    } as unknown as ConstructorParameters<
      typeof DesktopAutomationService
    >[0]["registry"];
    const service = new DesktopAutomationService({
      registry,
      store: automationStore,
    });
    try {
      service.start();
      const created = await service.create({
        backend: "codex",
        threadId: "thread-1",
        name: "Usage burst",
        taskPrompt: "Check.",
        schedule: { kind: "interval", every: 5, unit: "minutes" },
      });
      const { run } = await service.runNow({ automationId: created.automation.id });
      const emitPricing = async (observation: number, cumulativeOnly = false) => {
        await Promise.all(registryListeners.map((listener) => listener({
          backend: "codex",
          notification: {
            method: "thread/pricing/updated",
            params: {
              threadId: "headless-1",
              pricing: {
                summaries: [],
                lines: [{
                  backend: "codex",
                  threadId: "headless-1",
                  scope: "turn",
                  turnId: "turn-1",
                  turnUsageAttributed: !cumulativeOnly,
                  model: "gpt-5",
                  uncachedInputTokens: observation * 100,
                  outputTokens: observation * 10,
                  totalCostMicros: observation * 1_000,
                  currency: "USD",
                }],
              },
            },
          },
          // Partial ThreadUsageLineRecord: only what the capture reads.
        } as unknown as AgentEvent)));
      };

      const { writes } = await measureSqliteWrites(async () => {
        // Fifty cumulative pricing snapshots for one streaming turn. Each
        // setRunUsage rewrites the whole run payload row, so the debounce is
        // what keeps this at one commit instead of fifty.
        for (let observation = 1; observation <= 50; observation += 1) {
          await emitPricing(observation);
        }
        await vi.advanceTimersByTimeAsync(1_000);
        await emitPricing(50);
        await vi.advanceTimersByTimeAsync(1_000);
      });

      expect(automationStore.getAutomation(created.automation.id)?.lifetimeCost?.totalMicros)
        .toBe(50_000);
      expectSqliteWriteBudget({
        note: "50 cumulative pricing snapshots and one replay: one debounced commit for usage and lifetime cost",
        scenario: "automation-run-usage",
        writes,
      });

      automationStore.markRunTerminal({ runId: run.id, status: "completed" });
      await vi.advanceTimersByTimeAsync(1);
      automationStore.createRun({ automationId: created.automation.id, trigger: "manual" });
      expect(automationStore.getRun(run.id)).toBeUndefined();
      const late = await measureSqliteWrites(async () => {
        await emitPricing(40, true);
        await vi.advanceTimersByTimeAsync(1_000);
        await emitPricing(40, true);
        await vi.advanceTimersByTimeAsync(1_000);
      });
      expect(automationStore.getAutomation(created.automation.id)?.lifetimeCost?.totalMicros)
        .toBe(40_000);
      expectSqliteWriteBudget({
        note: "One downward pricing correction after pruning and one replay: one debounced commit",
        scenario: "automation-pruned-run-cost-correction",
        writes: late.writes,
      });
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });

  it("holds a long automation transcript to one boundary artifact write", async () => {
    vi.useFakeTimers();
    const automationStore = new AutomationStore(stateDb);
    const registryListeners: Array<(event: AgentEvent) => void | Promise<void>> = [];
    const registry = {
      canStartThreadTurnImmediately: () => true,
      getThreadAgentMetadata: async () => ({
        name: "Agent",
        instructionLineCount: 0,
        instructionsTooLong: false,
        updatedAt: 1,
      }),
      onEvent: (listener: (event: AgentEvent) => void | Promise<void>) => {
        registryListeners.push(listener);
        return () => {};
      },
      publishLocalEvent: async () => {},
      setAutomationInspectionHandler: () => {},
      startAutomationHeadlessTurn: async (params: {
        agentThreadId: string;
        automationRunId: string;
        backend: string;
      }) => ({
        backend: params.backend,
        headlessThreadId: "headless-1",
        queueEntryId: `headless:${params.automationRunId}`,
        threadId: params.agentThreadId,
        turnId: "turn-1",
      }),
    } as unknown as ConstructorParameters<
      typeof DesktopAutomationService
    >[0]["registry"];
    const service = new DesktopAutomationService({
      registry,
      store: automationStore,
    });
    try {
      service.start();
      const created = await service.create({
        backend: "codex",
        threadId: "thread-1",
        name: "Transcript burst",
        taskPrompt: "Check.",
        schedule: { kind: "interval", every: 24, unit: "hours" },
      });
      const runNow = await service.runNow({ automationId: created.automation.id });

      const { writes } = await measureSqliteWrites(async () => {
        // Fifty five-minute windows exercise a long-running automation. Five
        // items per window retain the growing transcript without paying for
        // thousands of per-event lookups. A periodic whole-artifact rewrite
        // would still write during a window and fail the one-commit budget.
        for (let windowIndex = 0; windowIndex < 50; windowIndex += 1) {
          for (let itemIndex = 0; itemIndex < 5; itemIndex += 1) {
            await Promise.all(
              registryListeners.map((listener) =>
                listener({
                  backend: "codex",
                  notification: {
                    method: "item/completed",
                    params: {
                      threadId: "headless-1",
                      turnId: "turn-1",
                      item: {
                        id: `tool-${windowIndex}-${itemIndex}`,
                        type: "mcpToolCall",
                        toolName: `tool-${windowIndex}-${itemIndex}`,
                      },
                    },
                  },
                } as unknown as AgentEvent),
              ),
            );
          }
          await vi.advanceTimersByTimeAsync(5 * 60_000);
          expect(automationStore.getRunArtifact(runNow.run.id)).toBeUndefined();
        }
        service.dispose();
      });

      expectSqliteWriteBudget({
        note: "250 completed tool items across 50 windows, one shutdown-boundary artifact write",
        scenario: "automation-run-transcript-burst",
        writes,
      });
      expect(
        automationStore.getRunArtifact(runNow.run.id)?.transcriptEvents,
      ).toHaveLength(250);
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });

  it("budgets recurring live usage timer windows", async () => {
    vi.useFakeTimers({
      toFake: ["Date", "clearTimeout", "setTimeout"],
    });
    // Ten windows that cross into a new hour also write that hour's usage row.
    vi.setSystemTime(new Date().setUTCMinutes(30, 0, 0));
    const batchWrite = vi.spyOn(store, "upsertThreadUsageLines");
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
    });
    const emit = (registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    }).emit.bind(registry);

    try {
      const { writes } = await measureSqliteWrites(async () => {
        // Ten consecutive one-second windows, each with a fresh cumulative
        // observation. Unlike the burst budget, this pins the recurring
        // commit cadence paid when observations do not share a window.
        for (let window = 1; window <= 10; window += 1) {
          await emit(buildLiveUsageEvent({
            inputTokens: window * 1_000,
            threadId: "timer-thread",
            turnId: "timer-turn",
          }));
          await vi.advanceTimersByTimeAsync(1_000);
        }
      });

      expect(batchWrite).toHaveBeenCalledTimes(10);
      expectSqliteWriteBudget({
        note:
          "10 cumulative live-usage observations separated by full one-second timer windows",
        scenario: "live-thread-token-usage-timer-windows",
        writes,
      });
    } finally {
      await registry.close();
      vi.useRealTimers();
    }
  });

  it("flushes pending live usage before replay hydration supersedes it", async () => {
    vi.useFakeTimers();
    const threadId = "thread-hydration-race";
    const turnId = "turn-hydration-race";
    const batchWrite = vi.spyOn(store, "upsertThreadUsageLines");
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient({
        replay: buildHydratedUsageReplay({ threadId, turnId }),
      }),
      overlayStore: store as never,
    });
    const emit = (registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    }).emit.bind(registry);

    try {
      await emit(buildLiveUsageEvent({
        inputTokens: 1_000,
        threadId,
        turnId,
      }));
      expect(batchWrite).not.toHaveBeenCalled();

      await registry.readThread({ backend: "codex", threadId });
      await vi.advanceTimersByTimeAsync(1_000);

      const pricing = await store.readThreadPricing({
        backend: "codex",
        threadId,
      });
      expect(pricing.lines).toHaveLength(1);
      expect(pricing.lines[0]).toMatchObject({
        source: "hydration",
        status: "finalized",
        turnId,
        usageLineId: `codex:${threadId}:${turnId}:hydration`,
      });
      expect(pricing.summaries[0]?.usageLineCount).toBe(1);
    } finally {
      await registry.close();
      vi.useRealTimers();
    }
  });

  it("waits for earlier live usage before crossing a terminal durability boundary", async () => {
    const overlayLookupStarted = createDeferred();
    const releaseOverlayLookup = createDeferred();
    const readOverlay = store.readThreadUsageSettings.bind(store);
    vi.spyOn(store, "readThreadUsageSettings").mockImplementationOnce(
      async (params) => {
        overlayLookupStarted.resolve();
        await releaseOverlayLookup.promise;
        return await readOverlay(params);
      },
    );
    const batchWrite = vi.spyOn(store, "upsertThreadUsageLines");
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
    });
    const emit = (registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    }).emit.bind(registry);
    let usageEmit = Promise.resolve();
    let terminalEmit = Promise.resolve();
    let terminalDelivered = false;
    registry.onEvent((event) => {
      if (event.notification.method === "turn/completed") {
        terminalDelivered = true;
      }
    });

    try {
      usageEmit = emit(buildLiveUsageEvent({
        inputTokens: 1_000,
        threadId: "thread-terminal-race",
        turnId: "turn-terminal-race",
      }));
      await overlayLookupStarted.promise;

      terminalEmit = emit(
        buildTurnCompletedEvent("thread-terminal-race", "turn-terminal-race"),
      );
      await waitForAsyncWork();

      expect(terminalDelivered).toBe(false);
      expect(batchWrite).not.toHaveBeenCalled();

      releaseOverlayLookup.resolve();
      await Promise.all([usageEmit, terminalEmit]);

      expect(batchWrite).toHaveBeenCalledTimes(1);
      expect(
        (await store.readThreadPricing({
          backend: "codex",
          threadId: "thread-terminal-race",
        })).lines[0],
      ).toMatchObject({ inputTokens: 1_000 });
    } finally {
      releaseOverlayLookup.resolve();
      await Promise.allSettled([usageEmit, terminalEmit]);
      await registry.close();
    }
  });

  it("persists pre-close live usage after a delayed lookup and ignores new usage", async () => {
    const overlayLookupStarted = createDeferred();
    const releaseOverlayLookup = createDeferred();
    const readOverlay = store.readThreadUsageSettings.bind(store);
    const overlayLookup = vi
      .spyOn(store, "readThreadUsageSettings")
      .mockImplementationOnce(async (params) => {
        overlayLookupStarted.resolve();
        await releaseOverlayLookup.promise;
        return await readOverlay(params);
      });
    const batchWrite = vi.spyOn(store, "upsertThreadUsageLines");
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
    });
    const emit = (registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    }).emit.bind(registry);
    let usageEmit = Promise.resolve();
    let postCloseEmit = Promise.resolve();
    let closePromise: Promise<void> | undefined;
    let closeSettled = false;

    try {
      usageEmit = emit(buildLiveUsageEvent({
        inputTokens: 1_000,
        threadId: "thread-close-race",
        turnId: "turn-close-race",
      }));
      await overlayLookupStarted.promise;

      closePromise = registry.close().finally(() => {
        closeSettled = true;
      });
      postCloseEmit = emit(buildLiveUsageEvent({
        inputTokens: 2_000,
        threadId: "thread-close-race",
        turnId: "turn-close-race",
      }));
      await postCloseEmit;
      await waitForAsyncWork();

      expect(closeSettled).toBe(false);
      expect(overlayLookup).toHaveBeenCalledTimes(1);
      expect(batchWrite).not.toHaveBeenCalled();

      releaseOverlayLookup.resolve();
      await Promise.all([usageEmit, closePromise]);

      expect(batchWrite).toHaveBeenCalledTimes(1);
      expect(
        (await store.readThreadPricing({
          backend: "codex",
          threadId: "thread-close-race",
        })).lines[0],
      ).toMatchObject({ inputTokens: 1_000 });
    } finally {
      releaseOverlayLookup.resolve();
      closePromise ??= registry.close();
      await Promise.allSettled([usageEmit, postCloseEmit, closePromise]);
    }
  });

  it("releases the terminal barrier when earlier live usage derivation fails", async () => {
    vi.spyOn(store, "readThreadUsageSettings").mockRejectedValueOnce(
      new Error("overlay unavailable"),
    );
    const batchWrite = vi.spyOn(store, "upsertThreadUsageLines");
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
    });
    const emit = (registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    }).emit.bind(registry);

    try {
      const usageEmit = emit(buildLiveUsageEvent({
        inputTokens: 1_000,
        threadId: "thread-usage-error",
        turnId: "turn-usage-error",
      }));
      const usageRejected = expect(usageEmit).rejects.toThrow(
        "overlay unavailable",
      );
      const terminalEmit = emit(
        buildTurnCompletedEvent("thread-usage-error", "turn-usage-error"),
      );

      await Promise.all([
        usageRejected,
        expect(terminalEmit).resolves.toBeUndefined(),
      ]);
      expect(batchWrite).not.toHaveBeenCalled();
    } finally {
      await registry.close();
    }
  });

  it("flushes coalesced live usage on the bounded timer", async () => {
    vi.useFakeTimers();
    const batchWrite = vi.spyOn(store, "upsertThreadUsageLines");
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
    });
    const emit = (registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    }).emit.bind(registry);
    const pricingEvents: AgentEvent[] = [];
    registry.onEvent((event) => {
      if (event.notification.method === "thread/pricing/updated") {
        pricingEvents.push(event);
      }
    });

    try {
      await emit(buildLiveUsageEvent({
        inputTokens: 1_000,
        threadId: "thread-timer",
        turnId: "turn-timer",
      }));
      await emit(buildLiveUsageEvent({
        inputTokens: 2_000,
        threadId: "thread-timer",
        turnId: "turn-timer",
      }));

      expect(batchWrite).not.toHaveBeenCalled();
      expect(
        (await store.readThreadPricing({
          backend: "codex",
          threadId: "thread-timer",
        })).lines,
      ).toEqual([]);

      await vi.advanceTimersByTimeAsync(999);
      expect(batchWrite).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);

      expect(batchWrite).toHaveBeenCalledTimes(1);
      expect(batchWrite.mock.calls[0]?.[0].lines).toHaveLength(1);
      expect(batchWrite.mock.calls[0]?.[0].lines[0]).toMatchObject({
        inputTokens: 2_000,
        usageLineId: "codex:thread-timer:turn-timer:live-token-usage",
      });
      expect(pricingEvents).toHaveLength(1);
      expect(pricingEvents[0]?.notification).toMatchObject({
        method: "thread/pricing/updated",
        params: {
          pricing: {
            lines: [expect.objectContaining({ inputTokens: 2_000 })],
          },
          threadId: "thread-timer",
        },
      });
    } finally {
      await registry.close();
      vi.useRealTimers();
    }
  });

  it("retries a failed batch without overwriting a newer observation", async () => {
    vi.useFakeTimers();
    const firstWriteStarted = createDeferred();
    const releaseFirstWrite = createDeferred();
    const originalBatchWrite = store.upsertThreadUsageLines.bind(store);
    const batchWrite = vi
      .spyOn(store, "upsertThreadUsageLines")
      .mockImplementationOnce(async () => {
        firstWriteStarted.resolve();
        await releaseFirstWrite.promise;
        throw new Error("disk busy");
      })
      .mockImplementation(async (params) => await originalBatchWrite(params));
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
    });
    const emit = (registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    }).emit.bind(registry);
    const ledger = registryModules(registry).threadUsageLedger;
    const flush = ledger.flushLiveThreadUsageLines.bind(ledger);

    try {
      await emit(buildLiveUsageEvent({
        inputTokens: 1_000,
        threadId: "thread-retry",
        turnId: "turn-retry",
      }));
      const firstFlush = flush();
      await firstWriteStarted.promise;

      // This newer cumulative snapshot arrives while the older batch is in
      // flight. Requeueing the failed batch must not put 1,000 back on top.
      await emit(buildLiveUsageEvent({
        inputTokens: 2_000,
        threadId: "thread-retry",
        turnId: "turn-retry",
      }));
      releaseFirstWrite.resolve();
      await firstFlush;
      await flush();

      expect(batchWrite).toHaveBeenCalledTimes(2);
      expect(batchWrite.mock.calls[1]?.[0].lines).toHaveLength(1);
      expect(batchWrite.mock.calls[1]?.[0].lines[0]).toMatchObject({
        inputTokens: 2_000,
      });
      expect(
        (await store.readThreadPricing({
          backend: "codex",
          threadId: "thread-retry",
        })).lines[0],
      ).toMatchObject({ inputTokens: 2_000 });
    } finally {
      releaseFirstWrite.resolve();
      await registry.close();
      vi.useRealTimers();
    }
  });

  it("flushes live usage on close and ignores post-close writes", async () => {
    vi.useFakeTimers();
    const batchWrite = vi.spyOn(store, "upsertThreadUsageLines");
    const registry = createDesktopBackendRegistry({
      codexClient: createStubBackendClient(),
      overlayStore: store as never,
    });
    const emit = (registry as unknown as {
      emit(event: AgentEvent): Promise<void>;
    }).emit.bind(registry);
    let closed = false;

    try {
      await emit(buildLiveUsageEvent({
        inputTokens: 1_000,
        threadId: "thread-close",
        turnId: "turn-close",
      }));
      expect(batchWrite).not.toHaveBeenCalled();

      await registry.close();
      closed = true;
      expect(batchWrite).toHaveBeenCalledTimes(1);
      expect(
        (await store.readThreadPricing({
          backend: "codex",
          threadId: "thread-close",
        })).lines[0],
      ).toMatchObject({ inputTokens: 1_000 });

      await emit(buildLiveUsageEvent({
        inputTokens: 2_000,
        threadId: "thread-close",
        turnId: "turn-close",
      }));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(batchWrite).toHaveBeenCalledTimes(1);
      expect(
        (await store.readThreadPricing({
          backend: "codex",
          threadId: "thread-close",
        })).lines[0],
      ).toMatchObject({ inputTokens: 1_000 });
    } finally {
      if (!closed) {
        await registry.close();
      }
      vi.useRealTimers();
    }
  });

  it("holds profile runtimes for an idle hour without sqlite writes", async () => {
    const instances = new AppRuntimeInstanceStore(stateDb);
    const leases = new RuntimeLeaseManager({
      cwd: "/tmp/PwrAgnt",
      instanceId: "instance-1",
      now: () => 1_800_000_000_000,
      profileName: "default",
      processId: 1234,
      processIsAlive: () => true,
      store: instances,
    });
    leases.acquire("messaging");
    leases.acquire("federation");
    leases.acquire("mcp_connections");
    leases.acquire("background");
    leases.acquire("factory");

    const { writes } = await measureSqliteWrites(() => {
      for (let tick = 0; tick < 360; tick += 1) {
        leases.snapshot("messaging");
        leases.snapshot("federation");
        leases.snapshot("mcp_connections");
        leases.snapshot("background");
        leases.snapshot("factory");
      }
    });

    expectSqliteWriteBudget({
      note: "one idle hour: PID-owned messaging, federation, MCP connection, background, and Factory leases",
      scenario: "idle-hour-runtime-leases",
      writes,
    });
  });

  it("persists each change of Factory owner in one commit", async () => {
    const store = new AppRuntimeInstanceStore(stateDb);
    const manager = (instanceId: string, processId: number) => new RuntimeLeaseManager({
      store, instanceId, processId, profileName: "default", cwd: "/tmp/PwrAgnt",
      now: () => 1_800_000_000_000, processIsAlive: () => true,
    });
    const original = manager("factory-original", 1234);
    const replacement = manager("factory-replacement", 1235);
    original.ensureInstanceRecorded();
    replacement.ensureInstanceRecorded();
    const { writes } = await measureSqliteWrites(() => {
      expect(original.acquire("factory").acquired).toBe(true);
      expect(replacement.acquire("factory").acquired).toBe(false);
      expect(replacement.takeOverFactoryLease("factory-original").acquired).toBe(true);
      expect(original.release("factory")).toBe(false);
      expect(replacement.release("factory")).toBe(true);
    });
    expectSqliteWriteBudget({
      note: "Factory acquisition, explicit takeover, and release each commit once",
      scenario: "factory-profile-owner-lifecycle",
      writes,
    });
  });

  it("persists one rotated MCP credential in one sqlite commit", async () => {
    const secretStore = new DbBackedSafeStorageSecretStore({
      decryptString: (value) => value.toString("utf8"),
      encryptString: (value) => Buffer.from(value, "utf8"),
      getSelectedStorageBackend: () => "keychain",
      isEncryptionAvailable: () => true,
    }, stateDb);
    const vault = new McpCredentialVault({
      settings: {
        clearMcpConnectionCredentials: async () =>
          await secretStore.deleteSecret("mcpConnectionCredentials"),
        resolveMcpConnectionCredentials: async () =>
          await secretStore.getSecret("mcpConnectionCredentials"),
        resolvePwrSnapMcpCredential: async () => undefined,
        resolvePwrGitMcpCredential: async () => undefined,
        clearPwrGitMcpCredential: async () => undefined,
        saveMcpConnectionCredentials: async (value) =>
          await secretStore.setSecret("mcpConnectionCredentials", value),
      },
    });

    const { writes } = await measureSqliteWrites(async () => {
      await vault.write("datadog", {
        resourceUrl: "https://mcp.example.com/mcp",
        tokens: {
          access_token: "rotated-access",
          refresh_token: "rotated-refresh",
          token_type: "bearer",
        },
      });
    });

    expectSqliteWriteBudget({
      note: "persist one encrypted rotated MCP credential generation",
      scenario: "mcp-token-rotation",
      writes,
    });
  });

  it("serves 100 non-owner MCP broker requests without sqlite writes", async () => {
    const instances = new AppRuntimeInstanceStore(stateDb);
    const discovery = new McpConnectionBrokerDiscovery({
      filePath: path.join(tempDir, "mcp-broker.json"),
    });
    const registry = new McpConnectionRegistry({
      configPath: path.join(tempDir, "config.toml"),
    });
    const settings = {
      clearMcpConnectionCredentials: vi.fn(async () => undefined),
      clearPwrSnapMcpCredential: vi.fn(async () => undefined),
      resolveMcpConnectionCredentials: vi.fn(async () => undefined),
      resolvePwrSnapMcpCredential: vi.fn(async () => undefined),
      resolvePwrGitMcpCredential: vi.fn(async () => undefined),
      clearPwrGitMcpCredential: vi.fn(async () => undefined),
      saveMcpConnectionCredentials: vi.fn(async () => undefined),
      savePwrSnapMcpCredential: vi.fn(async () => undefined),
    };
    const ownerLeases = new RuntimeLeaseManager({
      instanceId: "mcp-owner",
      processId: 1001,
      processIsAlive: () => true,
      profileName: "default",
      store: instances,
    });
    const viewerLeases = new RuntimeLeaseManager({
      instanceId: "mcp-viewer",
      processId: 1002,
      processIsAlive: () => true,
      profileName: "default",
      store: instances,
    });
    const owner = new McpConnectionGatewayService({
      brokerDiscovery: discovery,
      leaseManager: ownerLeases,
      registry,
      settings,
    });
    const viewer = new McpConnectionGatewayService({
      brokerDiscovery: discovery,
      leaseManager: viewerLeases,
      registry,
      settings,
    });
    try {
      await owner.start();
      viewerLeases.recordMessagingState({
        desiredMessagingEnabled: false,
        effectiveMessagingEnabled: false,
      });
      await viewer.start();
      const { writes } = await measureSqliteWrites(async () => {
        for (let request = 0; request < 100; request++) {
          expect((await viewer.listConnections()).map((connection) => connection.id)).toContain("pwrsnap");
        }
      });
      expectSqliteWriteBudget({
        note: "serve 100 non-owner MCP broker list requests: read-only, 0 MB/day of SQLite writes",
        scenario: "mcp-broker-request",
        writes,
      });
    } finally {
      await viewer.close();
      await owner.close();
    }
  });

  it("holds a federated child mount to its write budget", async () => {
    const { writes } = await measureSqliteWrites(async () => {
      await store.addRemoteThreadPin({
        ref: buildFederatedThreadRef({
          backend: "codex",
          instanceId: "pwr_child",
          threadId: "thread-child",
        }),
        instanceLabel: "Child Mac",
        pinnedVia: "child",
        summary: {
          source: "codex",
          id: "thread-child",
          title: "Remote child",
          titleSource: "fallback",
          linkedDirectories: [],
          inbox: { inInbox: false },
          parentThreadId: "thread-parent",
          parentThreadBackend: "codex",
          parentThreadInstanceId: "pwr_parent",
        },
      });
    });

    expectSqliteWriteBudget({
      note: "persist one cross-instance child mount and its routing target",
      scenario: "federated-child-mount",
      writes,
    });
  });

  it("holds a federated child mount with local parent subthreadOrder prepend to one commit", async () => {
    await store.setThreadParent({
      backend: "codex",
      threadId: "local-sibling",
      parentThreadId: "thread-parent",
      parentThreadBackend: "codex",
    });
    const pinArgs = {
      ref: buildFederatedThreadRef({
        backend: "claude",
        instanceId: "pwr_child",
        threadId: "thread-remote-child",
      }),
      instanceLabel: "Child Mac",
      pinnedVia: "child" as const,
      localInstanceId: "pwr_parent",
      summary: {
        source: "claude" as const,
        id: "thread-remote-child",
        title: "Remote child",
        titleSource: "fallback" as const,
        linkedDirectories: [],
        inbox: { inInbox: false },
        parentThreadId: "thread-parent",
        parentThreadBackend: "codex" as const,
        parentThreadInstanceId: "pwr_parent",
      },
    };
    const { writes } = await measureSqliteWrites(async () => {
      await store.addRemoteThreadPin(pinArgs);
    });
    expect((await store.getThreadOverlayState({ backend: "codex", threadId: "thread-parent" }))?.subthreadOrder)
      .toEqual(["thread-remote-child", "local-sibling"]);
    expectSqliteWriteBudget({
      note: "one atomic commit for remote pin, routing target, and local parent subthreadOrder prepend; at 20 mounts/day and ~37 KiB/commit, ~0.74 MB/day; no idle writes",
      scenario: "federated-child-mount-local-parent-order",
      writes,
    });
    const remount = await measureSqliteWrites(async () => {
      await store.addRemoteThreadPin(pinArgs);
    });
    expect(remount.writes.commits).toBe(1);
    expect(remount.writes.statements).toBe(2);
    expect(remount.writes.rowsChanged).toBe(2);
  });

  it("holds federated child archive-ungrouping to its write budget", async () => {
    const ref = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "pwr_child",
      threadId: "thread-child",
    });
    const linkedSummary = {
      source: "codex" as const,
      id: "thread-child",
      title: "Remote child",
      titleSource: "fallback" as const,
      linkedDirectories: [],
      inbox: { inInbox: false },
      parentThreadId: "thread-parent",
      parentThreadBackend: "codex" as const,
      parentThreadInstanceId: "pwr_parent",
    };
    await store.addRemoteThreadPin({
      ref,
      instanceLabel: "Child Mac",
      pinnedVia: "child",
      summary: linkedSummary,
    });
    await store.setThreadParent({
      backend: "codex",
      threadId: "thread-child",
      parentThreadId: "thread-parent",
      parentThreadBackend: "codex",
      parentThreadInstanceId: "pwr_parent",
    });

    const { writes } = await measureSqliteWrites(async () => {
      await store.setThreadParent({
        backend: "codex",
        threadId: "thread-child",
        parentThreadId: undefined,
      });
      await store.updateRemoteThreadPinSnapshots([{
        ref,
        instanceLabel: "Child Mac",
        summary: {
          ...linkedSummary,
          parentThreadId: undefined,
          parentThreadBackend: undefined,
          parentThreadInstanceId: undefined,
        },
      }]);
    });

    expectSqliteWriteBudget({
      note: "clear one child-owner parent overlay and refresh its root-owner pin",
      scenario: "federated-child-archive-ungroup",
      writes,
    });
  });

  it("Connect dispatches a durable phone reply only once across retries and receipt reads", async () => {
    const dispatch = vi.fn(async () => ({ backend: "codex" as const, threadId: "a", turnId: "turn" }));
    const service = new DurableTurnRequestService({
      storage: new SqliteDurableTurnRequestStore(stateDb), ownerInstanceId: "owner", authorize: async () => {}, dispatch,
    });
    const request = { backend: "codex" as const, threadId: "a", input: [{ type: "text" as const, text: "hello" }] };
    const clientRequest = { version: 1 as const, id: randomUUID(), createdAt: Date.now(), payloadHash: "" };
    clientRequest.payloadHash = createHash("sha256").update(canonicalDurableTurnRequest("owner", { clientRequest, request })).digest("hex");
    const { writes } = await measureSqliteWrites(async () => {
      for (let i = 0; i < 2; i++) {
        expect((await service.submit("phone:device", { request, clientRequest })).state).toBe("dispatched");
        expect((await service.get("phone:device", { backend: "codex", threadId: "a", id: clientRequest.id }))?.state).toBe("dispatched");
      }
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expectSqliteWriteBudget({ scenario: "connect-phone-reply", note: "one text turn, one retry and two receipt reads", writes });
  });

  it("Connect budgets real restoration retries with a missing listener and a shared gateway", async () => {
    const storage = await import("../federation/cloudflare-setup-storage");
    const federation = await import("../federation/federation-runtime");
    const validation = await import("../federation/cloudflare-security-validation");
    const runtime = await import("../runtime-lease-manager");
    const { getManagedConnect, disposeManagedConnect } = await import("../federation/connect-service");
    const leases = new RuntimeLeaseManager({
      instanceId: "connect-owner", processId: 1234, profileName: "default",
      store: new AppRuntimeInstanceStore(stateDb),
    });
    leases.acquire("messaging");
    const hostname = "test.example.com";
    const gateway = { team: "team.cloudflareaccess.com", applicationId: "app", audience: "aud" };
    const connectGateway = vi.fn<() => object | undefined>();
    const mocks = [
      vi.spyOn(runtime, "getRuntimeLeaseManager").mockReturnValue(leases),
      vi.spyOn(federation, "getDesktopFederationRuntime").mockReturnValue({ connectGateway, setPhoneIngress() {} } as unknown as ReturnType<typeof federation.getDesktopFederationRuntime>),
      vi.spyOn(storage, "requireSecureStorage").mockImplementation(() => {}),
      vi.spyOn(storage, "loadConnectRegistration").mockResolvedValue({
        host: randomUUID(), hostname, gateway, devices: [], privateKeyPem: generateFederationIdentityKeyPair().privateKeyPem,
      }),
      vi.spyOn(storage, "saveConnectRegistration").mockResolvedValue(undefined),
      vi.spyOn(storage, "loadCloudflareSetup").mockResolvedValue({
        version: 1, hostname, accountId: "a", zoneId: "z", zoneName: "example.com", name: "test", listenPort: 1,
        gate: "oauth", teamDomain: gateway.team, applicationId: "app", applicationAud: "aud", dnsId: "dns",
        clients: [], verifier: { id: "id", label: "test", expiresAt: "", revoked: false, clientId: "id", clientSecret: "test" },
      }),
      vi.spyOn(validation, "validateCloudflareBoundary").mockRejectedValue(new Error("Tunnel starting")),
    ];
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const restore = async () => {
      connectGateway.mockClear();
      const service = getManagedConnect();
      await service.run({ action: "restore" });
      await vi.advanceTimersByTimeAsync(62_000);
      expect(connectGateway).toHaveBeenCalledTimes(6);
      expect(service.status.state).toBe("failed");
      await disposeManagedConnect();
    };
    try {
      const missing = await measureSqliteWrites(restore);
      expectSqliteWriteBudget({
        scenario: "connect-missing-gateway", note: "restore and five retries before the listener starts", writes: missing.writes,
      });
      const { writes } = await measureSqliteWrites(async () => {
        leases.acquire("federation");
        connectGateway.mockReturnValue({ securityProbes: {} });
        await restore();
        expect(leases.snapshot("federation").leaseHeld).toBe(true);
        leases.release("federation");
      });
      expectSqliteWriteBudget({
        scenario: "connect-profile-lease", note: "gateway start, Connect restore and five tunnel retries, gateway stop", writes,
      });
      // Cloudflare refuses the gateway's token until someone repairs it there.
      const refused = ["https-auth", "https-anon", "wss-auth", "wss-anon"].map(id => ({ id, label: id, passed: false, detail: "" }));
      const check = vi.mocked(validation.validateCloudflareBoundary).mockReset().mockResolvedValue(refused as Awaited<ReturnType<typeof validation.validateCloudflareBoundary>>);
      const repair = await measureSqliteWrites(async () => {
        leases.acquire("federation");
        await getManagedConnect().run({ action: "restore" });
        await vi.advanceTimersByTimeAsync(3_600_000);
        expect(check).toHaveBeenCalledTimes(13);
        await disposeManagedConnect();
        leases.release("federation");
      });
      expectSqliteWriteBudget({
        scenario: "connect-repair-checks", note: "gateway start, Connect restore and one hour of checks for a repair made in Cloudflare, gateway stop",
        writes: repair.writes,
      });
    } finally {
      await disposeManagedConnect();
      vi.useRealTimers();
      for (const mock of mocks) mock.mockRestore();
    }
  });

  it("holds runtime lease acquisition and release to its budget", async () => {
    const leases = new RuntimeLeaseManager({
      cwd: "/tmp/PwrAgnt",
      instanceId: "instance-1",
      now: () => 1_800_000_000_000,
      processId: 1234,
      processIsAlive: () => true,
      profileName: "default",
      store: new AppRuntimeInstanceStore(stateDb),
    });

    const { writes } = await measureSqliteWrites(() => {
      leases.acquire("messaging");
      leases.acquire("federation");
      leases.acquire("mcp_connections");
      leases.acquire("background");
      leases.release("background");
      leases.release("mcp_connections");
      leases.release("federation");
      leases.release("messaging");
      leases.markExited();
    });

    expectSqliteWriteBudget({
      note: "register once, acquire and release all profile runtime leases, mark exited",
      scenario: "runtime-lease-lifecycle",
      writes,
    });
  });

  it("holds dead-process takeover of both runtime leases to its budget", async () => {
    let now = 1_800_000_001_000;
    const instances = new AppRuntimeInstanceStore(stateDb);
    const owner = new RuntimeLeaseManager({
      cwd: "/tmp/PwrAgnt-a",
      instanceId: "instance-a",
      now: () => 1_800_000_000_000,
      processId: 1234,
      processIsAlive: () => true,
      profileName: "default",
      store: instances,
    });
    owner.acquire("messaging");
    owner.acquire("federation");
    owner.acquire("mcp_connections");
    owner.acquire("background");
    const challenger = new RuntimeLeaseManager({
      cwd: "/tmp/PwrAgnt-b",
      instanceId: "instance-b",
      now: () => now,
      processId: 5678,
      processIsAlive: () => false,
      profileName: "default",
      store: instances,
    });

    const { writes } = await measureSqliteWrites(() => {
      challenger.acquire("messaging");
      challenger.acquire("federation");
      challenger.acquire("mcp_connections");
      challenger.acquire("background");
      now += RUNTIME_LEASE_DEAD_OWNER_GRACE_MS;
      challenger.acquire("messaging");
      challenger.acquire("federation");
      challenger.acquire("mcp_connections");
      challenger.acquire("background");
    });

    expectSqliteWriteBudget({
      note: "observe one dead owner, wait one minute, replace all profile runtime leases",
      scenario: "runtime-lease-dead-owner-takeover",
      writes,
    });
  });
});

function buildLiveUsageEvent(params: {
  inputTokens: number;
  threadId: string;
  turnId: string;
}): AgentEvent {
  const cachedInputTokens = Math.max(0, params.inputTokens - 100);
  return {
    backend: "codex",
    notification: {
      method: "thread/tokenUsage/updated",
      params: {
        threadId: params.threadId,
        turnId: params.turnId,
        model: "gpt-5.5",
        tokenUsage: {
          total: {
            inputTokens: params.inputTokens,
            cachedInputTokens,
            outputTokens: 100,
          },
          last: {
            inputTokens: params.inputTokens,
            cachedInputTokens,
            outputTokens: 100,
          },
        },
      },
    },
  } as AgentEvent;
}

function buildTurnCompletedEvent(threadId: string, turnId: string): AgentEvent {
  return {
    backend: "codex",
    notification: {
      method: "turn/completed",
      params: {
        threadId,
        turnId,
        turn: {
          id: turnId,
          status: "completed",
          output: [],
        },
      },
    },
  } as AgentEvent;
}

function buildHydratedUsageReplay(params: {
  threadId: string;
  turnId: string;
}): AppServerThreadReplay {
  const usageLine: ThreadUsageLineRecord = {
    backend: "codex",
    cachedInputCostMicros: 0,
    cachedInputTokens: 1_200,
    completedAt: 2_000,
    createdAt: 2_000,
    currency: "USD",
    inputTokens: 1_500,
    model: "gpt-5.5",
    outputCostMicros: 0,
    outputTokens: 150,
    priceStatus: "unpriced",
    provider: "openai",
    reasoningOutputTokens: 0,
    scope: "turn",
    source: "hydration",
    sourceItemId: "hydrated-usage",
    status: "finalized",
    threadId: params.threadId,
    totalCostMicros: 0,
    totalTokens: 1_650,
    turnId: params.turnId,
    uncachedInputCostMicros: 0,
    uncachedInputTokens: 300,
    usageLineId: `codex:${params.threadId}:${params.turnId}:hydration`,
  };
  return {
    entries: [
      {
        type: "activity",
        id: "hydrated-usage",
        summary: "Turn usage: hydrated",
        status: "completed",
        createdAt: 2_000,
        details: [],
        turn: {
          id: params.turnId,
          status: "completed",
        },
        usageLine,
      },
    ],
    messages: [],
    pagination: {
      hasPreviousPage: false,
      supportsPagination: false,
    },
  };
}

function createDeferred(): {
  promise: Promise<void>;
  resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

async function waitForAsyncWork(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function buildInvocation(invocationId: string) {
  return {
    backend: "codex" as const,
    category: "shell" as const,
    debugLines: 0,
    errorLines: 0,
    estimatedOutputTokens: 25,
    infoLines: 0,
    invocationId,
    itemId: invocationId,
    noisy: false,
    observedAt: 1_800_000_000_000,
    outputChars: 100,
    outputLines: 4,
    outputTruncated: false,
    status: "completed" as const,
    threadId: "thread-1",
    toolName: "commandExecution",
    updatedAt: 1_800_000_000_000,
    warningLines: 0,
  };
}

function buildUnpricedGrokUsageLine(index: number): ThreadUsageLineRecord {
  const createdAt = Date.UTC(2026, 7, 15) + index;
  return {
    backend: "acp:grok",
    cachedInputCostMicros: 0,
    cachedInputTokens: 315_776,
    createdAt,
    currency: "USD",
    inputTokens: 316_222,
    model: "unknown-grok-model",
    outputCostMicros: 0,
    outputTokens: 121,
    priceStatus: "unpriced",
    priceUnavailableReason: "missing-rate",
    provider: "openai",
    reasoningEffort: "high",
    reasoningOutputTokens: 50,
    scope: "turn",
    settingsConfidence: "exact",
    settingsSource: "turn-context",
    source: "hydration",
    sourceItemId: `item-pricing-repair-${index}`,
    status: "finalized",
    threadId: "thread-pricing-repair",
    totalCostMicros: 0,
    totalTokens: 316_343,
    turnId: `turn-pricing-repair-${index}`,
    uncachedInputCostMicros: 0,
    uncachedInputTokens: 446,
    usageLineId: `line-pricing-repair-${index}`,
  };
}

  it("keeps a typed message to one journal row, at one commit per debounced save", async () => {
    // ROWS is what this pins, and it is deliberately measured under a save
    // per keystroke — a stress case for the collapse rule, not a claim about
    // how often the app saves. `shouldReplacePreviousUnsentDraft` compares
    // `trimEnd`ed texts, so a strict "next must be longer" check failed on
    // every typed space and inserted a fresh row: one journal row per WORD,
    // fifteen near-identical rows for one sentence. It must stay at one
    // however many saves arrive.
    //
    // COMMITS here is the per-save cost at the STORE — one save call, one
    // transaction — and 70 of them because this test makes 70 calls. Do not
    // read it as the cost of typing a sentence: the renderer coalesces edits
    // into at most one save per `DURABLE_SAVE_INTERVAL_MS` (5s) and skips
    // unchanged content entirely, so real typing reaches this store roughly
    // once every five seconds, not once per character.
    const drafts = new ComposerDraftRecoveryStore(stateDb);
    const sentence =
      "I like dogs and cats and bears, and I have opinions about all of them.";

    // Seeding is nothing here — the typing IS the measured work.
    const { writes } = await measureSqliteWrites(async () => {
      for (let index = 1; index <= sentence.length; index += 1) {
        const text = sentence.slice(0, index);
        drafts.save({
          draft: {
            scopeKey: "thread:codex:typing",
            scopeKind: "thread",
            threadOwner: {
              backend: "codex",
              threadId: "typing",
              target: { scope: "remote", instanceId: "draft-owner" },
            },
            backend: "codex",
            threadId: "typing",
            text,
            skillTokens: [],
            imageAttachments: [],
            status: "unsent",
            createdAt: 1,
            updatedAt: 1_786_500_000_000 + index,
            contentHash: `hash-${text}`,
            charCount: text.length,
          },
          recordHistory: true,
        });
      }
    });

    const journalRows = (
      stateDb.raw
        .prepare(
          "SELECT COUNT(*) AS n FROM composer_draft_journal WHERE scope_key = ?",
        )
        .get("thread:codex:typing") as { n: number }
    ).n;
    expect(journalRows).toBe(1);

    expectSqliteWriteBudget({
      note:
        "70 direct store saves (a stress case for prefix collapse, NOT the "
        + "app's typing cadence — the renderer coalesces to one save per 5s): "
        + "exactly one journal row survives, and commits track save calls "
        + "because each save is its own transaction",
      scenario: "composer-draft-typing",
      writes,
    });
  });

  it("budgets the short-draft journal commit when a composer is cleared", async () => {
    const drafts = new ComposerDraftRecoveryStore(stateDb);
    const draft = drafts.save({ draft: {
      scopeKey: "thread:codex:short-draft",
      scopeKind: "thread",
      backend: "codex",
      threadId: "short-draft",
      text: "how about now",
      skillTokens: [],
      imageAttachments: [],
      status: "unsent",
      createdAt: 1,
      updatedAt: 2,
      contentHash: "short-draft",
      charCount: 13,
    } });
    const { writes } = await measureSqliteWrites(() => {
      drafts.recordHistory({ ...draft, status: "abandoned", updatedAt: 3 });
      drafts.clear(draft.scopeKey);
    });

    expect(drafts.listLatest()).toEqual([]);
    expect(drafts.listCandidates({ scopeKey: draft.scopeKey, includeUnsent: false }))
      .toMatchObject([{ text: draft.text, status: "abandoned" }]);
    expectSqliteWriteBudget({
      note: "Clearing one short draft commits its final journal entry and removes the live draft in a second commit.",
      scenario: "composer-short-draft-finalization",
      writes,
    });
  });

  it("keeps the hourly GC pass at one commit while sweeping stale drafts", async () => {
    // Added for the composer-draft staleness sweep, but it measures the WHOLE
    // `cleanupExpired` call, because that is the unit that costs a commit.
    // The number to defend is `commits: 1` — every sweep in there rides one
    // transaction, and a new sweep that opens its own would show up here as a
    // second commit. Statements and rows legitimately move when someone adds
    // a sweep; re-record then, and do not read such a change as a composer
    // regression.
    const NOW = 1_786_500_000_000;
    const DAY = 24 * 60 * 60 * 1000;
    const drafts = new ComposerDraftRecoveryStore(stateDb);
    for (let index = 0; index < 40; index += 1) {
      drafts.save({
        draft: {
          scopeKey: `thread:codex:thread-${index}`,
          scopeKind: "thread",
          backend: "codex",
          threadId: `thread-${index}`,
          text: `draft ${index}`,
          skillTokens: [],
          imageAttachments: [],
          status: "unsent",
          createdAt: 1,
          // Half are stale enough to sweep, half are current.
          updatedAt: index < 20 ? NOW - 200 * DAY : NOW - DAY,
          contentHash: `hash-${index}`,
          charCount: 7,
        },
      });
    }

    // Also give the journal prefix-collapse real work, so this budget covers
    // every sweep in the transaction rather than only the one it was written
    // for. These rows have to be inserted RAW: `save()` applies the collapse
    // at write time, so seeding through it would leave an already-collapsed
    // journal and the GC pass would measure nothing.
    const insertJournalRow = stateDb.raw.prepare(
      `INSERT INTO composer_draft_journal(
         scope_key, scope_kind, status, content_hash, char_count,
         created_at, updated_at, payload
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const sentence = "I like dogs and cats and bears";
    for (let index = 1; index <= sentence.length; index += 1) {
      const text = sentence.slice(0, index);
      insertJournalRow.run(
        "thread:codex:journal",
        "thread",
        "unsent",
        `journal-hash-${text}`,
        text.length,
        1,
        NOW - DAY + index,
        JSON.stringify({ text }),
      );
    }

    // Seeding is outside the measured region, so the budget tracks the sweeps.
    const { writes } = await measureSqliteWrites(async () => {
      stateDb.cleanupExpired(NOW);
    });

    // The collapse ran inside the measured pass: one row survives the chain.
    expect(
      (
        stateDb.raw
          .prepare(
            "SELECT COUNT(*) AS n FROM composer_draft_journal WHERE scope_key = ?",
          )
          .get("thread:codex:journal") as { n: number }
      ).n,
    ).toBe(1);

    expectSqliteWriteBudget({
      note:
        "one whole cleanupExpired GC pass doing real work in both composer "
        + "sweeps: ageing out 20 drafts past 180 days AND collapsing a 30-row "
        + "journal prefix chain to 1. commits is the assertion that matters "
        + "(every sweep rides one transaction); statements/rows legitimately "
        + "move when a sweep is added, so re-record rather than reading it as "
        + "a composer regression",
      scenario: "cleanup-expired-gc-pass",
      writes,
    });
  });

it("budgets appendLaunchedThread writes and verifies compact metadata WAL cost", async () => {
  const parent = { backend: "codex" as const, threadId: "launched-parent" };
  const firstLaunch = {
    id: "handoff:codex:launched-parent:turn-1:call-1",
    source: "handoff_task" as const,
    occurredAt: 10_000,
    title: "Benchmark retry queue bounds",
    projectLabel: "atlas",
    startedThread: {
      backend: "codex" as const,
      threadId: "launched-child-1",
    },
    seedMode: "clean" as const,
    groupingMode: "subthread" as const,
    workspaceMode: "new_worktree",
  };
  const first = await measureSqliteWrites(() =>
    store.appendLaunchedThread({ ...parent, launch: firstLaunch }),
  );
  expectSqliteWriteBudget({
    scenario: "thread-launched-child-record",
    writes: first.writes,
    note: "One commit records compact launched child-thread metadata on explicit handoff_task or create_instance_thread launch (16,512 WAL bytes/launch; ~1.65 MB/day at 100 launches/day; zero idle or per-turn writes).",
  });

  // Seed 20 compact launched-thread entries, then measure an unrelated overlay update.
  for (let index = 2; index <= 20; index += 1) {
    await store.appendLaunchedThread({
      ...parent,
      launch: {
        ...firstLaunch,
        id: `handoff:codex:launched-parent:turn-${index}:call-${index}`,
        occurredAt: 10_000 + index * 100,
        title: `Launched child ${index}`,
        startedThread: {
          backend: "codex",
          threadId: `launched-child-${index}`,
        },
      },
    });
  }
  const unrelatedWrite = await measureSqliteWrites(() =>
    store.updateThreadMetadata(parent, { seenUpdatedAt: 99_999 }),
  );
  expectSqliteWriteBudget({
    scenario: "thread-launched-child-overlay-rewrite",
    writes: unrelatedWrite.writes,
    note: "Unrelated overlay update on a thread with 20 compact launchedThreadLog entries stays one commit (28,840 WAL bytes; no prompt text in threads.payload).",
  });
});

function createStubBackendClient(options?: {
  nativeSubAgentThreads?: AppServerThreadSummary[];
  replay?: AppServerThreadReplay;
  threads?: AppServerThreadSummary[];
}) {
  let startedThreadSequence = 0;
  return {
    close: async () => {},
    getInitializeResult: async () => ({
      methods: [
        ...(options?.replay ? ["thread/read"] : []),
        ...(options?.threads ? ["thread/list"] : []),
      ],
    }),
    listNativeSubAgentThreads: async () => options?.nativeSubAgentThreads ?? [],
    listThreads: async () => options?.threads ?? [],
    onNotification: () => () => {},
    onPendingRequest: () => () => {},
    readThread: async () =>
      options?.replay ?? {
        entries: [],
        messages: [],
        pagination: {
          hasPreviousPage: false,
          supportsPagination: false,
        },
      },
    startThread: async () => {
      startedThreadSequence += 1;
      return { threadId: `thread-write-budget-${startedThreadSequence}` };
    },
  } as never;
}
