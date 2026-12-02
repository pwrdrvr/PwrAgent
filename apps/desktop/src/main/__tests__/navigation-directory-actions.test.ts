import { createHash } from "node:crypto";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { buildFederatedThreadRef, federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import type {
  NavigationDirectorySummary,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { ArchiveThreadRequest, ArchiveThreadResponse } from "@pwragent/shared/contracts/normalized-app-server";
import { deriveInboxState } from "@pwragent/shared/inbox";
import { projectNavigationQuery } from "@pwragent/owner-core/navigation-query-projection";
import type { FederationBackendOperations } from "../federation/federation-backend-bridge";
import { markAgentProjectRead } from "../app-server/agent-project-read";
import { buildPwrAgentThreadToolRouter } from "../agent-tools/pwragent-thread-agent-tools";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { createTempStateDb, openInMemoryStateDb, removeTempStateDbDir } from "./sqlite-test-utils";
import { StateDb } from "../state/state-db";
import { ComposerDraftRecoveryStore } from "../state/composer-draft-recovery-store";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";

const mocks = vi.hoisted(() => ({ loadIndex: vi.fn(), publish: vi.fn(),
  listeners: new Set<(event: AgentEvent) => void>(), store: undefined as SqliteOverlayStore | undefined,
}));
vi.mock("../app-server/navigation-query-source", () => ({
  loadLocalNavigationQueryIndex: mocks.loadIndex, loadSidebarNavigationQueryIndex: mocks.loadIndex,
}));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => mocks.store }));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({
  publishLocalEvent: mocks.publish,
  onEvent: (listener: (event: AgentEvent) => void) => {
    mocks.listeners.add(listener);
    return () => { mocks.listeners.delete(listener); };
  },
}) }));
import { removeLocalNavigationDirectory } from "../app-server/navigation-directory-actions";
import { markLocalNavigationDirectorySeen } from "../app-server/navigation-directory-actions";

let db: ReturnType<typeof openInMemoryStateDb>;
let measuredTempDir: string | undefined;
const key = "directory:/repo";
const directory: NavigationDirectorySummary = { key, kind: "directory", label: "Repo", path: "/repo", threadKeys: [], needsAttentionCount: 0 };
beforeEach(async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  db = openInMemoryStateDb();
  mocks.store = new SqliteOverlayStore(db);
  mocks.loadIndex.mockReset().mockResolvedValue({ threads: [], directories: [directory] });
  mocks.publish.mockReset();
  await mocks.store.upsertDirectoryLaunchpad({ directoryKey: key, directoryKind: "directory", directoryLabel: "Repo", directoryPath: "/repo",
    backend: "codex", workMode: "local", executionMode: "default", prompt: "Unsent launchpad", createdAt: 1, updatedAt: 1, registeredAt: 1 });
  await mocks.store.setDirectoryPin({ directoryKey: key, pinned: true });
});
afterEach(() => {
  db.close();
  if (measuredTempDir) removeTempStateDbDir(measuredTempDir);
  measuredTempDir = undefined;
  mocks.listeners.clear();
  vi.unstubAllEnvs();
});

it("rejects unloaded owner membership without clearing registration or pin", async () => {
  mocks.loadIndex.mockResolvedValue({ threads: [], directories: [{ ...directory, threadKeys: ["codex:unloaded"] }] });
  const { writes } = await measureSqliteWrites(async () => {
    await expect(removeLocalNavigationDirectory({ directoryKey: key })).rejects.toThrow("contains threads");
  });
  expect(writes.commits).toBe(0);
  expect((await mocks.store!.getDirectoryLaunchpad({ directoryKey: key }))?.prompt).toBe("Unsent launchpad");
  expect((await mocks.store!.getDirectoryOverlayState({ directoryKey: key }))?.pinnedRank).toBe("1024");
  expect(mocks.publish).not.toHaveBeenCalled();
  expect(mocks.listeners.size).toBe(0);
});

