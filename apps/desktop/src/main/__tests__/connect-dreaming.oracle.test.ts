import { expect, it, onTestFinished, vi } from "vitest";
import { factoryFeed } from "../federation/connect-factory";
import { dreamingFeed, type PhoneDreaming } from "../federation/connect-dreaming";
import { type ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { dreamingBatch } from "../workflows/dreaming-corrections";
import { dreamingCards } from "../workflows/dreaming-workflow";
import { connectOwnerPort } from "../federation/connect-owner";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { dreamingOffer } from "../thread-todos/dreaming-offer";
import { automationSavingsStorage, readPhoneDreaming } from "../storage/desktop-automation-savings";
import { ThreadTodoService, type ThreadTodoActionRunners } from "../thread-todos/thread-todo-service";
import { openInMemoryStateDb } from "./sqlite-test-utils";
import { operatorTodoItemKey } from "@pwragent/shared/contracts/operator-requests";
import { connectCallVersion, decodeInboxReply, encodeInboxCall } from "@pwragent/shared/contracts/pwf3-registry";
import { tuple, threadTodos, todoActionDispatch, fields } from "../../../../../packages/federation/relay/viewer";
import { link, thread, topology } from "./helpers/connect-topology";
import { connectPhone } from "./helpers/connect-phone";

const running = vi.hoisted(() => ({ service: undefined as unknown, contained: false }));
vi.mock("../owner-host", async importOriginal => ({
  ...await importOriginal<typeof import("../owner-host")>(),
  getOptionalOwnerHostServices: () => running.contained ? { runtimePolicy: {} } : undefined,
}));
vi.mock("../member-containment", async importOriginal => ({
  ...await importOriginal<typeof import("../member-containment")>(), localMemberRole: () => "contained",
}));
vi.mock("../thread-todos/thread-todo-runtime", () => ({ getThreadTodoService: () => running.service }));
vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));

const request = tuple(11, tuple("feed", "connect-factory"), undefined, 200);

it("requires both links to understand the Factory projection without changing ordinary to-dos", () => {
  expect(connectCallVersion("collection.read", tuple(11, tuple("feed", "connect")))).toBe(7);
  expect(connectCallVersion("collection.read", request)).toBe(20);
});

it("reads only visible open proposals and thread steps on the selected computer, even with colliding IDs", async () => {
  const { gateway, owners, reads } = await topology();
  for (const computer of [gateway, ...owners]) {
    const card = { backend: "codex", threadId: thread.id, kind: "handoff", title: computer.id, id: "card",
      key: "dream-build-" + "b".repeat(64), status: "open", updatedAt: 42, detail: "12 runs, 3 failures. Estimated savings $4.",
      sourceProject: { key: "/private/repo", path: "/private/repo", label: "Repo" }, targetProject: { key: "/private/dest", path: "/private/dest", label: "Dest" },
      action: { type: "start_thread", prompt: "private prompt", workMode: "worktree" } } as ThreadTodo;
    computer.owner.todos!.list = () => [card, { ...card, id: "other", key: "dream-build-lint" },
      { ...card, threadId: "hidden", id: "hidden" }, { ...card, id: "closed", status: "done" }];
    if (computer === gateway) continue;
    gateway.grants.set(computer.id, 3);
    computer.grants.set(gateway.id, 3);
    await link(gateway, computer, computer === owners[0] ? 20 : 18);
  }
  const { viewer } = await connectPhone(gateway, reads, 3n);
  for (const remote of [undefined, owners[0]!.id]) {
    const rows = (await viewer.read("collection.read", request, remote)).get(6) as Map<number, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.get(2)).toBe(remote ?? gateway.id);
    expect(rows[0]!.get(4)).toBe("Dest");
    expect(rows[0]!.get(6)).toContain("3 failures");
    expect(rows[0]!.get(7)).toBe("card");
    expect(JSON.stringify(rows, (_, value) => value instanceof Map ? Object.fromEntries(value) : typeof value === "bigint" ? Number(value) : value))
      .not.toMatch(/private/);
  }
  await expect(viewer.read("collection.read", request, owners[1]!.id)).rejects.toThrow();
  expect((await threadTodos(viewer, undefined, owners[1]!.id)).get(6)).toHaveLength(2);
});

