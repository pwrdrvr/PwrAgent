import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import fc from "fast-check";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import {
  commandHash,
  CommandError,
  type CommandReceiptStore,
  type StoredCommand,
} from "@pwragent/owner-core/pwf3-command-receipts";
import { decideThreadAuthority } from "@pwragent/owner-core/thread-origin";
import type {
  InsertThreadTodoRecord,
  ReplaceThreadTodoContentRecord,
  ThreadTodoResult,
  ThreadTodoStorage,
} from "@pwragent/owner-core/thread-todo-storage";
import { FEDERATION_CAPABILITIES, type FederationCapability } from "@pwragent/shared/contracts/federation";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import type { Dispatch, Receipt } from "@pwragent/shared/contracts/pwf3-registry";
import {
  THREAD_TODO_ITEM_TEXT_MAX_LENGTH,
  THREAD_TODO_MAX_ITEMS,
  type ThreadTodo,
  type ThreadTodoItem,
  type ThreadTodoMergeMethod,
  type ThreadTodoModelSettings,
  type ThreadTodoStatus,
} from "@pwragent/shared/contracts/thread-todos";
import { afterEach, expect, it, vi } from "vitest";
import * as backendRegistry from "../app-server/backend-registry";
import type { OwnerContext } from "../app-server/pwf3-domain-dispatch";
import { createDesktopDomainAdapter } from "../federation/pwf3-desktop-domain-adapter";
import {
  buildDesktopPlatformServices,
  type DesktopEngineServices,
} from "../federation/pwf3-desktop-owner-bindings";
import { createDesktopPlatformHandlers } from "../federation/pwf3-desktop-platform-handlers";
import { todoRevision } from "../federation/pwf3-todo-start";
import * as runtimeStorage from "../storage/desktop-runtime-storage";
import { localThreadTodoOperations } from "../thread-todos/thread-todo-operations";
import type { ThreadTodoProjectCandidate } from "../thread-todos/thread-todo-projects";
import * as todoRuntime from "../thread-todos/thread-todo-runtime";
import { ThreadTodoError, type ThreadTodoService } from "../thread-todos/thread-todo-service";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const OWNER = "owner";
const VIEWER = "viewer";
const THREAD = { backend: "codex", threadId: "t" } as const;
const ALL_GRANTS = 4095n;

const PROJECTS: readonly ThreadTodoProjectCandidate[] = [
  { key: "directory:/proj/alpha", label: "Alpha", kind: "directory", path: "/proj/alpha" },
  { key: "directory:/proj/beta", label: "Beta", kind: "directory", path: "/proj/beta" },
];

/**
 * Pure in-memory ThreadTodoStorage faithfully matching SQLite ThreadTodoStore:
 * monotonic `updatedAt = Math.max(now, prev + 1)` and transactional rollback.
 */
class MemoryThreadTodoStore implements ThreadTodoStorage {
  private rows = new Map<string, ThreadTodo>();
  private modelSettings = new Map<string, ThreadTodoModelSettings>();
  private mergeMethods = new Map<string, ThreadTodoMergeMethod>();
  private inTransaction = false;
  writes = 0;
  transactions = 0;
  getsInsideTx = 0;

