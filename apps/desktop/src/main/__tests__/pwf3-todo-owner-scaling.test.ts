import type {
  InsertThreadTodoRecord,
  ReplaceThreadTodoContentRecord,
  ThreadTodoResult,
  ThreadTodoStorage,
} from "@pwragent/owner-core/thread-todo-storage";
import type {
  ThreadTodo,
  ThreadTodoItem,
  ThreadTodoMergeMethod,
  ThreadTodoModelSettings,
  ThreadTodoStatus,
} from "@pwragent/shared/contracts/thread-todos";
import { afterEach, expect, it, vi } from "vitest";
import * as runtimeStorage from "../storage/desktop-runtime-storage";
import { listThreadEnvironments, listThreadTodoDispatchEnvironments } from "../thread-todos/thread-todo-dispatch";
import type { ThreadTodoProjectCandidate } from "../thread-todos/thread-todo-projects";
import * as todoRuntime from "../thread-todos/thread-todo-runtime";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";

function makeProjects(count: number): ThreadTodoProjectCandidate[] {
  return Array.from({ length: count }, (_, i) => ({
    key: `directory:/workspace/repo-${i}`,
    label: `Repo ${i}`,
    kind: "directory" as const,
    path: `/workspace/repo-${i}`,
    repositoryKey: `github.com/org/repo-${i}`,
  }));
}

function makeCountingStore(): ThreadTodoStorage & {
  readsOutsideTx: number;
  readsInsideTx: number;
  transactions: number;
} {
  const rows = new Map<string, ThreadTodo>();
  let inTx = false;
  const store = {
    readsOutsideTx: 0,
    readsInsideTx: 0,
    transactions: 0,
    transaction<T>(work: () => T): T {
      store.transactions += 1;
      const saved = new Map([...rows].map(([id, todo]) => [id, structuredClone(todo)]));
      inTx = true;
      try {
        return work();
      } catch (error) {
        rows.clear();
        for (const [id, todo] of saved) rows.set(id, todo);
        throw error;
      } finally {
        inTx = false;
      }
    },
    insert(record: InsertThreadTodoRecord): ThreadTodo {
      const todo: ThreadTodo = {
        id: record.id,
        backend: record.backend,
        threadId: record.threadId,
        ...(record.key ? { key: record.key } : {}),
        kind: record.kind,
        status: "open",
        title: record.title,
        createdAt: record.now,
        updatedAt: record.now,
        ...(record.items?.length ? { items: structuredClone(record.items) } : {}),
        ...(record.sourceProject ? { sourceProject: record.sourceProject } : {}),
        ...(record.targetProject ? { targetProject: record.targetProject } : {}),
      };
      rows.set(todo.id, todo);
      return structuredClone(todo);
    },
    replaceContent(record: ReplaceThreadTodoContentRecord): ThreadTodo {
      const prev = rows.get(record.id)!;
      const next: ThreadTodo = {
        ...prev,
        kind: record.kind,
        title: record.title,
        ...(record.targetProject ? { targetProject: record.targetProject } : {}),
        updatedAt: Math.max(record.now, prev.updatedAt + 1),
      };
      rows.set(record.id, next);
      return structuredClone(next);
    },
    setStatus(params: { id: string; status: ThreadTodoStatus; now: number; result?: ThreadTodoResult }): ThreadTodo {
      const prev = rows.get(params.id)!;
      const next: ThreadTodo = {
        ...prev,
        status: params.status,
        updatedAt: Math.max(params.now, prev.updatedAt + 1),
        ...(params.status === "open" ? {} : { resolvedAt: params.now }),
      };
      rows.set(params.id, next);
      return structuredClone(next);
    },
    setItems(params: { id: string; items: ThreadTodoItem[]; now: number }): ThreadTodo {
      const prev = rows.get(params.id)!;
      const next = { ...prev, items: structuredClone(params.items), updatedAt: Math.max(params.now, prev.updatedAt + 1) };
      rows.set(params.id, next);
      return structuredClone(next);
    },
    setError(params: { id: string; error: string; now: number }): ThreadTodo {
      const prev = rows.get(params.id)!;
      const next = { ...prev, error: params.error, updatedAt: Math.max(params.now, prev.updatedAt + 1) };
      rows.set(params.id, next);
      return structuredClone(next);
    },
    get(id: string): ThreadTodo | undefined {
      if (inTx) store.readsInsideTx += 1;
      else store.readsOutsideTx += 1;
      const row = rows.get(id);
      return row ? structuredClone(row) : undefined;
    },
    findByDependency: () => undefined,
    findOpenByKey: () => undefined,
    countOpen: () => 0,
    list: () => [...rows.values()],
    listOpenPullRequestCards: () => [],
    dismissOpenForThread: () => 0,
    getThreadModelSettings: (): ThreadTodoModelSettings | undefined => undefined,
    setThreadModelSettings: () => {},
    rememberDispatch: () => {},
    listProjectMergeMethods: (): Record<string, ThreadTodoMergeMethod> => ({}),
    getProjectMergeMethod: (): ThreadTodoMergeMethod | undefined => undefined,
    setProjectMergeMethod: () => false,
  };
  return store;
}