it("removes an empty owner registration and pin atomically", async () => {
  const { writes } = await measureSqliteWrites(() => removeLocalNavigationDirectory({ directoryKey: key }));
  expect(await mocks.store!.getDirectoryLaunchpad({ directoryKey: key })).toBeUndefined();
  expect((await mocks.store!.getDirectoryOverlayState({ directoryKey: key }))?.pinnedRank).toBeUndefined();
  expect(mocks.publish).toHaveBeenCalledWith({ backend: "codex", notification: { method: "navigation/directory/removed", params: { directoryKey: key } } });
  expectSqliteWriteBudget({ scenario: "navigation-remove-empty-directory", writes,
    note: "Owner membership check and removal: one transaction deletes registration and clears pin; 100 removals/day at ~8 KiB/commit is ~0.8 MB/day; no idle writes" });
});

it("rejects removal by an alternate spelling that navigation has folded into a project", async () => {
  const alias = "directory:/REPO";
  const legacy = { directoryKey: alias, directoryKind: "directory", directoryLabel: "REPO", directoryPath: "/REPO",
    backend: "codex", workMode: "local", executionMode: "default", prompt: "Unsent legacy draft",
    createdAt: 1, updatedAt: 1, registeredAt: 1 } as const;
  await mocks.store!.upsertDirectoryLaunchpad(legacy);
  mocks.loadIndex.mockResolvedValue({ threads: [], directories: [directory], directoryCaseAliases: { [key]: [alias] } });

  await expect(removeLocalNavigationDirectory({ directoryKey: alias })).rejects.toThrow("shown under another spelling");
  expect((await mocks.store!.getDirectoryLaunchpad({ directoryKey: alias }))?.prompt).toBe(legacy.prompt);
  expect(mocks.publish).not.toHaveBeenCalled();
});

it("keeps a removed Windows project's alias draft out of the directory list", async () => {
  const original = await mocks.store!.getDirectoryLaunchpad({ directoryKey: key });
  db.close();
  const temp = createTempStateDb("remove-directory-alias-");
  measuredTempDir = temp.tempDir;
  db = StateDb.open(temp.dbPath);
  mocks.store = new SqliteOverlayStore(db);
  await mocks.store.upsertDirectoryLaunchpad(original!);
  await mocks.store.setDirectoryPin({ directoryKey: key, pinned: true });
  const alias = "directory:/REPO";
  const legacy = { directoryKey: alias, directoryKind: "directory", directoryLabel: "REPO", directoryPath: "/REPO",
    backend: "codex", workMode: "local", executionMode: "default", prompt: "Unsent legacy draft",
    createdAt: 1, updatedAt: 1, registeredAt: 1 } as const;
  await mocks.store!.upsertDirectoryLaunchpad(legacy);
  mocks.loadIndex.mockResolvedValue({ threads: [], directories: [directory], directoryCaseAliases: { [key]: [alias] } });

  const { writes } = await measureSqliteWrites(() => removeLocalNavigationDirectory({ directoryKey: key }));
  const latest = await mocks.store!.getDirectoryLaunchpad({ directoryKey: alias });
  expect(latest?.prompt).toBe(legacy.prompt);
  expect(mocks.store!.readNavigationQueryIndex({ backend: "all", threads: [] }).directories).toEqual([]);
  expectSqliteWriteBudget({ scenario: "navigation-remove-project-retain-case-alias-drafts", writes,
    note: "Removing a project hides the case aliases and retains their drafts in one commit. At 100 removals/day and 12,360 bytes/commit, about 1.24 MB/day; zero idle writes." });
  await mocks.store!.upsertDirectoryLaunchpad({ ...latest!, registeredAt: 2 });
  expect(mocks.store!.readNavigationQueryIndex({ backend: "all", threads: [] }).directories)
    .toMatchObject([{ key: alias, launchpad: { registeredAt: 2 } }]);
});