// Exercise the production card store, gateway, Inbox review, prompt binding,
// receipt and resolve. Only the final provider launch is replaced.
it.each([false, true])("replays a repair once on its owner and keeps the visible child after setup failure = %s", async failed => {
  const db = openInMemoryStateDb();
  onTestFinished(() => { db.close(); });
  const service = new ThreadTodoService({ store: new ThreadTodoStore(db), now: () => 1000 });
  running.service = service;
  const startThread = vi.fn<ThreadTodoActionRunners["startThread"]>(async ({ claimBuilder }) => {
    claimBuilder!(targetProject);
    return { backend: "codex", threadId: "new", ...(failed && { setupFailure: "private setup log" }) };
  });
  service.setRunners({ startThread, mergePullRequest: vi.fn() });
  const targetProject = { key: "directory:/work/A", path: "/work/A", label: "Shop", kind: "directory" as const };
  const prompt = "Eliminate repeat checks. ".repeat(60);
  const actor = { backend: "codex" as const, threadId: thread.id };
  const card = { title: "Improve checks", key: "dream-build-" + "a".repeat(64), project: targetProject.key,
    detail: "Project · script · 19 sampled runs in 7 days · 3 linked threads · 6 failed · 2 with errors · 4 retried · 48200 tokens · Cost not measured",
    action: { type: "start_thread", workMode: "worktree", prompt, executionMode: "default" } } as const;
  const evidence = { projectKey: targetProject.key, source: "script", slug: "ci" };
  const { todo } = dreamingOffer.run({ actor, card, evidence }, () => service.add({ ...actor,
    sourceProject: { key: "source", path: "/work/source", label: "Source" }, targetProject, input: card }));
  db.setMeta("dreaming.scans", JSON.stringify([{ actor, at: Date.now(), projectKey: targetProject.key,
    sampled: false, open: [{ actor, todoId: todo.id, key: card.key }] }]));
  const port = connectOwnerPort({ onEvent: () => () => {} } as unknown as Parameters<typeof connectOwnerPort>[0],
    {} as Parameters<typeof connectOwnerPort>[1]);
  const { gateway, owners, reads } = await topology(undefined, undefined, () => ({
    dreaming: cards => readPhoneDreaming(cards, db), startsThroughViewer: port.startsThroughViewer, todos: port.todos, inbox: { ...port.inbox!, requests: () => ({ serverRequests: [], questions: [] }), dependencies: () => [] },
  }));
  const owner = owners[0]!;
  const inventory = await owner.owner.index(new AbortController().signal);
  const current = inventory.threads[0]!;
  owner.owner.index = async () => ({ ...inventory, directories: [{ ...inventory.directories![0]!, ...targetProject }],
    threads: [current, { ...current, id: "new", title: "Started builder" }] });
  gateway.grants.set(owner.id, 7);
  owner.grants.set(gateway.id, 7);
  await link(gateway, owner, 20);
  const { viewer } = await connectPhone(gateway, reads, 15n);
  running.contained = true;
  onTestFinished(() => { running.contained = false; });
  const limited = await viewer.read("collection.read", request, owner.id);
  const [blocked] = limited.get(6) as Map<number, unknown>[];
  expect(blocked!.get(8)).toBe("desktop");
  expect(blocked!.has(7)).toBe(false);
  running.contained = false;
  const page = await viewer.read("collection.read", request, owner.id);
  const [row] = page.get(6) as Map<number, unknown>[];
  expect(row!.get(7)).toBe(todo.id);
  const saved = async () => (await viewer.read("collection.read", dreaming, owner.id)).get(6) as Map<number, unknown>[];
  const before = await saved();
  expect(before.map(row => row.get(1))).toEqual(["scan", "repair"]);
  expect(before[0]!.get(13)).toBe(1);
  expect(before[1]!.get(6)).toBe(card.detail);
  expect(before[1]!.get(7)).toBe(todo.id);
  const item = fields(encodeInboxCall({ tag: "item", key: operatorTodoItemKey(todo.id) }));
  const detail = decodeInboxReply("item", await viewer.read("connect.inbox", item, owner.id)).todo!;
  expect(detail.prompt).toBe(prompt);
  expect(detail.todo.action?.label).toBe("Start repair");
  expect(detail.sections).toContainEqual({ kind: "fact", label: "Workspace", text: "New worktree" });
  expect(detail.sections).toContainEqual({ kind: "fact", label: "Access", text: "Default access" });
  expect(detail.sections).toContainEqual({ kind: "fact", label: "Provider", text: "Codex" });
  const dispatch = (n: number, digest: Uint8Array) => todoActionDispatch(owner.id, thread,
    "10000000-0000-4000-8000-00000000000" + n, Date.now(), todo.id, todo.updatedAt, "start_thread",
    tuple("default", "daybreakBlue", digest, "default", "none"));
  await expect(viewer.read("command.dispatch", await dispatch(1, new Uint8Array(32)), owner.id)).rejects.toThrow();
  expect(startThread).not.toHaveBeenCalled();
  const command = await dispatch(2, detail.promptHash!);
  await viewer.read("command.dispatch", command, owner.id);
  await viewer.read("command.dispatch", command, owner.id);
  expect(startThread).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    project: { key: targetProject.key, path: targetProject.path, label: targetProject.label }, crossProject: true, action: expect.objectContaining({ prompt, workMode: "worktree" }),
  }));
  expect(service.get(todo.id).status).toBe("done");
  const after = await saved();
  expect(after.map(row => row.get(1))).toEqual(["scan", "started"]);
  expect(after[0]!.get(13)).toBe(0);
  expect(after[1]!.get(15)).toEqual(tuple("new", "codex"));
  expect(after[1]!.get(8)).toBe(failed ? "failed" : "running");
  expect(after[1]!.get(6)).not.toContain("private");
  expect(after[1]!.get(5)).toBeGreaterThan(0);
  if (failed) {
    const prior = owner.owner.index;
    owner.owner.index = async signal => ({ ...await prior(signal), threads: [current] });
    expect((await saved()).map(item => item.get(1))).toEqual(["scan"]);
    return;
  }
  const ledger = automationSavingsStorage(db);
  const study = { id: todo.id, ...evidence, builderKey: card.key, metric: "failurePct" as const,
    startedAt: 1000, before: 30, beforeRuns: 20 };
  ledger.track(study);
  expect((await saved()).map(item => item.get(1))).toEqual(["scan", "measurement"]);
  ledger.finishStudies([{ ...study, after: 10, afterRuns: 30, status: "improved" }], Date.now());
  const measured = (await saved())[1]!;
  expect(measured.get(6)).toContain("30% (20 runs) → 10% (30 runs)");
  expect(measured.has(7)).toBe(false);
  expect((await viewer.read("collection.read", request, owner.id)).get(6)).toEqual([]);
});

