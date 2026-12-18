import { SqliteTokenMiserStorage } from "../storage/token-miser-storage-sqlite";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { StateDb } from "../state/state-db";
import { createTempStateDb } from "./sqlite-test-utils";
import { attachSqliteWriteMetrics, isSqliteWriteMetricsEnabled, measureSqliteWrites } from "../state/sqlite-write-metrics";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { TokenMiserStore } from "../token-miser/token-miser-store";
import { DesktopSettingsService } from "../settings/desktop-settings-service";
import { MemoryDesktopSecretStore } from "../settings/desktop-secret-store";

const roots: string[] = [];
const databases: StateDb[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  databases.splice(0).forEach((db) => db.close());
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});
const params = {
  threadId: "owner", turnId: "turn", toolUseId: "tool", toolName: "Code Mode",
  output: "PRIVATE_ORIGINAL", replacementCharacters: 10,
  summary: { summary: "PRIVATE_SUMMARY", usefulDetails: [] },
};
async function fixture() {
  const { tempDir: root } = createTempStateDb("miser-sqlite-");
  roots.push(root);
  const stateDb = StateDb.open(path.join(root, "state.db"));
  databases.push(stateDb);
  const legacy = path.join(root, "objects");
  return { root, legacy, stateDb, store: new TokenMiserStore(legacy, { storage: new SqliteTokenMiserStorage(stateDb) }) };
}
it("stores accounting in the profile database without creating per-result files", async () => {
  const { store, legacy, stateDb } = await fixture();
  const entry = await store.store(params);
  const row = stateDb.raw.prepare("SELECT payload FROM token_miser_objects WHERE object_id = ?").get(entry.objectId) as { payload: string };
  expect(JSON.parse(row.payload)).toMatchObject({ objectId: entry.objectId, threadId: "owner" });
  expect(row.payload).not.toContain("PRIVATE_");
  await expect(fs.stat(legacy)).rejects.toMatchObject({ code: "ENOENT" });
});
it("reads committed accounting across connections without touching legacy files", async () => {
  const { store, root, legacy } = await fixture();
  const stateDb = StateDb.open(path.join(root, "state.db"));
  databases.push(stateDb);
  const reader = new TokenMiserStore(legacy, { storage: new SqliteTokenMiserStorage(stateDb) });
  const entry = await store.store(params);
  const read = vi.spyOn(fs, "readFile");
  const list = vi.spyOn(fs, "readdir");
  expect(await reader.listMetadata("owner")).toHaveLength(1);
  await store.stopReplayTracking({ objectId: entry.objectId, stoppedAt: 123 });
  expect((await reader.readMetadata(entry.objectId, "owner"))?.replayTrackingStoppedAt).toBe(123);
  expect(read).not.toHaveBeenCalled();
  expect(list).not.toHaveBeenCalled();
});