it("removes folded worktree registrations in the same commit as their empty project", async () => {
  const alias = "directory:/elsewhere/linked-checkout";
  await mocks.store!.upsertDirectoryLaunchpad({ directoryKey: alias, directoryKind: "directory", directoryLabel: "linked-checkout",
    directoryPath: "/elsewhere/linked-checkout", backend: "codex", workMode: "local", executionMode: "default",
    prompt: "", createdAt: 1, updatedAt: 1, registeredAt: 1 });
  mocks.loadIndex.mockResolvedValue({ threads: [], directories: [directory], worktreeProjectAliases: { [key]: [alias] } });

  const { writes } = await measureSqliteWrites(() => removeLocalNavigationDirectory({ directoryKey: key }));

  expect(await mocks.store!.getDirectoryLaunchpad({ directoryKey: key })).toBeUndefined();
  expect(await mocks.store!.getDirectoryLaunchpad({ directoryKey: alias })).toBeUndefined();
  expectSqliteWriteBudget({ scenario: "navigation-remove-project-worktree-registration", writes,
    note: "Removing an empty project also removes its legacy worktree registration in the same commit. At 100 removals/day and 8 KiB/commit, this is about 0.8 MB/day." });
});

it.each([
  "registered legacy text", "unregistered legacy text", "legacy file attachment", "local draft store",
])("keeps a hidden worktree draft containing %s", async (draftSource) => {
  const alias = "directory:/elsewhere/linked-checkout";
  const registered = draftSource !== "unregistered legacy text";
  const prompt = draftSource.endsWith("legacy text") ? "Unsent worktree draft" : "";
  const fileAttachments = draftSource === "legacy file attachment" ? [{ id: "file", label: "note", path: "/elsewhere/note" }] : undefined;
  await mocks.store!.upsertDirectoryLaunchpad({ directoryKey: alias, directoryKind: "directory", directoryLabel: "linked-checkout",
    directoryPath: "/elsewhere/linked-checkout", backend: "codex", workMode: "local", executionMode: "default",
    prompt, fileAttachments, createdAt: 1, updatedAt: 1, ...(registered ? { registeredAt: 1 } : {}) });
  const recovery = new ComposerDraftRecoveryStore(db);
  if (draftSource === "local draft store") {
    recovery.save({ draft: { scopeKey: `launchpad:${alias}`, scopeKind: "launchpad", directoryKey: alias,
      text: "Unsent worktree draft", status: "unsent", imageAttachments: [], skillTokens: [],
      createdAt: 1, updatedAt: 1, contentHash: "", charCount: 0 } });
  }
  mocks.loadIndex.mockResolvedValue({ threads: [], directories: [directory], worktreeProjectAliases: { [key]: [alias] } });

  const { writes } = await measureSqliteWrites(() => removeLocalNavigationDirectory({ directoryKey: key }));

  const draft = await mocks.store!.getDirectoryLaunchpad({ directoryKey: alias });
  expect(draft?.prompt).toBe(prompt);
  expect(draft?.fileAttachments).toEqual(fileAttachments);
  expect(draft?.registeredAt).toBeUndefined();
  if (draftSource === "local draft store") expect(recovery.listLatest()[0]?.text).toBe("Unsent worktree draft");
  expect(await mocks.store!.getDirectoryLaunchpad({ directoryKey: key })).toBeUndefined();
  expectSqliteWriteBudget({ scenario: registered ? "navigation-remove-project-retain-registered-worktree-draft" : "navigation-remove-project-retain-unregistered-worktree-draft", writes,
    note: "Removing an empty project leaves its hidden worktree draft recoverable in one commit. At 100 removals/day and 8 KiB/commit, this is about 0.8 MB/day." });
});

it("rejects a membership check invalidated during the owner read", async () => {
  mocks.loadIndex.mockImplementation(async () => {
    for (const listener of mocks.listeners) listener({ backend: "codex", notification: { method: "navigation/directory/removed", params: { directoryKey: key } } });
    return { threads: [], directories: [directory] };
  });
  await expect(removeLocalNavigationDirectory({ directoryKey: key })).rejects.toThrow("Owner state changed");
  expect(await mocks.store!.getDirectoryLaunchpad({ directoryKey: key })).toBeDefined();
  expect(mocks.listeners.size).toBe(0);
});