it.each([
  ["uxHold", "Waiting for UX review"],
  ["quotaHold", "Waiting for quota"],
] as const)("projects %s without exposing the owner note or inventing a deadline", async (key, label) => {
  const now = Date.now();
  const run = {
    backend: "codex" as const, workflowId: "test", threadId: thread.id, done: [], resumedGates: [],
    updatedAt: now, running: { stepId: "review", startedAt: now, [key]: "/private/diagnostics" },
  };
  const { gateway, reads } = await topology(undefined, [], () => ({ factoryRuns: () => [run] }));
  const { viewer } = await connectPhone(gateway, reads, 3n);
  const rows = (await viewer.read("collection.read", request)).get(6) as Map<number, unknown>[];
  expect(rows.map(row => [row.get(6), row.get(8), row.has(10)])).toEqual([[label, "held", false]]);
});

it("projects a current hold and completed steps without another thread's state or raw log entries", async () => {
  const now = Date.now();
  const run = {
    backend: "codex" as const, workflowId: "test", threadId: thread.id, done: [], resumedGates: [],
    updatedAt: now, heldUntil: now + 60000, log: [
      { stepId: "test", stepLabel: "Checks", at: now - 10, event: "passed" as const, detail: "private output" },
      { stepId: "review", stepLabel: "Review", at: now, event: "note" as const, detail: "Waiting for budget · /private/diagnostics" },
    ],
  };
  const factoryRuns = vi.fn(() => [run, { ...run, threadId: "unlisted" }]);
  const { gateway, reads } = await topology(undefined, [], () => ({ factoryRuns }));
  const { viewer } = await connectPhone(gateway, reads, 3n);
  const rows = (await viewer.read("collection.read", request)).get(6) as Map<number, unknown>[];
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  expect([row.get(6), row.get(8), row.get(9), Number(row.get(10))]).toEqual([
    "Review · Waiting for budget", "held", ["Checks · passed", "Review · note"], run.heldUntil,
  ]);
  expect(factoryRuns).toHaveBeenCalledTimes(1);
  const older = await connectPhone(gateway, reads, 3n, undefined, true, 18);
  await expect(older.viewer.read("collection.read", request)).rejects.toThrow();
  expect(factoryRuns).toHaveBeenCalledTimes(1);
});