afterEach(() => {
  todoRuntime.resetThreadTodoServiceForTests();
  vi.restoreAllMocks();
});

it("scaling: readThreadTodoPlacement avoids O(N*P) directory scans for unlinked and linked threads", async () => {
  for (const [n, p] of [[10, 20], [20, 40], [40, 80]] as const) {
    const projects = makeProjects(p);
    let listCalls = 0;
    let rowsScanned = 0;
    const store = makeCountingStore();
    todoRuntime.resetThreadTodoServiceForTests();
    vi.spyOn(runtimeStorage, "createThreadTodoStorage").mockReturnValue(store);
    vi.spyOn(runtimeStorage, "createThreadDependencyStorage").mockReturnValue({
      get: () => undefined,
    } as unknown as ReturnType<typeof runtimeStorage.createThreadDependencyStorage>);
    vi.spyOn(runtimeStorage, "createThreadReviewStorage").mockReturnValue({
      trackingStartedAt: () => 0,
      list: () => [],
      get: () => undefined,
    } as unknown as ReturnType<typeof runtimeStorage.createThreadReviewStorage>);

    const registry = {
      onEvent: () => () => {},
      setPwrAgentThreadTodoHandler: () => {},
      resolveThreadWorkspaceCwd: async (_b: string, id: string) => id.startsWith("linked-") ? `/workspace/repo-0` : undefined,
      resolveThreadPrimaryDirectory: async (_b: string, id: string) => id.startsWith("linked-")
        ? { path: `/workspace/repo-0`, label: "Repo 0", kind: "directory" as const }
        : undefined,
    };

    todoRuntime.installThreadTodoRuntime({
      registry: registry as unknown as Parameters<typeof todoRuntime.installThreadTodoRuntime>[0]["registry"],
      broadcast: () => {},
      listProjects: async (key?: string) => {
        listCalls += 1;
        const rows = key ? projects.filter(project => project.key === key) : projects;
        rowsScanned += rows.length;
        return rows;
      },
      readDefaultMergeMethod: () => "squash",
      feed: { loadOwners: async () => [], managedThreadKeys: () => new Set(), onDelta: () => {} },
    });

    // Unlinked threads must scan 0 project rows.
    for (let i = 0; i < n; i += 1) {
      await todoRuntime.readThreadTodoPlacement(registry as never, { backend: "codex", threadId: `unlinked-${i}` });
    }
    expect({ n, p, listCalls, rowsScanned }, "unlinked").toEqual({ n, p, listCalls: 0, rowsScanned: 0 });

    // Linked threads must perform O(1) keyed lookups (N rows total, independent of P).
    for (let i = 0; i < n; i += 1) {
      const placement = await todoRuntime.readThreadTodoPlacement(registry as never, { backend: "codex", threadId: `linked-${i}` });
      expect(placement.sourceProject?.key).toBe("directory:/workspace/repo-0");
    }
    expect({ n, p, listCalls, rowsScanned }, "linked").toEqual({ n, p, listCalls: n, rowsScanned: n });
    vi.restoreAllMocks();
  }
});