it("marks all owner directory members read in one transaction with no renderer allowlist", async () => {
  const { markLocalNavigationDirectorySeen } = await import("../app-server/navigation-directory-actions");
  const threads = Array.from({ length: 100 }, (_, index) => ({ id: `thread-${index}`, source: "codex" as const,
    title: `Thread ${index}`, titleSource: "derived" as const, linkedDirectories: [],
    inbox: { inInbox: true }, updatedAt: index + 1,
  }));
  mocks.loadIndex.mockResolvedValue({ threads, directories: [{ ...directory, threadKeys: threads.map((thread) => `codex:${thread.id}`) }] });
  const { writes, result } = await measureSqliteWrites(() => markLocalNavigationDirectorySeen({ directoryKey: key }));
  expect(result).toEqual({ directoryKey: key, changedCount: 100 });
  expect(writes.commits).toBe(1);
  expect(await mocks.store!.getThreadOverlayState({ backend: "codex", threadId: "thread-99" })).toMatchObject({ lastSeenUpdatedAt: 100 });
  expect(mocks.publish).toHaveBeenCalledWith({ backend: "codex", notification: { method: "navigation/directory/seen", params: result } });
  expectSqliteWriteBudget({ scenario: "navigation-mark-directory-seen-100-threads", writes,
    note: "Explicit owner directory action commits 100 watermarks in one transaction, no per-thread commits or idle writes; conservative 4 KiB/row is ~0.4 MB/action (~4 MB/day at 10 such actions)" });
  mocks.loadIndex.mockResolvedValue({ threads: threads.map((thread) => ({ ...thread, inbox: { inInbox: false } })), directories: [{ ...directory, threadKeys: threads.map((thread) => `codex:${thread.id}`) }] });
  const repeated = await measureSqliteWrites(() => markLocalNavigationDirectorySeen({ directoryKey: key }));
  expect(repeated.result.changedCount).toBe(0);
  expect(repeated.writes.commits).toBe(0);
});

it("keeps unread state when verified membership includes a thread displayed under another project", async () => {
  const threads = ["parent", "nested"].map((id) => ({ id, source: "codex", updatedAt: 1, inbox: { inInbox: true } }));
  mocks.loadIndex.mockResolvedValueOnce({
    threads, directories: [{ ...directory, threadKeys: ["codex:parent", "codex:nested"] }],
  }).mockResolvedValueOnce({
    threads, directories: [{ ...directory, threadKeys: ["codex:parent"] },
      { ...directory, key: `${key}/nested`, threadKeys: ["codex:nested"] }],
  });
  const { writes } = await measureSqliteWrites(async () => {
    await expect(markLocalNavigationDirectorySeen({ directoryKey: key })).rejects.toThrow("Refresh navigation");
  });
  expect(writes.commits).toBe(0);
  expect(mocks.publish).not.toHaveBeenCalled();
});

it.each(["archive", "mark read"])("refuses to %s a project when its displayed membership differs from the fresh owner reads", async (action) => {
  const threads = ["shown", "moved"].map((id): NavigationThreadSummary => ({ id, source: "codex", title: id, titleSource: "derived",
    linkedDirectories: [], updatedAt: 1, inbox: { inInbox: true } }));
  mocks.loadIndex.mockResolvedValue({ threads, directories: [{ ...directory, threadKeys: ["codex:shown", "codex:moved"] }] });
  const ref = buildFederatedThreadRef({ backend: "codex", instanceId: "peer", threadId: "mounted" });
  const visible = projectNavigationQuery({
    index: { threads: [threads[0]!, { ...threads[0]!, id: "mounted", federation: { ref, instanceLabel: "Peer" } }],
      directories: [{ ...directory, threadKeys: ["codex:shown", federatedThreadIdentityKey(ref)] }] },
    request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer", query: { kind: "directory-index" } },
  }).directories[0];
  expect(visible?.counts.total).toBe(2);
  expect(visible?.ownerMembershipRevision).toBe(createHash("sha256")
    .update(JSON.stringify([key, ["codex:shown"]])).digest("base64url"));
  const archive = vi.fn();
  const request = { directoryKey: key, displayedMembershipRevision: visible?.ownerMembershipRevision };
  const { writes } = await measureSqliteWrites(async () => {
    const result = action === "archive" ? removeLocalNavigationDirectory({ ...request, archiveThreads: true }, archive)
      : markLocalNavigationDirectorySeen(request);
    await expect(result).rejects.toThrow("Directory membership changed");
  });
  expect(archive).not.toHaveBeenCalled();
  expect(writes.commits).toBe(0);
});