it("keeps generated script arguments and private failure diagnostics on the owner", async () => {
  const { cards } = await dreamingCards({ proposals: [
    { source: "script", slug: "ci", choice: "script_candidate", runs: 19, tokens: 48200, micros: 0 },
  ] }, { backend: "codex", threadId: thread.id }, {
    workflow: () => { throw Error("Unexpected lookup"); }, catalog: async () => undefined,
  });
  const draft = cards[0]!;
  expect(draft.detail).toContain("export default");
  const failed = { backend: "codex" as const, workflowId: "test", threadId: thread.id, done: [], resumedGates: [],
    updatedAt: 100, failed: { stepId: "verify", reason: "command output at /private/test", at: 99 } };
  const { gateway, reads } = await topology(undefined, [], () => ({ factoryRuns: () => [failed] }));
  gateway.owner.todos!.list = () => [{ ...draft, backend: "codex", id: "draft", kind: "handoff",
    threadId: thread.id, status: "open", updatedAt: 50 } as ThreadTodo];
  const { viewer } = await connectPhone(gateway, reads, 3n);
  const rows = (await viewer.read("collection.read", request)).get(6) as Map<number, unknown>[];
  expect(rows.map(row => row.get(6))).toEqual([
    "script · 19 sampled runs in 7 days · 0.00 USD · 48200 tokens.",
    "Step failed. Check the workflow on this computer for details.",
  ]);
});

const dreaming = tuple(11, tuple("feed", "connect-dreaming"), undefined, 200);

it("CONNECT 19 supports voice ending but refuses both Factory feeds on either link", async () => {
  const { gateway, owners, reads } = await topology();
  const owner = owners[0]!;
  gateway.grants.set(owner.id, 3);
  owner.grants.set(gateway.id, 3);
  await link(gateway, owner, 19);
  const older = await connectPhone(gateway, reads, 3n, undefined, true, 19);
  const current = await connectPhone(gateway, reads, 3n);
  for (const input of [request, dreaming]) {
    await expect(older.viewer.read("collection.read", input)).rejects.toThrow();
    await expect(current.viewer.read("collection.read", input, owner.id)).rejects.toThrow();
  }
  const rows = (await threadTodos(current.viewer, undefined, owner.id)).get(6) as Map<number, unknown>[];
  expect(rows.map(row => row.get(1))).toEqual(["card"]);
});

it("gates persisted Dreaming on both legs and never counts withheld cards as a clean zero", async () => {
  const actor = { backend: "codex" as const, threadId: thread.id };
  const hidden = { ...actor, threadId: "private" };
  const at = Date.now();
  const status = vi.fn(() => ({
    scans: [
      { at, actor, sampled: false, open: [{ key: "private", todoId: "secret", actor: hidden }] },
      { at, actor: hidden, sampled: false, open: [] },
    ],
    last: { at, actor, status: "succeeded" }, truncated: false, schedules: [], outcomes: [], studies: [],
    startedFixes: [{ actor: hidden, todoId: "private", title: "Private fix" }],
  }));
  const { gateway, owners, reads } = await topology(undefined, undefined, () => ({ dreaming: status }));
  for (const owner of owners) {
    gateway.grants.set(owner.id, 3);
    owner.grants.set(gateway.id, 3);
    await link(gateway, owner, owner === owners[0] ? 20 : 18);
  }
  const { viewer } = await connectPhone(gateway, reads, 3n);
  const older = await connectPhone(gateway, reads, 3n, undefined, true, 18);
  await expect(older.viewer.read("collection.read", dreaming)).rejects.toThrow();
  await expect(viewer.read("collection.read", dreaming, owners[1]!.id)).rejects.toThrow();
  expect(status).not.toHaveBeenCalled();
  for (const id of [undefined, owners[0]!.id]) {
    const rows = (await viewer.read("collection.read", dreaming, id)).get(6) as Map<number, unknown>[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.get(1)).toBe("scan");
    expect(rows[0]!.get(2)).toBe("Complete scan");
    expect(rows[0]!.get(6)).toContain("unavailable on this phone");
    expect(rows[0]!.get(13)).toBeUndefined();
    expect(rows[0]!.get(14)).toBe("partial");
  }
  expect(status).toHaveBeenCalledTimes(2);
});