  snapshot(): ThreadTodo[] {
    return [...this.rows.values()]
      .map(row => structuredClone(row))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  deleteRow(id: string): void {
    this.rows.delete(id);
  }

  transaction<T>(work: () => T): T {
    this.transactions += 1;
    const saved = new Map([...this.rows].map(([id, todo]) => [id, structuredClone(todo)]));
    const prevInTx = this.inTransaction;
    this.inTransaction = true;
    try {
      return work();
    } catch (error) {
      this.rows = saved;
      throw error;
    } finally {
      this.inTransaction = prevInTx;
    }
  }

  insert(record: InsertThreadTodoRecord): ThreadTodo {
    this.writes += 1;
    const todo: ThreadTodo = {
      id: record.id,
      backend: record.backend,
      threadId: record.threadId,
      ...(record.key ? { key: record.key } : {}),
      kind: record.kind,
      status: "open",
      title: record.title,
      ...(record.detail ? { detail: record.detail } : {}),
      ...(record.action ? { action: structuredClone(record.action) } : {}),
      ...(record.cwd ? { cwd: record.cwd } : {}),
      createdAt: record.now,
      updatedAt: record.now,
      ...(record.sourceProject ? { sourceProject: structuredClone(record.sourceProject) } : {}),
      ...(record.targetProject ? { targetProject: structuredClone(record.targetProject) } : {}),
      ...(record.items?.length ? { items: structuredClone(record.items) } : {}),
      ...(record.dependencyId ? { dependencyId: record.dependencyId } : {}),
    };
    this.rows.set(todo.id, todo);
    return structuredClone(todo);
  }

  replaceContent(record: ReplaceThreadTodoContentRecord): ThreadTodo {
    const prev = this.rows.get(record.id);
    if (!prev) throw new Error(`Missing todo ${record.id}`);
    this.writes += 1;
    const next: ThreadTodo = {
      ...prev,
      kind: record.kind,
      title: record.title,
      ...(record.detail ? { detail: record.detail } : { detail: undefined }),
      ...(record.items?.length ? { items: structuredClone(record.items) } : { items: undefined }),
      ...(record.action ? { action: structuredClone(record.action) } : { action: undefined }),
      ...(record.cwd ? { cwd: record.cwd } : {}),
      ...(record.sourceProject ? { sourceProject: structuredClone(record.sourceProject) } : {}),
      targetProject: record.targetProject ? structuredClone(record.targetProject) : undefined,
      error: undefined,
      updatedAt: Math.max(record.now, prev.updatedAt + 1),
    };
    for (const key of ["detail", "items", "action", "targetProject", "error"] as const) {
      if (next[key] === undefined) delete next[key];
    }
    this.rows.set(record.id, next);
    return structuredClone(next);
  }

  setStatus(params: { id: string; status: ThreadTodoStatus; now: number; result?: ThreadTodoResult }): ThreadTodo {
    const prev = this.rows.get(params.id);
    if (!prev) throw new Error(`Missing todo ${params.id}`);
    this.writes += 1;
    const next: ThreadTodo = {
      ...prev,
      status: params.status,
      updatedAt: Math.max(params.now, prev.updatedAt + 1),
      ...(params.status === "open" ? {} : { resolvedAt: params.now }),
      ...(params.status === "open"
        ? {}
        : params.result
          ? { ...(params.result.result ? { result: params.result.result } : {}), ...(params.result.startedThread ? { startedThread: params.result.startedThread } : {}) }
          : {}),
    };
    if (params.status === "open") {
      delete next.resolvedAt;
      delete next.result;
      delete next.startedThread;
    } else {
      delete next.error;
    }
    this.rows.set(params.id, next);
    return structuredClone(next);
  }

  setItems(params: { id: string; items: ThreadTodoItem[]; now: number }): ThreadTodo {
    const prev = this.rows.get(params.id);
    if (!prev) throw new Error(`Missing todo ${params.id}`);
    this.writes += 1;
    const next: ThreadTodo = {
      ...prev,
      items: structuredClone(params.items),
      updatedAt: Math.max(params.now, prev.updatedAt + 1),
    };
    this.rows.set(params.id, next);
    return structuredClone(next);
  }

  setError(params: { id: string; error: string; now: number }): ThreadTodo {
    const prev = this.rows.get(params.id);
    if (!prev) throw new Error(`Missing todo ${params.id}`);
    this.writes += 1;
    const next: ThreadTodo = { ...prev, error: params.error, updatedAt: Math.max(params.now, prev.updatedAt + 1) };
    this.rows.set(params.id, next);
    return structuredClone(next);
  }

  get(id: string): ThreadTodo | undefined {
    if (this.inTransaction) this.getsInsideTx += 1;
    const row = this.rows.get(id);
    return row ? structuredClone(row) : undefined;
  }

  findByDependency(dependencyId: string): ThreadTodo | undefined {
    for (const row of this.rows.values()) {
      if (row.dependencyId === dependencyId) return structuredClone(row);
    }
    return undefined;
  }

  findOpenByKey(params: { backend: ThreadTodo["backend"]; threadId: string; key: string }): ThreadTodo | undefined {
    for (const row of this.rows.values()) {
      if (row.status === "open" && row.backend === params.backend && row.threadId === params.threadId && row.key === params.key) {
        return structuredClone(row);
      }
    }
    return undefined;
  }

  countOpen(params: { backend: ThreadTodo["backend"]; threadId: string }): number {
    let count = 0;
    for (const row of this.rows.values()) {
      if (row.status === "open" && row.backend === params.backend && row.threadId === params.threadId) count += 1;
    }
    return count;
  }

  list(params: { status?: ThreadTodoStatus | "all"; backend?: ThreadTodo["backend"]; threadId?: string; limit?: number }): ThreadTodo[] {
    const status = params.status ?? "open";
    const limit = params.limit ?? 500;
    const out: ThreadTodo[] = [];
    for (const row of this.rows.values()) {
      if (status !== "all" && row.status !== status) continue;
      if (params.backend && params.threadId && (row.backend !== params.backend || row.threadId !== params.threadId)) continue;
      out.push(structuredClone(row));
    }
    out.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
    return out.slice(0, limit);
  }

  listOpenPullRequestCards(): ThreadTodo[] {
    return this.list({ status: "open" }).filter(row => row.action?.type === "merge_pull_request" || row.dependencyId?.startsWith("pr-offer:"));
  }

  dismissOpenForThread(params: { backend: ThreadTodo["backend"]; threadId: string; now: number }): number {
    let count = 0;
    for (const row of this.rows.values()) {
      if (row.status === "open" && row.backend === params.backend && row.threadId === params.threadId) {
        this.setStatus({ id: row.id, status: "dismissed", now: params.now });
        count += 1;
      }
    }
    return count;
  }

  getThreadModelSettings(backend: ThreadTodo["backend"], threadId: string): ThreadTodoModelSettings | undefined {
    return this.modelSettings.get(`${backend}:${threadId}`);
  }

  setThreadModelSettings(backend: ThreadTodo["backend"], threadId: string, settings: ThreadTodoModelSettings): void {
    this.modelSettings.set(`${backend}:${threadId}`, structuredClone(settings));
  }

  rememberDispatch(backend: ThreadTodo["backend"], threadId: string, settings: ThreadTodoModelSettings): void {
    this.setThreadModelSettings(backend, threadId, settings);
  }

  listProjectMergeMethods(): Record<string, ThreadTodoMergeMethod> {
    return Object.fromEntries(this.mergeMethods);
  }

  getProjectMergeMethod(directoryKey: string): ThreadTodoMergeMethod | undefined {
    return this.mergeMethods.get(directoryKey);
  }

  setProjectMergeMethod(params: { directoryKey: string; method: ThreadTodoMergeMethod }): boolean {
    const prev = this.mergeMethods.get(params.directoryKey);
    this.mergeMethods.set(params.directoryKey, params.method);
    return prev !== params.method;
  }
}

class MemoryReceiptStore implements CommandReceiptStore {
  private readonly records = new Map<string, StoredCommand>();
  private seq = 0n;

  transaction<T>(run: () => T): T {
    return run();
  }

  read(key: string): StoredCommand | undefined {
    const record = this.records.get(key);
    return record ? structuredClone(record) : undefined;
  }

  readLegacy() {
    return undefined;
  }

  writeLegacy() {}

  snapshot() {
    return { epoch: 1n, seq: this.seq };
  }

  advance() {
    this.seq += 1n;
    return { epoch: 1n, seq: this.seq };
  }

  write(key: string, record: StoredCommand): void {
    this.records.set(key, structuredClone(record));
  }