it("does not mark unread state when owner directory membership is incomplete", async () => {
  const { markLocalNavigationDirectorySeen } = await import("../app-server/navigation-directory-actions");
  mocks.loadIndex.mockResolvedValue({ threads: [], directories: [{ ...directory, threadKeys: ["codex:unloaded"] }] });
  const { writes } = await measureSqliteWrites(async () => {
    await expect(markLocalNavigationDirectorySeen({ directoryKey: key })).rejects.toThrow("resolved completely");
  });
  expect(writes.commits).toBe(0);
  expect(mocks.publish).not.toHaveBeenCalled();
});

it("identifies the event that interrupted a directory mark-read check", async () => {
  mocks.loadIndex.mockImplementation(async () => {
    for (const listener of mocks.listeners) listener({ backend: "codex", notification: {
      method: "thread/archived", params: { threadId: "active-thread" },
    } });
    return { threads: [], directories: [directory] };
  });
  await expect(markLocalNavigationDirectorySeen({ directoryKey: key })).rejects.toThrow(
    "Owner state changed during the directory check (codex, thread/archived, thread active-thread)",
  );
  expect(mocks.publish).not.toHaveBeenCalled();
  expect(mocks.listeners.size).toBe(0);
});

it.each<AgentEvent>([
  { backend: "codex", notification: { method: "thread/started", params: { thread: { id: "new-thread" } } } },
  { backend: "codex", notification: { method: "navigation/directory/removed", params: { directoryKey: key } } },
  { backend: "codex", notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/parent/set" } } },
])("reports nested or absent thread identity for $notification.method", async (event) => {
  mocks.loadIndex.mockImplementation(async () => {
    for (const listener of mocks.listeners) listener(event);
    return { threads: [], directories: [directory] };
  });
  const { writes } = await measureSqliteWrites(async () => {
    await expect(markLocalNavigationDirectorySeen({ directoryKey: key })).rejects.toThrow(
      event.notification.method === "thread/started" ? "thread new-thread" : "no thread ID in event",
    );
  });
  expect(writes.commits).toBe(0);
  expect(mocks.listeners.size).toBe(0);
});

it.each<AgentEvent>([
  { backend: "codex", notification: { method: "item/commandExecution/outputDelta", params: { threadId: "active", itemId: "item", delta: "output" } } },
  { backend: "codex", notification: { method: "thread/status/changed", params: { threadId: "active", status: { type: "idle" } } } },
  { backend: "codex", notification: { method: "turn/started", params: { threadId: "active", turn: { id: "turn" } } } },
  { backend: "codex", notification: { method: "navigation/invalidated", params: { sourceMethod: "thread/status/changed", threadId: "active" } } },
])("marks captured members read during $notification.method activity", async (event) => {
  const thread: NavigationThreadSummary = { id: "active", source: "codex", title: "Active", titleSource: "derived",
    linkedDirectories: [], inbox: { inInbox: true }, updatedAt: 10 };
  mocks.loadIndex.mockImplementation(async () => {
    for (const listener of mocks.listeners) listener(event);
    return { threads: [thread], directories: [{ ...directory, threadKeys: ["codex:active"] }] };
  });
  const { writes, result } = await measureSqliteWrites(() => markLocalNavigationDirectorySeen({ directoryKey: key }));
  expect(result.changedCount).toBe(1);
  expect(writes.commits).toBe(1);
  expect((await mocks.store!.getThreadOverlayState({ backend: "codex", threadId: "active" }))?.lastSeenUpdatedAt).toBe(10);
  // An update arriving after the captured watermark still belongs in Inbox.
  expect(deriveInboxState({ firstSnapshot: false, isNewThread: false, thread: { ...thread, updatedAt: 11 }, overlay:
    await mocks.store!.getThreadOverlayState({ backend: "codex", threadId: "active" }) })).toMatchObject({ inInbox: true });
});

it("preserves a newer read watermark written while directory membership loads", async () => {
  mocks.loadIndex.mockImplementation(async () => {
    await mocks.store!.markThreadSeen({ backend: "codex", threadId: "active", seenUpdatedAt: 20 });
    for (const listener of mocks.listeners) listener({ backend: "codex", notification: {
      method: "navigation/thread/seen", params: { threadId: "active", seenUpdatedAt: 20 },
    } });
    return { threads: [{ id: "active", source: "codex", inbox: { inInbox: true }, updatedAt: 10 }],
      directories: [{ ...directory, threadKeys: ["codex:active"] }] };
  });
  await markLocalNavigationDirectorySeen({ directoryKey: key });
  expect((await mocks.store!.getThreadOverlayState({ backend: "codex", threadId: "active" }))?.lastSeenUpdatedAt).toBe(20);
});

it("marks 140 unread project members across backends through one agent call and one commit", async () => {
  db.close();
  const temp = createTempStateDb("agent-project-read-");
  measuredTempDir = temp.tempDir;
  db = StateDb.open(temp.dbPath);
  mocks.store = new SqliteOverlayStore(db);
  const threads: NavigationThreadSummary[] = Array.from({ length: 140 }, (_, index) => ({
    id: `thread-${index}`, source: index % 2 ? "acp:claude" : "codex",
    title: `Thread ${index}`, titleSource: "derived", linkedDirectories: [],
    inbox: { inInbox: true }, updatedAt: index + 1,
    ...(index === 0 ? { threadStatus: "active" as const } : {}),
  }));
  const alreadyRead: NavigationThreadSummary = { ...threads[0]!, id: "already-read", inbox: { inInbox: false } };
  const elsewhere: NavigationThreadSummary = { ...threads[0]!, id: "elsewhere" };
  mocks.loadIndex.mockResolvedValue({ threads: [...threads, alreadyRead, elsewhere], directories: [{
    ...directory, threadKeys: [...threads, alreadyRead].map((thread) => `${thread.source}:${thread.id}`),
  }] });
  const localMark = vi.fn(markLocalNavigationDirectorySeen);
  const runtime = {
    localFederationInstanceId: () => "local",
    localBackend: () => ({ markNavigationDirectorySeen: localMark }) as unknown as FederationBackendOperations,
    remoteBackend: vi.fn(),
  };
  const router = buildPwrAgentThreadToolRouter(async (request) => {
    if (request.operation !== "mark_project_read") throw new Error("Unexpected operation");
    return { ok: true, data: { projectRead: await markAgentProjectRead(runtime, request.args) } };
  });
  const { result, writes } = await measureSqliteWrites(() => router.handleDynamicToolCall({
    backend: "codex", call: { threadId: "manager", turnId: "turn-1", callId: "call-1",
      namespace: "pwragent", tool: "mark_project_read", arguments: { projectKey: key } },
  }));
  expect(result.success).toBe(true);
  const output = result.contentItems[0];
  if (!output || output.type !== "inputText") throw new Error("Expected a text result");
  expect(JSON.parse(output.text)).toEqual({ projectRead: {
    projectKey: key, instanceId: "local", isLocal: true, changedCount: 140,
  } });
  expect(localMark).toHaveBeenCalledExactlyOnceWith({ directoryKey: key });
  expect(writes.commits).toBe(1);
  expect(writes.walBytes).toBeGreaterThan(0);
  for (const thread of threads) {
    expect(await mocks.store!.getThreadOverlayState({ backend: thread.source, threadId: thread.id }))
      .toMatchObject({ lastSeenUpdatedAt: thread.updatedAt });
  }
  expect(await mocks.store!.getThreadOverlayState({ backend: "codex", threadId: "already-read" })).toBeUndefined();
  expect(await mocks.store!.getThreadOverlayState({ backend: "codex", threadId: "elsewhere" })).toBeUndefined();
  expect(mocks.publish).toHaveBeenCalledExactlyOnceWith({ backend: "codex", notification: {
    method: "navigation/directory/seen", params: { directoryKey: key, changedCount: 140 },
  } });
  expectSqliteWriteBudget({ scenario: "agent-project-mark-read-140-threads", writes,
    note: "One explicit agent call marks 140 unread owner members across backends in one commit; observed ~0.054 MB/action (~0.54 MB/day at 10 actions), no idle writes" });
});

it.each(["checking", "degraded"] as const)("rejects directory actions while provider coverage is %s", async (state) => {
  const { markLocalNavigationDirectorySeen } = await import("../app-server/navigation-directory-actions");
  mocks.loadIndex.mockResolvedValue({ threads: [], directories: [directory], coverage: { state } });
  const { writes } = await measureSqliteWrites(async () => {
    await expect(markLocalNavigationDirectorySeen({ directoryKey: key })).rejects.toThrow("providers are ready");
    await expect(removeLocalNavigationDirectory({ directoryKey: key })).rejects.toThrow("providers are ready");
  });
  expect(writes.commits).toBe(0);
  expect(await mocks.store!.getDirectoryLaunchpad({ directoryKey: key })).toBeDefined();
});


it("archives unloaded members before rechecking and removing the registration", async () => {
  const index = { threads: [{ id: "unloaded", source: "codex" }],
    directories: [{ ...directory, threadKeys: ["codex:unloaded"] }] };
  mocks.loadIndex.mockResolvedValueOnce(index).mockResolvedValueOnce(index);
  const archive = vi.fn(async () => undefined);
  const { writes } = await measureSqliteWrites(() => removeLocalNavigationDirectory({ directoryKey: key, archiveThreads: true }, archive));
  expect(archive).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "unloaded" });
  expect(mocks.loadIndex).toHaveBeenCalledTimes(3);
  expect(await mocks.store!.getDirectoryLaunchpad({ directoryKey: key })).toBeUndefined();
  expectSqliteWriteBudget({ scenario: "navigation-archive-project-registration", writes,
    note: "Archive orchestration with provider mocked: one existing registration removal commit (~8 KiB); 100 projects/day is ~0.8 MB/day plus unchanged provider archive costs; no idle writes" });
});