it("refuses a phone without thread detail and a revoked owner before projecting any receipt", async () => {
  const status = vi.fn(() => ({ schedules: [], truncated: false, studies: [], outcomes: [] }));
  const { gateway, owners, reads } = await topology(undefined, undefined, () => ({ dreaming: status }));
  const owner = owners[0]!;
  gateway.grants.set(owner.id, 3);
  owner.grants.set(gateway.id, 3);
  await link(gateway, owner, 20);
  const limited = await connectPhone(gateway, reads, 1n);
  await expect(limited.viewer.read("collection.read", dreaming)).rejects.toThrow();
  await expect(limited.viewer.read("collection.read", dreaming, owner.id)).rejects.toThrow();
  const { viewer } = await connectPhone(gateway, reads, 3n);
  owner.grants.set(gateway.id, 0);
  await expect(viewer.read("collection.read", dreaming, owner.id)).rejects.toThrow();
  expect(status).not.toHaveBeenCalled();
});

it("exposes only matching open identities from the last exact scope, never the private half of a scan", async () => {
  const actor = { backend: "codex" as const, threadId: thread.id };
  const hidden = { ...actor, threadId: "withheld" };
  const at = Date.now(), key = "reflection-" + "f".repeat(16);
  const visible = { key, actor, todoId: "first" };
  const privateRef = { key, actor: hidden, todoId: "secret" };
  const { gateway, reads } = await topology(undefined, [], () => ({ dreaming: () => ({
    truncated: false, studies: [], schedules: [], outcomes: [],
    scans: [{ actor, at, sampled: false, open: [visible, privateRef] },
      { actor, at, sampled: false, projectKey: "directory:/not-listed", open: [] }],
  }) }));
  gateway.owner.todos!.list = () => [visible, privateRef].map(ref => ({
    ...ref.actor, id: ref.todoId, key, status: "open", updatedAt: at, title: ref.todoId, kind: "reminder",
    detail: "AGENTS.md · 333 → 300 bytes. Sensitive source text.",
  } as ThreadTodo));
  const { viewer } = await connectPhone(gateway, reads, 3n);
  const rows = (await viewer.read("collection.read", dreaming)).get(6) as Map<number, unknown>[];
  expect(rows.map(row => row.get(1))).toEqual(["scan", "reflection"]);
  expect(rows[0]!.get(13)).toBe(1);
  expect(rows[0]!.get(14)).toBe("partial");
  expect(rows[1]!.get(6)).toBe("333 → 300 bytes.");
});

