import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decideThreadAuthority } from "@pwragent/owner-core/thread-origin";
import { FEDERATION_CAPABILITIES } from "@pwragent/shared/contracts/federation";
import { Pwf3GrantScope, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import {
  THREAD_TODO_ITEM_TEXT_MAX_LENGTH,
  THREAD_TODO_MAX_ITEMS,
  THREAD_TODO_MAX_OPEN_PER_THREAD,
} from "@pwragent/shared/contracts/thread-todos";
import { expect, it, onTestFinished, vi } from "vitest";
import * as backendRegistry from "../app-server/backend-registry";
import * as appState from "../state/app-state";
import * as overlayStore from "../storage/desktop-overlay-store";
import * as reviewRuntime from "../thread-reviews/thread-review-runtime";
import { listLocalThreadEnvironments, localThreadTodoOperations } from "../thread-todos/thread-todo-operations";
import { THREAD_TODO_PLAN_DETAIL, THREAD_TODO_PLAN_KEY } from "../thread-todos/thread-todo-plan";
import * as todoRuntime from "../thread-todos/thread-todo-runtime";
import { todoRevision } from "../federation/pwf3-todo-start";
import { network } from "./helpers/pwf3-desktop-network";

type Graph = Awaited<ReturnType<typeof network>>;
type Client = Graph["client"];
type Command = Parameters<Client["dispatch"]>[0];

const own = { backend: "codex", threadId: "t" } as const;
const foreign = { backend: "codex", threadId: "foreign" } as const;
const routes = [["direct", false], ["routed", true]] as const;
let nextId = 0;

const delegated = vi.hoisted(() => ({ namespace: undefined as string | undefined }));
vi.mock("../federation/pwf3-thread-authority", async original => {
  const actual = await original<typeof import("../federation/pwf3-thread-authority")>();
  return { ...actual, deviceCallerNamespace: (actor: string) => delegated.namespace ?? actual.deviceCallerNamespace(actor) };
});

async function send(client: Client, body: object, requestId = "todo-plan-" + ++nextId) {
  const scope = delegated.namespace && { callerScope: delegated.namespace };
  const request = { ...body, ...scope, requestId, createdAtMs: BigInt(Date.now()) } as Command;
  return await client.dispatch(request).then(
    receipt => ({ receipt, code: undefined }),
    (error: { code?: number }) => ({ receipt: undefined, code: error.code }),
  );
}

function receiptRows({ db }: Graph) {
  return db.raw.prepare("SELECT count(*) AS n FROM pwf3_command_events").get() as { n: number };
}

function afterReceipt({ owner }: Graph, state: Receipt["state"], run: () => void) {
  const store = owner.desktop.store!;
  const write = store.write.bind(store);
  const spy = vi.spyOn(store, "write").mockImplementation((key, record) => {
    write(key, record);
    if (record.receipt.state !== state) return;
    spy.mockRestore();
    run();
  });
}

function writeCodexEnvironment(projectDir: string, id: string, name: string) {
  const dir = join(projectDir, ".codex", "environments");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${id}.toml`), `name = ${JSON.stringify(name)}\n[setup]\nscript = "echo ${id}"\n`);
}

async function isolatedTodoOwner(routed: boolean) {
  const graph = await network(routed);
  const { db, owner, viewer, gateway, root } = graph;
  for (const node of [owner, viewer, gateway]) {
    node?.caps.push("thread_todos", "thread_todo_plan");
  }
  todoRuntime.resetThreadTodoServiceForTests();
  const getAppDb = vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
  const cards = todoRuntime.getThreadTodoService();
  const reviews = reviewRuntime.getThreadReviewService();
  const threadCwds = new Map<string, string>();
  const threadProjects = new Map<string, string>();
  const projectPresets = new Map<string, string>();
  const threadEnvs = new Map<string, { environmentId: string; environmentName: string; executionTarget: "local" }>();
  const getRegistry = vi.spyOn(backendRegistry, "getDesktopBackendRegistry").mockReturnValue({
    resolveThreadWorkspaceCwd: async (_backend: string, threadId: string) => threadCwds.get(threadId),
    resolveThreadPrimaryDirectory: async (_backend: string, threadId: string) => {
      const path = threadProjects.get(threadId);
      return path ? { id: path, kind: "local", label: "Project", path } : undefined;
    },
    readThreadHandoffSettings: async ({ threadId }: { threadId: string }) => ({
      codexEnvironmentRuntime: threadEnvs.get(threadId),
    }),
  } as unknown as ReturnType<typeof backendRegistry.getDesktopBackendRegistry>);
  const getOverlay = vi.spyOn(overlayStore, "getDesktopOverlayStore").mockReturnValue({
    getDirectoryLaunchpad: async ({ directoryKey }: { directoryKey: string }) => {
      const codexEnvironmentId = projectPresets.get(directoryKey);
      return codexEnvironmentId ? { codexEnvironmentId } : undefined;
    },
  } as unknown as ReturnType<typeof overlayStore.getDesktopOverlayStore>);
  onTestFinished(() => {
    todoRuntime.resetThreadTodoServiceForTests();
    getAppDb.mockRestore();
    getRegistry.mockRestore();
    getOverlay.mockRestore();
  });
  Object.assign(owner.desktop.reviews, localThreadTodoOperations);
  Object.assign(owner.desktop, {
    reviewedStart: { get: (id: string) => cards.get(id), run: localThreadTodoOperations.runAction },
    readReview: (id: string) => reviews.get(id),
    listThreadEnvironments: listLocalThreadEnvironments,
  });
  return { ...graph, cards, reviews, threadCwds, threadEnvs, threadProjects, projectPresets, root };
}

it.each(routes)("todo.plan creates one real plan card per request ID, resolves placement, rejects conflicts and honors revocation (%s)", async (_, routed) => {
  const graph = await isolatedTodoOwner(routed);
  const { client, cards, threadCwds, root, owner, legacy } = graph;
  const workspace = join(root, "workspace-plan");
  mkdirSync(workspace, { recursive: true });
  threadCwds.set(own.threadId, workspace);

  const body = {
    tag: "todo.plan",
    target: { kind: "thread", thread: own },
    typedInput: { itemId: "plan", revision: Buffer.alloc(16), plan: "Ship release\n  Run checks  \n\nTag build" },
  };
  const requestId = "plan-create-" + routed;
  const [first, concurrent] = await Promise.all([send(client, body, requestId), send(client, body, requestId)]);
  expect(first.receipt).toMatchObject({ state: "completed", outcome: "completed", requestId });
  expect(concurrent.receipt).toEqual(first.receipt);
  expect((await send(client, body, requestId)).receipt).toEqual(first.receipt);
  expect(await client.receipt({
    owner: "owner", tag: "todo.plan", target: { kind: "thread", thread: own }, requestId,
  })).toEqual(first.receipt);

  const stored = cards.list({ ...own, status: "all" });
  expect(stored).toHaveLength(1);
  expect(stored[0]).toMatchObject({
    backend: own.backend,
    threadId: own.threadId,
    key: THREAD_TODO_PLAN_KEY,
    kind: "reminder",
    status: "open",
    title: "Plan: Ship release",
    detail: THREAD_TODO_PLAN_DETAIL,
    cwd: workspace,
    items: [
      { text: "Run checks", checked: false },
      { text: "Tag build", checked: false },
    ],
  });

  const conflict = await send(client, {
    ...body,
    typedInput: { ...body.typedInput, plan: "Different title\nDifferent step" },
  }, requestId);
  expect(conflict).toMatchObject({ code: E.ERR_CONFLICT });
  expect(cards.list({ ...own, status: "all" })).toEqual(stored);

  const singleLineThread = { backend: "codex", threadId: "t-single-line" } as const;
  const singleLine = await send(client, {
    ...body,
    target: { kind: "thread", thread: singleLineThread },
    typedInput: { itemId: "plan", revision: Buffer.alloc(16), plan: "  Single step  " },
  });
  expect(singleLine).toMatchObject({ code: undefined, receipt: { state: "completed", outcome: "completed" } });
  expect(cards.list({ ...singleLineThread, status: "all" })).toMatchObject([{
    title: "Plan: Single step",
    items: [{ text: "Single step", checked: false }],
  }]);

  const secondThread = { backend: "codex", threadId: "t-revoked" } as const;
  const caps = [...owner.caps];
  afterReceipt(graph, "dispatching", () => {
    owner.caps.splice(0, owner.caps.length, ...caps.filter(cap => cap !== "thread_todos"));
  });
  const revoked = await send(client, {
    ...body,
    target: { kind: "thread", thread: secondThread },
  });
  expect(revoked).toMatchObject({ code: undefined, receipt: { state: "completed", outcome: "failed" } });
  expect(cards.list({ ...secondThread, status: "all" })).toEqual([]);
  expect(legacy).not.toHaveBeenCalled();
});

it.each(routes.flatMap(([route, routed]) => (["narrowed", "delegated"] as const).map(mode => ({ route, routed, mode }))))(
  "todo.plan enforces the origin fence for $mode callers ($route)", async ({ routed, mode }) => {
    const graph = await isolatedTodoOwner(routed);
    const { client, owner, viewer, gateway, cards } = graph;
    for (const node of [owner, viewer, gateway]) {
      if (node) node.caps.splice(0, node.caps.length, ...FEDERATION_CAPABILITIES);
    }
    owner.engine.origins.created(decideThreadAuthority({
      actor: "another-viewer", directAdmin: false, fullThreadAccess: false, canOperate: true,
    }), foreign.backend, foreign.threadId);
    const mine = { backend: "codex", threadId: "mine" } as const;
    owner.engine.origins.created(decideThreadAuthority({
      actor: "viewer",
      ...(mode === "delegated" ? { delegatedCaller: "agent:1" } : {}),
      directAdmin: false,
      fullThreadAccess: false,
      canOperate: true,
    }), mine.backend, mine.threadId);
    if (mode === "narrowed") {
      graph.first.pin.scopes = graph.first.server.receiveScopes & ~Pwf3GrantScope.SCOPE_THREAD_OPERATE;
      graph.first.server.refresh();
    } else {
      onTestFinished(() => { delegated.namespace = undefined; });
      delegated.namespace = "agent:1";
    }

    const beforeReceipts = receiptRows(graph);
    const denied = await send(client, {
      tag: "todo.plan",
      target: { kind: "thread", thread: foreign },
      typedInput: { itemId: "plan", revision: Buffer.alloc(16), plan: "Foreign\nStep" },
    });
    expect(denied, mode).toMatchObject({ code: E.ERR_LINK_ORIGIN_FENCED });
    expect(receiptRows(graph), mode).toEqual(beforeReceipts);
    expect(cards.list({ ...foreign, status: "all" }), mode).toEqual([]);

    const allowed = await send(client, {
      tag: "todo.plan",
      target: { kind: "thread", thread: mine },
      typedInput: { itemId: "plan", revision: Buffer.alloc(16), plan: "Owned\nStep" },
    });
    expect(allowed.receipt, mode).toMatchObject({ state: "completed", outcome: "completed" });
    expect(cards.list({ ...mine, status: "all" }), mode).toHaveLength(1);
    if (mode === "delegated") delegated.namespace = undefined;
  });

it.each(routes)("todo.plan refuses non-thread scopes without writing a card (%s)", async (_, routed) => {
  const { client, cards } = await isolatedTodoOwner(routed);
  for (const target of [
    { kind: "project", projectKey: "directory:/tmp/proj" },
    { kind: "feed", feedId: "feed-1" },
  ] as const) {
    const { receipt } = await send(client, {
      tag: "todo.plan",
      target,
      typedInput: { itemId: "plan", revision: Buffer.alloc(16), plan: "Title\nStep" },
    });
    expect(receipt, target.kind).toMatchObject({ state: "completed", outcome: "failed" });
  }
  expect(cards.list({ status: "all" })).toEqual([]);
});

it.each(routes)("todo.plan reports failed, not uncertain, for invalid plan inputs and empty bodies (%s)", async (_, routed) => {
  const { client, cards } = await isolatedTodoOwner(routed);
  const tooManySteps = ["Title", ...Array.from({ length: THREAD_TODO_MAX_ITEMS + 1 }, (_, i) => `Step ${i + 1}`)].join("\n");
  const overlongStep = "x".repeat(THREAD_TODO_ITEM_TEXT_MAX_LENGTH + 1);
  const cases = [
    ["empty plan", own, ""],
    ["whitespace plan", own, "   \n\t\n  "],
    ["too many steps", own, tooManySteps],
    ["overlong step line", own, `Title\n${overlongStep}`],
    ["overlong single-line plan", own, overlongStep],
    ["blank threadId", { backend: "codex", threadId: "   " } as const, "Title\nStep"],
  ] as const;

  const actual: Record<string, { code: number | undefined; state: Receipt["state"] | undefined; outcome: Receipt["outcome"] }> = {};
  const expected: typeof actual = {};
  for (const [label, thread, plan] of cases) {
    const { receipt, code } = await send(client, {
      tag: "todo.plan",
      target: { kind: "thread", thread },
      typedInput: { itemId: "plan", revision: Buffer.alloc(16), plan },
    });
    actual[label] = { code, state: receipt?.state, outcome: receipt?.outcome };
    expected[label] = { code: undefined, state: "completed", outcome: "failed" };
  }
  expect(actual).toEqual(expected);
  expect(cards.list({ status: "all" })).toEqual([]);
});

it.each(routes)("todo.plan reports failed, not uncertain, when the thread is at its open-card limit (%s)", async (_, routed) => {
  const { client, cards } = await isolatedTodoOwner(routed);
  for (let i = 0; i < THREAD_TODO_MAX_OPEN_PER_THREAD; i++) {
    cards.add({ ...own, input: { title: `Existing ${i}` } });
  }
  const before = cards.list({ ...own, status: "all" });
  expect(before).toHaveLength(THREAD_TODO_MAX_OPEN_PER_THREAD);

  const { receipt, code } = await send(client, {
    tag: "todo.plan",
    target: { kind: "thread", thread: own },
    typedInput: { itemId: "plan", revision: Buffer.alloc(16), plan: "Overflow\nStep 1" },
  });
  expect({ code, state: receipt?.state, outcome: receipt?.outcome }).toEqual({
    code: undefined,
    state: "completed",
    outcome: "failed",
  });
  expect(cards.list({ ...own, status: "all" })).toEqual(before);
});

it("todo.plan still reports uncertain on an unexpected owner storage failure", async () => {
  const { client, cards } = await isolatedTodoOwner(false);
  vi.spyOn(cards, "raisePlan").mockImplementationOnce(() => {
    throw new Error("database or disk is full");
  });
  const { receipt } = await send(client, {
    tag: "todo.plan",
    target: { kind: "thread", thread: own },
    typedInput: { itemId: "plan", revision: Buffer.alloc(16), plan: "Disk full\nStep 1" },
  });
  expect(receipt).toMatchObject({ state: "uncertain" });
  expect(receipt?.outcome).toBeUndefined();
});

it.each(routes)("todo.cards listDispatchEnvironments resolves distinct card environments on one thread and todo.environment enforces read gates (%s)", async (_, routed) => {
  const { client, cards, threadEnvs, owner, root } = await isolatedTodoOwner(routed);
  const projectA = join(root, "project-a");
  const projectB = join(root, "project-b");
  writeCodexEnvironment(projectA, "dev", "Dev");
  writeCodexEnvironment(projectB, "staging", "Staging");
  threadEnvs.set(own.threadId, { environmentId: "dev", environmentName: "Dev", executionTarget: "local" });

  const cardA = cards.add({
    ...own,
    cwd: projectA,
    sourceProject: { key: "directory:" + projectA, label: "Project A", path: projectA },
    input: { title: "Handoff A", action: { type: "start_thread", prompt: "Run A" } },
  }).todo;
  const cardB = cards.add({
    ...own,
    cwd: projectA,
    sourceProject: { key: "directory:" + projectA, label: "Project A", path: projectA },
    targetProject: { key: "directory:" + projectB, label: "Project B", path: projectB },
    input: { title: "Handoff B", action: { type: "start_thread", prompt: "Run B" } },
  }).todo;

  const envA = await client.read({
    tag: "todo.cards",
    selector: { kind: "listDispatchEnvironments", value: { id: cardA.id } },
  });
  expect(envA).toEqual({
    kind: "listDispatchEnvironments",
    value: {
      projectFound: true,
      projectLabel: "Project A",
      environments: [{ id: "dev", name: "Dev" }],
      defaultEnvironmentId: "dev",
      defaultSource: "thread",
    },
  });

  const envB = await client.read({
    tag: "todo.cards",
    selector: { kind: "listDispatchEnvironments", value: { id: cardB.id } },
  });
  expect(envB).toEqual({
    kind: "listDispatchEnvironments",
    value: {
      projectFound: true,
      projectLabel: "Project B",
      environments: [{ id: "staging", name: "Staging" }],
      defaultSource: "none",
    },
  });

  await expect(client.read({
    tag: "todo.environment",
    selector: { backend: "unknown", threadId: own.threadId },
  })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });

  const caps = [...owner.caps];
  owner.caps.splice(0, owner.caps.length, ...caps.filter(cap => cap !== "thread_detail"));
  await expect(client.read({
    tag: "todo.environment",
    selector: own,
  })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });

  owner.caps.splice(0, owner.caps.length, ...caps.filter(cap => cap !== "thread_todos"));
  await expect(client.read({
    tag: "todo.environment",
    selector: own,
  })).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
});

it.each(routes)("todo.plan and todo.project refuse with zero SQLite writes when revoked during async lookup (%s)", async (_, routed) => {
  const { client, cards, owner } = await isolatedTodoOwner(routed);
  const project = { key: "directory:/src/revoked", label: "Revoked", kind: "directory" as const, path: "/src/revoked" };

  let releasePlacement!: () => void;
  let placementEntered!: () => void;
  const entered = new Promise<void>(resolve => { placementEntered = resolve; });
  const gate = new Promise<void>(resolve => { releasePlacement = resolve; });
  const registry = backendRegistry.getDesktopBackendRegistry();
  const resolveCwd = vi.spyOn(registry, "resolveThreadWorkspaceCwd").mockImplementationOnce(async () => {
    placementEntered();
    await gate;
    return "/src/revoked";
  });

  const planPending = send(client, {
    tag: "todo.plan",
    target: { kind: "thread", thread: own },
    typedInput: { itemId: "plan", revision: Buffer.alloc(16), plan: "Revoked mid-flight\nStep 1" },
  });
  await entered;
  const savedCaps = [...owner.caps];
  owner.caps.splice(0, owner.caps.length, ...savedCaps.filter(cap => cap !== "thread_todos"));
  releasePlacement();
  const planResult = await planPending;
  resolveCwd.mockRestore();
  expect(planResult).toMatchObject({ code: undefined, receipt: { state: "completed", outcome: "failed" } });
  expect(cards.list({ ...own, status: "all" })).toEqual([]);

  owner.caps.splice(0, owner.caps.length, ...savedCaps);
  const card = cards.add({ ...own, input: { title: "Project revoke" } }).todo;
  const realSetProject = todoRuntime.setThreadTodoProject;
  let releaseProjects!: () => void;
  let projectsEntered!: () => void;
  const enteredProjects = new Promise<void>(resolve => { projectsEntered = resolve; });
  const projectsGate = new Promise<void>(resolve => { releaseProjects = resolve; });
  const spySetProject = vi.spyOn(todoRuntime, "setThreadTodoProject").mockImplementationOnce((params, deps) =>
    realSetProject(params, {
      ...deps,
      todos: cards,
      listProjects: async () => {
        projectsEntered();
        await projectsGate;
        return [project];
      },
    }),
  );

  const projPending = send(client, {
    tag: "todo.project",
    target: { kind: "thread", thread: own },
    typedInput: { itemId: card.id, revision: todoRevision(card.updatedAt), projectKey: project.key },
  });
  await enteredProjects;
  owner.caps.splice(0, owner.caps.length, ...savedCaps.filter(cap => cap !== "thread_todos"));
  releaseProjects();
  const projResult = await projPending;
  spySetProject.mockRestore();
  expect(projResult).toMatchObject({ code: undefined, receipt: { state: "completed", outcome: "failed" } });
  expect(cards.get(card.id)).toEqual(card);
});

it.each(routes)("todo.batch refuses atomically and reviewed todo.action refuses blank model settings without uncertain receipts (%s)", async (_, routed) => {
  const { client, cards } = await isolatedTodoOwner(routed);
  const plain = cards.add({ ...own, input: { title: "Plain" } }).todo;
  const blocked = cards.add({ ...own, input: { title: "Blocked", items: ["Still open"] } }).todo;

  const batch = await send(client, {
    tag: "todo.batch",
    target: { kind: "thread", thread: own },
    typedInput: {
      items: [
        { itemId: plain.id, revision: todoRevision(plain.updatedAt) },
        { itemId: blocked.id, revision: todoRevision(blocked.updatedAt) },
      ],
    },
  });
  expect(batch).toMatchObject({ code: undefined, receipt: { state: "completed", outcome: "failed" } });
  expect(cards.get(plain.id)).toEqual(plain);
  expect(cards.get(blocked.id)).toEqual(blocked);

  const prompt = "Run reviewed start";
  const handoff = cards.add({
    ...own,
    input: { title: "Handoff", action: { type: "start_thread", prompt } },
  }).todo;
  const promptHash = createHash("sha256").update(prompt, "utf8").digest();
  const reviewed = await send(client, {
    tag: "todo.action",
    target: { kind: "thread", thread: own },
    typedInput: {
      itemId: handoff.id,
      revision: todoRevision(handoff.updatedAt),
      actionId: "start_thread",
      start: { model: "   ", program: "daybreakBlue", promptHash, executionMode: "inherit" },
    },
  });
  expect(reviewed).toMatchObject({
    code: undefined,
    receipt: { state: "completed", outcome: "failed", result: { prelaunchRefusal: true } },
  });
  expect(cards.get(handoff.id)).toEqual(handoff);
});

it("resolveTodosBatch atomic mode refuses review: items before any write and never hides committed mutations", async () => {
  const { cards, reviews } = await isolatedTodoOwner(false);
  const review = reviews.record(own, {
    sourceKey: "atomic-batch-review-1",
    title: "Code review",
    items: [{ title: "Open finding" }],
  });
  const plain = cards.add({ ...own, input: { title: "Plain card" } }).todo;
  const blocked = cards.add({ ...own, input: { title: "Blocked card", items: ["Pending step"] } }).todo;

  // Case 1: review: item paired with an invalid status later in the batch must not mutate SQLite.
  const invalidSibling = localThreadTodoOperations.resolveTodosBatch(
    {
      items: [
        { id: `review:${review.id}`, status: "dismissed" },
        { id: plain.id, status: "bogus" as "done" },
      ],
    },
    undefined,
    { atomic: true },
  );
  expect(invalidSibling.todos).toEqual([]);
  expect(invalidSibling.failed?.map(entry => entry.id)).toEqual([`review:${review.id}`, plain.id]);
  expect(reviews.get(review.id)?.status).toBe("open");
  expect(cards.get(plain.id).status).toBe("open");

  // Case 2: review: item paired with an unresolvable regular card must not partially commit the review.
  const blockedSibling = localThreadTodoOperations.resolveTodosBatch(
    {
      items: [
        { id: `review:${review.id}`, status: "dismissed" },
        { id: blocked.id, status: "done" },
      ],
    },
    undefined,
    { atomic: true },
  );
  expect(blockedSibling.todos).toEqual([]);
  expect(blockedSibling.failed?.map(entry => entry.id)).toEqual([`review:${review.id}`]);
  expect(reviews.get(review.id)?.status).toBe("open");
  expect(cards.get(blocked.id).status).toBe("open");

  // Case 3: non-atomic mode still settles eligible review and regular items while reporting blocked ones.
  const nonAtomic = localThreadTodoOperations.resolveTodosBatch({
    items: [
      { id: `review:${review.id}`, status: "dismissed" },
      { id: plain.id, status: "done" },
      { id: blocked.id, status: "done" },
    ],
  });
  expect(nonAtomic.todos.map(todo => todo.id)).toEqual([`review:${review.id}`, plain.id]);
  expect(nonAtomic.failed?.map(entry => entry.id)).toEqual([blocked.id]);
  expect(reviews.get(review.id)?.status).toBe("dismissed");
  expect(cards.get(plain.id).status).toBe("done");
  expect(cards.get(blocked.id).status).toBe("open");
});

it.each(routes)("todo.plan replaces the open plan card only at the ID and revision seen, and creates one when none is open (%s)", async (_, routed) => {
  const { client, cards } = await isolatedTodoOwner(routed);
  const plan = async (itemId: string, revision: Uint8Array, title: string) => {
    const { receipt, code } = await send(client, {
      tag: "todo.plan",
      target: { kind: "thread", thread: own },
      typedInput: { itemId, revision, plan: `${title}\nStep` },
    });
    return { code, state: receipt?.state, outcome: receipt?.outcome };
  };
  const done = { code: undefined, state: "completed", outcome: "completed" };
  const refused = { code: undefined, state: "completed", outcome: "failed" };
  const stored = () => cards.list({ ...own, status: "all" });

  expect(await plan("plan", Buffer.alloc(16), "First")).toEqual(done);
  const [first] = stored();
  // A second blind create, an old revision and a different card all leave the open plan alone.
  expect(await plan("plan", Buffer.alloc(16), "Blind")).toEqual(refused);
  expect(await plan(first!.id, todoRevision(first!.updatedAt - 1), "Stale")).toEqual(refused);
  expect(await plan("another-card", todoRevision(first!.updatedAt), "Other")).toEqual(refused);
  expect(stored()).toEqual([first]);

  expect(await plan(first!.id, todoRevision(first!.updatedAt), "Second")).toEqual(done);
  const [second] = stored();
  expect(second).toMatchObject({ id: first!.id, title: "Plan: Second" });
  expect(await plan(first!.id, todoRevision(first!.updatedAt), "Lost update")).toEqual(refused);
  expect(stored()).toEqual([second]);

  // Nothing is open to protect, so the fields name nothing and a new card is raised.
  cards.resolve({ id: second!.id, status: "done", allowOpenItems: true });
  expect(await plan(second!.id, todoRevision(second!.updatedAt), "Third")).toEqual(done);
  expect(stored()).toHaveLength(2);
  expect(cards.list(own)).toMatchObject([{ title: "Plan: Third" }]);
});

it("todo.plan refuses an update when the card changes while the owner resolves placement", async () => {
  const { client, cards } = await isolatedTodoOwner(false);
  const card = cards.raisePlan({ ...own, plan: { title: "Seen", items: ["Step"] } });
  let changed: typeof card | undefined;
  vi.spyOn(backendRegistry.getDesktopBackendRegistry(), "resolveThreadWorkspaceCwd").mockImplementationOnce(async () => {
    changed = cards.setItemsChecked({ id: card.id, check: [card.items![0]!.id], uncheck: [] });
    return undefined;
  });
  const { receipt } = await send(client, {
    tag: "todo.plan",
    target: { kind: "thread", thread: own },
    typedInput: { itemId: card.id, revision: todoRevision(card.updatedAt), plan: "Raced\nStep" },
  });
  expect(receipt).toMatchObject({ state: "completed", outcome: "failed" });
  expect(changed).toBeDefined();
  expect(cards.get(card.id)).toEqual(changed);
});

it.each(routes)("todo.environment answers for a thread as todo.cards does for a handoff it raises, and by card ID (%s)", async (_, routed) => {
  const { client, cards, threadCwds, threadEnvs, threadProjects, projectPresets, root } = await isolatedTodoOwner(routed);
  const project = join(root, "project-env");
  const bare = join(root, "project-bare");
  mkdirSync(bare, { recursive: true });
  writeCodexEnvironment(project, "dev", "Dev");
  writeCodexEnvironment(project, "ci", "CI");
  const dev = { environmentId: "dev", environmentName: "Dev", executionTarget: "local" } as const;
  const environment = (threadId: string) => client.read({ tag: "todo.environment", selector: { backend: "codex", threadId } });

  const cases = [
    { name: "own-environment", cwd: project, directory: project, runtime: dev, status: "available" },
    { name: "no-default", cwd: project, directory: project, status: "available" },
    { name: "removed-worktree", cwd: join(root, "removed"), directory: project, status: "available" },
    { name: "no-environments", cwd: bare, directory: bare, status: "none" },
    { name: "no-workspace", status: "none" },
  ] as const;
  const revisions = new Map<string, string>();
  for (const entry of cases) {
    const thread = { backend: "codex", threadId: entry.name } as const;
    if ("cwd" in entry) threadCwds.set(entry.name, entry.cwd);
    if ("directory" in entry) threadProjects.set(entry.name, entry.directory);
    if ("runtime" in entry) threadEnvs.set(entry.name, entry.runtime);
    const placement = await todoRuntime.readThreadTodoPlacement(backendRegistry.getDesktopBackendRegistry(), thread);
    const card = cards.add({ ...thread, ...placement, input: { title: "Handoff", action: { type: "start_thread", prompt: "Run" } } }).todo;
    const oracle = await client.read({ tag: "todo.cards", selector: { kind: "listDispatchEnvironments", value: { id: card.id } } });
    const offered = (oracle as { value: { environments: unknown[] } }).value.environments.length > 0;

    const answer = await environment(entry.name);
    expect(answer, entry.name).toMatchObject({ id: entry.name, status: entry.status });
    expect(answer.status, entry.name).toBe(offered ? "available" : "none");
    // A caller that sends the card's own ID gets the card's answer.
    expect(await environment(card.id), entry.name).toMatchObject({ id: card.id, status: entry.status });
    revisions.set(entry.name, Buffer.from(answer.revision).toString("hex"));
  }

  // The revision follows the default as well as the list.
  const before = revisions.get("no-default");
  projectPresets.set("directory:" + project, "ci");
  const preset = await environment("no-default");
  expect(Buffer.from(preset.revision).toString("hex")).not.toBe(before);
  expect(await environment("no-default")).toEqual(preset);
});