it("retains the project when a member fails to archive", async () => {
  mocks.loadIndex.mockResolvedValue({ threads: [{ id: "unloaded", source: "codex" }],
    directories: [{ ...directory, threadKeys: ["codex:unloaded"] }] });
  await expect(removeLocalNavigationDirectory({ directoryKey: key, archiveThreads: true }, async () => {
    throw new Error("Archive failed");
  })).rejects.toThrow("Archive failed");
  expect(await mocks.store!.getDirectoryLaunchpad({ directoryKey: key })).toBeDefined();
  expect(mocks.publish).not.toHaveBeenCalled();
});

// Rule: Archive Threads archives every idle member, skips and counts each
// working one, and keeps the project while any working thread remains in it.
it("skips and counts working members and keeps their project (oracle)", async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 5 }), async (working) => {
    const runDb = openInMemoryStateDb();
    mocks.store = new SqliteOverlayStore(runDb);
    try {
      await mocks.store.upsertDirectoryLaunchpad({ directoryKey: key, directoryKind: "directory", directoryLabel: "Repo", directoryPath: "/repo",
        backend: "codex", workMode: "local", executionMode: "default", prompt: "Unsent launchpad", createdAt: 1, updatedAt: 1, registeredAt: 1 });
      const threads = working.map((_busy, index) => ({ id: `member-${index}`, source: "codex" }));
      const index = { threads, directories: [{ ...directory, threadKeys: threads.map((thread) => `codex:${thread.id}`) }] };
      mocks.loadIndex.mockReset().mockResolvedValueOnce(index).mockResolvedValueOnce(index)
        .mockResolvedValue({ threads: [], directories: [directory] });
      const archive = vi.fn(async ({ threadId }: ArchiveThreadRequest): Promise<ArchiveThreadResponse> => {
        const busy = working[Number(threadId.slice("member-".length))];
        return { backend: "codex", threadId, archivedAt: busy ? 0 : 1, cleanup: [], ...(busy ? { refusal: "running" as const } : {}) };
      });
      const response = await removeLocalNavigationDirectory({ directoryKey: key, archiveThreads: true }, archive);
      const busy = working.filter(Boolean).length;
      expect(archive).toHaveBeenCalledTimes(working.length);
      expect(response.skippedBusy).toBe(busy || undefined);
      expect(response.registrationRetained).toBe(busy ? true : undefined);
      expect(await mocks.store.getDirectoryLaunchpad({ directoryKey: key }) !== undefined).toBe(busy > 0);
    } finally { runDb.close(); }
  }), { numRuns: 5, examples: [[[true]], [[false, true]]] });
});