it("ages saved scans by the owner clock and events from any visible agent in the exact selection", async () => {
  const { gateway } = await topology(undefined, []);
  const inventory = await gateway.owner.index(new AbortController().signal);
  const actor = { backend: "codex" as const, threadId: thread.id };
  const other = { ...actor, threadId: "second" };
  const hidden = { ...actor, threadId: "hidden" };
  const current = inventory.threads[0]!;
  const projectKey = "directory:/work/A";
  const index = { ...inventory, directories: [{ ...inventory.directories![0]!, key: projectKey, path: "/work/A", label: "A" }],
    threads: [{ ...current, title: "Build Agent" }, { ...current, id: other.threadId, title: "Release checks" }] };
  const at = 1000, day = 86_400_000;
  const missed = { ...actor, status: "enabled" as const, id: "nightly", nextRunAt: at + 1 };
  const newer = { at: at + 1, actor, status: "failed" };
  function read(age: number, schedules: PhoneDreaming["schedules"] = [], last?: PhoneDreaming["last"], sampled = false) {
    const rows = dreamingFeed(index, [], { scans: [{ at, actor, open: [], sampled }], schedules, last,
      truncated: false, studies: [], outcomes: [] }, () => false, String, at + age);
    return rows.find(row => row.kind === "scan" && row.updatedAt === at)!;
  }
  for (const age of [2 * day, 7 * day, 7 * day + 1]) {
    const row = read(age);
    expect(row).toMatchObject({ title: "Complete scan", count: 0 });
    expect(row.coverage === "old").toBe(age > 7 * day);
  }
  for (const status of ["pending", "running", "succeeded"]) {
    expect(read(day, [], { ...newer, status }).coverage).not.toBe("old");
  }
  expect(read(day, [], newer)).toMatchObject({ coverage: "old", count: 0, detail: "Newer run failed" });
  expect(read(day, [], { ...newer, status: "cancelled" })).toMatchObject({
    coverage: "old", count: 0, detail: "Newer run cancelled", until: newer.at,
  });
  expect(read(day * 8)).toMatchObject({ coverage: "old", detail: "More than 7 days old" });
  expect(read(day, [], { ...newer, projectKey: "directory:/other" }).coverage).not.toBe("old");
  expect(read(day, [], { ...newer, at }).coverage).not.toBe("old");
  for (const status of ["failed", "cancelled"]) {
    expect(read(day, [], { ...newer, actor: other, status })).toMatchObject({
      coverage: "old", source: "Build Agent", detail: "Newer run " + status + " · Release checks", until: newer.at,
    });
    expect(read(day, [], { ...newer, status }).coverage).toBe("old");
    expect(read(day, [], { ...newer, actor: hidden, status })).toEqual(read(day));
  }
  const scheduled = { ...missed, ...other, lastRunAt: at + 2, lastRunStatus: "failed" as const };
  expect(read(day, [{ ...missed, ...other }])).toMatchObject({
    coverage: "old", detail: "Scheduled scan missed · Release checks", until: missed.nextRunAt,
  });
  expect(read(day, [scheduled])).toMatchObject({
    coverage: "old", detail: "Scheduled run failed · Release checks", until: scheduled.lastRunAt,
  });
  expect(read(day, [{ ...scheduled, ...hidden }, { ...scheduled, projectKey },
    { ...scheduled, targetProjectKey: projectKey }, { ...scheduled, status: "paused" }])).toEqual(read(day));
  const scopes = [{ projectKey }, { targetProjectKey: projectKey }];
  for (const scope of scopes) {
    for (const event of [
      { schedules: [], last: { ...newer, actor: other, ...scope } },
      { schedules: [{ ...scheduled, ...scope }] },
      { schedules: [{ ...missed, ...other, ...scope }] },
    ]) {
      const rows = dreamingFeed(index, [], {
        scans: scopes.map(selection => ({ at, actor, open: [], sampled: false, ...selection })),
        ...event, truncated: false, studies: [], outcomes: [],
      }, () => false, String, at + day);
      expect(rows.filter(row => row.kind === "scan")).toHaveLength(2);
      for (const [i, selection] of scopes.entries()) {
        expect(rows[i]!.coverage === "old").toBe(scope === selection);
        if (scope !== selection) expect(rows[i]).toMatchObject({ detail: undefined, until: undefined });
      }
    }
  }
  const visibleOnly = dreamingFeed(index, [], {
    scans: [{ at, actor, open: [], sampled: false }], schedules: [{ ...scheduled, ...hidden }],
    last: { ...newer, actor: hidden }, truncated: false, studies: [], outcomes: [],
  }, () => false, String, at + day);
  expect(visibleOnly).toEqual([read(day)]);
  expect(read(day, [scheduled], { ...newer, status: "running", at: at + 3 })).toMatchObject({
    coverage: "old", detail: "Newer run in progress · Scheduled run failed · Release checks", until: scheduled.lastRunAt,
  });
  expect(read(day, [missed, scheduled], newer).detail).toBe("Scheduled run failed · Release checks");
  expect(read(day, [scheduled, missed], { ...newer, at: at + 3 }).detail).toBe("Newer run failed");
  expect(read(day, [missed])).toMatchObject({ coverage: "old", count: 0, detail: "Scheduled scan missed", until: missed.nextRunAt });
  expect(read(day, [{ ...missed, nextRunAt: at + day, lastRunAt: at + 2, lastRunStatus: "failed" }]).coverage).toBe("old");
  expect(read(day, [{ ...missed, lastRunAt: at + 2, lastRunStatus: "failed" }]).detail).toBe("Scheduled run failed");
  expect(read(day, [{ ...missed, nextRunAt: at + day, lastRunAt: at + 2, lastRunStatus: "cancelled" }]))
    .toMatchObject({ coverage: "old", detail: "Scheduled run cancelled", until: at + 2 });
  const partial = read(day, [missed], undefined, true);
  expect(partial).toMatchObject({ title: "Partial scan", coverage: "old" });
  expect(partial.count).toBeUndefined();
});

