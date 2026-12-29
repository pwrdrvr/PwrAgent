import { readdirSync } from "node:fs";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { repeatKey } from "@pwragent/owner-core/dreaming-corrections";
import { correctionOffer } from "../thread-todos/dreaming-offer";
import { ScriptRegistry } from "@pwragent/owner-core/script-registry";
import type { WorkflowRun, WorkflowStep } from "@pwragent/owner-core/workflow-graph-engine";
import { parseOpenAIDecisionAdHocDefinition } from "@pwragent/shared/openai-decisions";
import { ScriptStore } from "@pwragent/sqlite-storage/script-store";
import { ThreadTodoStore } from "@pwragent/sqlite-storage/thread-todo-store";
import { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import { buildPwrAgentThreadTodoToolRouter, type PwrAgentThreadTodoHandler } from "../agent-tools/pwragent-thread-todo-agent-tools";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { builtinScripts } from "../scripts/builtin-scripts";
import { ScriptFileStore } from "../scripts/script-file-store";
import { ScriptService } from "../scripts/script-service";
import { compileScript } from "../scripts/script-worker";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { dreamingDecision } from "../workflows/dreaming-workflow";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { builtinWorkflows } from "../workflows/builtin-workflows";
import { dreamingBatch, scanCorrections } from "../workflows/dreaming-corrections";
import { WorkflowService } from "../workflows/workflow-service";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { savingsWorker } from "./helpers/savings-worker";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

it.each([false, true])("keeps corrections in their scan scope with one decision and review-only cards (scoped: %s)", async scoped => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("corrections-");
  const db = StateDb.open(dbPath);
  let actor = { backend: "codex" as const, threadId: "operator", turnId: "one" };
  const project = { key: "directory:" + tempDir, label: "Scanned", path: tempDir, kind: "directory" as const };
  const sourceProject = { key: "directory:/agent", label: "Agent", path: "/agent" };
  let terminal = Promise.withResolvers<WorkflowRun>();
  class Observed extends WorkflowGraphStore {
    override save(run: WorkflowRun, ...steps: WorkflowStep[]) {
      super.save(run, ...steps);
      if (run.status === "failed" || run.status === "succeeded") terminal.resolve(run);
    }
  }
  const store = new Observed(db, path.join(tempDir, "graphs"), builtinWorkflows);
  const records = new ThreadTodoStore(db);
  const todos = new ThreadTodoService({ store: records });
  const now = Date.now();
  const rules = ["Prefer pnpm.", "Always run lint before pushing."];
  const ids = ["019dd225-74fb-7a83-b4e4-5970680d9382", "fb28c38b-37ca-4348-bbae-010a4bc027de"];
  const calls: string[] = [];
  const host = {
    resolveThreadFileAccessRoots: async () => [tempDir], resolveAgentCallerExecutionMode: async () => "full-access",
    getThreadAgentMetadata: async () => ({}),
    getCachedThreadSummary: ({ threadId }: { threadId: string }) =>
      ({ id: threadId, source: "codex", linkedDirectories: [{ path: tempDir }] }),
    assertNotBootstrap: vi.fn(),
    assertOrdinaryThread: vi.fn(),
    overlayStore: new SqliteOverlayStore(db),
    threadTodoHandler: { importReviews: vi.fn(() => db.setMeta("unexpected.import", "yes")) },
    withCodexThreadClient: async (_id: string, read: (client: unknown) => Promise<unknown>) =>
      read({ readThread: async () => ({ entries: [
        { type: "review", id: "unseen", review: "untracked finding", createdAt: now },
        ...rules.flatMap((rule, i) => [
          { type: "message", id: "a" + i, role: "assistant", text: "private reply", createdAt: now - 1 },
          { type: "message", id: "u" + i, role: "user", text: rule, createdAt: now },
        ]),
      ] }) }),
    callScriptTool: async (_caller: unknown, name: string, args: Record<string, unknown>) => {
      calls.push(name);
      if (name === "add_todo") return todos.add({ ...actor, sourceProject,
        targetProject: args.project === project.key ? project : undefined, input: args as { title: string } });
      if (name !== "decisions_invoke") throw new Error("Unexpected tool");
      expect(parseOpenAIDecisionAdHocDefinition(args.definition).ok).toBe(true);
      expect(JSON.stringify(args.inputs)).not.toMatch(/private|thread-/i);
      expect(args.inputs).toHaveLength(2);
      return { state: "completed", succeeded: 2, results: ["personal_skill", "repo_skill"].map((choice, index) =>
        ({ index, ok: true, answers: [{ choice }] })) };
    },
  } as unknown as DesktopBackendRegistry;
  Object.setPrototypeOf(host, DesktopBackendRegistry.prototype);
  const replays = vi.spyOn(host, "readDreamingEntries");
  const scripts = new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), builtinScripts, compileScript);
  const service = new WorkflowService(host, async () => { throw new Error(); }, () => false, String, store,
    new ScriptService(host, scripts), async () => [project]);
  try {
    await savingsWorker(tempDir);
    for (const id of ids) {
      db.raw.prepare(`INSERT INTO thread_usage_turns
        (usage_turn_id, provider, backend, thread_id, observed_at, completed_at, updated_at)
        VALUES (?, 'openai', 'codex', ?, ?, ?, ?)`).run(id, id, now, now, now);
      if (id === ids[0]) {
        const single = await service.dreaming({ action: "preview" }, () => undefined);
        expect(single.preview).toMatchObject({ candidates: [], estimatedUsd: 0 });
        expect.soft(replays).not.toHaveBeenCalled();
        replays.mockClear();
      }
    }
    const inspect = () => service.dreaming({ action: "preview" }, () => undefined);
    const [preview, concurrent] = await Promise.all([inspect(), inspect()]);
    expect.soft(replays).toHaveBeenCalledTimes(2);
    expect(concurrent).toEqual(preview);
    expect(concurrent.preview).not.toBe(preview.preview);
    replays.mockClear();
    // Requests arriving after sampling starts need a fresh snapshot. Hold
    // one replay open while two separate requests join the next preview.
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    replays.mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      return [];
    });
    const first = inspect();
    await started.promise;
    const late = inspect();
    await Promise.resolve();
    const last = inspect();
    release.resolve();
    expect((await first).preview?.candidates).toEqual([]);
    expect((await late).preview).toEqual(preview.preview);
    expect((await last).preview).toEqual(preview.preview);
    expect(replays).toHaveBeenCalledTimes(4);
    replays.mockClear();
    expect(preview.preview).toMatchObject({ estimatedUsd: 0.002, candidates: [{ source: "correction" }, { source: "correction" }] });
    expect(calls).toHaveLength(0);
    expect(db.getMeta("unexpected.import")).toBeUndefined();
    const before = readdirSync(tempDir).filter(name => name !== "graphs");
    const { writes } = await measureSqliteWrites(async () => {
      await service.dreaming({ action: "run", actor, projectKey: scoped ? project.key : undefined }, () => undefined);
      expect(await terminal.promise).toMatchObject({ exit: "review_ready", micros: 2000 });
    });
    expect(calls).toEqual(["decisions_invoke", "add_todo", "add_todo"]);
    expect(replays).toHaveBeenCalledTimes(2);
    const cards = todos.list();
    expect(cards).toHaveLength(2);
    expect(JSON.stringify(cards)).not.toMatch(/private|No, /i);
    const persisted = db.raw.prepare("SELECT title, detail, action_json FROM thread_todos").all();
    expect(JSON.stringify(persisted)).not.toMatch(/Always run lint before pushing|Prefer pnpm|private reply/i);
    for (const card of cards) {
      expect(card.action).toBeUndefined();
      expect(card.targetProject?.key).toBe(scoped ? project.key : undefined);
      for (const id of ids) expect(card.detail).toContain(id);
      for (const rule of rules) expect(JSON.stringify(card).toLowerCase()).not.toContain(rule.toLowerCase());
      expect(card.detail).toContain("@@ -0,0");
      expect(card.detail).toContain("+description:");
    }
    expect(cards.some(card => card.detail?.includes("~/.agents/skills/"))).toBe(true);
    expect(cards.some(card => card.detail?.includes("+++ b/.agents/skills/"))).toBe(true);
    expect(readdirSync(tempDir).filter(name => name !== "graphs")).toEqual(before);
    const ledger = store.savings();
    const keys = cards.map(card => card.key!);
    expect(ledger.dreamingStatus().scans?.[0]?.open.map(row => row.key).sort()).toEqual([...keys].sort());
    // The operator can navigate from either persisted draft without replaying
    // the source conversation or exposing citations to another caller.
    const sources = (await service.dreaming({ action: "status" }, () => undefined, "operator")).reviewSources;
    expect(sources).toHaveLength(2);
    for (const card of cards) {
      const refs = sources!.find(ref => ref.key === card.key && ref.todoId === card.id);
      expect(refs?.sources.map(source => source.threadId).sort()).toEqual([...ids].sort());
    }
    expect((await service.dreaming({ action: "status" }, () => undefined)).reviewSources).toBeUndefined();
    expect(replays).toHaveBeenCalledTimes(2);
    const scan = () => scanCorrections(host, ledger, now, new AbortController().signal);
    expect(ledger.correctionOutcomes(keys).map(entry => entry.status)).toEqual(["drafted", "drafted"]);
    expect(await scan()).toEqual([]);
    // A different Agent pays for a fresh batch in the same scope. The
    // reviews it did not create must keep their original actors and links.
    const original = actor;
    actor = { ...actor, threadId: "other" };
    rules.splice(0, 2, "Prefer yarn.", "Always run tests before publishing.");
    terminal = Promise.withResolvers<WorkflowRun>();
    vi.useFakeTimers({ toFake: ["Date"], now: now + 25 * 3_600_000 });
    try {
      await service.dreaming({ action: "run", actor, projectKey: scoped ? project.key : undefined }, () => undefined);
      expect(await terminal.promise).toMatchObject({ exit: "review_ready", micros: 2000 });
    } finally {
      vi.useRealTimers();
    }
    expect(calls.filter(name => name === "decisions_invoke")).toHaveLength(2);
    const refreshed = await service.dreaming({ action: "status" }, () => undefined, "operator");
    const open = refreshed.scans?.[0]?.open ?? [];
    expect(open).toHaveLength(4);
    expect(open.filter(row => row.actor.threadId === actor.threadId)).toHaveLength(2);
    for (const card of cards) {
      const ref = { key: card.key, todoId: card.id, actor: { threadId: original.threadId } };
      expect(open.find(row => row.todoId === card.id)).toMatchObject(ref);
      const links = refreshed.reviewSources?.find(row => row.todoId === card.id);
      expect(links).toMatchObject({ ...ref, unavailable: 0 });
      expect(links!.sources.map(source => source.threadId).sort()).toEqual([...ids].sort());
    }
    for (const row of open) {
      if (row.actor.threadId === actor.threadId) records.setStatus({ id: row.todoId, status: "dismissed", now });
    }
    const { writes: settled } = await measureSqliteWrites(async () => {
      records.setStatus({ id: cards[0]!.id, status: "done", now });
      records.setStatus({ id: cards[1]!.id, status: "dismissed", now });
    });
    const { writes: idle } = await measureSqliteWrites(async () => {
      expect(ledger.dreamingStatus().scans?.[0]?.open).toEqual([]);
      expect(ledger.correctionOutcomes(keys).map(entry => entry.status).sort()).toEqual(["adopted", "dismissed"]);
      expect(await scan()).toEqual([]);
    });
    expectSqliteWriteBudget({ scenario: "corrections-idle", note: "Rescan after adoption and dismissal", writes: idle });
    expectSqliteWriteBudget({ scenario: "corrections-settled", note: "One adoption and one dismissal", writes: settled });
    expectSqliteWriteBudget({ scenario: "corrections-drafted", note: "Two reviewed targets in one Dreaming batch", writes });
  } finally {
    service.stop();
    vi.restoreAllMocks();
    db.close();
    removeTempStateDbDir(tempDir);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

it("bounds owner reads by distinct recent local threads even with duplicate deliveries", async () => {
  const now = Date.now();
  const readThread = vi.fn(async () => undefined);
  const host = { getCachedThreadSummary: () => ({ linkedDirectories: [], projectKey: "proj" }), readDreamingEntries: readThread } as unknown as DesktopBackendRegistry;
  for (const count of [8, 16, 32, 64]) {
    readThread.mockClear();
    const threads = Array.from({ length: count }, (_, i) => ({ backend: "codex", threadId: "t" + i }));
    const ledger = { correctionSources: () => ({ threads: [...threads, ...threads], reviews: [] }),
      correctionOutcomes: () => [] } as unknown as ReturnType<WorkflowGraphStore["savings"]>;
    expect(await scanCorrections(host, ledger, now, new AbortController().signal)).toEqual([]);
    expect(readThread).toHaveBeenCalledTimes(Math.min(24, count));
  }
});

it("skips cold and ambiguous projects and never opens a review-only replay", async () => {
  const now = Date.now();
  const reviews = ["first", "second"].map(threadId => ({ backend: "codex", threadId,
    items: [{ status: "declined", resolution: { actor: "user", at: now, note: "Use pnpm instead of npm" } }] }));
  const ledger = { correctionSources: () => ({ threads: [], reviews }), correctionOutcomes: () => [] } as unknown as ReturnType<WorkflowGraphStore["savings"]>;
  for (const summary of [undefined, { linkedDirectories: [{ path: "a" }, { path: "b" }] },
    { linkedDirectories: [], projectKey: "shared" }]) {
    const readThread = vi.fn(async () => undefined);
    const host = { getCachedThreadSummary: () => summary, readThread, readDreamingEntries: readThread } as unknown as DesktopBackendRegistry;
    const candidates = await scanCorrections(host, ledger, now, new AbortController().signal);
    expect.soft(candidates.length).toBe(Number(!!summary && !summary.linkedDirectories.length));
    expect.soft(readThread).not.toHaveBeenCalled();
  }
});

it("skips singleton projects but keeps a corroborating review outside the replay sample", async () => {
  const now = Date.now();
  const threads = Array.from({ length: 25 }, (_, i) => ({ backend: "codex", threadId: "t" + i }));
  const ledger = {
    correctionSources: () => ({ threads: threads.slice(0, 24), reviews: [{ ...threads[24], items: [
      { id: "r", status: "declined", resolution: { actor: "user", at: now, note: "Prefer pnpm." } },
    ] }] }),
    correctionOutcomes: () => [],
  } as unknown as ReturnType<WorkflowGraphStore["savings"]>;
  const read = vi.fn(async () => [
    { type: "message", id: "a", role: "assistant", createdAt: now },
    { type: "message", id: "u", role: "user", text: "Prefer pnpm.", createdAt: now },
  ]);
  const host = {
    getCachedThreadSummary: ({ threadId }: { threadId: string }) => ({
      linkedDirectories: [], projectKey: threadId === "t24" ? "t0" : threadId,
    }),
    readDreamingEntries: read,
  } as unknown as DesktopBackendRegistry;
  const result = await scanCorrections(host, ledger, now, new AbortController().signal);
  expect(result).toMatchObject([{ runs: 2, declined: 1 }]);
  expect(read).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledWith(threads[0]);
});

it("allocates the replay budget to eligible threads after filtering singleton projects", async () => {
  const now = Date.now();
  const threads = Array.from({ length: 26 }, (_, i) => ({ backend: "codex", threadId: "t" + i }));
  const ledger = {
    correctionSources: () => ({ threads, reviews: [] }), correctionOutcomes: () => [],
  } as unknown as ReturnType<WorkflowGraphStore["savings"]>;
  const replay = vi.fn(async () => [
    { type: "message", role: "assistant", id: "a", createdAt: now },
    { type: "message", role: "user", id: "b", createdAt: now, text: "Prefer pnpm." },
  ]);
  const host = {
    getCachedThreadSummary: ({ threadId }: { threadId: string }) => ({
      linkedDirectories: [], projectKey: ["t24", "t25"].includes(threadId) ? "shared" : threadId,
    }),
    readDreamingEntries: replay,
  } as unknown as DesktopBackendRegistry;
  const result = await scanCorrections(host, ledger, now, new AbortController().signal);
  expect(result).toMatchObject([{ runs: 2 }]);
  expect(replay.mock.calls).toEqual([[threads[24]], [threads[25]]]);
});

it("reports cross-project repetition once without granting repo edits and distinguishes new recurrence after adoption", async () => {
  const now = Date.now();
  const threads = ["library", "app", "other"].map(threadId => ({ backend: "codex", threadId }));
  const registered = new Set(["directory:/library", "directory:/app"]);
  const outcomes: { key: string; at: number; status: string }[] = [];
  const ledger = {
    correctionSources: () => ({ threads, reviews: [] }), correctionOutcomes: () => outcomes,
  } as unknown as ReturnType<WorkflowGraphStore["savings"]>;
  const replay = vi.fn(async () => [
    { type: "message", role: "assistant", id: "a", createdAt: now - 1 },
    { type: "message", role: "user", id: "b", createdAt: now, text: "Prefer pnpm." },
  ]);
  const host = {
    getCachedThreadSummary: ({ threadId }: { threadId: string }) => ({ linkedDirectories: [{ path: "/" + threadId }] }),
    readDreamingEntries: replay,
  } as unknown as DesktopBackendRegistry;
  const signal = new AbortController().signal;
  const scan = (projectKey?: string) => dreamingBatch(host, ledger, now, signal, [], projectKey, registered);
  const first = await scan();
  expect(first.inputs).toMatchObject([{ source: "correction", runs: 2, projectCount: 2, projectRuns: [1, 1], repo: false }]);
  const [decision] = dreamingDecision(first.inputs).inputs;
  expect(Object.keys(decision).sort()).toEqual(["declined", "repo", "reruns", "rule", "runs", "source"]);
  expect(first.coverage).toMatchObject({ read: 2, eligible: 2, failed: 0 });
  expect(replay).toHaveBeenCalledTimes(2);
  expect((await scan("directory:/app")).inputs).toEqual([]);
  expect(replay).toHaveBeenCalledTimes(2);
  const [item] = first.inputs;
  if (!item || !("rule" in item)) throw new Error("Expected a correction");
  outcomes.push({ key: item.key, at: now, status: "adopted" });
  expect((await scan()).recurrences).toEqual([]);
  outcomes[0]!.at = now - 1;
  const after = await scan();
  expect(after.inputs).toEqual([]);
  expect(after.recurrences).toMatchObject([{ runs: 2, slug: expect.stringContaining("Repeated after") }]);
  outcomes[0]!.status = "dismissed";
  expect((await scan()).recurrences).toEqual([]);
});

it("reserves spend slots and reports partial correction coverage independent of missing or late sources", async () => {
  const now = Date.now();
  const threads = Array.from({ length: 32 }, (_, i) => ({ backend: "codex", threadId: String(i) }));
  const ledger = { correctionSources: () => ({ threads, reviews: [] }), correctionOutcomes: () => [] } as unknown as ReturnType<WorkflowGraphStore["savings"]>;
  const tools = ["pnpm", "git", "node", "bun", "tsc", "cargo", "eslint", "pytest", "vitest", "go"];
  const replay = vi.fn(async ({ threadId }: { threadId: string }) => {
    if (threadId === "0") throw new Error("Source unavailable");
    return tools.flatMap(tool => [
      { type: "message", role: "assistant", id: "a-" + tool, createdAt: now },
      { type: "message", role: "user", id: tool, createdAt: now, text: "Prefer " + tool + "." },
    ]);
  });
  const host = { getCachedThreadSummary: () => ({ linkedDirectories: [], projectKey: "shared" }),
    readDreamingEntries: replay } as unknown as DesktopBackendRegistry;
  const spend = ["one", "two", "three"].map(slug => ({ source: "workflow", runs: 3, slug, tokens: 40_000, micros: 0 }));
  const batch = await dreamingBatch(host, ledger, now, new AbortController().signal, spend);
  expect(batch.coverage).toMatchObject({ eligible: 32, read: 23, failed: 1, omitted: 8 });
  expect(batch.inputs).toHaveLength(8);
  expect(batch.inputs.slice(-2)).toEqual(spend.slice(0, 2));
  expect(batch.omittedFindings).toBe(5);
  expect(replay).toHaveBeenCalledTimes(24);
});

it("rechecks adoption under the insert lock and rolls the generation back with a failed insert", () => {
  const { dbPath, tempDir } = createTempStateDb("repeat-race-");
  const db = StateDb.open(dbPath);
  const peer = StateDb.open(dbPath);
  try {
    const actor = { backend: "codex" as const, threadId: "agent" };
    const root = "correction-" + "a".repeat(64);
    const store = new ThreadTodoStore(db);
    const todos = new ThreadTodoService({ store });
    const ledger = new WorkflowGraphStore(db, path.join(tempDir, "graphs"), builtinWorkflows).savings();
    const parent = todos.add({ ...actor, input: { title: "Adopt", key: root } }).todo;
    const other = new ThreadTodoService({ store: new ThreadTodoStore(peer) });
    const at = other.resolve({ id: parent.id, status: "done" }).resolvedAt!;
    const key = repeatKey(root, parent.id, at);
    const deliver = () => correctionOffer.run({
      actor, key, claim: id => ledger.claimRepeat(key, root, parent.id, at, id),
    }, () => todos.add({ ...actor, input: { title: "Review", key } }));
    expect(ledger.repeatAvailable(key, root, parent.id, at)).toBeTruthy();
    const insert = vi.spyOn(store, "insert").mockImplementationOnce(() => {
      expect(db.getMeta("dreaming.repeat." + root)).toBeTruthy();
      throw new Error("insert failed");
    });
    expect(deliver).toThrow("insert failed");
    insert.mockRestore();
    expect(db.getMeta("dreaming.repeat." + root)).toBeFalsy();
    expect(ledger.repeatAvailable(key, root, parent.id, at)).toBeTruthy();
    other.resolve({ id: parent.id, status: "open" });
    expect(deliver).toThrow(/correction changed/);
    expect(db.getMeta("dreaming.repeat." + root)).toBeFalsy();
    expect(todos.list().map(row => row.id)).toEqual([parent.id]);

    const adopted = other.resolve({ id: parent.id, status: "done" });
    const copiedKey = repeatKey(root, parent.id, adopted.resolvedAt!);
    other.add({ ...actor, threadId: "unrelated", input: { key: copiedKey, title: "Unverified" } });
    expect(other.resolve({ id: parent.id, status: "open" }).status).toBe("open");
  } finally {
    peer.close();
    db.close();
    removeTempStateDbDir(tempDir);
  }
});

it("delivers one inert recurrence per adoption across schedule, restart, partial rescan and decline", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("repeat-");
  const projectKey = "directory:" + tempDir;
  const actor = { backend: "codex" as const, threadId: "operator", turnId: "one" };
  const now = Date.now();
  const adoption = now - 50_000;
  let unavailable = false;
  let archived = false;
  let revokeOnRead = false;
  let registered = true;
  let sourcePath = tempDir;
  let failClassification = false;
  let repeatAt = adoption + 1;
  const deliveries: Record<string, unknown>[] = [];
  const start = () => {
    const db = StateDb.open(dbPath);
    let terminal = Promise.withResolvers<WorkflowRun>();
    class Observed extends WorkflowGraphStore {
      override save(run: WorkflowRun, ...steps: WorkflowStep[]) {
        super.save(run, ...steps);
        if (run.status === "failed" || run.status === "succeeded") terminal.resolve(run);
      }
    }
    const store = new Observed(db, path.join(tempDir, "graphs"), builtinWorkflows);
    const records = new ThreadTodoStore(db);
    const todos = new ThreadTodoService({ store: records });
    const project = { key: projectKey, kind: "directory" as const, label: "Project", path: tempDir };
    const router = buildPwrAgentThreadTodoToolRouter({
      add: async (context, input) => todos.add({ ...context, input, targetProject: project }),
    } as PwrAgentThreadTodoHandler);
    const host = {
      resolveThreadFileAccessRoots: async () => [tempDir], resolveAgentCallerExecutionMode: async () => "full-access",
      getThreadAgentMetadata: async () => ({}),
      getCachedThreadSummary: ({ backend, threadId }: { backend: string; threadId: string }) => ({
        source: backend, id: threadId, linkedDirectories: [{ path: sourcePath }], ...(archived ? { archivedAt: now } : {}),
      }),
      readDreamingEntries: async ({ threadId }: { threadId: string }) => {
        if (revokeOnRead) registered = false;
        if (unavailable) throw new Error("missing");
        const pair = (at: number) => [
          { type: "message", id: "a" + at, role: "assistant", text: "private", createdAt: at },
          { type: "message", id: "u" + at, role: "user", text: "Prefer pnpm.", createdAt: at },
        ];
        return [...pair(adoption - 500), ...(failClassification ? [
          { type: "message", id: "more", role: "assistant", createdAt: now - 2 },
          { type: "message", id: "extra", role: "user", text: "Always run lint before pushing.", createdAt: now - 1 },
        ] : []), ...(threadId === "a"
          ? [...pair(adoption + 1), ...(repeatAt > adoption + 1 ? pair(repeatAt) : [])] : [])];
      },
      callScriptTool: async (_caller: unknown, name: string, args: Record<string, unknown>) => {
        if (name === "workflow_trigger") return service.handle(name, args, { ...actor, transport: "mcp" });
        if (failClassification && name === "decisions_invoke") throw new Error("classifier unavailable");
        if (name !== "add_todo") throw new Error("Unexpected inference or action " + name);
        deliveries.push(args);
        expect(args.project).toBe(projectKey);
        const result = await router.handleMcpToolCall({ ...actor, tool: name, args });
        if (result.isError) throw new Error("To-do rejected");
        return result.structuredContent;
      },
    } as unknown as DesktopBackendRegistry;
    const script = new ScriptService(host, new ScriptRegistry(new ScriptStore(db), new ScriptFileStore(tempDir), builtinScripts, compileScript));
    const service: WorkflowService = new WorkflowService(host, async () => { throw new Error(); }, () => false,
      String, store, script, async () => registered ? [project] : []);
    const run = async (scheduled = false, profile = false) => {
      terminal = Promise.withResolvers<WorkflowRun>();
      if (scheduled) {
        const binding = await script.bind(actor, { executionMode: "script", scriptSlug: "dreaming", scriptInput: { projectKey } });
        const input = { backend: actor.backend, threadId: actor.threadId, ...binding };
        await script.automate(input as Parameters<ScriptService["automate"]>[0], new AbortController().signal);
      } else await service.dreaming({ action: "run", actor, projectKey: profile ? undefined : projectKey }, () => undefined);
      const result = await terminal.promise;
      if (!failClassification && result.status === "failed") throw new Error(JSON.stringify(result));
      return result;
    };
    const status = (viewer?: "operator") => service.dreaming({ action: "status" }, () => undefined, viewer);
    return { db, store, records, todos, host, run, status, close() { service.stop(); db.close(); } };
  };
  let owner = start();
  try {
    await savingsWorker(tempDir);
    for (const id of ["a", "b"]) {
      owner.db.raw.prepare(`INSERT INTO thread_usage_turns
        (usage_turn_id, provider, backend, thread_id, observed_at, completed_at, updated_at)
        VALUES (?, 'openai', 'codex', ?, ?, ?, ?)`).run(id, id, now, now, now);
    }
    const ledger = owner.store.savings();
    const [initial] = await scanCorrections(owner.host, ledger, now, new AbortController().signal, projectKey);
    const root = owner.todos.add({ ...actor, input: { title: "Original", key: initial!.key } }).todo;
    owner.records.setStatus({ id: root.id, now: adoption, status: "done" });
    const { writes } = await measureSqliteWrites(async () => {
      expect(await owner.run()).toMatchObject({ status: "succeeded", exit: "improvements_ready", micros: 0 });
    });
    const [repeat] = owner.todos.list();
    expect(repeat?.key).toMatch(/^correction-[a-f0-9]{64}$/);
    expect(repeat?.key).not.toBe(initial!.key);
    expect(repeat?.action).toBeUndefined();
    expect(() => owner.todos.update({ id: repeat!.id, action: { prompt: "bypass" } })).toThrow();
    expect(() => owner.todos.resolveFromThread({ ...actor, id: repeat!.id, status: "done" })).toThrow();
    expect(() => owner.todos.add({ ...actor, input: { key: repeat!.key, title: "Edited" } })).toThrow();
    expect(repeat?.detail?.split("\n")[0]).toMatch(/Before 2 corrections \/ 2 threads read.*After 1 correction \/ 1 thread read/);
    expect(repeat?.title).toBe("Review repeated correction · Prefer · pnpm");
    expect(repeat?.detail).toContain("Threads codex/a");
    expect(JSON.stringify(deliveries)).not.toMatch(/private|Prefer pnpm\.|start_thread/);
    const receipt = () => owner.store.savings().dreamingStatus().scans?.[0];
    expect(receipt()).toMatchObject({ projectKey, open: [{ key: repeat!.key, todoId: repeat!.id, actor: { threadId: actor.threadId } }] });
    expectSqliteWriteBudget({ scenario: "correction-recurrence", note: "One model-free review and generation receipt", writes });
    owner.close();
    owner = start();
    unavailable = true;
    expect(await owner.run(true)).toMatchObject({ status: "succeeded", micros: 0 });
    expect(receipt()).toMatchObject({ sampled: true, open: [{ todoId: repeat!.id }] });
    expect((await owner.status()).reviewSources).toBeUndefined();
    const ref = { key: repeat!.key, todoId: repeat!.id, actor: { backend: "codex", threadId: actor.threadId } };
    expect((await owner.status("operator")).reviewSources).toMatchObject([{
      ...ref, sources: [{ backend: "codex", threadId: "a" }], unavailable: 0,
    }]);
    archived = true;
    expect((await owner.status("operator")).reviewSources).toMatchObject([{ ...ref, sources: [], unavailable: 1 }]);
    archived = false;
    unavailable = false;
    expect(await owner.run()).toMatchObject({ status: "succeeded", micros: 0 });
    expect(deliveries).toHaveLength(1);
    expect(() => owner.todos.resolve({ id: root.id, status: "open" })).toThrow(/newer review/);
    owner.todos.dismissOpenForThread(actor);
    actor.threadId = "profile";
    expect(await owner.run(false, true)).toMatchObject({ exit: "improvements_ready" });
    sourcePath = "/moved";
    expect.soft((await owner.status("operator")).reviewSources).toMatchObject([{ sources: [], unavailable: 1 }]);
    sourcePath = tempDir;
    owner.todos.dismissOpenForThread(actor);
    actor.threadId = "replacement";
    // A profile run commits the local repeat, then fails in classification.
    failClassification = true;
    expect(await owner.run(false, true)).toMatchObject({ status: "failed" });
    failClassification = false;
    const [replacement] = owner.todos.list();
    expect(replacement?.targetProject?.key).toBe(projectKey);
    owner.close();
    owner = start();
    vi.useFakeTimers({ toFake: ["Date"], now: now + 25 * 3_600_000 });
    expect(await owner.run(false, true)).toMatchObject({ exit: "no_waste" });
    expect(receipt()?.projectKey).toBeUndefined();
    expect(replacement!.id).not.toBe(repeat!.id);
    expect(receipt()?.open).toMatchObject([{ key: repeat!.key, todoId: replacement!.id, actor: { threadId: "replacement" } }]);
    expect((await owner.status("operator")).reviewSources).toMatchObject([{
      todoId: replacement!.id, actor: { threadId: "replacement" }, sources: [{ threadId: "a" }],
    }]);
    expect(await owner.run(false, true)).toMatchObject({ exit: "no_waste" });
    sourcePath = "/moved";
    expect((await owner.status("operator")).reviewSources).toMatchObject([{
      todoId: replacement!.id, sources: [], unavailable: 1,
    }]);
    sourcePath = tempDir;
    owner.records.setStatus({ id: replacement!.id, now: adoption + 100, status: "done" });
    expect((await owner.status("operator")).reviewSources ?? []).toEqual([]);
    expect(await owner.run()).toMatchObject({ exit: "no_waste" });
    repeatAt += 200;
    revokeOnRead = true;
    expect(await owner.run()).toMatchObject({ status: "succeeded", micros: 0 });
    expect(receipt()).toMatchObject({ sampled: true, open: [] });
    revokeOnRead = false;
    registered = true;
    const full = Array.from({ length: 20 }, (_, i) => owner.todos.add({ ...actor, input: { title: "Fixture " + i } }).todo);
    expect(await owner.run()).toMatchObject({ status: "succeeded", micros: 0 });
    expect(receipt()).toMatchObject({ sampled: true, open: [] });
    for (const item of full) owner.records.setStatus({ id: item.id, now, status: "done" });
    expect(await owner.run(true)).toMatchObject({ exit: "improvements_ready", micros: 0 });
    const [next] = owner.todos.list();
    expect(() => owner.todos.resolve({ id: replacement!.id, status: "open" })).toThrow(/newer review/);
    expect(next!.key).not.toBe(repeat!.key);
    expect(next!.detail).toContain("Before 1 correction / 1 thread read · After 1 correction / 1 thread read");
    expect(receipt()?.open).toHaveLength(1);
    owner.records.setStatus({ id: next!.id, now: adoption + 500, status: "dismissed" });
    repeatAt += 600;
    expect(await owner.run()).toMatchObject({ exit: "no_waste" });
    expect(receipt()?.open).toEqual([]);
    expect(deliveries).toHaveLength(4);
  } finally {
    owner.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    removeTempStateDbDir(tempDir);
  }
});