it("retains a project if new threads arrive while archiving", async () => {
  const index = { threads: [{ id: "old", source: "codex" }],
    directories: [{ ...directory, threadKeys: ["codex:old"] }] };
  mocks.loadIndex.mockResolvedValueOnce(index).mockResolvedValueOnce(index)
    .mockResolvedValueOnce({ threads: [{ id: "new", source: "codex" }],
      directories: [{ ...directory, threadKeys: ["codex:new"] }] });
  await expect(removeLocalNavigationDirectory({ directoryKey: key, archiveThreads: true }, async () => undefined))
    .rejects.toThrow("contains threads");
  expect(await mocks.store!.getDirectoryLaunchpad({ directoryKey: key })).toBeDefined();
});

it("refuses incomplete archive membership before archiving any thread", async () => {
  mocks.loadIndex.mockResolvedValue({ threads: [], directories: [{ ...directory, threadKeys: ["codex:missing"] }] });
  const archive = vi.fn();
  await expect(removeLocalNavigationDirectory({ directoryKey: key, archiveThreads: true }, archive))
    .rejects.toThrow("resolved completely");
  expect(archive).not.toHaveBeenCalled();
});

it("rejects a displayed directory key absent from the verified archive inventory", async () => {
  const archive = vi.fn();
  await expect(removeLocalNavigationDirectory({ directoryKey: `${key}/nested`, archiveThreads: true }, archive))
    .rejects.toThrow("Refresh navigation");
  expect(archive).not.toHaveBeenCalled();
  expect(mocks.publish).not.toHaveBeenCalled();
});

