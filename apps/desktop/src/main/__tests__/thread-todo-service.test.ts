import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  THREAD_TODO_MAX_OPEN_PER_THREAD,
  THREAD_TODO_SETUP_FAILURE_MAX_LENGTH,
  THREAD_TODO_TITLE_MAX_LENGTH,
  type ThreadTodoProject,
  type ThreadTodosChangedEvent,
} from "@pwragent/shared/contracts/thread-todos";
import { listModelSettingsRecents } from "../state/model-settings-recents-store";
import { StateDb } from "../state/state-db";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import {
  ThreadTodoError,
  ThreadTodoService,
  type ThreadTodoActionRunners,
} from "../thread-todos/thread-todo-service";
import { raiseFactoryRunNotice } from "../factory/factory-run-notice";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const THREAD = { backend: "codex" as const, threadId: "thread-a" };
const AGENT: ThreadTodoProject = { key: "directory:/src/pwragent", label: "PwrAgent", path: "/src/pwragent" };
const SNAP: ThreadTodoProject = { key: "directory:/src/pwrsnap", label: "PwrSnap", path: "/src/pwrsnap" };

describe("ThreadTodoService", () => {
  let db: StateDb;
  let tempDir: string;
  let clock: number;
  let ids: number;
  let events: ThreadTodosChangedEvent[];
  let previousMetrics: string | undefined;

  it("rechecks the prerequisite inside the write transaction after a concurrent edit", () => {
    const store = new ThreadTodoStore(db);
    const service = new ThreadTodoService({ store, now: () => clock, newId: () => `todo-${++ids}` });
    const { todo } = service.add({ ...THREAD, input: { title: "Start fixture",
      prerequisites: ["Clone repository"], action: { type: "start_thread", prompt: "Work" } } });
    const item = todo.items![0]!;
    const transaction = store.transaction.bind(store);
    const spy = vi.spyOn(store, "transaction").mockImplementationOnce((run) => transaction(() => {
      store.setItems({ id: todo.id, items: [{ ...item, text: "Obtain approval" }], now: ++clock });
      return run();
    }));
    expect(() => service.setItemsChecked({ id: todo.id, check: [item.id], uncheck: [],
      prerequisiteAcknowledgement: { text: item.text, updatedAt: todo.updatedAt } })).toThrow("This prerequisite changed");
    expect(service.get(todo.id)?.items?.[0]?.checked).toBe(false);
    spy.mockRestore();
  });

  it.each<[string, (service: ThreadTodoService, id: string, step: string, seenUpdatedAt: number) => unknown]>([
    ["resolve", (service, id, _, seenUpdatedAt) => service.resolve({ id, status: "dismissed", seenUpdatedAt })],
    ["resolveBatch", (service, id, _, seenUpdatedAt) => service.resolveBatch([{ id, status: "dismissed", seenUpdatedAt }])],
    ["update", (service, id, _, seenUpdatedAt) => service.update({ id, targetProject: SNAP, seenUpdatedAt })],
    ["setAccess", (service, id, _, seenUpdatedAt) => service.setAccess({ id, executionMode: "auto", seenUpdatedAt })],
    ["setItemsChecked", (service, id, step, seenUpdatedAt) =>
      service.setItemsChecked({ id, check: [step], uncheck: [], seenUpdatedAt })],
  ])("%s compares the revision the caller saw under the write lock", (_, change) => {
    const store = new ThreadTodoStore(db);
    const service = new ThreadTodoService({ store, now: () => clock, newId: () => `todo-${++ids}` });
    const otherInstance = createService();
    const { todo } = service.add({ ...THREAD, input: { title: "Seen", items: ["Step"], action: { type: "start_thread", prompt: "Go" } } });
    // The other instance commits after this one's first read, before it holds the lock.
    const transaction = store.transaction.bind(store);
    vi.spyOn(store, "transaction").mockImplementationOnce((run) => {
      otherInstance.update({ id: todo.id, title: "Edited" });
      return transaction(run);
    });
    expect(() => change(service, todo.id, todo.items![0]!.id, todo.updatedAt)).toThrow("This to-do changed");
    const edited = service.get(todo.id);
    expect(edited).toEqual({ ...todo, title: "Edited", updatedAt: todo.updatedAt + 1 });
    change(service, todo.id, todo.items![0]!.id, edited.updatedAt);
    expect(service.get(todo.id)).not.toEqual(edited);
  });

  it("raisePlan asks whether it may replace the open card under the write lock", () => {
    const store = new ThreadTodoStore(db);
    const service = new ThreadTodoService({ store, now: () => clock, newId: () => `todo-${++ids}` });
    const otherInstance = createService();
    const seen = service.raisePlan({ ...THREAD, plan: { title: "Seen", items: ["Step"] } });
    const raise = (updatedAt: number) => service.raisePlan({
      ...THREAD,
      plan: { title: "Next", items: ["Step"] },
      mayReplace: open => open.id === seen.id && open.updatedAt === updatedAt,
    });
    const transaction = store.transaction.bind(store);
    vi.spyOn(store, "transaction").mockImplementationOnce((run) => {
      otherInstance.update({ id: seen.id, title: "Edited" });
      return transaction(run);
    });
    expect(() => raise(seen.updatedAt)).toThrow("This to-do changed");
    const edited = service.get(seen.id);
    expect(edited).toMatchObject({ title: "Edited", updatedAt: seen.updatedAt + 1 });
    expect(raise(edited.updatedAt)).toMatchObject({ id: seen.id, title: "Plan: Next" });
  });

  // A viewer names the card it saw by `updatedAt`. Two edits that share one
  // would let a command for the first change the second.
  it("moves a card's updatedAt forward on every change, whatever the clock says", async () => {
    const store = new ThreadTodoStore(db);
    const service = new ThreadTodoService({ store, now: () => clock, newId: () => `todo-${++ids}` });
    const { todo } = service.add({ ...THREAD, input: { title: "Seen", items: ["Step"], action: { type: "start_thread", prompt: "Go" } } });
    const { id } = todo;
    const seen = [todo.updatedAt];
    const changes = [
      () => service.update({ id, title: "Edited" }),
      () => service.setItemsChecked({ id, check: [todo.items![0]!.id], uncheck: [] }),
      () => service.setAccess({ id, executionMode: "full-access" }),
      () => store.setError({ id, error: "Start failed.", now: clock }),
      () => service.resolve({ id, status: "dismissed" }),
      () => service.resolve({ id, status: "open" }),
    ];
    for (const [index, change] of changes.entries()) {
      // The same millisecond, then a clock that stepped back.
      if (index % 2) clock -= 100;
      change();
      seen.push(service.get(id).updatedAt);
    }
    expect(seen).toEqual(seen.map((_, index) => todo.updatedAt + index));
  });

  it("only a viewer holding the reviewed revision can complete a cross-instance start", async () => {
    const service = createService();
    const input = { key: "proposal", title: "Proposal", action: { type: "start_thread" as const, prompt: "Inspect" } };
    const { todo } = service.add({ ...THREAD, sourceProject: AGENT, input });
    const request = { id: todo.id, phase: "claim" as const, seenPrompt: "Inspect", startOnInstanceId: "viewer" };
    await expect(service.claimViewerStart({ ...request, seenPrompt: "old" }, async () => [])).rejects.toThrow(/changed/);
    const { token } = await service.claimViewerStart(request, async () => []);
    expect(token).toBeTruthy();
    await expect(service.claimViewerStart(request, async () => [])).rejects.toThrow(/running/);
    expect(() => service.add({ ...THREAD, input })).toThrow(/running/);
    const started = { backend: "codex" as const, threadId: "new", instanceId: "viewer" };
    const finish = { id: todo.id, phase: "complete" as const, token, started };
    expect(() => service.completeViewerStart({ ...finish, token: "wrong" })).toThrow();
    expect(service.completeViewerStart(finish).todo).toMatchObject({ ...THREAD, status: "done", startedThread: started });
    const count = events.length;
    expect(service.completeViewerStart(finish).todo.startedThread).toEqual(started);
    expect(events).toHaveLength(count);
  });

  it("accepts late completion but never a second launch after the edit lock expires", async () => {
    vi.useFakeTimers();
    try {
      const service = createService();
      const { todo } = service.add({ ...THREAD, sourceProject: AGENT, input: {
        title: "Inspect", action: { type: "start_thread", prompt: "Inspect" },
      } });
      const request = { id: todo.id, phase: "claim" as const, seenPrompt: "Inspect", startOnInstanceId: "viewer" };
      const { token } = await service.claimViewerStart(request, async () => []);
      vi.advanceTimersByTime(16 * 60_000);
      await expect(service.claimViewerStart(request, async () => [])).rejects.toThrow(/unconfirmed/);
      const started = { backend: "codex" as const, threadId: "new", instanceId: "viewer" };
      expect(service.completeViewerStart({ id: todo.id, phase: "complete", token, started }).todo.status).toBe("done");
    } finally {
      vi.useRealTimers();
    }
  });

  it("carries the owner's repository, reviewed access, steps and fallback through a viewer start", async () => {
    const started = { backend: "codex" as const, threadId: "new", instanceId: "viewer", notice: "Used existing checkout." };
    const launch = vi.fn(async () => started);
    const service = createService({ mergePullRequest: vi.fn(), startThread: vi.fn(), startThreadOnInstance: launch });
    service.setDispatchSettingsReader(async () => ({ thread: { backend: "codex" }, threadExecutionMode: "auto" }));
    const { todo } = service.add({ ...THREAD, sourceProject: AGENT, input: {
      title: "Inspect", items: ["Check build"], prerequisites: ["Approve"],
      action: { type: "start_thread", prompt: "Inspect" },
    } });
    const request = { id: todo.id, phase: "claim" as const, seenPrompt: "Inspect", startOnInstanceId: "viewer",
      allowOpenItems: true, seenSourceExecutionMode: "auto" as const,
      modelSettings: { backend: "codex" as const, model: "fixture", reasoningEffort: "high" } };
    const repositoryKey = "github.com/northwind/aster";
    const projects = async () => [{ ...AGENT, kind: "directory" as const, repositoryKey }];
    const claim = await service.claimViewerStart(request, projects);
    await service.startReviewedProposal(claim.todo, request);
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({
      project: expect.objectContaining({ repositoryKey }), sourceExecutionMode: "auto",
      plan: { title: "Inspect", items: ["Check build"] },
    }));
    const finish = { id: todo.id, phase: "complete" as const, token: claim.token, started };
    expect(service.completeViewerStart(finish).todo.result).toContain(started.notice);
  });

  it("rejects inherited access that changed after review", async () => {
    const service = createService();
    service.setDispatchSettingsReader(async () => ({ thread: { backend: "codex" }, threadExecutionMode: "full-access" }));
    const { todo } = service.add({ ...THREAD, sourceProject: AGENT, input: {
      title: "Inspect", action: { type: "start_thread", prompt: "Inspect" },
    } });
    await expect(service.claimViewerStart({ id: todo.id, phase: "claim", seenPrompt: "Inspect",
      startOnInstanceId: "viewer", seenSourceExecutionMode: "auto" }, async () => [])).rejects.toThrow(/changed/);
  });

  const createService = (runners?: ThreadTodoActionRunners): ThreadTodoService =>
    new ThreadTodoService({
      store: new ThreadTodoStore(db),
      runners,
      onChanged: (event) => events.push(event),
      now: () => clock,
      newId: () => `todo-${++ids}`,
    });

  beforeEach(() => {
    previousMetrics = process.env[SQLITE_WRITE_METRICS_ENV];
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    const temp = createTempStateDb("pwragent-thread-todos-");
    tempDir = temp.tempDir;
    db = StateDb.open(temp.dbPath);
    clock = 1_000;
    ids = 0;
    events = [];
  });

  afterEach(() => {
    db.close();
    if (previousMetrics === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
    else process.env[SQLITE_WRITE_METRICS_ENV] = previousMetrics;
    removeTempStateDbDir(tempDir);
  });

  it("publishes one project card per Factory merge or revert", async () => {
    const todos = createService();
    const run = { id: "run", repository: "org/repo", projectKey: "directory:/repo", threads: { builder: "pwragent://thread/thread-a?backend=claude" } };
    const { writes } = await measureSqliteWrites(() => {
      for (const key of ["merged", "reverted"]) {
        const source = key === "merged" ? run : { ...run, threads: {} };
        for (let delivery = 0; delivery < 2; delivery += 1) {
          expect(raiseFactoryRunNotice(todos, source, { key, title: key, detail: "org/repo#42" })).toBe(true);
        }
      }
    });
    expect(todos.list({ backend: "claude", threadId: "thread-a" }).map((row) => row.key).sort()).toEqual(["merged"]);
    expect(todos.list().find((row) => row.key === "reverted")).toMatchObject({ ownerKind: "project", sourceProject: { key: run.projectKey } });
    expect(events).toHaveLength(2);
    expectSqliteWriteBudget({ scenario: "factory-operator-notices", writes,
      note: "One to-do insert per merge or revert notice, with its existing queue change event." });
  });

  it("routes a Factory event to the project when its recorded thread is unavailable", () => {
    const todos = createService();
    const source = { id: "run", repository: "org/repo", projectKey: "directory:/repo",
      threads: { builder: "pwragent://thread/archived?backend=claude" } };
    raiseFactoryRunNotice(todos, source, { key: "merged-archived", title: "Merged", detail: "#42" }, undefined, () => false);
    expect(todos.list()[0]).toMatchObject({ ownerKind: "project", sourceProject: { key: source.projectKey } });
  });

  it("adds, lists newest first, and survives a reopen", () => {
    const service = createService();
    service.add({ ...THREAD, cwd: "/repo", input: { title: "Check the docs" } });
    clock = 2_000;
    const { todo, created } = service.add({
      ...THREAD,
      input: {
        title: "Merge it",
        action: { type: "merge_pull_request", pullRequest: "42" },
      },
    });

    expect(created).toBe(true);
    expect(todo).toMatchObject({ kind: "merge", status: "open", createdAt: 2_000 });
    expect(service.list({ status: "open" }).map((entry) => entry.title)).toEqual([
      "Merge it",
      "Check the docs",
    ]);
    expect(events).toHaveLength(2);

    const reopened = new ThreadTodoStore(db).get("todo-1");
    expect(reopened).toMatchObject({ title: "Check the docs", cwd: "/repo", kind: "reminder" });
  });

  it("sends a proposed request only on click, preserves the prompt, and budgets the card completion", async () => {
    const sendMessage = vi.fn(async () => ({ summary: "Sent to PR owner" }));
    const startThread = vi.fn();
    const service = createService({ mergePullRequest: vi.fn(), startThread, sendMessage });
    const target = { backend: "codex" as const, threadId: "pr-owner", title: "PR owner" };
    const prompt = "Refresh #42.\n\nKeep the owner's existing worktree.";
    const { todo } = service.add({ ...THREAD, input: {
      title: "Refresh the PR", items: ["Resolve the conflict"],
      action: { type: "send_message", target, prompt },
    } });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(todo.kind).toBe("handoff");
    const { writes, result } = await measureSqliteWrites(() => service.runAction(todo.id));
    expect(result).toMatchObject({ status: "done", result: "Sent to PR owner" });
    expect(sendMessage).toHaveBeenCalledWith({
      sourceBackend: THREAD.backend, sourceThreadId: THREAD.threadId, target, prompt,
      todo: { id: todo.id, title: "Refresh the PR" },
    });
    expect(startThread).not.toHaveBeenCalled();
    expectSqliteWriteBudget({ scenario: "thread-todo-send-message", writes,
      note: "One operator Send click: one card-completion commit, no idle or per-event writes; ~8 KB/send, ~0.4 MB/day at 50 sends. Existing correspondence and queue budgets cover delivery." });
  });

  it("saves a proposed hands-off rule only on click, never through an update", async () => {
    const addForgeHandsOffRule = vi.fn(async () => ({ summary: "t3code now leaves PRs into upstream/t3code labeled takeover:* hands-off" }));
    const service = createService({ mergePullRequest: vi.fn(), startThread: vi.fn(), addForgeHandsOffRule });
    const { todo } = service.add({ ...THREAD, input: {
      title: "Leave taken-over PRs to their maintainers",
      action: { type: "add_forge_hands_off_rule", repository: "upstream/t3code", label: "takeover:*" },
    } });
    expect(addForgeHandsOffRule).not.toHaveBeenCalled();
    expect(() => service.update({ id: todo.id, action: { pullRequest: "7" } })).toThrow(/cannot be edited/);
    expect(await service.runAction(todo.id)).toMatchObject({
      status: "done", result: "t3code now leaves PRs into upstream/t3code labeled takeover:* hands-off",
    });
    expect(addForgeHandsOffRule).toHaveBeenCalledWith({
      sourceBackend: THREAD.backend, sourceThreadId: THREAD.threadId, repository: "upstream/t3code", label: "takeover:*",
    });
  });

  it("redirects an existing start-thread proposal and leaves a failed send open", async () => {
    const sendMessage = vi.fn().mockRejectedValueOnce(new Error("Owner is offline"))
      .mockResolvedValue({ summary: "Sent to owner" });
    const startThread = vi.fn();
    const service = createService({ mergePullRequest: vi.fn(), startThread, sendMessage });
    const { todo } = service.add({ ...THREAD, input: {
      title: "Refresh the PR", action: { type: "start_thread", prompt: "Refresh #42", title: "PR refresh" },
    } });
    const messageTarget = { backend: "codex" as const, threadId: "owner", instanceId: "peer" };
    expect(await service.runAction(todo.id, { messageTarget })).toMatchObject({ status: "open", error: "Owner is offline" });
    expect(await service.runAction(todo.id, { messageTarget })).toMatchObject({ status: "done" });
    expect(startThread).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledTimes(2);
    // The card's title, not the action's, which would name a new thread.
    expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
      target: messageTarget, todo: { id: todo.id, title: "Refresh the PR" },
    }));
  });

  it("keeps prerequisites blocking and rejects sending to the raising thread", async () => {
    const sendMessage = vi.fn();
    const service = createService({ mergePullRequest: vi.fn(), startThread: vi.fn(), sendMessage });
    const { todo } = service.add({ ...THREAD, input: {
      title: "Refresh the PR", prerequisites: ["Restore the peer"],
      action: { type: "send_message", prompt: "Refresh #42", target: THREAD },
    } });
    await expect(service.runAction(todo.id)).rejects.toThrow(/prerequisite/);
    expect(await service.runAction(todo.id, { allowOpenItems: true })).toMatchObject({ status: "open", error: expect.stringContaining("Do it here") });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("replaces an open card with the same key instead of stacking it", () => {
    const service = createService();
    service.add({ ...THREAD, input: { key: "review", title: "Ready for review" } });
    clock = 5_000;
    const second = service.add({
      ...THREAD,
      input: {
        key: "review",
        title: "Ready for review again",
        action: { type: "start_review" },
      },
    });

    expect(second.created).toBe(false);
    expect(second.todo).toMatchObject({
      id: "todo-1",
      kind: "review",
      title: "Ready for review again",
      updatedAt: 5_000,
    });
    expect(service.list({ status: "open" })).toHaveLength(1);
  });

  it("refuses a new card past the per-thread limit", () => {
    const service = createService();
    for (let index = 0; index < THREAD_TODO_MAX_OPEN_PER_THREAD; index += 1) {
      service.add({ ...THREAD, input: { title: `Card ${index}` } });
    }
    expect(() => service.add({ ...THREAD, input: { title: "One too many" } }))
      .toThrow(expect.objectContaining({ code: "limit_reached" }));
    // Another thread has its own budget.
    expect(service.add({ backend: "codex", threadId: "thread-b", input: { title: "Elsewhere" } }).created)
      .toBe(true);
  });

  it("resolves, reopens, and refuses a reopen that collides with a newer keyed card", () => {
    const service = createService();
    const first = service.add({ ...THREAD, input: { key: "merge", title: "Merge" } }).todo;
    expect(service.resolve({ id: first.id, status: "done" })).toMatchObject({
      status: "done",
      resolvedAt: 1_000,
    });
    expect(service.resolve({ id: first.id, status: "open" }).resolvedAt).toBeUndefined();

    service.resolve({ id: first.id, status: "dismissed" });
    service.add({ ...THREAD, input: { key: "merge", title: "Merge, again" } });
    expect(() => service.resolve({ id: first.id, status: "open" }))
      .toThrow(expect.objectContaining({ code: "conflict" }));
  });

  it("records work handled outside PwrAgent and clears it on reopen", () => {
    const service = createService();
    const todo = service.add({
      ...THREAD,
      input: { title: "Hand off", action: { type: "start_thread", prompt: "Go" } },
    }).todo;

    expect(service.resolve({ id: todo.id, status: "done", resolution: "handled_elsewhere" }))
      .toMatchObject({ status: "done", result: "Handled elsewhere" });
    expect(service.resolve({ id: todo.id, status: "open" }).result).toBeUndefined();
  });

  it("merges with the method the operator picked", async () => {
    const mergePullRequest = vi.fn(async () => ({ summary: "Rebased and merged #9" }));
    const service = createService({ mergePullRequest, startThread: vi.fn() });
    const todo = service.add({
      ...THREAD,
      input: { title: "Merge", action: { type: "merge_pull_request", pullRequest: "9" } },
    }).todo;

    await service.runAction(todo.id, { mergeMethod: "rebase" });
    expect(mergePullRequest).toHaveBeenCalledWith(expect.objectContaining({ method: "rebase" }));
  });

  it("keeps a card's target project and drops one that is its own", () => {
    const service = createService();
    const own = service.add({
      ...THREAD,
      sourceProject: AGENT,
      targetProject: AGENT,
      input: { title: "Here" },
    }).todo;
    const cross = service.add({
      ...THREAD,
      sourceProject: AGENT,
      targetProject: SNAP,
      input: { title: "There" },
    }).todo;

    expect(own.targetProject).toBeUndefined();
    const store = new ThreadTodoStore(db);
    expect(store.get(own.id)).toMatchObject({ sourceProject: AGENT });
    expect(store.get(cross.id)).toMatchObject({ sourceProject: AGENT, targetProject: SNAP });
  });

  it("merges a target project's card in that project with its remembered method", async () => {
    const mergePullRequest = vi.fn(async () => ({ summary: "Merged #3" }));
    const service = createService({ mergePullRequest, startThread: vi.fn() });
    const add = (title: string) => service.add({
      ...THREAD,
      cwd: "/src/pwragent",
      sourceProject: AGENT,
      targetProject: SNAP,
      input: { title, action: { type: "merge_pull_request", pullRequest: "3" } },
    }).todo;

    await service.runAction(add("First").id, { mergeMethod: "merge", rememberMergeMethod: true });
    expect(mergePullRequest).toHaveBeenLastCalledWith({
      sourceBackend: "codex", sourceThreadId: THREAD.threadId,
      cwd: "/src/pwrsnap",
      pullRequest: "3",
      method: "merge",
    });
    expect(service.mergeMethodPreferences()).toEqual({
      defaultMethod: "squash",
      byProject: { [SNAP.key]: "merge" },
    });

    // The next card in that project merges the remembered way.
    await service.runAction(add("Second").id);
    expect(mergePullRequest).toHaveBeenLastCalledWith(
      expect.objectContaining({ method: "merge" }),
    );

    // A one-off pick does not change what is remembered.
    await service.runAction(add("Third").id, { mergeMethod: "rebase" });
    expect(service.mergeMethodPreferences().byProject).toEqual({ [SNAP.key]: "merge" });
  });

  describe("a start card's access changed after the operator saw it", () => {
    const modes = [undefined, "default", "auto", "full-access"] as const;
    const startedModes = (startThread: ReturnType<typeof vi.fn>) =>
      startThread.mock.calls.map(([params]) => (params as { action: { executionMode?: string } }).action.executionMode);

    // Model: the operator sees the card, an agent may then change its access
    // with update_todo, and the operator's start carries what they saw. A
    // thread may start only at the access the operator saw.
    it.each(modes.flatMap((shown) => [...modes, "unchanged" as const].map((agentSets) => ({ shown, agentSets }))))(
      "shown $shown, agent sets $agentSets",
      async ({ shown, agentSets }) => {
        const startThread = vi.fn(async () => ({ backend: "codex" as const, threadId: "child-1" }));
        const service = createService({ mergePullRequest: vi.fn(), startThread });
        const todo = service.add({
          ...THREAD,
          input: {
            title: "Hand off",
            action: { type: "start_thread", prompt: "Go", ...(shown ? { executionMode: shown } : {}) },
          },
        }).todo;
        const seenExecutionMode = shown ?? "inherit";
        if (agentSets !== "unchanged") {
          service.update({ id: todo.id, action: { executionMode: agentSets ?? null } });
        }

        const run = service.runAction(todo.id, { seenExecutionMode });

        if (agentSets === "unchanged" || agentSets === shown) {
          await expect(run).resolves.toMatchObject({ status: "done" });
          expect(startedModes(startThread)).toEqual([shown]);
        } else {
          await expect(run).rejects.toMatchObject({ code: "conflict" });
          expect(startThread).not.toHaveBeenCalled();
          expect(service.get(todo.id)).toMatchObject({ status: "open" });
        }
      },
    );

    it.each(modes)("from a caller that predates the field, a %s card", async (stored) => {
      const startThread = vi.fn(async () => ({ backend: "codex" as const, threadId: "child-1" }));
      const service = createService({ mergePullRequest: vi.fn(), startThread });
      const todo = service.add({
        ...THREAD,
        input: {
          title: "Hand off",
          action: { type: "start_thread", prompt: "Go", ...(stored ? { executionMode: stored } : {}) },
        },
      }).todo;

      const run = service.runAction(todo.id);

      // It confirmed nothing, so the one mode the desktop gate holds back
      // is refused, and the rest run as before.
      if (stored === "full-access") {
        await expect(run).rejects.toMatchObject({ code: "conflict" });
        expect(startThread).not.toHaveBeenCalled();
      } else {
        await expect(run).resolves.toMatchObject({ status: "done" });
      }
    });

    it("sends the prompt to an existing thread whatever the card's access", async () => {
      const sendMessage = vi.fn(async () => ({ summary: "Sent" }));
      const service = createService({ mergePullRequest: vi.fn(), startThread: vi.fn(), sendMessage });
      const todo = service.add({
        ...THREAD,
        input: { title: "Hand off", action: { type: "start_thread", prompt: "Go", executionMode: "full-access" } },
      }).todo;

      await expect(service.runAction(todo.id, {
        messageTarget: { backend: "codex", threadId: "thread-b" },
      })).resolves.toMatchObject({ status: "done" });
    });
  });

  it.each([true, false])("keeps a Director proposal after the call and requires the displayed access (local: %s)", async (isLocal) => {
    const start = vi.fn(async () => ({ backend: "codex" as const, threadId: "started" }));
    const startOnPeer = vi.fn(async () => ({ backend: "codex" as const, threadId: "remote-started", instanceId: "machine" }));
    const runners = { mergePullRequest: vi.fn(), startThread: start, startThreadOnInstance: startOnPeer };
    const service = createService(runners);
    const { result, writes } = await measureSqliteWrites(() => service.addDirectorAccessProposal({
      project: SNAP,
      destination: { instanceId: "machine", instanceLabel: "Studio", isLocal },
      input: { title: "Run the spoken task" },
      action: { type: "start_thread", prompt: "Run the spoken task with access.", executionMode: "full-access" },
    }));
    expectSqliteWriteBudget({
      scenario: "director-access-proposal-create",
      writes,
      note: "One commit per Director access proposal. The card is owned by its named project and remains available after the call.",
    });
    const { todo } = result;
    const reopened = createService(runners);
    expect(reopened.list({ status: "open" })).toContainEqual(expect.objectContaining({
      id: todo.id, ownerKind: "project", targetProject: SNAP,
    }));
    expect(reopened.list({ backend: "codex", threadId: "private-worker", status: "open" })).toEqual([]);
    await expect(reopened.runAction(todo.id)).rejects.toThrow("access changed");
    await expect(reopened.runAction(todo.id, {
      seenExecutionMode: "full-access",
      startOnInstanceId: "wrong-machine",
    })).rejects.toThrow("named project and machine");
    await expect(reopened.runAction(todo.id, {
      messageTarget: { backend: "codex", threadId: "unrelated" },
    })).rejects.toThrow("named project and machine");
    expect(start).not.toHaveBeenCalled();
    expect(startOnPeer).not.toHaveBeenCalled();
    await expect(reopened.runAction(todo.id, { seenExecutionMode: "full-access" }))
      .resolves.toMatchObject({ status: "done" });
    expect(isLocal ? startOnPeer : start).not.toHaveBeenCalled();
    expect(isLocal ? start : startOnPeer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      project: SNAP, crossProject: true,
      action: expect.objectContaining({ prompt: "Run the spoken task with access.", executionMode: "full-access" }),
      ...(isLocal ? { placement: "top_level" } : { instanceId: "machine" }),
    }));
  });

  it("starts a handoff on a peer and names the peer in the result", async () => {
    const startThread = vi.fn();
    const startThreadOnInstance = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "remote-1",
      instanceId: "peer-1",
      instanceLabel: "Studio Mac",
    }));
    const service = createService({ mergePullRequest: vi.fn(), startThread, startThreadOnInstance });
    const todo = service.add({
      ...THREAD,
      sourceProject: AGENT,
      targetProject: SNAP,
      input: { title: "Build", action: { type: "start_thread", prompt: "Build it", title: "Build thread" } },
    }).todo;

    const ended = await service.runAction(todo.id, { startOnInstanceId: "peer-1" });
    expect(startThread).not.toHaveBeenCalled();
    expect(startThreadOnInstance).toHaveBeenCalledWith(expect.objectContaining({
      instanceId: "peer-1",
      project: SNAP,
      crossProject: true,
      todo: { id: todo.id, title: "Build" },
    }));
    expect(ended).toMatchObject({
      status: "done",
      result: "Started thread on Studio Mac",
      startedThread: { threadId: "remote-1", instanceId: "peer-1" },
    });
  });

  it("puts a peer's start notice in the result", async () => {
    const startThreadOnInstance = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "remote-1",
      instanceId: "peer-1",
      instanceLabel: "Studio Mac",
      notice: "Studio Mac could not create a worktree. The thread runs in its project checkout.",
    }));
    const service = createService({ mergePullRequest: vi.fn(), startThread: vi.fn(), startThreadOnInstance });
    const todo = service.add({
      ...THREAD,
      input: { title: "Build", action: { type: "start_thread", prompt: "Build it", workMode: "worktree" } },
    }).todo;

    await expect(service.runAction(todo.id, { startOnInstanceId: "peer-1" })).resolves.toMatchObject({
      status: "done",
      result: "Started thread on Studio Mac. Studio Mac could not create a worktree. The thread runs in its project checkout.",
      startedThread: { threadId: "remote-1", instanceId: "peer-1" },
    });
  });

  it("refuses a peer start without federation", async () => {
    const service = createService({ mergePullRequest: vi.fn(), startThread: vi.fn() });
    const todo = service.add({
      ...THREAD,
      input: { title: "Build", action: { type: "start_thread", prompt: "Build it" } },
    }).todo;

    await expect(service.runAction(todo.id, { startOnInstanceId: "peer-1" }))
      .rejects.toThrow("Starting a thread on another PwrAgent is not available.");
    expect(service.list({ status: "open" })).toHaveLength(1);
  });

  it("updates only the fields given and keeps the rest", () => {
    const service = createService();
    const todo = service.add({
      ...THREAD,
      sourceProject: AGENT,
      targetProject: SNAP,
      input: {
        title: "Build it",
        detail: "In PwrSnap",
        action: {
          type: "start_thread",
          prompt: "Build the hook",
          model: "gpt-6.1",
          reasoningEffort: "medium",
          workMode: "worktree",
        },
      },
    }).todo;
    events = [];
    clock = 5_000;

    const updated = service.update({
      id: todo.id,
      action: { model: "gpt-6.1-sol", reasoningEffort: "xhigh", executionMode: "auto" },
    });

    expect(updated).toMatchObject({
      title: "Build it",
      detail: "In PwrSnap",
      targetProject: SNAP,
      updatedAt: 5_000,
      action: {
        type: "start_thread",
        prompt: "Build the hook",
        model: "gpt-6.1-sol",
        reasoningEffort: "xhigh",
        executionMode: "auto",
        workMode: "worktree",
      },
    });
    expect(events).toHaveLength(1);
    expect(new ThreadTodoStore(db).get(todo.id)?.action).toEqual(updated.action);
  });

  it("clears optional fields with null and returns a card to its own project", () => {
    const service = createService();
    const todo = service.add({
      ...THREAD,
      sourceProject: AGENT,
      targetProject: SNAP,
      input: {
        title: "Build it",
        detail: "Context",
        action: { type: "start_thread", prompt: "Go", model: "gpt-6.1", executionMode: "auto" },
      },
    }).todo;

    const updated = service.update({
      id: todo.id,
      detail: null,
      targetProject: null,
      action: { model: null, executionMode: null },
    });
    expect(updated.detail).toBeUndefined();
    expect(updated.targetProject).toBeUndefined();
    expect(updated.sourceProject).toEqual(AGENT);
    expect(updated.action).toEqual({ type: "start_thread", prompt: "Go" });
  });

  it("clears a failed run's error when the card changes", async () => {
    const service = createService({
      mergePullRequest: vi.fn(),
      startThread: vi.fn(async () => {
        throw new Error("model unavailable");
      }),
    });
    const todo = service.add({
      ...THREAD,
      input: { title: "Hand off", action: { type: "start_thread", prompt: "Go" } },
    }).todo;
    await service.runAction(todo.id);

    expect(service.update({ id: todo.id, action: { model: "gpt-6.1" } }).error).toBeUndefined();
  });

  it("refuses fields the card's action does not have, and a resolved card", () => {
    const service = createService();
    const merge = service.add({
      ...THREAD,
      input: { title: "Merge", action: { type: "merge_pull_request", pullRequest: "1" } },
    }).todo;
    const reminder = service.add({ ...THREAD, input: { title: "Remember" } }).todo;

    expect(() => service.update({ id: merge.id, action: { model: "gpt-6.1" } }))
      .toThrow("A merge card takes only pullRequest, not model.");
    expect(service.update({ id: merge.id, action: { pullRequest: "2" } }).action)
      .toEqual({ type: "merge_pull_request", pullRequest: "2" });
    expect(() => service.update({ id: reminder.id, action: { prompt: "x" } }))
      .toThrow(ThreadTodoError);
    service.resolve({ id: reminder.id, status: "done" });
    expect(() => service.update({ id: reminder.id, title: "Again" }))
      .toThrow(expect.objectContaining({ code: "conflict" }));
  });

  it("finds only the calling thread's cards to update", () => {
    const service = createService();
    const todo = service.add({ ...THREAD, input: { key: "k", title: "Mine" } }).todo;

    expect(service.findForThread({ ...THREAD, key: "k" }).id).toBe(todo.id);
    expect(() => service.findForThread({ backend: "codex", threadId: "thread-b", id: todo.id }))
      .toThrow(expect.objectContaining({ code: "not_found" }));
  });

  it("refuses to resolve a card while its action runs", async () => {
    let finishStart: () => void = () => undefined;
    const service = createService({
      mergePullRequest: vi.fn(),
      startThread: vi.fn(() => new Promise<{ backend: "codex"; threadId: string }>((resolve) => {
        finishStart = () => resolve({ backend: "codex", threadId: "child" });
      })),
    });
    const todo = service.add({
      ...THREAD,
      input: { title: "Hand off", action: { type: "start_thread", prompt: "Go" } },
    }).todo;

    const run = service.runAction(todo.id);
    expect(() => service.resolve({ id: todo.id, status: "dismissed" }))
      .toThrow(expect.objectContaining({ code: "conflict" }));
    finishStart();
    await expect(run).resolves.toMatchObject({ status: "done", result: "Started thread" });
  });

  it("lets a thread resolve only its own cards", () => {
    const service = createService();
    const todo = service.add({ ...THREAD, input: { key: "k", title: "Mine" } }).todo;

    expect(() => service.resolveFromThread({
      backend: "codex",
      threadId: "thread-b",
      id: todo.id,
      status: "done",
    })).toThrow(ThreadTodoError);
    expect(service.resolveFromThread({ ...THREAD, key: "k", status: "done" }).status)
      .toBe("done");
  });

  it("records a card the thread claimed to do here", () => {
    const service = createService();
    service.add({ ...THREAD, input: { key: "k", title: "Mine" } });
    expect(service.resolveFromThread({ ...THREAD, key: "k", status: "done", resolution: "sent_here" }))
      .toMatchObject({ status: "done", result: "Sent to this thread" });
  });

  it("marks a merge done with its result and keeps a failed handoff open with the error", async () => {
    const runners: ThreadTodoActionRunners = {
      mergePullRequest: vi.fn(async () => ({ summary: "Squash-merged #42" })),
      startThread: vi.fn(async () => {
        throw new Error("backend unavailable");
      }),
    };
    const service = createService(runners);
    const merge = service.add({
      ...THREAD,
      cwd: "/repo",
      input: {
        title: "Merge",
        action: { type: "merge_pull_request", pullRequest: "42" },
      },
    }).todo;
    const handoff = service.add({
      ...THREAD,
      input: {
        title: "Hand off",
        action: { type: "start_thread", prompt: "Carry on", workMode: "worktree" },
      },
    }).todo;

    await expect(service.runAction(merge.id)).resolves.toMatchObject({
      status: "done",
      result: "Squash-merged #42",
    });
    expect(runners.mergePullRequest).toHaveBeenCalledWith({
      sourceBackend: "codex", sourceThreadId: THREAD.threadId,
      cwd: "/repo",
      pullRequest: "42",
      method: "squash",
    });

    const failed = await service.runAction(handoff.id);
    expect(failed).toMatchObject({ status: "open", error: "backend unavailable" });
    await expect(service.runAction(merge.id))
      .rejects.toMatchObject({ code: "conflict" });
  });

  it("records a handoff's started thread", async () => {
    const service = createService({
      mergePullRequest: vi.fn(),
      startThread: vi.fn(async () => ({ backend: "codex" as const, threadId: "child" })),
    });
    const todo = service.add({
      ...THREAD,
      input: { title: "Hand off", action: { type: "start_thread", prompt: "Go" } },
    }).todo;

    const ended = await service.runAction(todo.id);
    expect(ended).toMatchObject({
      status: "done",
      result: "Started thread",
      startedThread: { backend: "codex", threadId: "child" },
    });
    expect(new ThreadTodoStore(db).get(todo.id)?.startedThread)
      .toEqual({ backend: "codex", threadId: "child" });
  });

  it.each(["界", "🚀"])("keeps a %s setup failure within the receipt label budget", async character => {
    const service = createService({
      mergePullRequest: vi.fn(),
      startThread: async () => ({ backend: "codex", threadId: "child", setupFailure: "x" + character.repeat(400) }),
    });
    const { todo } = service.add({ ...THREAD, input: {
      title: "Hand off", action: { type: "start_thread", prompt: "Go" },
    } });
    const { startedThread } = await service.runAction(todo.id);
    const count = Math.min(Math.floor(499 / character.length), Math.floor(1023 / Buffer.byteLength(character)));
    expect(startedThread).toMatchObject({ threadId: "child", setupFailure: "x" + character.repeat(count) });
  });

  it("records a started thread whose environment setup failed, capped", async () => {
    const service = createService({
      mergePullRequest: vi.fn(),
      startThread: vi.fn(async () => ({
        backend: "codex" as const, threadId: "child", setupFailure: `  setup exited 1 ${"x".repeat(600)}`,
      })),
    });
    const todo = service.add({
      ...THREAD,
      input: { title: "Hand off", action: { type: "start_thread", prompt: "Go" } },
    }).todo;

    const ended = await service.runAction(todo.id);
    expect(ended).toMatchObject({
      status: "done",
      result: "Started thread. Its environment setup failed",
    });
    const stored = new ThreadTodoStore(db).get(todo.id)?.startedThread;
    expect(stored?.setupFailure?.startsWith("setup exited 1")).toBe(true);
    expect(stored?.setupFailure).toHaveLength(THREAD_TODO_SETUP_FAILURE_MAX_LENGTH);
  });

  it("refuses to run a review card, which runs in the composer", async () => {
    const service = createService({ mergePullRequest: vi.fn(), startThread: vi.fn() });
    const todo = service.add({
      ...THREAD,
      input: { title: "Review", action: { type: "start_review" } },
    }).todo;
    await expect(service.runAction(todo.id))
      .rejects.toMatchObject({ code: "invalid_arguments" });
  });

  it("dismisses a thread's open cards together", () => {
    const service = createService();
    service.add({ ...THREAD, input: { title: "One" } });
    service.add({ ...THREAD, input: { title: "Two" } });
    service.add({ backend: "codex", threadId: "thread-b", input: { title: "Other" } });
    events = [];

    service.dismissOpenForThread(THREAD);

    expect(service.list({ status: "open" }).map((todo) => todo.threadId)).toEqual(["thread-b"]);
    expect(events).toEqual([{ at: 1_000, ...THREAD }]);
  });

  it("costs one commit per card raised or resolved", async () => {
    const service = createService();
    const { writes } = await measureSqliteWrites(() => {
      const todo = service.add({ ...THREAD, input: { key: "review", title: "Ready" } }).todo;
      service.add({ ...THREAD, input: { key: "review", title: "Ready again" } });
      service.resolve({ id: todo.id, status: "done" });
    });
    expectSqliteWriteBudget({
      note: "one card raised, updated in place by key, then resolved: one commit each (~11 KB), none per turn or event; ~0.55 MB/day at 50 card operations",
      scenario: "thread-todo-add-update-resolve",
      writes,
    });
  });

  it("costs one commit to remember a merge method and none to repeat it", async () => {
    const store = new ThreadTodoStore(db);
    const { writes } = await measureSqliteWrites(() => {
      store.setProjectMergeMethod({ directoryKey: SNAP.key, method: "rebase", now: 1 });
      store.setProjectMergeMethod({ directoryKey: SNAP.key, method: "rebase", now: 2 });
    });
    expectSqliteWriteBudget({
      note: "a merge method picked on a card, then picked again: one upsert, and the unchanged repeat writes nothing; only on an explicit menu pick",
      scenario: "thread-todo-remember-merge-method",
      writes,
    });
  });

  it("stores the operator's Access pick in one commit, and none when the card already says it", async () => {
    const service = createService();
    const todo = service.add({
      ...THREAD,
      input: { title: "Hand off", action: { type: "start_thread", prompt: "Go", executionMode: "default" } },
    }).todo;
    const pick = { id: todo.id, executionMode: "full-access" as const, nativeAccessMode: { backend: "acp:kimi" as const, id: "yolo" } };
    const { writes } = await measureSqliteWrites(() => {
      service.setAccess(pick);
      service.setAccess(pick);
    });
    expect(service.get(todo.id)?.action).toEqual({
      type: "start_thread", prompt: "Go", executionMode: "full-access", nativeAccessMode: { backend: "acp:kimi", id: "yolo" },
    });
    expectSqliteWriteBudget({
      note: "one Access pick on a start card, then the same pick again: one commit rewriting the card's action, "
        + "and the unchanged repeat opens no transaction; only on an operator menu pick, ~0.4 MB/day at 100 picks",
      scenario: "thread-todo-set-access",
      writes,
    });
  });

  it("drops the operator's agent-mode pick when an agent names another access, and keeps it otherwise", () => {
    const service = createService();
    const todo = service.add({
      ...THREAD,
      input: { title: "Hand off", action: { type: "start_thread", prompt: "Go" } },
    }).todo;
    service.setAccess({ id: todo.id, executionMode: "default", nativeAccessMode: { backend: "acp:antigravity", id: "plan" } });
    service.update({ id: todo.id, action: { model: "gemini-3" } });
    expect(service.get(todo.id)?.action).toMatchObject({ nativeAccessMode: { backend: "acp:antigravity", id: "plan" } });
    service.update({ id: todo.id, action: { executionMode: "full-access" } });
    const action = service.get(todo.id)?.action;
    expect(action).toMatchObject({ executionMode: "full-access" });
    expect(action && "nativeAccessMode" in action).toBe(false);
  });

  it("refuses a start whose agent-mode pick changed after the operator saw the card", async () => {
    const startThread = vi.fn(async () => ({ backend: "codex" as const, threadId: "child" }));
    const service = createService({ startThread, mergePullRequest: vi.fn() } as unknown as ThreadTodoActionRunners);
    const todo = service.add({
      ...THREAD,
      input: { title: "Hand off", action: { type: "start_thread", prompt: "Go" } },
    }).todo;
    service.setAccess({ id: todo.id, executionMode: "auto", nativeAccessMode: { backend: "acp:antigravity", id: "auto" } });
    await expect(service.runAction(todo.id, { seenExecutionMode: "auto", seenNativeAccessMode: "acp:antigravity plan" }))
      .rejects.toThrow("This card's access changed after you saw it.");
    expect(startThread).not.toHaveBeenCalled();
    await service.runAction(todo.id, { seenExecutionMode: "auto", seenNativeAccessMode: "acp:antigravity auto" });
    expect(startThread).toHaveBeenCalledTimes(1);
  });

  it("costs one commit to edit a card", async () => {
    const service = createService();
    const todo = service.add({
      ...THREAD,
      input: { title: "Hand off", action: { type: "start_thread", prompt: "Go" } },
    }).todo;
    const { writes } = await measureSqliteWrites(() => {
      service.update({
        id: todo.id,
        action: { model: "gpt-6.1-sol", reasoningEffort: "xhigh", executionMode: "auto" },
      });
    });
    expectSqliteWriteBudget({
      note: "one card edited by update_todo: one commit, only when a thread is asked to change a card",
      scenario: "thread-todo-edit",
      writes,
    });
  });

  it("raises a card with steps and keeps them, with their ticks, in the row", () => {
    const service = createService();
    const { todo } = service.add({
      ...THREAD,
      input: { title: "Land the release", items: ["Run the tests", "Update the docs"] },
    });
    expect(todo.items).toEqual([
      { id: "todo-2", text: "Run the tests", checked: false },
      { id: "todo-3", text: "Update the docs", checked: false },
    ]);

    clock = 2_000;
    const ticked = service.setItemsChecked({ id: todo.id, check: ["todo-3"], uncheck: [] });
    expect(ticked.items?.map((item) => item.checked)).toEqual([false, true]);
    expect(ticked.updatedAt).toBe(2_000);
    expect(events).toHaveLength(2);

    expect(new ThreadTodoStore(db).get(todo.id)?.items).toEqual([
      { id: "todo-2", text: "Run the tests", checked: false },
      { id: "todo-3", text: "Update the docs", checked: true },
    ]);
    // A card without steps carries no items field at all.
    expect(service.add({ ...THREAD, input: { title: "Plain" } }).todo).not.toHaveProperty("items");
  });

  it("reads malformed stored steps as no steps", () => {
    const service = createService();
    const { todo } = service.add({ ...THREAD, input: { title: "Steps", items: ["One"] } });
    db.raw.prepare("UPDATE thread_todos SET items_json = ? WHERE todo_id = ?")
      .run('[{"id":"x","text":"Bad"},"nope"', todo.id);
    expect(new ThreadTodoStore(db).get(todo.id)).not.toHaveProperty("items");
    db.raw.prepare("UPDATE thread_todos SET items_json = ? WHERE todo_id = ?")
      .run('[{"id":"x","text":"Bad"},{"id":"y","text":"Good","checked":true}]', todo.id);
    expect(new ThreadTodoStore(db).get(todo.id)?.items).toEqual([
      { id: "y", text: "Good", checked: true },
    ]);
  });

  it("merges re-added steps by text, keeping each unchanged step's id and tick", () => {
    const service = createService();
    const { todo } = service.add({
      ...THREAD,
      input: { key: "release", title: "Release", items: ["Tests", "Docs", "Notes"] },
    });
    service.setItemsChecked({ id: todo.id, check: ["todo-2", "todo-4"], uncheck: [] });

    const reraised = service.add({
      ...THREAD,
      input: { key: "release", title: "Release v2", items: ["Notes", "Tests", "Screenshots"] },
    });
    expect(reraised.created).toBe(false);
    expect(reraised.todo.items).toEqual([
      { id: "todo-4", text: "Notes", checked: true },
      { id: "todo-2", text: "Tests", checked: true },
      { id: "todo-5", text: "Screenshots", checked: false },
    ]);

    // Leaving items out keeps the steps; an empty list clears them.
    const kept = service.add({ ...THREAD, input: { key: "release", title: "Release v3" } });
    expect(kept.todo.items).toHaveLength(3);
    const cleared = service.add({
      ...THREAD,
      input: { key: "release", title: "Release v4", items: [] },
    });
    expect(cleared.todo).not.toHaveProperty("items");
  });

  it("refuses Done while steps are open, naming them, unless the override is given", () => {
    const service = createService();
    const { todo } = service.add({
      ...THREAD,
      input: { key: "ship", title: "Ship", items: ["Tests", "Docs", "Notes"] },
    });
    service.setItemsChecked({ id: todo.id, check: ["todo-2"], uncheck: [] });

    const refusal = (() => {
      try {
        service.resolveFromThread({ ...THREAD, key: "ship", status: "done" });
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(refusal).toBeInstanceOf(ThreadTodoError);
    expect(refusal).toMatchObject({ code: "open_items" });
    expect((refusal as Error).message).toContain('2 unchecked steps: "Docs" (todo-3), "Notes" (todo-4)');
    expect(service.list({ status: "open" })).toHaveLength(1);

    expect(service.resolve({ id: todo.id, status: "done", allowOpenItems: true }))
      .toMatchObject({ status: "done" });
    // Undo reopens it with its steps as they were.
    expect(service.resolve({ id: todo.id, status: "open" }).items?.map((item) => item.checked))
      .toEqual([true, false, false]);
    // Dismiss never asks.
    expect(service.resolve({ id: todo.id, status: "dismissed" }).status).toBe("dismissed");
  });

  it("marks a card done once its last step is checked, and only when asked", () => {
    const service = createService();
    const { todo } = service.add({ ...THREAD, input: { title: "Two steps", items: ["A", "B"] } });
    const allChecked = service.setItemsChecked({
      id: todo.id,
      check: ["todo-2", "todo-3"],
      uncheck: [],
    });
    expect(allChecked.status).toBe("open");
    expect(service.resolve({ id: todo.id, status: "done" }).status).toBe("done");
  });

  it("refuses to run an action while steps are open, unless the override is given", async () => {
    const mergePullRequest = vi.fn(async () => ({ summary: "Merged #42" }));
    const service = createService({ mergePullRequest, startThread: vi.fn() });
    const { todo } = service.add({
      ...THREAD,
      input: {
        title: "Merge",
        items: ["CI green"],
        action: { type: "merge_pull_request", pullRequest: "42" },
      },
    });

    await expect(service.runAction(todo.id)).rejects.toMatchObject({ code: "open_items" });
    expect(mergePullRequest).not.toHaveBeenCalled();
    // A card with nothing to run says so first, not that its steps are open.
    const reminder = service.add({ ...THREAD, input: { title: "Steps", items: ["A"] } }).todo;
    await expect(service.runAction(reminder.id)).rejects.toMatchObject({ code: "invalid_arguments" });
    await expect(service.runAction(todo.id, { allowOpenItems: true }))
      .resolves.toMatchObject({ status: "done", result: "Merged #42" });
  });

  it("starts a thread past its own open steps, but not past an open prerequisite", async () => {
    const startThread = vi.fn(async () => ({ backend: "codex" as const, threadId: "child" }));
    const service = createService({ mergePullRequest: vi.fn(), startThread });
    const { todo } = service.add({
      ...THREAD,
      input: {
        title: "Build it",
        items: ["Implement", "Test"],
        prerequisites: ["Clone the repository"],
        action: { type: "start_thread", prompt: "Go" },
      },
    });
    // Prerequisites come first, and are stored as such.
    expect(service.list({ status: "open" })[0]?.items).toEqual([
      { id: "todo-2", text: "Clone the repository", checked: false, prerequisite: true },
      { id: "todo-3", text: "Implement", checked: false },
      { id: "todo-4", text: "Test", checked: false },
    ]);

    const refusal = await service.runAction(todo.id).catch((error: unknown) => error);
    expect(refusal).toMatchObject({ code: "open_items" });
    expect((refusal as Error).message)
      .toContain('1 unchecked prerequisite: "Clone the repository" (todo-2)');
    expect(startThread).not.toHaveBeenCalled();

    service.setItemsChecked({ id: todo.id, check: ["todo-2"], uncheck: [] });
    // The steps are the new thread's plan: they go along unchecked.
    await expect(service.runAction(todo.id))
      .resolves.toMatchObject({ status: "done", startedThread: { threadId: "child" } });
  });

  it("marks a start_thread card done with only its own steps open", () => {
    const service = createService();
    const { todo } = service.add({
      ...THREAD,
      input: {
        title: "Build it",
        items: ["Implement"],
        action: { type: "start_thread", prompt: "Go" },
      },
    });
    expect(service.resolve({ id: todo.id, status: "done", resolution: "sent_here" }).status)
      .toBe("done");
  });

  it("merges prerequisites and steps separately when a card is restated", () => {
    const service = createService();
    const { todo } = service.add({
      ...THREAD,
      input: {
        key: "build",
        title: "Build it",
        items: ["Implement"],
        prerequisites: ["Clone"],
        action: { type: "start_thread", prompt: "Go" },
      },
    });
    service.setItemsChecked({ id: todo.id, check: ["todo-2", "todo-3"], uncheck: [] });

    // Restating only the steps keeps the ticked prerequisite.
    const restated = service.add({
      ...THREAD,
      input: {
        key: "build",
        title: "Build it",
        items: ["Implement", "Document"],
        action: { type: "start_thread", prompt: "Go" },
      },
    }).todo;
    expect(restated.items).toEqual([
      { id: "todo-2", text: "Clone", checked: true, prerequisite: true },
      { id: "todo-3", text: "Implement", checked: true },
      { id: "todo-4", text: "Document", checked: false },
    ]);

    // A step text moved to the prerequisites is a new prerequisite.
    const updated = service.update({ id: todo.id, prerequisites: ["Clone", "Implement"] });
    expect(updated.items).toEqual([
      { id: "todo-2", text: "Clone", checked: true, prerequisite: true },
      { id: "todo-5", text: "Implement", checked: false, prerequisite: true },
      { id: "todo-3", text: "Implement", checked: true },
      { id: "todo-4", text: "Document", checked: false },
    ]);
    expect(service.update({ id: todo.id, prerequisites: [] }).items?.map((item) => item.text))
      .toEqual(["Implement", "Document"]);
  });

  it("restates and ticks steps through update, and refuses ids it does not have", () => {
    const service = createService();
    const { todo } = service.add({ ...THREAD, input: { title: "Steps", items: ["A", "B"] } });

    const updated = service.update({ id: todo.id, items: ["B", "C"], check: ["todo-3"] });
    expect(updated.items).toEqual([
      { id: "todo-3", text: "B", checked: true },
      { id: "todo-4", text: "C", checked: false },
    ]);
    expect(updated.title).toBe("Steps");

    expect(() => service.update({ id: todo.id, check: ["todo-2"] }))
      .toThrow(expect.objectContaining({ code: "invalid_arguments" }));
    expect(() => service.setItemsChecked({ id: todo.id, check: ["todo-4"], uncheck: ["todo-4"] }))
      .toThrow(expect.objectContaining({ code: "invalid_arguments" }));
    expect(service.update({ id: todo.id, uncheck: ["todo-3"] }).items?.[0]?.checked).toBe(false);

    service.resolve({ id: todo.id, status: "dismissed" });
    expect(() => service.setItemsChecked({ id: todo.id, check: ["todo-3"], uncheck: [] }))
      .toThrow(expect.objectContaining({ code: "conflict" }));
  });

  it("lets a step be ticked while the card's action runs", async () => {
    let finish: (value: { summary: string }) => void = () => undefined;
    const mergePullRequest = vi.fn(() => new Promise<{ summary: string }>((resolve) => {
      finish = resolve;
    }));
    const service = createService({ mergePullRequest, startThread: vi.fn() });
    const { todo } = service.add({
      ...THREAD,
      input: {
        title: "Merge",
        items: ["Announce it"],
        action: { type: "merge_pull_request", pullRequest: "42" },
      },
    });
    const run = service.runAction(todo.id, { allowOpenItems: true });
    expect(service.update({ id: todo.id, check: ["todo-2"] }).items?.[0]?.checked).toBe(true);
    expect(() => service.update({ id: todo.id, title: "Renamed" }))
      .toThrow(expect.objectContaining({ code: "conflict" }));
    finish({ summary: "Merged #42" });
    await expect(run).resolves.toMatchObject({ status: "done", items: [{ checked: true }] });
  });

  it("costs one commit to tick a step and none to tick it again", async () => {
    const service = createService();
    const { todo } = service.add({
      ...THREAD,
      input: { title: "Steps", items: ["Run the tests", "Update the docs", "Attach screenshots"] },
    });
    const { writes } = await measureSqliteWrites(() => {
      service.setItemsChecked({ id: todo.id, check: ["todo-2"], uncheck: [] });
      service.setItemsChecked({ id: todo.id, check: ["todo-2"], uncheck: [] });
    });
    expectSqliteWriteBudget({
      note: "one checklist step ticked, then ticked again: one commit rewriting the card's "
        + "unindexed items_json (~4 KB), and the unchanged repeat opens no transaction; only "
        + "on an operator click or an agent's update_todo check, ~0.2 MB/day at 50 ticks, "
        + "~0.8 MB/day at 200",
      scenario: "thread-todo-check-step",
      writes,
    });
  });
  it("remembers successful dispatches per raising thread and records separate dispatch recents", async () => {
    const source = { backend: "codex" as const, model: "sol", reasoningEffort: "high" };
    const picked = { backend: "claude" as const, model: "opus", reasoningEffort: "high" };
    const startThread = vi.fn(async (request: Parameters<ThreadTodoActionRunners["startThread"]>[0]) => ({
      backend: request.modelSettings?.backend ?? "codex", threadId: "child",
      dispatchSettings: { settings: request.modelSettings ?? source, source },
    }));
    const service = createService({ startThread, mergePullRequest: vi.fn() });
    service.setDispatchSettingsReader(async (identity) => ({ thread: { ...source, backend: identity.backend } }));
    const add = (threadId = THREAD.threadId) => service.add({ ...THREAD, threadId,
      input: { title: "Build it", action: { type: "start_thread", prompt: "Build it" } },
    }).todo;
    await service.runAction(add().id);
    expect(new ThreadTodoStore(db).getThreadModelSettings(THREAD.backend, THREAD.threadId)).toBeUndefined();
    expect(listModelSettingsRecents(db, "todo-dispatch")).toEqual([]);
    await service.runAction(add().id, { modelSettings: picked });
    const following = add();
    const other = add("thread-b");
    const projected = await service.withDispatchDefaults([following, other]);
    expect(projected[0]?.dispatchDefaults).toEqual({ thread: source, lastDispatch: picked });
    expect(projected[1]?.dispatchDefaults?.lastDispatch).toBeUndefined();
    await service.runAction(following.id);
    expect(startThread).toHaveBeenLastCalledWith(expect.objectContaining({ modelSettings: picked }));
    expect(listModelSettingsRecents(db, "todo-dispatch")).toEqual([picked]);
    expect(listModelSettingsRecents(db, "review")).toEqual([]);
    // Resetting to the source is remembered too, so the old override stays gone.
    await service.runAction(add().id, { modelSettings: source });
    expect(new ThreadTodoStore(db).getThreadModelSettings(THREAD.backend, THREAD.threadId)).toEqual(source);
  });

  it("leaves memory and recents unchanged on failure and on a peer start", async () => {
    const picked = { backend: "claude" as const, model: "opus" };
    const startThread = vi.fn(async () => { throw new Error("Unavailable"); });
    const startThreadOnInstance = vi.fn(async (_request: unknown) => ({ backend: "codex" as const, threadId: "peer-child" }));
    const service = createService({ startThread, startThreadOnInstance, mergePullRequest: vi.fn() });
    const { todo } = service.add({ ...THREAD, input: { title: "Build it", action: { type: "start_thread", prompt: "Build it" } } });
    expect((await service.runAction(todo.id, { modelSettings: picked })).error).toBe("Unavailable");
    expect(new ThreadTodoStore(db).getThreadModelSettings(THREAD.backend, THREAD.threadId)).toBeUndefined();
    expect(listModelSettingsRecents(db, "todo-dispatch")).toEqual([]);
    await service.runAction(todo.id, { startOnInstanceId: "peer", modelSettings: picked });
    // The pick was made against the peer's catalog, so it goes along; it
    // does not become this thread's memory, which is for starts here.
    expect(startThreadOnInstance.mock.calls[0]?.[0]).toMatchObject({ modelSettings: picked });
    expect(new ThreadTodoStore(db).getThreadModelSettings(THREAD.backend, THREAD.threadId)).toBeUndefined();
    expect(listModelSettingsRecents(db, "todo-dispatch")).toEqual([]);
  });

  it("passes the operator's Where, environment and speed to either start, and no remembered model to a peer", async () => {
    const remembered = { backend: "claude" as const, model: "opus" };
    const startThread = vi.fn(async (request: Parameters<ThreadTodoActionRunners["startThread"]>[0]) => ({
      backend: "codex" as const, threadId: "child",
      dispatchSettings: { settings: request.modelSettings ?? remembered, source: { backend: "codex" as const } },
    }));
    const startThreadOnInstance = vi.fn(async (_request: unknown) => ({ backend: "codex" as const, threadId: "peer-child" }));
    const service = createService({ startThread, startThreadOnInstance, mergePullRequest: vi.fn() });
    const add = () => service.add({ ...THREAD, input: { title: "Build it", action: { type: "start_thread", prompt: "Build it" } } }).todo;
    const first = add();
    await service.runAction(first.id, { modelSettings: remembered });
    expect(startThread).toHaveBeenLastCalledWith(expect.objectContaining({
      todo: { id: first.id, title: "Build it" },
    }));
    const choices = { workMode: "worktree" as const, environment: "ci", speed: "fast" as const };
    await service.runAction(add().id, choices);
    expect(startThread).toHaveBeenLastCalledWith(expect.objectContaining({ ...choices, modelSettings: remembered }));
    await service.runAction(add().id, { startOnInstanceId: "peer", ...choices });
    expect(startThreadOnInstance).toHaveBeenLastCalledWith(expect.objectContaining({ instanceId: "peer", ...choices }));
    expect(startThreadOnInstance.mock.lastCall?.[0]).not.toHaveProperty("modelSettings");
  });

  it("budgets one changed preference and recent with no repeat preference writes", async () => {
    const store = new ThreadTodoStore(db);
    const source = { backend: "codex" as const, model: "sol", reasoningEffort: "high" };
    const settings = { backend: "claude" as const, model: "opus", reasoningEffort: "high" };
    const { writes } = await measureSqliteWrites(async () => {
      store.rememberDispatch(THREAD.backend, THREAD.threadId, source, source);
      store.rememberDispatch(THREAD.backend, THREAD.threadId, settings, source);
      for (let i = 0; i < 100; i++) store.setThreadModelSettings(THREAD.backend, THREAD.threadId, settings);
    });
    expectSqliteWriteBudget({ scenario: "todo-dispatch-model-preference",
      note: "One changed dispatch: preference and recent in one commit; default start and 100 identical preference writes cost zero.", writes });
    expect(writes.commits).toBe(1);
  });

  describe("plan cards for started threads", () => {
    const CHILD = { backend: "codex" as const, threadId: "child" };
    const addHandoff = (service: ThreadTodoService, overrides: { title?: string; items?: string[] } = {}) =>
      service.add({
        ...THREAD,
        input: {
          title: "Finish the smoke test",
          prerequisites: ["Clone atlas"],
          ...(overrides.items ? { items: overrides.items } : {}),
          action: { type: "start_thread", prompt: "Finish it", ...(overrides.title ? { title: overrides.title } : {}) },
        },
      }).todo;

    it("sends the start card's plain steps, not its prerequisites, to the start", async () => {
      const startThread = vi.fn(async (_request: Parameters<ThreadTodoActionRunners["startThread"]>[0]) => CHILD);
      const service = createService({ startThread, mergePullRequest: vi.fn() });
      const todo = addHandoff(service, { title: "Windows smoke test", items: ["Run lint", "Capture screenshots"] });
      await service.runAction(todo.id, { allowOpenItems: true });
      expect(startThread.mock.lastCall?.[0].plan).toEqual({
        title: "Windows smoke test",
        items: ["Run lint", "Capture screenshots"],
      });
      // Without a thread title, the card's own names the plan.
      const untitled = addHandoff(service, { items: ["Run lint"] });
      await service.runAction(untitled.id, { allowOpenItems: true });
      expect(startThread.mock.lastCall?.[0].plan?.title).toBe("Finish the smoke test");
    });

    it("sends no plan for a card without plain steps, on either start", async () => {
      const startThread = vi.fn(async (_request: Parameters<ThreadTodoActionRunners["startThread"]>[0]) => CHILD);
      const startThreadOnInstance = vi.fn(async (_request: Parameters<NonNullable<ThreadTodoActionRunners["startThreadOnInstance"]>>[0]) => CHILD);
      const service = createService({ startThread, startThreadOnInstance, mergePullRequest: vi.fn() });
      await service.runAction(addHandoff(service).id, { allowOpenItems: true });
      expect(startThread.mock.lastCall?.[0]).not.toHaveProperty("plan");
      await service.runAction(addHandoff(service, { items: ["Run lint"] }).id,
        { allowOpenItems: true, startOnInstanceId: "peer" });
      expect(startThreadOnInstance.mock.lastCall?.[0].plan).toEqual({ title: "Finish the smoke test", items: ["Run lint"] });
    });

    it("raises the plan as the new thread's own unchecked reminder, keyed plan", () => {
      const service = createService();
      const todo = service.raisePlan({
        ...CHILD,
        cwd: "/worktrees/atlas",
        sourceProject: AGENT,
        plan: { title: "Windows smoke test", items: ["Run lint", "Capture screenshots"] },
      });
      expect(todo).toMatchObject({
        ...CHILD,
        key: "plan",
        kind: "reminder",
        status: "open",
        title: "Plan: Windows smoke test",
        cwd: "/worktrees/atlas",
        sourceProject: AGENT,
        items: [
          { text: "Run lint", checked: false },
          { text: "Capture screenshots", checked: false },
        ],
      });
      expect(todo.detail).toBeTruthy();
      expect(todo).not.toHaveProperty("action");
      expect(events.at(-1)).toMatchObject(CHILD);
      // The thread owns it: it ticks the steps by key, as update_todo does.
      const step = todo.items![0]!.id;
      expect(service.findForThread({ ...CHILD, key: "plan" }).id).toBe(todo.id);
      expect(service.update({ id: todo.id, check: [step] }).items?.[0]?.checked).toBe(true);
    });

    it("merges a repeated plan into the open card, keeping ticks", () => {
      const service = createService();
      const plan = { title: "Smoke test", items: ["Run lint", "Capture screenshots"] };
      const first = service.raisePlan({ ...CHILD, plan });
      service.update({ id: first.id, check: [first.items![0]!.id] });
      const again = service.raisePlan({ ...CHILD, plan });
      expect(again.id).toBe(first.id);
      expect(again.items?.map((item) => item.checked)).toEqual([true, false]);
      expect(service.list({ ...CHILD, status: "open" })).toHaveLength(1);
    });

    it("keeps a long title within the card's limit", () => {
      const service = createService();
      const todo = service.raisePlan({ ...CHILD, plan: { title: "x".repeat(THREAD_TODO_TITLE_MAX_LENGTH), items: ["Go"] } });
      expect(todo.title).toHaveLength(THREAD_TODO_TITLE_MAX_LENGTH);
      expect(todo.title.startsWith("Plan: x")).toBe(true);
      expect(todo.title.endsWith("…")).toBe(true);
    });

    it.each(["start_thread", "send_message"] as const)("budgets a start with a plan from a %s proposal", async (proposal) => {
      const service = createService();
      service.setRunners({
        mergePullRequest: vi.fn(),
        // As the runtime's runner does: the plan card goes up before the
        // new thread's first turn.
        startThread: async (request) => {
          if (request.plan) service.raisePlan({ ...CHILD, plan: request.plan });
          return CHILD;
        },
      });
      const { todo } = service.add({ ...THREAD, input: {
        title: "Finish the smoke test",
        items: ["Run Windows lint, tests and a build", "Capture screenshots", "Attach the evidence"],
        action: proposal === "send_message"
          ? { type: "send_message", target: THREAD, prompt: "Finish it" }
          : { type: "start_thread", prompt: "Finish it" },
      } });
      const { writes } = await measureSqliteWrites(async () => {
        await service.runAction(todo.id, { allowOpenItems: true, startNewThread: proposal === "send_message" });
      });
      expectSqliteWriteBudget({
        note: "one Start thread from a card with a 3-step plan: one commit for the new thread's "
          + "plan card and one for marking the start card done; only on an operator's Start click, "
          + "never per turn or event; ~24 KB WAL per start, ~1.2 MB/day at 50 starts, half of it the plan card",
        scenario: "thread-todo-start-with-plan",
        writes,
      });
      expect(service.list({ ...CHILD, status: "open" })).toHaveLength(1);
    });
  });

  it("persists and updates expectedHeadSha, commitTitle, and commitMessage on merge_pull_request cards in place", async () => {
    const mergePullRequest = vi.fn(async () => ({ summary: "Merged #42" }));
    const service = createService({ mergePullRequest, startThread: vi.fn() });
    const sha1 = "a".repeat(40);
    const sha2 = "b".repeat(40);
    const first = service.add({
      ...THREAD,
      input: {
        key: "forge-merge:github:fixture/project#42",
        title: "Merge #42",
        action: {
          type: "merge_pull_request",
          pullRequest: "https://github.com/fixture/project/pull/42",
          expectedHeadSha: sha1,
          commitTitle: "fix: initial title",
        },
      },
    });
    expect(first.created).toBe(true);
    const second = service.add({
      ...THREAD,
      input: {
        key: "forge-merge:github:fixture/project#42",
        title: "Merge #42",
        action: {
          type: "merge_pull_request",
          pullRequest: "https://github.com/fixture/project/pull/42",
          expectedHeadSha: sha2,
          commitTitle: "fix: updated title",
          commitMessage: "Detailed body",
        },
      },
    });
    expect(second.created).toBe(false);
    expect(second.todo.id).toBe(first.todo.id);
    // Reload from SQLite to confirm round-trip preserves all merge action fields.
    const reloaded = service.get(first.todo.id);
    expect(reloaded?.action).toEqual({
      type: "merge_pull_request",
      pullRequest: "https://github.com/fixture/project/pull/42",
      expectedHeadSha: sha2,
      commitTitle: "fix: updated title",
      commitMessage: "Detailed body",
    });
    await service.runAction(first.todo.id, { mergeMethod: "squash" });
    expect(mergePullRequest).toHaveBeenCalledWith(expect.objectContaining({
      pullRequest: "https://github.com/fixture/project/pull/42",
      method: "squash",
      expectedHeadSha: sha2,
      commitTitle: "fix: updated title",
      commitMessage: "Detailed body",
    }));
  });
});