it("scaling: setThreadTodoProject performs O(1) keyed project lookups rather than O(N*P) scans", async () => {
  for (const [n, p] of [[10, 20], [20, 40], [40, 80]] as const) {
    const projects = makeProjects(p);
    let listCalls = 0;
    let rowsScanned = 0;
    const store = makeCountingStore();
    todoRuntime.resetThreadTodoServiceForTests();
    vi.spyOn(runtimeStorage, "createThreadTodoStorage").mockReturnValue(store);
    vi.spyOn(runtimeStorage, "createThreadDependencyStorage").mockReturnValue({
      get: () => undefined,
    } as unknown as ReturnType<typeof runtimeStorage.createThreadDependencyStorage>);
    vi.spyOn(runtimeStorage, "createThreadReviewStorage").mockReturnValue({
      trackingStartedAt: () => 0,
      list: () => [],
      get: () => undefined,
    } as unknown as ReturnType<typeof runtimeStorage.createThreadReviewStorage>);

    todoRuntime.installThreadTodoRuntime({
      registry: { onEvent: () => () => {}, setPwrAgentThreadTodoHandler: () => {} } as never,
      broadcast: () => {},
      listProjects: async (key?: string) => {
        listCalls += 1;
        const rows = key ? projects.filter(project => project.key === key) : projects;
        rowsScanned += rows.length;
        return rows;
      },
      readDefaultMergeMethod: () => "squash",
      feed: { loadOwners: async () => [], managedThreadKeys: () => new Set(), onDelta: () => {} },
    });

    const service = todoRuntime.getThreadTodoService();
    const card = service.add({ backend: "codex", threadId: "t", input: { title: "Retarget" } }).todo;
    for (let i = 0; i < n; i += 1) {
      const targetKey = projects[i % p]!.key;
      const updated = await todoRuntime.setThreadTodoProject({ id: card.id, projectKey: targetKey });
      expect(updated.targetProject?.key).toBe(targetKey);
    }
    expect({ n, p, listCalls, rowsScanned }).toEqual({ n, p, listCalls: n, rowsScanned: n });
    vi.restoreAllMocks();
  }
});

it("scaling: listThreadTodoDispatchEnvironments skips unused lookups and keys repositoryOnly queries", async () => {
  for (const [n, p] of [[10, 20], [20, 40], [40, 80]] as const) {
    const projects = makeProjects(p);
    const card: ThreadTodo = {
      id: "handoff-1",
      backend: "codex",
      threadId: "t",
      kind: "handoff",
      status: "open",
      title: "Handoff",
      cwd: projects[0]!.path,
      sourceProject: { key: projects[0]!.key, label: projects[0]!.label, path: projects[0]!.path! },
      action: { type: "start_thread", prompt: "Go" },
      createdAt: 1,
      updatedAt: 1,
    };

    let threadEnvReads = 0;
    let presetReads = 0;
    let projectRowsScanned = 0;
    const baseDeps = {
      getTodo: () => card,
      listProjects: async (key?: string) => {
        const rows = key ? projects.filter(project => project.key === key) : projects;
        projectRowsScanned += rows.length;
        return rows;
      },
      readThreadEnvironmentId: async () => {
        threadEnvReads += 1;
        return "dev";
      },
      readProjectPresetId: async () => {
        presetReads += 1;
        return "staging";
      },
    };

    // 1. Empty environments catalog: 0 thread-env reads and 0 project-preset reads.
    for (let i = 0; i < n; i += 1) {
      const res = await listThreadTodoDispatchEnvironments({ id: card.id }, {
        ...baseDeps,
        listOptions: async () => [],
      });
      expect(res.defaultSource).toBe("none");
    }
    expect({ n, threadEnvReads, presetReads }, "empty environments").toEqual({ n, threadEnvReads: 0, presetReads: 0 });

    // 2. Thread environment already offered: 0 project-preset reads.
    for (let i = 0; i < n; i += 1) {
      const res = await listThreadTodoDispatchEnvironments({ id: card.id }, {
        ...baseDeps,
        listOptions: async () => [{ id: "dev", name: "Dev", sourcePath: "/dev.toml", actions: [] }],
      });
      expect(res).toMatchObject({ defaultEnvironmentId: "dev", defaultSource: "thread" });
    }
    expect({ n, threadEnvReads, presetReads }, "thread default hit").toEqual({ n, threadEnvReads: n, presetReads: 0 });

    // 3. repositoryOnly: keyed lookup scans N rows instead of N*P rows.
    for (let i = 0; i < n; i += 1) {
      const res = await listThreadTodoDispatchEnvironments({ id: card.id, repositoryOnly: true }, baseDeps);
      expect(res.repositoryKey).toBe(projects[0]!.repositoryKey);
    }
    expect({ n, p, projectRowsScanned }, "repositoryOnly keyed").toEqual({ n, p, projectRowsScanned: n });
  }
});