it("counts a repeated correction once without exporting rule text, patches or actions", async () => {
  const actor = { backend: "codex" as const, threadId: thread.id };
  const at = Date.now();
  const batch = await dreamingBatch({
    getCachedThreadSummary: () => ({ linkedDirectories: [{ path: "/only" }] }),
    readDreamingEntries: async () => [
      { type: "message", role: "assistant", id: "a", createdAt: at - 1 },
      { type: "message", role: "user", id: "b", createdAt: at, text: "Prefer pnpm." },
    ],
  } as unknown as Parameters<typeof dreamingBatch>[0], {
    correctionSources: () => ({ threads: [actor], reviews: [], hasAdoptions: true }),
    correctionOutcomes: (keys: string[]) => [{ key: keys[0], at: at - 50, status: "adopted", todoId: "first" }],
  } as unknown as Parameters<typeof dreamingBatch>[1], at, new AbortController().signal, []);
  const { title, key, detail } = batch.repeats[0]!;
  expect(title).toContain("pnpm");
  const { gateway, reads } = await topology(undefined, [], () => ({ dreaming: () => ({
    truncated: false, studies: [], schedules: [], outcomes: [],
    scans: [{ actor, at, sampled: false, open: [{ key, actor, todoId: "review" }] }],
  }) }));
  const card = { ...actor, id: "review", key, status: "open", updatedAt: at, kind: "reminder",
    title, detail } as ThreadTodo;
  const index = await gateway.owner.index(new AbortController().signal);
  const legacy = factoryFeed(index, [card], [], () => false, String, at);
  expect(legacy[0]?.title).toBe("Repeated after adoption");
  expect(JSON.stringify(legacy)).not.toContain("pnpm");
  gateway.owner.todos!.list = () => [card, { ...card, id: "action",
    action: { type: "start_thread", prompt: "private command" } } as ThreadTodo];
  const { viewer } = await connectPhone(gateway, reads, 3n);
  const rows = (await viewer.read("collection.read", dreaming)).get(6) as Map<number, unknown>[];
  expect(rows.map(row => row.get(1))).toEqual(["scan", "correction"]);
  expect(rows[0]!.get(13)).toBe(1);
  expect(rows[1]!.get(2)).toBe("Repeated after adoption");
  expect(rows[1]!.get(6)).toBe("Before baseline unavailable\nAfter 1 correction / 1 thread read");
  expect(rows[1]!.get(7)).toBe("review");
});