it("migrates threaded and flat records, observations and archive state without retaining content", async () => {
  const { store, legacy, stateDb } = await fixture();
  const entry = (await store.stage(params)).metadata;
  const key = createHash("sha256").update("owner").digest("hex");
  const thread = path.join(legacy, "threads", key);
  const observations = path.join(thread, "code-mode-observations");
  await fs.mkdir(observations, { recursive: true });
  await fs.writeFile(path.join(legacy, `${entry.objectId}.json`), JSON.stringify(entry));
  await fs.writeFile(path.join(thread, `${entry.objectId}.json`), JSON.stringify({ ...entry, retrievedCharacters: 77, summary: params.summary }));
  await fs.writeFile(path.join(legacy, `${entry.objectId}.txt`), params.output);
  await fs.writeFile(path.join(thread, "archived"), "archived-generation");
  await fs.writeFile(path.join(thread, "retention-generation"), "older-generation");
  await fs.writeFile(path.join(observations, "observation.json"), JSON.stringify({
    version: 1, observationId: "observation", threadId: "owner", turnId: "turn",
    callId: "call", cellId: "cell", createdAt: 123, outputCharacters: 100,
    maxOutputTokens: 100, scriptStatus: "completed", retrieval: false,
    capturedNestedInvocationCount: 1, script: "PRIVATE_SCRIPT", outputPreview: "PRIVATE_PREVIEW",
  }));
  await store.prune({ maxAgeMs: 0, maxBytes: 0 });
  expect((await store.readMetadata(entry.objectId))?.retrievedCharacters).toBe(77);
  expect(await store.listCodeModeObservations("owner")).toHaveLength(1);
  expect(JSON.stringify(stateDb.raw.prepare("SELECT payload FROM token_miser_objects UNION ALL SELECT payload FROM token_miser_observations").all())).not.toContain("PRIVATE_");
  await expect(fs.stat(legacy)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(store.stage(params)).rejects.toThrow("archived");
  await store.restoreThread("owner");
  expect(await store.readAll({ objectId: entry.objectId, threadId: "owner" })).toBeUndefined();
});

it("uses the thread index for scoped accounting and observation reads", async () => {
  const { stateDb } = await fixture();
  const objects = stateDb.raw.prepare("EXPLAIN QUERY PLAN SELECT payload FROM token_miser_objects WHERE thread_id = ? ORDER BY created_at DESC").all("owner");
  const observations = stateDb.raw.prepare("EXPLAIN QUERY PLAN SELECT payload FROM token_miser_observations WHERE thread_id = ? ORDER BY created_at").all("owner");
  expect(JSON.stringify(objects)).toContain("idx_token_miser_objects_thread");
  expect(JSON.stringify(observations)).toContain("idx_token_miser_observations_thread");
});

it("keeps an explicit restore newer than a legacy archive marker imported by a peer", async () => {
  const { store, legacy, root, stateDb } = await fixture();
  const key = createHash("sha256").update(params.threadId).digest("hex");
  const thread = path.join(legacy, "threads", key);
  await fs.mkdir(thread, { recursive: true });
  await fs.writeFile(path.join(thread, "archived"), "legacy-generation");
  if (!isSqliteWriteMetricsEnabled()) attachSqliteWriteMetrics({ db: stateDb.raw, dbPath: stateDb.raw.name });
  const restore = await measureSqliteWrites(() => store.restoreThread(params.threadId));
  expectSqliteWriteBudget({
    scenario: "token-miser-restore-before-migration",
    note: "One explicit restore records a live retention key before a possible legacy import.",
    writes: restore.writes,
  });
  expect((await measureSqliteWrites(() => store.restoreThread(params.threadId))).writes.rowsChanged).toBe(0);

  const peer = StateDb.open(path.join(root, "state.db"));
  databases.push(peer);
  const importer = new TokenMiserStore(legacy, { storage: new SqliteTokenMiserStorage(peer) });
  await importer.prune({ maxAgeMs: 0, maxBytes: 0 });
  await expect(store.store(params)).resolves.toMatchObject({ threadId: params.threadId });
});

it("imports legacy usage on the explicit Settings read", async () => {
  const { store, legacy, root } = await fixture();
  const entry = (await store.stage(params)).metadata;
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, `${entry.objectId}.json`), JSON.stringify(entry));
  const settings = new DesktopSettingsService({
    configPath: path.join(root, "config.toml"), tokenMiserStore: store, env: {},
    secretStore: new MemoryDesktopSecretStore(),
  });
  await expect(settings.readTokenMiserUsage()).resolves.toMatchObject({ interceptionCount: 1 });
});