it("refuses to archive verified members that navigation groups in another project", async () => {
  const threads = [{ id: "parent", source: "codex" }, { id: "child", source: "codex" }];
  mocks.loadIndex.mockResolvedValueOnce({
    threads, directories: [{ ...directory, threadKeys: ["codex:parent", "codex:child"] }],
  }).mockResolvedValueOnce({
    threads, directories: [{ ...directory, threadKeys: ["codex:parent"] },
      { ...directory, key: `${key}/nested`, threadKeys: ["codex:child"] }],
  });
  const archive = vi.fn();
  await expect(removeLocalNavigationDirectory({ directoryKey: key, archiveThreads: true }, archive))
    .rejects.toThrow("Refresh navigation");
  expect(archive).not.toHaveBeenCalled();
  expect(mocks.publish).not.toHaveBeenCalled();
});


it("archives the Workspaces group without removing its permanent navigation entry", async () => {
  const workspaceKey = "workspace:/scratch";
  mocks.loadIndex.mockResolvedValue({ threads: [{ id: "scratch", source: "codex" }],
    directories: [{ ...directory, key: workspaceKey, kind: "workspace", threadKeys: ["codex:scratch"] }] });
  const archive = vi.fn(async () => undefined);
  await expect(removeLocalNavigationDirectory({ directoryKey: workspaceKey, archiveThreads: true }, archive))
    .resolves.toEqual({ directoryKey: workspaceKey, cleanup: [] });
  expect(archive).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "scratch" });
  expect(mocks.publish).not.toHaveBeenCalled();
});
