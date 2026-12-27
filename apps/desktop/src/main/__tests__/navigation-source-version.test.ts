import Database from "better-sqlite3";
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { createTempStateDb, openInMemoryStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

afterEach(() => vi.unstubAllEnvs());

it.each([
  ["threads", "INSERT INTO threads(thread_id, payload) VALUES ('codex:fixture', '{}')"],
  ["backends", "INSERT INTO backends(scope, payload) VALUES ('fixture', '{}')"],
  ["directory_launchpads", "INSERT INTO directory_launchpads(directory_path, payload, created_at, updated_at) VALUES ('fixture', '{}', 1, 1)"],
  ["directory_overlay", "INSERT INTO directory_overlay(directory_key, payload) VALUES ('fixture', '{}')"],
  ["remote_directory_overlay", "INSERT INTO remote_directory_overlay(instance_id, directory_key, payload) VALUES ('peer', 'fixture', '{}')"],
  ["remote_thread_pins", "INSERT INTO remote_thread_pins(instance_id, backend, thread_id, added_at, payload) VALUES ('peer', 'codex', 'fixture', 1, '{}')"],
  ["directory_git_status", "INSERT INTO directory_git_status(directory_key, fetched_at, payload) VALUES ('fixture', 1, '{}')"],
  ["thread_git_working_state", "INSERT INTO thread_git_working_state(worktree_path, fetched_at, payload) VALUES ('fixture', 1, '{}')"],
  // Sidebar rows carry each thread's messaging bindings, so a bind or unbind
  // must not be answered from an index retained before it.
  ["bindings", "INSERT INTO bindings(binding_id, channel_kind, channel_id, thread_id, status, created_at, updated_at, payload) VALUES ('fixture', 'telegram', 'fixture', 'fixture', 'active', 1, 1, '{}')"],
])("fences raw insert/update/delete on navigation input %s", (table, insert) => {
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  try {
    let previous = store.readNavigationSourceVersion();
    for (const sql of [insert, `UPDATE ${table} SET payload = '{"changed":true}'`, `DELETE FROM ${table}`]) {
      db.raw.exec(sql);
      const next = store.readNavigationSourceVersion();
      expect(next).not.toBe(previous);
      expect(store.readNavigationSourceVersion()).toBe(next);
      previous = next;
    }
  } finally { db.close(); }
});

it("ignores PR status, election, and unrelated meta writes while fencing the unread baseline", async () => {
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  try {
    await store.setThreadPrAutoDispatchEnabled({ backend: "codex", threadId: "fixture", enabled: true });
    const version = store.readNavigationSourceVersion();
    db.raw.prepare(`INSERT INTO pr_status_cache(pr_key, org, repo, number, fetched_at, payload)
      VALUES (?, ?, ?, ?, ?, ?)`).run("fixture", "fixture", "fixture", 1, 1, "{}");
    await store.syncThreadPrAutoDispatchCandidatesBatch({ threads: [{ backend: "codex", threadId: "fixture", prKeys: ["pr"] }], now: 1 });
    db.setMeta("unrelated", "fixture");
    expect(store.readNavigationSourceVersion()).toBe(version);
    db.setMeta("navigation-unread-baseline-v2", "{}");
    const inserted = store.readNavigationSourceVersion();
    expect(inserted).not.toBe(version);
    db.setMeta("navigation-unread-baseline-v2", "{\"changed\":true}");
    const updated = store.readNavigationSourceVersion();
    expect(updated).not.toBe(inserted);
    db.raw.prepare("DELETE FROM meta WHERE key = ?").run("navigation-unread-baseline-v2");
    expect(store.readNavigationSourceVersion()).not.toBe(updated);
  } finally { db.close(); }
});

it("keeps external commits conservative and does not reuse transaction or rolled-back reads", () => {
  const temp = createTempStateDb("pwragent-navigation-version-");
  const db = StateDb.open(temp.dbPath);
  const other = new Database(temp.dbPath);
  const store = new SqliteOverlayStore(db);
  try {
    const initial = store.readNavigationSourceVersion();
    other.prepare("INSERT INTO meta(key, value) VALUES (?, ?)").run("external", "fixture");
    const external = store.readNavigationSourceVersion();
    expect(external).not.toBe(initial);
    db.raw.exec("BEGIN");
    const transaction = store.readNavigationSourceVersion();
    expect(store.readNavigationSourceVersion()).not.toBe(transaction);
    db.raw.prepare("INSERT INTO threads(thread_id, payload) VALUES (?, ?)").run("codex:fixture", "{}");
    db.raw.exec("ROLLBACK");
    expect(store.readNavigationSourceVersion()).not.toBe(external);
    expect(store.readNavigationSourceVersion()).not.toBe(transaction);
  } finally { other.close(); db.close(); removeTempStateDbDir(temp.tempDir); }
});

it("does not certify a first stamp read inside a transaction", () => {
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  try {
    db.raw.exec("BEGIN");
    const first = store.readNavigationSourceVersion();
    expect(store.readNavigationSourceVersion()).not.toBe(first);
    db.raw.exec("ROLLBACK");
    const committed = store.readNavigationSourceVersion();
    expect(committed).not.toBe(first);
    db.raw.prepare("INSERT INTO threads(thread_id, payload) VALUES (?, ?)").run("codex:fixture", "{}");
    expect(store.readNavigationSourceVersion()).not.toBe(committed);
  } finally { db.close(); }
});

it("advances the owner stamp for Git cache writes exactly when their index content changes", async () => {
  // The index reads each entry's Git state and a directory's path. Probe times
  // only schedule the next poll. The oracle is the content readers would get.
  const states = [undefined, "main", "feature"] as const;
  const write = fc.record({
    table: fc.constantFrom("directory" as const, "worktree" as const),
    key: fc.constantFrom("/repo/a", "/repo/b"),
    branch: fc.constantFrom(...states),
    path: fc.constantFrom(undefined, "/repo"),
    activityAt: fc.constantFrom(undefined, 5, 6),
  });
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  const content = async () => JSON.stringify([
    Object.values(await store.readDirectoryGitStatusCache())
      .map((entry) => [entry.directoryKey, entry.directoryPath, entry.gitStatus]).sort(),
    Object.values(await store.readThreadGitWorkingStateCache())
      .map((entry) => [entry.worktreePath, entry.gitWorkingState]).sort(),
  ]);
  let fetchedAt = 0;
  try {
    await fc.assert(fc.asyncProperty(fc.array(write, { maxLength: 12 }), async (writes) => {
      db.raw.exec("DELETE FROM directory_git_status; DELETE FROM thread_git_working_state");
      const known = new Set<string>();
      for (const { table, key, branch, path, activityAt } of writes) {
        const before = { stamp: store.readOwnerNavigationSourceVersion(), content: await content() };
        fetchedAt++;
        if (table === "directory") {
          await store.writeDirectoryGitStatusCacheEntry({ directoryKey: key, fetchedAt,
            ...(path ? { directoryPath: path } : {}), ...(activityAt ? { directoryUpdatedAt: activityAt } : {}),
            ...(branch ? { gitStatus: { currentBranch: branch } } : {}) });
        } else {
          await store.writeThreadGitWorkingStateCacheEntry({ worktreePath: key, fetchedAt,
            ...(branch ? { gitWorkingState: { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0,
              untrackedFiles: 0, unpushedCommits: 0, baseBranch: branch } } : {}) });
        }
        const created = !known.has(`${table}:${key}`);
        known.add(`${table}:${key}`);
        const changed = created || await content() !== before.content;
        expect(store.readOwnerNavigationSourceVersion() !== before.stamp).toBe(changed);
      }
    }), { numRuns: 5, examples: [[[
      { table: "worktree", key: "/repo/a", branch: "main", path: undefined, activityAt: undefined },
      { table: "worktree", key: "/repo/a", branch: "main", path: undefined, activityAt: undefined },
      { table: "directory", key: "/repo/a", branch: "main", path: "/repo", activityAt: 5 },
      { table: "directory", key: "/repo/a", branch: "main", path: "/repo", activityAt: 6 },
    ]]] });
    // A probe still records when it ran.
    db.raw.exec("DELETE FROM thread_git_working_state");
    await store.writeThreadGitWorkingStateCacheEntry({ worktreePath: "/repo/a", fetchedAt: 10 });
    await store.writeThreadGitWorkingStateCacheEntry({ worktreePath: "/repo/a", fetchedAt: 20 });
    expect((await store.readThreadGitWorkingStateCache())["/repo/a"]?.fetchedAt).toBe(20);
  } finally { db.close(); }
});

it("navigation stamp admission and unchanged reads add no SQLite commits", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const temp = createTempStateDb("pwragent-navigation-version-writes-");
  const db = StateDb.open(temp.dbPath);
  const store = new SqliteOverlayStore(db);
  try {
    const measured = await measureSqliteWrites(() => {
      const first = store.readNavigationSourceVersion();
      const ownerFirst = store.readOwnerNavigationSourceVersion();
      for (let i = 0; i < 40; i++) {
        expect(store.readNavigationSourceVersion()).toBe(first);
        expect(store.readOwnerNavigationSourceVersion()).toBe(ownerFirst);
      }
    });
    expect({ commits: measured.writes.commits, rows: measured.writes.rowsChanged, statements: measured.writes.statements })
      .toEqual({ commits: 0, rows: 0, statements: 0 });
  } finally { db.close(); removeTempStateDbDir(temp.tempDir); }
});