  pruneExpired(nowMs: bigint): bigint | undefined {
    let earliest: bigint | undefined;
    for (const [key, entry] of this.records) {
      if (entry.receipt.expiresAtMs <= nowMs) {
        this.records.delete(key);
      } else if (earliest === undefined || entry.receipt.expiresAtMs < earliest) {
        earliest = entry.receipt.expiresAtMs;
      }
    }
    return earliest;
  }
}

interface OwnerHarness {
  store: MemoryThreadTodoStore;
  cards: ThreadTodoService;
  caps: FederationCapability[];
  revoked: boolean;
  hasPendingLookup: () => boolean;
  dispatch: (body: Omit<Dispatch, "owner" | "requestId" | "createdAtMs" | "payloadHash">, requestId: string) => Promise<Receipt>;
  close: () => void;
}

function makeOwnerHarness(options: {
  scheduler?: fc.Scheduler;
  projects?: readonly ThreadTodoProjectCandidate[];
  workspaceCwd?: string;
} = {}): OwnerHarness {
  const store = new MemoryThreadTodoStore();
  const receiptStore = new MemoryReceiptStore();
  const projects = options.projects ?? PROJECTS;
  const { scheduler } = options;
  let pendingLookups = 0;
  const schedule = <T>(label: string, fn: () => Promise<T> | T): Promise<T> => {
    if (!scheduler) return Promise.resolve().then(fn);
    pendingLookups += 1;
    return scheduler.schedule(Promise.resolve().then(fn), label).finally(() => { pendingLookups -= 1; });
  };

  todoRuntime.resetThreadTodoServiceForTests();
  const spies: Array<{ mockRestore(): void }> = [
    vi.spyOn(runtimeStorage, "createThreadTodoStorage").mockReturnValue(store),
    vi.spyOn(runtimeStorage, "createThreadDependencyStorage").mockReturnValue({
      get: () => undefined,
    } as unknown as ReturnType<typeof runtimeStorage.createThreadDependencyStorage>),
    vi.spyOn(runtimeStorage, "createThreadReviewStorage").mockReturnValue({
      trackingStartedAt: () => 0,
      list: () => [],
      get: () => undefined,
      insert: () => { throw new Error("unused"); },
      update: () => { throw new Error("unused"); },
      findBySourceKey: () => undefined,
    } as unknown as ReturnType<typeof runtimeStorage.createThreadReviewStorage>),
  ];

  if (scheduler) {
    // Both the sender and receipt admission await WebCrypto. Keep each real
    // digest under waitOne so a late redelivery cannot outlive the test clock.
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    spies.push(vi.spyOn(crypto.subtle, "digest").mockImplementation((algorithm, data) =>
      scheduler.schedule(digest(algorithm, data), "commandHash"),
    ));
  }

  const registry = {
    onEvent: () => () => {},
    setPwrAgentThreadTodoHandler: () => {},
    resolveThreadWorkspaceCwd: async () => await schedule("resolveThreadWorkspaceCwd", () => options.workspaceCwd),
    resolveThreadPrimaryDirectory: async () => await schedule("resolveThreadPrimaryDirectory", () => undefined),
    readThreadHandoffSettings: async () => ({}),
  };
  spies.push(
    vi.spyOn(backendRegistry, "getDesktopBackendRegistry").mockReturnValue(
      registry as unknown as ReturnType<typeof backendRegistry.getDesktopBackendRegistry>,
    ),
  );

  todoRuntime.installThreadTodoRuntime({
    registry: registry as unknown as Parameters<typeof todoRuntime.installThreadTodoRuntime>[0]["registry"],
    broadcast: () => {},
    listProjects: async (key?: string) => await schedule(
      `listProjects:${key ?? "all"}`,
      () => key ? projects.filter(project => project.key === key) : [...projects],
    ),
    readDefaultMergeMethod: () => "squash",
    feed: { loadOwners: async () => [], managedThreadKeys: () => new Set(), onDelta: () => {} },
  });

  const cards = todoRuntime.getThreadTodoService();
  cards.setRunners({
    startThread: async () => ({ summary: "Started.", startedThread: { backend: "codex", threadId: "child-1" } }),
    mergePullRequest: async () => ({ summary: "Merged." }),
    startReview: async () => ({ summary: "Reviewed." }),
  } as unknown as Parameters<typeof cards.setRunners>[0]);

  const caps: FederationCapability[] = [...FEDERATION_CAPABILITIES];
  const state = { revoked: false };

  const desktop = {
    registry,
    backend: {},
    overlay: {},
    admin: {},
    recents: {},
    navigation: {},
    factoryProjects: async () => ({ projects: [] }),
    messagingPlatforms: async () => [],
    projects: { handle: async () => ({}) },
    reviews: localThreadTodoOperations,
    reviewedStart: { get: (id: string) => cards.get(id), run: localThreadTodoOperations.runAction },
    readReview: () => undefined,
    questions: { list: () => ({ questions: [] }), listPending: () => [], listDismissed: () => [] },
    notices: async () => ({ ok: true, snapshot: { unread: [], scheduled: [], earlier: [] } }),
    research: {},
    handoff: () => undefined,
    store: receiptStore,
  } as unknown as DesktopEngineServices;

  const platform = createDesktopPlatformHandlers(buildDesktopPlatformServices({
    owner: OWNER,
    desktop,
    services: {} as Parameters<typeof buildDesktopPlatformServices>[0]["services"],
    isThreadServices: (s): s is never => Boolean(s && false),
    pty: {} as Parameters<typeof buildDesktopPlatformServices>[0]["pty"],
    leaseTarget: new AsyncLocalStorage<string>(),
    input: {} as Parameters<typeof buildDesktopPlatformServices>[0]["input"],
    upload: async () => { throw new Error("unused"); },
  }));

  const dispatcher = createDesktopDomainAdapter({
    owner: OWNER,
    store: receiptStore,
    capabilities: () => [...caps],
    authorize: () => !state.revoked,
    ...platform,
  });

  const authority = decideThreadAuthority({
    actor: VIEWER,
    directAdmin: true,
    fullThreadAccess: true,
    canOperate: true,
  });

  const context = (): OwnerContext => ({
    authenticatedOrigin: VIEWER,
    grants: ALL_GRANTS,
    role: 1,
    threadAuthority: authority,
    currentAccess: () => state.revoked
      ? undefined
      : { caps: [...caps], grants: ALL_GRANTS, threadAuthority: authority },
  });

  return {
    store,
    cards,
    caps,
    hasPendingLookup: () => pendingLookups > 0,
    get revoked() { return state.revoked; },
    set revoked(value: boolean) { state.revoked = value; },
    async dispatch(body, requestId) {
      const base = {
        ...body,
        owner: OWNER,
        requestId,
        createdAtMs: BigInt(Date.now()),
        payloadHash: new Uint8Array(32),
      } as Dispatch;
      const hash = await commandHash(base, encodeCbor);
      return await dispatcher.dispatch({ ...base, payloadHash: hash } as Dispatch, context());
    },
    close() {
      todoRuntime.resetThreadTodoServiceForTests();
      for (const spy of spies) spy.mockRestore();
    },
  };
}

afterEach(() => {
  todoRuntime.resetThreadTodoServiceForTests();
  vi.restoreAllMocks();
});

// Pinned DST counterexamples

function pinnedScheduler() {
  return fc.sample(fc.scheduler(), { seed: 1, numRuns: 1 })[0]!;
}

it("DST pinned: todo.plan writes nothing and reports failed when revoked while resolving placement", async () => {
  const clock = createSimulatedClock();
  const scheduler = pinnedScheduler();
  const owner = makeOwnerHarness({ scheduler, workspaceCwd: "/proj/alpha" });
  try {
    let receipt: Receipt | undefined;
    const pending = owner.dispatch({
      tag: "todo.plan",
      target: { kind: "thread", thread: THREAD },
      typedInput: { itemId: "plan", revision: Buffer.alloc(16), plan: "Ship\nStep 1" },
    }, "dst-plan-revoke").then(r => { receipt = r; });

    await drainSchedulerUntil(scheduler, owner.hasPendingLookup);
    owner.caps.splice(owner.caps.indexOf("thread_todos"), 1);

    await drainSchedulerUntil(scheduler, () => receipt !== undefined);
    await pending;
    expect(receipt).toMatchObject({ state: "completed", outcome: "failed" });
    expect(owner.store.snapshot()).toEqual([]);
  } finally {
    owner.close();
    clock.restore();
  }
});

it("DST pinned: todo.project writes nothing and reports failed when revoked while listing projects", async () => {
  const clock = createSimulatedClock();
  const scheduler = pinnedScheduler();
  const owner = makeOwnerHarness({ scheduler });
  try {
    const card = owner.cards.add({ ...THREAD, input: { title: "Move me" } }).todo;
    let receipt: Receipt | undefined;
    const pending = owner.dispatch({
      tag: "todo.project",
      target: { kind: "thread", thread: THREAD },
      typedInput: {
        itemId: card.id,
        revision: todoRevision(card.updatedAt),
        projectKey: PROJECTS[0]!.key,
      },
    }, "dst-project-revoke").then(r => { receipt = r; });

    await drainSchedulerUntil(scheduler, owner.hasPendingLookup);
    owner.revoked = true;

    await drainSchedulerUntil(scheduler, () => receipt !== undefined);
    await pending;
    expect(receipt).toMatchObject({ state: "completed", outcome: "failed" });
    expect(owner.cards.get(card.id)).toEqual(card);
  } finally {
    owner.close();
    clock.restore();
  }
});

it("DST pinned: todo.change raisePlan and setProject write nothing when revoked mid-lookup", async () => {
  const clock = createSimulatedClock();
  const scheduler = pinnedScheduler();
  const owner = makeOwnerHarness({ scheduler, workspaceCwd: "/proj/alpha" });
  try {
    const card = owner.cards.add({ ...THREAD, input: { title: "Existing" } }).todo;
    let planReceipt: Receipt | undefined;
    const planPending = owner.dispatch({
      tag: "todo.change",
      target: { owner: OWNER },
      typedInput: { kind: "raisePlan", value: { ...THREAD, title: "Revoked plan", items: ["Step 1"] } },
    }, "dst-change-plan").then(r => { planReceipt = r; });

    await drainSchedulerUntil(scheduler, owner.hasPendingLookup);
    owner.caps.splice(owner.caps.indexOf("thread_todos"), 1);

    await drainSchedulerUntil(scheduler, () => planReceipt !== undefined);
    await planPending;
    expect(planReceipt).toMatchObject({ state: "completed", outcome: "failed" });
    expect(owner.cards.list({ ...THREAD, status: "all" })).toEqual([card]);

    owner.caps.push("thread_todos");
    let projReceipt: Receipt | undefined;
    const projPending = owner.dispatch({
      tag: "todo.change",
      target: { owner: OWNER },
      typedInput: { kind: "setProject", value: { id: card.id, projectKey: PROJECTS[0]!.key } },
    }, "dst-change-project").then(r => { projReceipt = r; });

    await drainSchedulerUntil(scheduler, owner.hasPendingLookup);
    owner.revoked = true;

    await drainSchedulerUntil(scheduler, () => projReceipt !== undefined);
    await projPending;
    expect(projReceipt).toMatchObject({ state: "completed", outcome: "failed" });
    expect(owner.cards.get(card.id)).toEqual(card);
  } finally {
    owner.close();
    clock.restore();
  }
});

// Pinned MBT counterexamples

it("MBT pinned: todo.batch refuses atomically without partial commit or uncertain receipt when one card has unchecked steps", async () => {
  const clock = createSimulatedClock();
  const owner = makeOwnerHarness();
  try {
    const plain = owner.cards.add({ ...THREAD, input: { title: "Plain" } }).todo;
    const blocked = owner.cards.add({ ...THREAD, input: { title: "Blocked", items: ["Unchecked step"] } }).todo;
    const before = owner.store.snapshot();

    const receipt = await owner.dispatch({
      tag: "todo.batch",
      target: { kind: "thread", thread: THREAD },
      typedInput: {
        items: [
          { itemId: plain.id, revision: todoRevision(plain.updatedAt) },
          { itemId: blocked.id, revision: todoRevision(blocked.updatedAt) },
        ],
      },
    }, "mbt-batch-partial");

    expect(receipt).toMatchObject({ state: "completed", outcome: "failed" });
    expect(owner.store.snapshot()).toEqual(before);
  } finally {
    owner.close();
    clock.restore();
  }
});

it("MBT pinned: resolveBatch rejects stale seenUpdatedAt even when every card is already resolved", () => {
  const clock = createSimulatedClock();
  const owner = makeOwnerHarness();
  try {
    const card = owner.cards.add({ ...THREAD, input: { title: "Done already" } }).todo;
    const staleSeen = card.updatedAt;
    clock.advance(5);
    owner.cards.resolve({ id: card.id, status: "done" });

    expect(() => owner.cards.resolveBatch([
      { id: card.id, status: "done", seenUpdatedAt: staleSeen },
    ])).toThrow(ThreadTodoError);
  } finally {
    owner.close();
    clock.restore();
  }
});

it("MBT pinned: resolveBatch atomic mode without seenUpdatedAt returns failed items on under-lock WAL refusals instead of throwing", () => {
  for (const mutation of ["dismissed", "deleted", "blocking_step"] as const) {
    const clock = createSimulatedClock();
    const owner = makeOwnerHarness();
    try {
      const cardA = owner.cards.add({ ...THREAD, input: { title: "Card A" } }).todo;
      const cardB = owner.cards.add({ ...THREAD, input: { title: "Card B" } }).todo;
      const origTx = owner.store.transaction.bind(owner.store);
      let injected = false;
      owner.store.transaction = <T>(work: () => T): T => {
        if (!injected) {
          injected = true;
          clock.advance(5);
          if (mutation === "dismissed") {
            owner.store.setStatus({ id: cardB.id, status: "dismissed", now: clock.now() });
          } else if (mutation === "deleted") {
            owner.store.deleteRow(cardB.id);
          } else {
            owner.store.setItems({
              id: cardB.id,
              items: [{ id: "step-1", text: "Unchecked", checked: false }],
              now: clock.now(),
            });
          }
        }
        return origTx(work);
      };

      const result = owner.cards.resolveBatch(
        [
          { id: cardA.id, status: "done" },
          { id: cardB.id, status: "done" },
        ],
        { atomic: true },
      );

      expect(result.todos, mutation).toEqual([]);
      expect(result.failed, mutation).toHaveLength(1);
      expect(result.failed[0]?.id, mutation).toBe(cardB.id);
      expect(owner.cards.get(cardA.id).status, mutation).toBe("open");
    } finally {
      owner.close();
      clock.restore();
    }
  }

  // With seenUpdatedAt supplied, a concurrent revision change before BEGIN IMMEDIATE still throws conflict.
  const clock = createSimulatedClock();
  const owner = makeOwnerHarness();
  try {
    const cardA = owner.cards.add({ ...THREAD, input: { title: "Card A" } }).todo;
    const cardB = owner.cards.add({ ...THREAD, input: { title: "Card B" } }).todo;
    const origTx = owner.store.transaction.bind(owner.store);
    let injected = false;
    owner.store.transaction = <T>(work: () => T): T => {
      if (!injected) {
        injected = true;
        clock.advance(5);
        owner.store.setStatus({ id: cardB.id, status: "dismissed", now: clock.now() });
      }
      return origTx(work);
    };

    expect(() => owner.cards.resolveBatch(
      [
        { id: cardA.id, status: "done", seenUpdatedAt: cardA.updatedAt },
        { id: cardB.id, status: "done", seenUpdatedAt: cardB.updatedAt },
      ],
      { atomic: true },
    )).toThrow(ThreadTodoError);
    expect(owner.cards.get(cardA.id).status).toBe("open");
  } finally {
    owner.close();
    clock.restore();
  }
});

it("MBT pinned: reviewed todo.action refuses whitespace model or reasoningEffort with prelaunchRefusal instead of uncertain", async () => {
  const clock = createSimulatedClock();
  const owner = makeOwnerHarness();
  try {
    const prompt = "Launch task";
    const card = owner.cards.add({
      ...THREAD,
      input: { title: "Start", action: { type: "start_thread", prompt } },
    }).todo;
    const promptHash = createHash("sha256").update(prompt, "utf8").digest();

    for (const [label, start] of [
      ["blank model", { model: "   ", program: "daybreakBlue" as const }],
      ["blank reasoningEffort", { model: "gpt-5", reasoningEffort: "   ", program: "daybreakBlue" as const }],
    ] as const) {
      const receipt = await owner.dispatch({
        tag: "todo.action",
        target: { kind: "thread", thread: THREAD },
        typedInput: {
          itemId: card.id,
          revision: todoRevision(card.updatedAt),
          actionId: "start_thread",
          start: { ...start, promptHash, executionMode: "inherit" },
        },
      }, "mbt-start-" + label);
      expect(receipt, label).toMatchObject({
        state: "completed",
        outcome: "failed",
        result: { prelaunchRefusal: true },
      });
    }
    expect(owner.cards.get(card.id)).toEqual(card);
  } finally {
    owner.close();
    clock.restore();
  }
});

it("MBT pinned: todo.check preserves colons inside step IDs", async () => {
  const clock = createSimulatedClock();
  const owner = makeOwnerHarness();
  try {
    const card = owner.store.insert({
      id: "card-colon-1",
      ...THREAD,
      kind: "reminder",
      title: "Checklist",
      items: [{ id: "step:alpha:1", text: "Do thing", checked: false }],
      now: clock.now(),
    });
    const receipt = await owner.dispatch({
      tag: "todo.check",
      target: { kind: "thread", thread: THREAD },
      typedInput: {
        itemId: `${card.id}:step:alpha:1`,
        revision: todoRevision(card.updatedAt),
        checked: true,
      },
    }, "mbt-colon-step");

    expect(receipt).toMatchObject({ state: "completed", outcome: "completed" });
    expect(owner.cards.get(card.id).items).toEqual([{ id: "step:alpha:1", text: "Do thing", checked: true }]);
  } finally {
    owner.close();
    clock.restore();
  }
});

// Generated DST + MBT properties

const ownerStep = fc.oneof(
  fc.record({
    kind: fc.constant("plan" as const),
    viaChange: fc.boolean(),
    title: fc.constantFrom("Alpha", "Beta", "Gamma"),
    step: fc.constantFrom("Step 1", "Step 2"),
  }),
  fc.record({
    kind: fc.constant("project" as const),
    viaChange: fc.boolean(),
    projectIndex: fc.integer({ min: 0, max: PROJECTS.length - 1 }),
  }),
  fc.record({
    kind: fc.constant("edit" as const),
    title: fc.constantFrom("Owner Edit A", "Owner Edit B"),
  }),
  fc.record({
    kind: fc.constant("clock" as const),
    deltaMs: fc.integer({ min: -5000, max: 5000 }),
  }),
);

type OwnerStep = typeof ownerStep extends fc.Arbitrary<infer Step> ? Step : never;

async function replayOwnerSteps(
  scheduler: fc.Scheduler,
  steps: OwnerStep[],
  revokeMode: "none" | "cap" | "trust",
) {
  const clock = createSimulatedClock();
  const owner = makeOwnerHarness({ scheduler, workspaceCwd: "/proj/alpha" });
  try {
    const baseCard = owner.cards.add({ ...THREAD, input: { title: "Seed" } }).todo;
    let revokedAtStep = false;
    let peerWritesAfterRevocation = 0;
    let ownerEditsActive = false;
    const origInsert = owner.store.insert.bind(owner.store);
    const origReplace = owner.store.replaceContent.bind(owner.store);
    owner.store.insert = (record) => {
      if (revokedAtStep && !ownerEditsActive) peerWritesAfterRevocation += 1;
      return origInsert(record);
    };
    owner.store.replaceContent = (record) => {
      if (revokedAtStep && !ownerEditsActive) peerWritesAfterRevocation += 1;
      return origReplace(record);
    };
    let seq = 0;
    const pending: Promise<void>[] = [];
    let outstanding = 0;
    const track = (command: Promise<Receipt>) => {
      outstanding += 1;
      pending.push(command.then(
        receipt => {
          expect(receipt.state).toBe("completed");
          expect(["completed", "failed"]).toContain(receipt.outcome);
        },
        error => {
          // Check at rejection time. A later revocation cannot excuse an earlier error.
          if (!revokedAtStep || !(error instanceof CommandError) || error.code !== WireErrorCode.ERR_SCOPE_DENIED) throw error;
        },
      ).finally(() => { outstanding -= 1; }));
    };

    for (const step of steps) {
      if (step.kind === "clock") {
        pending.push(scheduler.schedule(Promise.resolve(), "clock").then(() => { clock.jump(step.deltaMs); }));
        continue;
      }
      if (step.kind === "edit") {
        pending.push(scheduler.schedule(Promise.resolve(), `edit:${step.title}`).then(() => {
          ownerEditsActive = true;
          try {
            const prev = owner.cards.get(baseCard.id);
            const next = owner.cards.update({ id: baseCard.id, title: step.title });
            expect(next.updatedAt).toBeGreaterThan(prev.updatedAt);
          } finally {
            ownerEditsActive = false;
          }
        }));
        continue;
      }
      if (step.kind === "plan") {
        const reqId = `dst-plan-${++seq}`;
        track(step.viaChange
          ? owner.dispatch({
              tag: "todo.change",
              target: { owner: OWNER },
              typedInput: { kind: "raisePlan", value: { ...THREAD, title: step.title, items: [step.step] } },
            }, reqId)
          : owner.dispatch({
              tag: "todo.plan",
              target: { kind: "thread", thread: THREAD },
              typedInput: { itemId: "plan", revision: Buffer.alloc(16), plan: `${step.title}\n${step.step}` },
            }, reqId)
        );
        continue;
      }
      const current = owner.cards.get(baseCard.id);
      const reqId = `dst-proj-${++seq}`;
      const projectKey = PROJECTS[step.projectIndex]!.key;
      track(step.viaChange
        ? owner.dispatch({
            tag: "todo.change",
            target: { owner: OWNER },
            typedInput: { kind: "setProject", value: { id: baseCard.id, projectKey } },
          }, reqId)
        : owner.dispatch({
            tag: "todo.project",
            target: { kind: "thread", thread: THREAD },
            typedInput: { itemId: baseCard.id, revision: todoRevision(current.updatedAt), projectKey },
          }, reqId)
      );
    }

    // A hash or edit isn't a lookup. A stale project command may also
    // finish without a lookup if an edit won the race.
    const tasks = Promise.allSettled(pending);
    const complete = () => outstanding === 0;
    await drainSchedulerUntil(scheduler, () => owner.hasPendingLookup() || complete());
    let revocation: Promise<void> | undefined;
    if (revokeMode !== "none") {
      revocation = scheduler.schedule(Promise.resolve(), `revoke:${revokeMode}`).then(() => {
        revokedAtStep = true;
        if (revokeMode === "cap") {
          const idx = owner.caps.indexOf("thread_todos");
          if (idx >= 0) owner.caps.splice(idx, 1);
        } else {
          owner.revoked = true;
        }
      });
    }

    await drainSchedulerUntil(scheduler, () => complete() && scheduler.count() === 0);
    await revocation;
    for (const result of await tasks) {
      if (result.status === "rejected") throw result.reason;
    }
    expect(peerWritesAfterRevocation).toBe(0);
    // Every stored card maintains non-negative monotonic updatedAt.
    for (const card of owner.store.snapshot()) {
      expect(card.updatedAt).toBeGreaterThanOrEqual(card.createdAt);
    }
    return owner.cards.get(baseCard.id);
  } finally {
    owner.close();
    clock.restore();
  }
}

it("DST pinned: owner edits apply in release order even without a peer command", async () => {
  const card = await replayOwnerSteps(fc.schedulerFor([2, 1]), [
    { kind: "edit", title: "Owner Edit A" },
    { kind: "edit", title: "Owner Edit B" },
  ], "none");
  expect(card.title).toBe("Owner Edit A");
});

it("DST pinned: a project lookup released before trust revocation can commit", async () => {
  // Sender hash, admission hash, project lookup, revocation.
  const card = await replayOwnerSteps(fc.schedulerFor([1, 2, 3, 4]), [
    { kind: "project", viaChange: false, projectIndex: 1 },
  ], "trust");
  expect(card.targetProject?.key).toBe(PROJECTS[1]!.key);
});

it("DST property: scheduled todo.plan and todo.project respect mid-flight revocation, concurrent edits and clock jumps", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.array(ownerStep, { minLength: 2, maxLength: 5, size: "max" }),
      fc.constantFrom("none" as const, "cap" as const, "trust" as const),
      async (scheduler, steps, revokeMode) => { await replayOwnerSteps(scheduler, steps, revokeMode); },
    ),
    { numRuns: dstRunCount(25) },
  );
});