it("reserves reads for single-thread projects and routes a local recurrence to its own registered project on profile scans", async () => {
  const now = Date.now();
  const threads = Array.from({ length: 25 }, (_, i) => ({ backend: "codex", threadId: String(i) }));
  const ledger = {
    correctionSources: () => ({ threads, reviews: [], hasAdoptions: true }),
    correctionOutcomes: (keys: string[]) => [{ key: keys[0], at: now - 50, status: "adopted", todoId: "first" }],
  } as unknown as ReturnType<WorkflowGraphStore["savings"]>;
  const host = {
    getCachedThreadSummary: ({ threadId }: { threadId: string }) =>
      ({ linkedDirectories: [{ path: threadId === "24" ? "/only" : "/busy" }] }),
    readDreamingEntries: async ({ threadId }: { threadId: string }) => threadId === "24" ? [
      { type: "message", role: "assistant", id: "a", createdAt: now - 1 },
      { type: "message", role: "user", id: "b", createdAt: now, text: "Prefer pnpm." },
    ] : [],
  } as unknown as DesktopBackendRegistry;
  const batch = await dreamingBatch(host, ledger, now, new AbortController().signal, [], undefined,
    new Set(["directory:/only", "directory:/busy"]));
  expect(batch.coverage).toMatchObject({ read: 24, omitted: 1 });
  expect(batch.repeats).toMatchObject([{ project: "directory:/only", action: null }]);
  expect(batch.repeats[0]?.detail).toContain("baseline unavailable");
  expect(batch.repeats[0]?.detail).not.toContain("/only");
});