it("scaling: listThreadEnvironments lists one checkout and reads each default at most once per call", async () => {
  for (const [n, e] of [[10, 20], [20, 40], [40, 80]] as const) {
    const options = Array.from({ length: e }, (_, i) => ({ id: `env-${i}`, name: `Env ${i}`, sourcePath: `/env-${i}.toml`, actions: [] }));
    const project = { key: "directory:/workspace/repo-0", label: "Repo 0", path: "/workspace/repo-0" };
    for (const [offered, threadEnvironmentId, defaultSource, perCall] of [
      [[], "env-0", "none", { lists: 1, threadReads: 0, presetReads: 0 }],
      [options, "env-0", "thread", { lists: 1, threadReads: 1, presetReads: 0 }],
      [options, "gone", "project", { lists: 1, threadReads: 1, presetReads: 1 }],
    ] as const) {
      const counts = { lists: 0, threadReads: 0, presetReads: 0 };
      for (let i = 0; i < n; i += 1) {
        const answer = await listThreadEnvironments(
          { backend: "codex", threadId: `t-${i}` },
          { cwd: project.path, sourceProject: project },
          {
            listOptions: async () => {
              counts.lists += 1;
              return [...offered];
            },
            readThreadEnvironmentId: async () => {
              counts.threadReads += 1;
              return threadEnvironmentId;
            },
            readProjectPresetId: async () => {
              counts.presetReads += 1;
              return "env-1";
            },
          },
        );
        expect(answer.defaultSource).toBe(defaultSource);
      }
      expect({ n, e, ...counts }, defaultSource).toEqual({
        n,
        e,
        lists: perCall.lists * n,
        threadReads: perCall.threadReads * n,
        presetReads: perCall.presetReads * n,
      });
    }
  }
});

it("scaling: ThreadTodoService.resolveBatch reads each card once inside its transaction and avoids commits on atomic refusal", () => {
  for (const n of [10, 20, 40] as const) {
    const store = makeCountingStore();
    let clock = 1000;
    const service = new ThreadTodoService({ store, now: () => ++clock });
    const ids = Array.from({ length: n }, (_, i) =>
      service.add({ backend: "codex", threadId: `t-${i}`, input: { title: `Card ${i}` } }).todo.id,
    );
    const blocked = service.add({ backend: "codex", threadId: "t-blocked", input: { title: "Blocked", items: ["Step"] } }).todo;

    // Refused atomic batch: 0 transactions started.
    store.transactions = 0;
    store.readsInsideTx = 0;
    const refused = service.resolveBatch(
      [...ids, blocked.id].map(id => ({ id, status: "done" as const, seenUpdatedAt: service.get(id).updatedAt })),
      { atomic: true },
    );
    expect(refused.todos).toEqual([]);
    expect(refused.failed).toHaveLength(1);
    expect(store.transactions).toBe(0);

    // Valid batch of N cards: 1 transaction and at most N inside-tx reads (1 per card, not 2N).
    store.transactions = 0;
    store.readsInsideTx = 0;
    const settled = service.resolveBatch(
      ids.map(id => ({ id, status: "done" as const, seenUpdatedAt: service.get(id).updatedAt })),
      { atomic: true },
    );
    expect(settled.todos).toHaveLength(n);
    expect(settled.failed).toEqual([]);
    expect(store.transactions).toBe(1);
    expect(store.readsInsideTx).toBeLessThanOrEqual(n);
  }
});