it("MBT property: todo.batch is strictly all-or-nothing against the independent owner oracle", async () => {
  const cardSpecArb = fc.record({
    status: fc.constantFrom("open" as const, "open" as const, "done" as const, "dismissed" as const),
    hasUncheckedStep: fc.boolean(),
    staleRevision: fc.constantFrom(false, false, false, false, false, true),
    wrongThread: fc.constantFrom(false, false, false, false, false, true),
    selected: fc.constantFrom(true, true, true, false),
  });

  await fc.assert(
    fc.asyncProperty(
      fc.array(cardSpecArb, { minLength: 2, maxLength: 5, size: "max" }),
      async (specs) => {
        fc.pre(specs.some(s => s.selected));
        const clock = createSimulatedClock();
        const owner = makeOwnerHarness();
        try {
          const cards = specs.map((spec, idx) => {
            const targetThread = spec.wrongThread ? { backend: "codex" as const, threadId: "other" } : THREAD;
            const created = owner.cards.add({
              ...targetThread,
              input: {
                title: `Card ${idx}`,
                ...(spec.hasUncheckedStep ? { items: ["Pending step"] } : {}),
              },
            }).todo;
            if (spec.status !== "open") {
              clock.advance(1);
              owner.cards.resolve({ id: created.id, status: spec.status, allowOpenItems: true });
            }
            const current = owner.cards.get(created.id);
            return { spec, current };
          });

          const selected = cards.filter(c => c.spec.selected);
          const before = owner.store.snapshot();
          const oracleShouldSucceed = selected.every(({ spec, current }) =>
            !spec.wrongThread
            && !spec.staleRevision
            && (current.status === "done" || (current.status === "open" && !spec.hasUncheckedStep)),
          );

          const receipt = await owner.dispatch({
            tag: "todo.batch",
            target: { kind: "thread", thread: THREAD },
            typedInput: {
              items: selected.map(({ spec, current }) => ({
                itemId: current.id,
                revision: todoRevision(spec.staleRevision ? current.updatedAt - 1 : current.updatedAt),
              })),
            },
          }, "mbt-batch-prop");

          // Never uncertain on any deterministic card/revision state.
          expect(receipt.state).toBe("completed");
          expect(receipt.outcome).toBe(oracleShouldSucceed ? "completed" : "failed");

          if (!oracleShouldSucceed) {
            expect(owner.store.snapshot()).toEqual(before);
          } else {
            for (const { current } of selected) {
              expect(owner.cards.get(current.id).status).toBe("done");
            }
          }
        } finally {
          owner.close();
          clock.restore();
        }
      },
    ),
    { numRuns: dstRunCount(30) },
  );
});