it("keeps owner navigation source version stable across remote pin and remote overlay writes while fencing owner tables", () => {
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  try {
    const ownerInitial = store.readOwnerNavigationSourceVersion();
    const viewerInitial = store.readNavigationSourceVersion();
    for (const sql of [
      "INSERT INTO remote_thread_pins(instance_id, backend, thread_id, added_at, payload) VALUES ('peer', 'codex', 'fixture', 1, '{}')",
      "UPDATE remote_thread_pins SET payload = '{\"changed\":true}'",
      "DELETE FROM remote_thread_pins",
      "INSERT INTO remote_directory_overlay(instance_id, directory_key, payload) VALUES ('peer', 'fixture', '{}')",
      "UPDATE remote_directory_overlay SET payload = '{\"changed\":true}'",
      "DELETE FROM remote_directory_overlay",
    ]) {
      db.raw.exec(sql);
      expect(store.readOwnerNavigationSourceVersion()).toBe(ownerInitial);
    }
    expect(store.readNavigationSourceVersion()).not.toBe(viewerInitial);

    db.raw.exec("INSERT INTO threads(thread_id, payload) VALUES ('codex:fixture', '{}')");
    const ownerAfterThread = store.readOwnerNavigationSourceVersion();
    expect(ownerAfterThread).not.toBe(ownerInitial);

    db.setMeta("navigation-unread-baseline-v2", "{}");
    expect(store.readOwnerNavigationSourceVersion()).not.toBe(ownerAfterThread);
  } finally { db.close(); }
});