it("budgets durable acceptance, observations, replay buffering and turn flushes", async () => {
  const { store, root, stateDb } = await fixture();
  if (!isSqliteWriteMetricsEnabled()) attachSqliteWriteMetrics({ db: stateDb.raw, dbPath: path.join(root, "state.db") });
  const { result: entry, writes: accepted } = await measureSqliteWrites(() => store.store(params));
  const { writes: observed } = await measureSqliteWrites(() => store.recordCodeModeObservation({
    threadId: "owner", turnId: "turn", callId: "call", cellId: "cell", outputCharacters: 100,
    maxOutputTokens: 100, scriptStatus: "completed", retrieval: false, capturedNestedInvocationCount: 1,
  }));
  const entries = [entry];
  for (let index = 0; index < 9; index += 1) entries.push(await store.store({ ...params, toolUseId: `tool-${index}` }));
  const { writes: replayed } = await measureSqliteWrites(async () => {
    for (let request = 1; request <= 100; request += 1) {
      for (const object of entries) await store.recordParentModelRequest({ objectId: object.objectId, cumulativeInputTokens: request * 100 });
    }
  });
  const { writes: flushed } = await measureSqliteWrites(() => store.flushThread("owner"));
  expectSqliteWriteBudget({ scenario: "token-miser-accept", note: "One accepted gate; original content stays in memory.", writes: accepted });
  expectSqliteWriteBudget({ scenario: "token-miser-observation", note: "One Code Mode output observation.", writes: observed });
  expectSqliteWriteBudget({ scenario: "token-miser-replay-buffer", note: "100 model requests across ten gates, buffered in RAM.", writes: replayed });
  expectSqliteWriteBudget({ scenario: "token-miser-turn-flush", note: "Flush ten gate counters in one turn-boundary transaction.", writes: flushed });
});

it("charges retrieval prompt replay in the existing retrieval commit, without repeating it on later replays", async () => {
  const { store, root, stateDb } = await fixture();
  const entry = await store.store(params);
  if (!isSqliteWriteMetricsEnabled()) attachSqliteWriteMetrics({ db: stateDb.raw, dbPath: path.join(root, "state.db") });
  store.recordParentRequestUsage({ threadId: "owner", requestEpoch: "session", cumulativeInputTokens: 200_000, cachedInputTokens: 199_000 });
  const delivery = await store.prepareRetrievalDelivery({ objectId: entry.objectId, threadId: "owner", visibleText: "xxxx" });
  const { writes } = await measureSqliteWrites(() => store.confirmModelVisibleRetrievals({ threadId: "owner", output: delivery!.text }));
  expectSqliteWriteBudget({ scenario: "token-miser-retrieval-request", note: "Full cached prompt attribution shares one existing retrieval commit (~5.9 MB/day at one retrieval/minute); zero additional commits or MB/day.", writes });
  expect(await store.readMetadata(entry.objectId)).toMatchObject({ cachedRevealedTokens: 199_000, retrievalRequestCachedTokens: 199_000 });
  for (const tokens of [200_000, 400_000, 600_000, 800_000]) {
    await store.recordParentModelRequest({ objectId: entry.objectId, cumulativeInputTokens: tokens });
  }
  // Two subsequent ordinary replays add only the summary and revealed bytes,
  // rather than replaying the accounting penalty itself.
  expect(await store.readMetadata(entry.objectId)).toMatchObject({ cachedRevealedTokens: 199_008, retrievalRequestCachedTokens: 199_000 });
});