it("MBT property: todo.plan never fabricates cards or returns uncertain for invalid plan bodies", async () => {
  const invalidPlanArb = fc.oneof(
    fc.constant(""),
    fc.array(fc.constantFrom(" ", "\t", "\n", "\r"), { minLength: 1, maxLength: 12 }).map(chars => chars.join("")),
    fc.integer({ min: THREAD_TODO_MAX_ITEMS + 1, max: THREAD_TODO_MAX_ITEMS + 5 })
      .map(n => ["Title", ...Array.from({ length: n }, (_, i) => `Step ${i + 1}`)].join("\n")),
    fc.integer({ min: THREAD_TODO_ITEM_TEXT_MAX_LENGTH + 1, max: THREAD_TODO_ITEM_TEXT_MAX_LENGTH + 20 })
      .map(len => `Title\n${"x".repeat(len)}`),
    fc.integer({ min: THREAD_TODO_ITEM_TEXT_MAX_LENGTH + 1, max: THREAD_TODO_ITEM_TEXT_MAX_LENGTH + 20 })
      .map(len => "y".repeat(len)),
  );

  await fc.assert(
    fc.asyncProperty(invalidPlanArb, async (plan) => {
      const clock = createSimulatedClock();
      const owner = makeOwnerHarness();
      try {
        const receipt = await owner.dispatch({
          tag: "todo.plan",
          target: { kind: "thread", thread: THREAD },
          typedInput: { itemId: "plan", revision: Buffer.alloc(16), plan },
        }, "mbt-invalid-plan");
        expect(receipt).toMatchObject({ state: "completed", outcome: "failed" });
        expect(owner.store.snapshot()).toEqual([]);
      } finally {
        owner.close();
        clock.restore();
      }
    }),
    { numRuns: dstRunCount(30) },
  );
});