it("carries dreamingBatch recurrence rates through Dreaming and Inbox without the adopted rule or citations", async () => {
  const at = Date.now();
  const actor = { backend: "codex" as const, threadId: thread.id };
  const ledger = {
    correctionSources: () => ({ threads: ["private-1", "private-2"].map(threadId => ({ ...actor, threadId })), reviews: [] }),
    correctionOutcomes: (keys: string[]) => keys.map(key => ({ key, at: at - 100, todoId: "first", status: "adopted" })),
  } as unknown as Parameters<typeof dreamingBatch>[1];
  const host = {
    getCachedThreadSummary: () => ({ linkedDirectories: [], projectKey: "p" }),
    readDreamingEntries: async ({ threadId }: { threadId: string }) => [
      ...threadId === "private-1" ? [{ type: "message", role: "assistant", id: "before", createdAt: at - 101 }] : [],
      { type: "message", role: "assistant", id: "reply", createdAt: at - 1 },
      { type: "message", role: "user", id: "redirect", createdAt: at, text: "Prefer pnpm." },
    ],
  } as unknown as Parameters<typeof dreamingBatch>[0];
  const { repeats } = await dreamingBatch(host, ledger, at, new AbortController().signal, []);
  const { key, title, detail, action } = repeats[0]!;
  expect(title).toMatch(/^Review repeated correction · .*pnpm/i);
  expect(action).toBeNull();
  const sourceProject = { key: "directory:/work/A", path: "/work/A", label: "A" };
  const card = { ...actor, sourceProject, id: "review", key, title, detail, kind: "reminder",
    createdAt: at, updatedAt: at, status: "open" } as ThreadTodo;
  const port = connectOwnerPort({ onEvent: () => () => {} } as unknown as Parameters<typeof connectOwnerPort>[0],
    {} as Parameters<typeof connectOwnerPort>[1]);
  const { gateway, owners, reads } = await topology(undefined, undefined, () => ({
    dreaming: () => ({ truncated: false, studies: [], schedules: [], outcomes: [],
      scans: [{ actor, at, projectKey: sourceProject.key, sampled: false, open: [{ key, actor, todoId: card.id }] }] }),
    inbox: { ...port.inbox!, todos: () => [card], todo: async todo => todo,
      requests: () => ({ serverRequests: [], questions: [] }), dependencies: () => [] },
  }));
  const owner = owners[0]!;
  gateway.grants.set(owner.id, 7);
  owner.grants.set(gateway.id, 7);
  await link(gateway, owner, 20);
  const inventory = await owner.owner.index(new AbortController().signal);
  owner.owner.index = async () => ({ ...inventory, directories: [{ ...inventory.directories![0]!, ...sourceProject }],
    threads: [{ ...inventory.threads[0]!, title: "Build Agent" }] });
  owner.owner.todos!.list = () => [card];
  const { viewer } = await connectPhone(gateway, reads, 15n);
  const rows = (await viewer.read("collection.read", dreaming, owner.id)).get(6) as Map<number, unknown>[];
  expect(rows[0]!.get(13)).toBe(1);
  expect(rows[1]!.get(2)).toBe("Repeated after adoption");
  expect(rows[1]!.get(6)).toBe("Before 0 corrections / 1 thread read\nAfter 2 corrections / 2 threads read");
  const item = fields(encodeInboxCall({ tag: "item", key: operatorTodoItemKey(card.id) }));
  const review = decodeInboxReply("item", await viewer.read("connect.inbox", item, owner.id));
  expect(review.item.title).toBe(rows[1]!.get(2));
  expect(review.todo!.todo.detail).toContain(rows[1]!.get(6));
  expect(review.item.detail).toBe("Before 0 corrections / 1 thread read · After 2 corrections / 2 threads read");
  expect(review.todo!.todo.detail).toContain("Dismiss stops reminders for this repeat.");
  expect(review.todo!.todo.action).toBeUndefined();
  const legacy = (await viewer.read("collection.read", request, owner.id)).get(6);
  expect(JSON.stringify([rows, review, legacy, (await threadTodos(viewer, undefined, owner.id)).get(6)],
    (_, value) => value instanceof Map ? Object.fromEntries(value) : typeof value === "bigint" ? Number(value) : value))
    .not.toMatch(/pnpm|private-|Adopted [0-9]/i);
});

it("withholds malformed comparisons and keeps unavailable baselines distinct from zeros", async () => {
  const { gateway } = await topology(undefined, []);
  const index = await gateway.owner.index(new AbortController().signal);
  const card = { backend: "codex", threadId: thread.id, status: "open", key: "correction-" + "f".repeat(64),
    title: "Review repeated correction · private" } as ThreadTodo;
  const summary = "2 corrections in 7 days · 1 project · Shared · repeats by project A 2 · Before baseline unavailable"
    + " · After thread reads unavailable · 2 declined findings after adoption · Partial sample";
  const project = (detail: string) => dreamingFeed(index, [{ ...card, detail }],
    { schedules: [], studies: [], outcomes: [], truncated: false }, () => false, String, 1)[0]!;
  expect(project(summary + "\nThreads private")).toMatchObject({ title: "Repeated after adoption",
    detail: "Before baseline unavailable\nAfter thread reads unavailable\n2 declined findings after adoption\nPartial sample" });
  expect(project(summary + " private").detail).toBe("Comparison unavailable");
  expect(project("private\n" + summary).detail).toBe("Comparison unavailable");
});