it("fences harness-native sub-agent card writes while ignoring Token Miser and PwrAgent monitor cards", async () => {
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  try {
    const initial = store.readOwnerNavigationSourceVersion();
    const now = Date.now();
    await store.upsertThreadSubAgent({
      backend: "claude",
      threadId: "claude-thread",
      subAgent: {
        monitorId: "system:token-miser:gate-1",
        backend: "claude",
        task: "Token Miser gate",
        status: "success",
        createdAt: now,
        updatedAt: now,
        completedAt: now,
        outcome: "success",
      },
    });
    await store.upsertThreadSubAgent({
      backend: "claude",
      threadId: "claude-thread",
      subAgent: {
        monitorId: "monitor-1",
        backend: "claude",
        task: "PwrAgent monitor",
        status: "running",
        createdAt: now,
        updatedAt: now,
      },
    });
    expect(store.readOwnerNavigationSourceVersion()).toBe(initial);

    await store.upsertThreadSubAgent({
      backend: "claude",
      threadId: "claude-thread",
      subAgent: {
        monitorId: "claude-native:agent-1",
        backend: "claude",
        task: "Claude native worker",
        status: "running",
        createdAt: now,
        updatedAt: now,
      },
    });
    const afterHarness = store.readOwnerNavigationSourceVersion();
    expect(afterHarness).not.toBe(initial);
    expect(store.readChangedNavigationThreadKeys(initial, afterHarness)).toEqual(["claude:claude-thread"]);
  } finally { db.close(); }
});

it("ignores subthread and remote peer launchpad writes while fencing owner directory launchpads", () => {
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  try {
    const initial = store.readOwnerNavigationSourceVersion();
    for (const key of [
      "subthread:codex:parent-1:inline",
      "peer:peer-1:directory:/remote/project",
    ]) {
      db.raw.prepare("INSERT INTO directory_launchpads(directory_path, payload, created_at, updated_at) VALUES (?, ?, 1, 1)")
        .run(key, JSON.stringify({ directoryKey: key, directoryKind: "directory", directoryLabel: "x", prompt: "draft", createdAt: 1, updatedAt: 1 }));
      db.raw.prepare("UPDATE directory_launchpads SET payload = ?, updated_at = 2 WHERE directory_path = ?")
        .run(JSON.stringify({ directoryKey: key, directoryKind: "directory", directoryLabel: "x", prompt: "draft 2", createdAt: 1, updatedAt: 2 }), key);
      db.raw.prepare("DELETE FROM directory_launchpads WHERE directory_path = ?").run(key);
    }
    expect(store.readOwnerNavigationSourceVersion()).toBe(initial);

    db.raw.prepare("INSERT INTO directory_launchpads(directory_path, payload, created_at, updated_at) VALUES (?, ?, 1, 1)")
      .run("directory:/local/project", JSON.stringify({ directoryKey: "directory:/local/project", directoryKind: "directory", directoryLabel: "project", prompt: "hi", createdAt: 1, updatedAt: 1 }));
    expect(store.readOwnerNavigationSourceVersion()).not.toBe(initial);
  } finally { db.close(); }
});

it("reads full directory gitStatus on demand by directory key", async () => {
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  try {
    await store.writeDirectoryGitStatusCacheEntry({
      directoryKey: "directory:/local/repo",
      directoryPath: "/local/repo",
      fetchedAt: 123,
      gitStatus: {
        currentBranch: "main",
        originRepository: "github.com/org/repo",
        branches: ["main", "feat/x"],
        recentCommits: [{ sha: "1234567890", shortSha: "1234567", committedAt: 100, subject: "init" }],
      },
    });
    const entry = store.readDirectoryGitStatusCacheEntry("directory:/local/repo");
    expect(entry?.gitStatus?.branches).toEqual(["main", "feat/x"]);
    expect(entry?.gitStatus?.recentCommits?.[0]?.shortSha).toBe("1234567");
    expect(store.readDirectoryGitStatusCacheEntry("directory:/missing")).toBeUndefined();
  } finally { db.close(); }
});