it("MBT property: todo.plan replaces only the open plan card its itemId and revision name, and otherwise creates one", async () => {
  // Each step names the open plan card exactly, by a wrong ID, at another
  // revision, or not at all, after the card may have changed or closed.
  const stepArb = fc.record({
    before: fc.constantFrom("nothing" as const, "nothing" as const, "tick" as const, "resolve" as const),
    names: fc.constantFrom("current" as const, "current" as const, "other-id" as const, "older" as const, "newer" as const, "zero" as const),
  });

  await fc.assert(
    fc.asyncProperty(
      fc.array(stepArb, { minLength: 2, maxLength: 6, size: "max" }),
      async (steps) => {
        const clock = createSimulatedClock();
        const owner = makeOwnerHarness();
        try {
          // The model: the open plan card, if any, and how many cards exist.
          let open: { id: string } | undefined;
          let last: { id: string; updatedAt: number } = { id: "plan", updatedAt: 0 };
          let total = 0;
          for (const [index, step] of steps.entries()) {
            clock.advance(1);
            if (open && step.before === "tick") {
              owner.cards.setItemsChecked({ id: open.id, check: [owner.cards.get(open.id).items![0]!.id], uncheck: [] });
            } else if (open && step.before === "resolve") {
              owner.cards.resolve({ id: open.id, status: "done", allowOpenItems: true });
              open = undefined;
            }
            if (total) last = owner.cards.get(last.id);
            const before = owner.store.snapshot();
            const receipt = await owner.dispatch({
              tag: "todo.plan",
              target: { kind: "thread", thread: THREAD },
              typedInput: {
                itemId: step.names === "other-id" ? "another-card" : last.id,
                revision: step.names === "zero" ? Buffer.alloc(16) : todoRevision(
                  Math.max(0, last.updatedAt + (step.names === "older" ? -1 : step.names === "newer" ? 1 : 0)),
                ),
                plan: `Plan ${index}\nStep ${index}`,
              },
            }, `mbt-plan-${index}`);

            const accepted = !open || step.names === "current";
            expect({ step: index, state: receipt.state, outcome: receipt.outcome })
              .toEqual({ step: index, state: "completed", outcome: accepted ? "completed" : "failed" });
            const after = owner.store.snapshot();
            if (!accepted) {
              expect(after).toEqual(before);
              continue;
            }
            if (!open) total++;
            expect(after).toHaveLength(total);
            const card = after.find(entry => entry.status === "open")!;
            expect(card.title).toBe(`Plan: Plan ${index}`);
            if (open) expect(card.id).toBe(open.id);
            open = { id: card.id };
            last = card;
          }
        } finally {
          owner.close();
          clock.restore();
        }
      },
    ),
    { numRuns: dstRunCount(30) },
  );
});