it("does not reuse retrieval usage across turns, threads, missing cache usage or a session reset", async () => {
  const { store } = await fixture();
  const entry = await store.store(params);
  const confirm = async () => {
    const delivery = await store.prepareRetrievalDelivery({ objectId: entry.objectId, threadId: "owner", visibleText: "xxxx" });
    await store.confirmModelVisibleRetrievals({ threadId: "owner", output: delivery!.text });
  };
  store.recordParentRequestUsage({ threadId: "other", requestEpoch: "session", cumulativeInputTokens: 200_000, cachedInputTokens: 199_000 });
  await confirm();
  expect((await store.readMetadata(entry.objectId))?.retrievalRequestCachedTokens).toBeUndefined();
  store.recordParentRequestUsage({ threadId: "owner", requestEpoch: "session", cumulativeInputTokens: 200_000, cachedInputTokens: 199_000 });
  store.recordParentRequestUsage({ threadId: "owner", requestEpoch: "session", cumulativeInputTokens: 400_000 });
  await confirm();
  expect((await store.readMetadata(entry.objectId))?.retrievalRequestCachedTokens).toBe(0);
  store.recordParentRequestUsage({ threadId: "owner", requestEpoch: "session", cumulativeInputTokens: 600_000, cachedInputTokens: 198_000 });
  store.recordParentRequestUsage({ threadId: "owner", requestEpoch: "restarted", cumulativeInputTokens: 1_000 });
  await confirm();
  expect((await store.readMetadata(entry.objectId))?.retrievalRequestCachedTokens).toBe(0);
  store.recordParentRequestUsage({ threadId: "owner", requestEpoch: "restarted", cumulativeInputTokens: 200_000, cachedInputTokens: 199_000 });
  store.startTurn("owner", "next-turn");
  const next = await store.store({ ...params, turnId: "next-turn" });
  const delivery = await store.prepareRetrievalDelivery({ objectId: next.objectId, threadId: "owner", visibleText: "xxxx" });
  await store.confirmModelVisibleRetrievals({ threadId: "owner", output: delivery!.text });
  expect((await store.readMetadata(next.objectId))?.retrievalRequestCachedTokens).toBeUndefined();
});

it("budgets automatic non-Codex command confirmation and direct MCP retrieval commits", async () => {
  const { store, root, stateDb } = await fixture();
  // Warm the output handle block outside the measured reduction.
  const warmupHandle = store.issueOutputHandle();
  expect(warmupHandle).toBe("o1");
  if (!isSqliteWriteMetricsEnabled()) attachSqliteWriteMetrics({ db: stateDb.raw, dbPath: path.join(root, "state.db") });

  const handle = store.issueOutputHandle();
  const { result: staged, writes: stagedWrites } = await measureSqliteWrites(() => store.stage({
    ...params,
    backend: "acp:antigravity",
    handle,
    toolUseId: "ag-call-1",
    toolName: "run_command",
  }));
  // Staging keeps the original output in RAM only: zero SQLite writes before confirmation.
  expect(stagedWrites.commits).toBe(0);

  const { writes: confirmed } = await measureSqliteWrites(() => staged.commit());
  expectSqliteWriteBudget({
    scenario: "token-miser-auto-command-confirm",
    note: "One confirmed automatic non-Codex command reduction (warm handle block; ~1.65 MB/day at 100 reduced commands/day; zero writes on skipped, small, or rejected commands).",
    writes: confirmed,
  });

  // In-memory context-window tracking for Antigravity ACP costs 0 SQLite writes
  // and charges the full retrieval round-trip inside the existing retrieval commit.
  const { writes: ctxWrites } = await measureSqliteWrites(() => {
    store.recordParentContextTokens({
      backend: "acp:antigravity",
      threadId: "owner",
      usedTokens: 180_000,
    });
  });
  expect(ctxWrites.commits).toBe(0);

  const { writes: retrieved } = await measureSqliteWrites(() => store.confirmDirectRetrieval({
    objectId: handle,
    threadId: "owner",
    backend: "acp:antigravity",
    bytes: 512,
  }));
  expectSqliteWriteBudget({
    scenario: "token-miser-direct-retrieval",
    note: "One confirmed non-Codex MCP retrieval (~0.82 MB/day at 100 retrievals/day).",
    writes: retrieved,
  });
  expect(await store.readMetadata(staged.metadata.objectId)).toMatchObject({
    retrievalRequestCachedTokens: 180_000,
    retrievalRequestUncachedTokens: 9_000,
    retrievalRequestOutputTokens: 1_000,
    cachedRevealedTokens: 180_000,
  });
});