type PlanRace = {
  start: "open" | "none";
  plans: Array<{ names: "current" | "zero"; redelivered: boolean }>;
  racing: Array<"tick" | "resolve" | "raise" | "back" | "forward">;
};

/**
 * Concurrent todo.plan commands against a plan card other owner work may
 * change, close or raise. The log holds the open plan card each write found,
 * so the check does not depend on the order the scheduler picked.
 */
async function replayPlanRace(scheduler: fc.Scheduler, { start, plans, racing }: PlanRace): Promise<void> {
  const clock = createSimulatedClock();
  const owner = makeOwnerHarness({ scheduler, workspaceCwd: "/proj/alpha" });
  try {
    const seen = start === "open"
      ? owner.cards.raisePlan({ ...THREAD, plan: { title: "Seen", items: ["Step"] } })
      : undefined;
    const writes = new Map<string, { id: string; updatedAt: number } | undefined>();
    const openPlan = () => owner.store.findOpenByKey({ ...THREAD, key: "plan" });
    const insert = owner.store.insert.bind(owner.store);
    const replace = owner.store.replaceContent.bind(owner.store);
    owner.store.insert = (record) => {
      expect(writes.has(record.title)).toBe(false);
      writes.set(record.title, openPlan());
      return insert(record);
    };
    owner.store.replaceContent = (record) => {
      expect(writes.has(record.title)).toBe(false);
      writes.set(record.title, openPlan());
      return replace(record);
    };

    const receipts: Array<{ index: number; receipt: Receipt }> = [];
    const pending = plans.flatMap(({ names, redelivered }, index) => {
      const named = names === "current" && seen;
      const send = () => owner.dispatch({
        tag: "todo.plan",
        target: { kind: "thread", thread: THREAD },
        typedInput: {
          itemId: named ? named.id : "plan",
          revision: named ? todoRevision(named.updatedAt) : Buffer.alloc(16),
          plan: `Race ${index}\nStep`,
        },
      }, `dst-race-${index}`).then(receipt => { receipts.push({ index, receipt }); });
      return redelivered ? [send(), send()] : [send()];
    });
    // Observe rejections immediately and surface them after all deliveries settle.
    let settled = false;
    const deliveries = Promise.allSettled(pending).finally(() => { settled = true; });
    if (racing.length) await drainSchedulerUntil(scheduler, () => owner.hasPendingLookup() || settled);
    const edits = Promise.allSettled(racing.map((kind, index) =>
      scheduler.schedule(Promise.resolve(), kind).then(() => {
        const open = openPlan();
        if (kind === "back" || kind === "forward") clock.jump(kind === "back" ? -5000 : 5000);
        else if (kind === "raise") owner.cards.raisePlan({ ...THREAD, plan: { title: `Owner ${index}`, items: ["Step"] } });
        else if (open && kind === "resolve") owner.cards.resolve({ id: open.id, status: "done", allowOpenItems: true });
        else if (open) owner.cards.setItemsChecked({ id: open.id, check: [open.items![0]!.id], uncheck: [] });
      }),
    ));
    await drainSchedulerUntil(scheduler, () => settled && scheduler.count() === 0);
    for (const result of [...await deliveries, ...await edits]) {
      if (result.status === "rejected") throw result.reason;
    }

    // Duplicate deliveries join the original admission. Only a distinct
    // command can trigger another workspace and primary-directory lookup.
    const lookups = scheduler.report().filter(task =>
      task.label === "resolveThreadWorkspaceCwd" || task.label === "resolveThreadPrimaryDirectory",
    );
    expect(lookups.length).toBeLessThanOrEqual(2 * plans.length);
    for (const { index, receipt } of receipts) {
      const title = `Plan: Race ${index}`;
      expect({ index, state: receipt.state, outcome: receipt.outcome })
        .toEqual({ index, state: "completed", outcome: writes.has(title) ? "completed" : "failed" });
      const replaced = writes.get(title);
      // A write over an open card names that card at the revision it had.
      if (replaced) expect({ index, id: replaced.id, updatedAt: replaced.updatedAt }).toEqual({ index, id: seen?.id, updatedAt: seen?.updatedAt });
      if (replaced) expect(plans[index]!.names).toBe("current");
    }
    // With no other owner work, exactly one of the commands that may write does.
    if (!racing.some(kind => kind === "tick" || kind === "resolve" || kind === "raise")) {
      const eligible = plans.filter(plan => !seen || plan.names === "current").length;
      expect(writes.size).toBe(Math.min(eligible, 1));
    }
    expect(owner.store.snapshot().filter(card => card.key === "plan" && card.status === "open").length).toBeLessThanOrEqual(1);
  } finally {
    owner.close();
    clock.restore();
  }
}

it("DST pinned: a late todo.plan redelivery finishes admission before the simulated clock is restored", async () => {
  // Hash all four sends (1–4), admit three (5–7), finish both placement
  // lookups (9–12), then release the last redelivery's admission hash (8).
  const scheduler = fc.schedulerFor([1, 2, 3, 4, 5, 6, 7, 10, 9, 12, 11, 8]);
  await replayPlanRace(scheduler, {
    start: "none",
    plans: [{ names: "zero", redelivered: true }, { names: "current", redelivered: true }],
    racing: [],
  });
  // The scheduler must own that last hash even when no placement work remains.
  expect(scheduler.report().at(-1)).toMatchObject({ taskId: 8, label: "commandHash", status: "resolved" });
});

it("DST property: concurrent todo.plan commands never overwrite a plan card they did not name", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.scheduler(),
      fc.record({
        start: fc.constantFrom("open" as const, "none" as const),
        plans: fc.array(fc.record({
          names: fc.constantFrom("current" as const, "current" as const, "zero" as const),
          redelivered: fc.boolean(),
        }), { minLength: 2, maxLength: 4, size: "max" }),
        racing: fc.array(fc.constantFrom("tick" as const, "resolve" as const, "raise" as const, "back" as const, "forward" as const), { maxLength: 3, size: "max" }),
      }),
      replayPlanRace,
    ),
    { numRuns: dstRunCount(10) },
  );
});
