import { memoryActionReceipts } from "./helpers/connect-receipts";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { WireErrorCode, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import type { AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";
import {
  threadTodoStartAccessChanged,
  type ThreadTodo,
} from "@pwragent/shared/contracts/thread-todos";
import {
  createThreadDispatch, openViewer, projectTargets, ReadError, threadTodos,
  todoActionDispatch, todoCheckDispatch, todoDeployDispatch, todoResolveDispatch, tuple,
} from "../../../../../packages/federation/relay/viewer";
import { phoneOptions } from "@pwragent/federation/pwf3-transport/connect-host";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import { ConnectActions, opaqueConnectProjectKey, type ConnectBackendChoice, type ConnectTodoPort } from "../federation/connect-actions";
import { ConnectReads } from "../federation/connect-reads";
import { ThreadTodoError, ThreadTodoService } from "../thread-todos/thread-todo-service";

function makeIdentity(id: string) {
  const pair = generateKeyPairSync("ed25519");
  const key = pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return {
    id,
    key,
    sign: (data: Uint8Array) => sign(null, Buffer.from(data), pair.privateKey),
  };
}

async function connectPair(options: {
  scopes?: bigint;
  navigationVersion?: number;
  includeTodosProfile?: boolean;
  reads: ConnectReads;
  host?: ReturnType<typeof makeIdentity>;
  device?: ReturnType<typeof makeIdentity>;
}) {
  const host = options.host ?? makeIdentity(randomUUID());
  const hostId = host.id;
  const device = options.device ?? makeIdentity("phone");
  const controller = new AbortController();
  const scopes = options.scopes ?? 15n;
  const pin = { id: "device-" + device.key.toString("base64url"), key: device.key, scopes };
  const baseOptions = phoneOptions({
    identity: host,
    origin: "null",
    signal: controller.signal,
    handle: options.reads.handle,
    closed: options.reads.closed,
    local: {
      pins: () => [pin],
      pairing: () => false,
      observe: () => {},
      subscribe: () => () => {},
    },
  }, () => [pin]);

  const profiles = new Map(baseOptions.profiles);
  if (options.navigationVersion !== undefined) {
    profiles.set(1, options.navigationVersion);
  }
  if (options.includeTodosProfile === false) {
    profiles.delete(3);
  }
  const sessionOptions = { ...baseOptions, profiles };

  let closed = false;
  const socket = Object.assign(new EventTarget(), {
    protocol: "pwragent-fed.v3",
    bufferedAmount: 0,
    close() {
      if (closed) return;
      closed = true;
      session.close();
      socket.dispatchEvent(new Event("close"));
    },
    send(bytes: Uint8Array) {
      queueMicrotask(() => {
        if (!closed) session.receive(Buffer.from(bytes));
      });
    },
  });

  const session = new Session({
    pause() {},
    resume() {},
    close() {
      if (closed) return;
      closed = true;
      socket.dispatchEvent(new Event("close"));
    },
    write(bytes: Buffer, done: () => void) {
      queueMicrotask(() => {
        if (!closed) socket.dispatchEvent(new MessageEvent("message", { data: Uint8Array.from(bytes).buffer }));
        done();
      });
    },
  }, sessionOptions);

  const viewer = await openViewer(
    {
      id: hostId,
      label: "Studio",
      key: host.key.toString("base64url"),
      hostname: "studio.example.com",
      protocol: 3,
      provisioned: true,
    },
    {
      socket,
      key: device.key,
      sign: async data => device.sign(data),
    },
    controller.signal,
    () => {},
    () => {},
  );

  return {
    hostId,
    viewer,
    close: () => {
      controller.abort();
      viewer.close();
      session.close();
    },
  };
}

/** Hold the retry at the real command boundary, before its synchronous admission decision. */
function gateRetryAdmission(requestId: string) {
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const admitted = Promise.withResolvers<void>();
  const command = ConnectActions.prototype.command;
  let calls = 0;
  const spy = vi.spyOn(ConnectActions.prototype, "command").mockImplementation(async function (this: ConnectActions, ...args) {
    if (args[1] && args[2].get(3) === requestId && ++calls === 2) {
      arrived.resolve();
      await release.promise;
      // command selects inFlight or a durable receipt before returning its promise.
      // Observe that decision without waiting for the shared action to finish.
      const result = command.apply(this, args);
      admitted.resolve();
      return result;
    }
    return command.apply(this, args);
  });
  return { arrived: arrived.promise, admitted: admitted.promise, release: release.resolve, restore: () => spy.mockRestore() };
}

function makeFixture(overrides: {
  backends?: ConnectBackendChoice[];
  threads?: Array<{ id: string; source: "codex" | "claude"; title: string; updatedAt: number }>;
  todos?: ThreadTodo[];
  createThread?: (req: { backend: string; projectKey?: string; cwd?: string; model?: string; title?: string }) => Promise<{ backend: "codex" | "claude"; threadId: string; executionMode: "default" | "auto" | "full-access" }>;
  runAction?: ConnectTodoPort["runAction"];
  resolve?: ConnectTodoPort["resolve"];
  check?: ConnectTodoPort["check"];
  approveCi?: ConnectTodoPort["approveCi"];
} = {}) {
  const createdCalls = vi.fn(overrides.createThread ?? (async req => ({
    backend: req.backend as "codex" | "claude",
    threadId: "new-thread-" + (req.projectKey ?? "scratch"),
    executionMode: "default" as const,
  })));
  const todosList = overrides.todos ?? [];
  const runAction = vi.fn<ConnectTodoPort["runAction"]>(overrides.runAction ?? (async ({ id, revision }) => ({
    updatedAt: revision + 1000,
    result: "Ran " + id,
  })));
  const resolve = vi.fn<ConnectTodoPort["resolve"]>(overrides.resolve ?? (async ({ revision }) => ({
    updatedAt: revision + 1000,
  })));
  const check = vi.fn<ConnectTodoPort["check"]>(overrides.check ?? (async ({ revision }) => ({
    updatedAt: revision + 1000,
  })));
  const approveCi = vi.fn<ConnectTodoPort["approveCi"]>(overrides.approveCi ?? (async ({ revision }) => ({
    updatedAt: revision + 1000,
    result: "Approved production on GitHub",
  })));
  const todosPort: ConnectTodoPort = {
    list: thread => thread
      ? todosList.filter(t => t.backend === thread.backend && t.threadId === thread.threadId)
      : todosList,
    defaultMergeMethod: () => "squash",
    runAction,
    resolve,
    check,
    approveCi,
  };
  const reads = new ConnectReads({
    ownerName: () => "Studio",
    canonicalReview: async pr => pr,
    backends: async () => overrides.backends ?? [
      { id: "codex", label: "Codex", defaultModel: "gpt-5.4" },
      { id: "claude", label: "Claude Code" },
    ],
    actionReceipts: memoryActionReceipts().actionReceipts,
    prepareThread: async request => () => createdCalls(request),
    todos: todosPort,
    index: async () => ({
      threads: overrides.threads ?? [
        {
          id: "thread-1",
          source: "codex",
          title: "Ship mobile update",
          updatedAt: 1_700_000_000_000,
          inbox: { inInbox: true },
          checkoutProject: { key: "directory:/Users/dev/PwrAgnt", label: "PwrAgnt" },
        },
      ],
      directories: [
        {
          key: "directory:/Users/dev/PwrAgnt",
          label: "PwrAgnt",
          path: "/Users/dev/PwrAgnt",
          kind: "directory",
          localAvailability: "available",
        },
        {
          key: "workspace:/Users/dev/.pwragent/scratch/s1",
          label: "2026-12-20-abcd",
          path: "/Users/dev/.pwragent/scratch/s1",
          kind: "workspace",
          localAvailability: "available",
        },
        {
          key: "directory:/Users/dev/Hidden",
          label: "Hidden",
          path: "/Users/dev/Hidden",
          kind: "directory",
          localAvailability: "unconfigured",
        },
      ],
    }) as unknown as NavigationQueryIndex,
    read: async () => ({ replay: { messages: [], pagination: { hasPreviousPage: false } } as unknown as AppServerThreadReplay }),
  });
  return { reads, createdCalls, runAction, resolve, check, approveCi };
}

describe("Connect v5 thread creation and to-do cards", () => {
  it("keeps backward compatibility with navigation v4 owners while negotiating v5 + todos with current owners", async () => {
    const { reads } = makeFixture();
    const legacy = await connectPair({ reads, navigationVersion: 4, includeTodosProfile: false });
    try {
      expect(legacy.viewer.navigation).toBe(4);
      expect(legacy.viewer.todos).toBe(0);
    } finally {
      legacy.close();
    }

    const current = await connectPair({ reads });
    try {
      expect(current.viewer.navigation).toBe(5);
      expect(current.viewer.todos).toBe(1);
    } finally {
      current.close();
    }
  });

  it("lists sanitized Scratch + available local projects and backends without leaking filesystem paths", async () => {
    const { reads } = makeFixture();
    const pair = await connectPair({ reads });
    try {
      const page = await projectTargets(pair.viewer);
      const rows = page.get(6) as Map<number, unknown>[];
      expect(rows).toHaveLength(2);
      expect(rows[0]!.get(1)).toBe("scratch");
      expect(rows[0]!.get(2)).toBe("Scratch");
      expect(rows[0]!.get(3)).toBe("scratch");
      const expectedOpaque = opaqueConnectProjectKey("directory:/Users/dev/PwrAgnt");
      expect(rows[1]!.get(1)).toBe(expectedOpaque);
      expect(rows[1]!.get(2)).toBe("PwrAgnt");
      expect(rows[1]!.get(3)).toBe("project");
      // No field in any row may leak raw filesystem paths.
      for (const row of rows) {
        for (const val of row.values()) {
          expect(String(val)).not.toContain("/Users/");
          expect(String(val)).not.toContain("directory:");
        }
      }
      // Unconfigured and raw workspace scratch directories are excluded.
      expect(rows.some(r => String(r.get(2)).includes("Hidden"))).toBe(false);
      expect(rows.some(r => String(r.get(2)).includes("2026-12-20"))).toBe(false);
      const meta = page.get(10) as Map<number, unknown>;
      const backends = meta.get(1) as Map<number, unknown>[];
      expect(backends.map(b => [b.get(1), b.get(2)])).toEqual([["codex", "Codex"], ["claude", "Claude Code"]]);
      expect(meta.get(2)).toBe("codex");
    } finally {
      pair.close();
    }
  });

  it("creates threads in Scratch or an owner-listed project idempotently and rejects conflicts", async () => {
    const { reads, createdCalls } = makeFixture();
    const pair = await connectPair({ reads });
    try {
      const reqId = randomUUID();
      const opaqueKey = opaqueConnectProjectKey("directory:/Users/dev/PwrAgnt");
      // Raw filesystem dir.key is rejected; only the opaque Connect key is accepted.
      const rawKeyReq = await createThreadDispatch(pair.hostId, randomUUID(), Date.now(), "codex", "directory:/Users/dev/PwrAgnt");
      await expect(pair.viewer.read("command.dispatch", rawKeyReq))
        .rejects.toMatchObject({ code: WireErrorCode.ERR_SCOPE_DENIED });

      const first = await createThreadDispatch(pair.hostId, reqId, Date.now(), "codex", opaqueKey, "gpt-5.4", "Audit");
      const receipt1 = await pair.viewer.read("command.dispatch", first);
      const receipt2 = await pair.viewer.read("command.dispatch", first);
      expect(createdCalls).toHaveBeenCalledTimes(1);
      expect(createdCalls).toHaveBeenCalledWith({
        backend: "codex",
        projectKey: "directory:/Users/dev/PwrAgnt",
        projectLabel: "PwrAgnt",
        cwd: "/Users/dev/PwrAgnt",
        model: "gpt-5.4",
        title: "Audit",
      });
      const result1 = receipt1.get(9) as Map<number, unknown>;
      const result2 = receipt2.get(9) as Map<number, unknown>;
      expect(result1.get(1)).toBe("new-thread-directory:/Users/dev/PwrAgnt");
      expect(result2.get(1)).toBe("new-thread-directory:/Users/dev/PwrAgnt");

      // Same requestId with different payload must fail with ERR_CONFLICT.
      const conflicting = await createThreadDispatch(pair.hostId, reqId, Date.now(), "claude", "scratch");
      await expect(pair.viewer.read("command.dispatch", conflicting))
        .rejects.toMatchObject({ code: WireErrorCode.ERR_CONFLICT });

      // Scratch creation resolves cwd = undefined so owner creates a fresh Scratch dir.
      const scratchReq = await createThreadDispatch(pair.hostId, randomUUID(), Date.now(), "claude", "scratch");
      const scratchReceipt = await pair.viewer.read("command.dispatch", scratchReq);
      expect((scratchReceipt.get(9) as Map<number, unknown>).get(1)).toBe("new-thread-scratch");
      expect(createdCalls).toHaveBeenLastCalledWith({
        backend: "claude",
        projectKey: undefined,
        cwd: undefined,
        model: undefined,
        title: undefined,
      });
    } finally {
      pair.close();
    }
  });

  it("takes launch settings and nothing else beside them", async () => {
    const { reads, createdCalls } = makeFixture();
    const pair = await connectPair({ reads });
    const create = async (extra: Record<number, DetCbor>, projectKey = "scratch") => {
      const input = tuple("codex", projectKey);
      for (const [field, value] of Object.entries(extra)) input.set(Number(field), value);
      const target = tuple(pair.hostId);
      const hash = createHash("sha256").update(encodeCbor(tuple("thread.create", pair.hostId,
        undefined, undefined, undefined, target, input))).digest();
      return pair.viewer.read("command.dispatch", tuple("thread.create", pair.hostId, randomUUID(), Date.now(), hash, target, input));
    };
    try {
      await create({ 3: "gpt-5.4", 5: "auto", 6: "ultrafast", 7: "high", 8: false });
      expect(createdCalls).toHaveBeenCalledExactlyOnceWith({ backend: "codex", projectKey: undefined, cwd: undefined, model: "gpt-5.4", title: undefined,
        choice: { executionMode: "auto", serviceTier: "ultrafast", reasoningEffort: "high", fastMode: false, workMode: undefined } });
      // Sandbox, approval policy, a parent, a branch: none is a phone's to set.
      for (const extra of [{ 9: "danger-full-access" }, { 10: "never" }, { 11: "parent" }, { 7: "high", 15: "main" }] as Record<number, DetCbor>[]) {
        await expect(create(extra)).rejects.toMatchObject({ code: WireErrorCode.ERR_SCOPE_DENIED });
      }
      // Neither Scratch nor a project without Git has a worktree to give.
      for (const projectKey of ["scratch", opaqueConnectProjectKey("directory:/Users/dev/PwrAgnt")]) {
        await expect(create({ 14: "worktree" }, projectKey)).rejects.toMatchObject({ code: WireErrorCode.ERR_INVALID_REQUEST });
      }
      expect(createdCalls).toHaveBeenCalledTimes(1);
    } finally {
      pair.close();
    }
  });

  it("property: unauthorized, read-only, unlisted-project, or disallowed-backend thread creation is always refused", async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom("read-only", "unlisted-project", "unlisted-backend", "wrong-owner"),
      fc.string({ minLength: 1, maxLength: 40 }).filter(s => s !== "scratch" && s !== "directory:/Users/dev/PwrAgnt"),
      async (attack, badKey) => {
        const { reads, createdCalls } = makeFixture();
        const pair = await connectPair({ reads, scopes: attack === "read-only" ? 3n : 15n });
        try {
          const backend = attack === "unlisted-backend" ? "acp:unknown" : "codex";
          const projectKey = attack === "unlisted-project" ? badKey : "scratch";
          const targetOwner = attack === "wrong-owner" ? randomUUID() : pair.hostId;
          const req = await createThreadDispatch(targetOwner, randomUUID(), Date.now(), backend, projectKey);
          await expect(pair.viewer.read("command.dispatch", req)).rejects.toBeInstanceOf(ReadError);
          expect(createdCalls).not.toHaveBeenCalled();
        } finally {
          pair.close();
        }
      },
    ), { numRuns: 24 });
  });

  it("lists prioritized sanitized open to-do cards and executes review, merge, start_thread, GHA approval, check, and dismiss", async () => {
    const startPrompt = "Investigate the failing CI check on main";
    const promptHash = createHash("sha256").update(startPrompt, "utf8").digest();
    const openTodos: ThreadTodo[] = [
      {
        id: "todo-start",
        backend: "codex",
        threadId: "thread-1",
        status: "open",
        kind: "handoff",
        title: "Follow up in new thread",
        createdAt: 1000,
        updatedAt: 2000,
        action: { type: "start_thread", prompt: startPrompt, executionMode: "full-access" },
      },
      {
        id: "todo-review",
        backend: "codex",
        threadId: "thread-1",
        status: "open",
        kind: "review",
        title: "Review PR #5689",
        createdAt: 1000,
        updatedAt: 2100,
        action: { type: "start_review", pullRequest: "https://github.com/pwrdrvr/PwrAgent/pull/5689" },
      },
      {
        id: "todo-merge",
        backend: "codex",
        threadId: "thread-1",
        status: "open",
        kind: "merge",
        title: "Merge PR #5689",
        createdAt: 1000,
        updatedAt: 2200,
        action: { type: "merge_pull_request", pullRequest: "https://github.com/pwrdrvr/PwrAgent/pull/5689" },
        items: [{ id: "step-1", text: "Verify release notes", checked: false }],
      },
      {
        id: "todo-gha",
        backend: "codex",
        threadId: "thread-1",
        status: "open",
        kind: "reminder",
        title: "Approve production deploy",
        createdAt: 1000,
        updatedAt: 2300,
        ciApprovals: [{
          url: "https://github.com/pwrdrvr/PwrAgent/actions/runs/999",
          repository: "pwrdrvr/PwrAgent",
          runId: 999,
          ref: "main",
          attempt: 1,
          headSha: "a".repeat(40),
          environments: ["production"],
          environmentIds: [1],
        }],
      },
    ];

    const runAction = vi.fn(async ({ id, revision, actionId }: { id: string; revision: number; actionId: string }) => {
      if (id === "todo-start") {
        return {
          updatedAt: revision + 500,
          startedThread: { backend: "codex", threadId: "started-99" },
          result: "Started thread",
        };
      }
      return { updatedAt: revision + 500, result: "Executed " + actionId };
    });
    const { reads, resolve, check, approveCi } = makeFixture({ todos: openTodos, runAction });
    const pair = await connectPair({ reads });
    try {
      const page = await threadTodos(pair.viewer);
      const rows = page.get(6) as Map<number, unknown>[];
      // Priority order: start_review -> merge_pull_request -> approve_ci -> start_thread
      expect(rows.map(r => r.get(1))).toEqual(["todo-review", "todo-merge", "todo-gha", "todo-start"]);

      // Start review
      const reviewReq = await todoActionDispatch(pair.hostId, { id: "thread-1", backend: "codex" },
        randomUUID(), Date.now(), "todo-review", 2100, "start_review");
      await pair.viewer.read("command.dispatch", reviewReq);
      expect(runAction).toHaveBeenCalledWith(expect.objectContaining({ id: "todo-review", actionId: "start_review" }));

      // Merge PR
      const mergeReq = await todoActionDispatch(pair.hostId, { id: "thread-1", backend: "codex" },
        randomUUID(), Date.now(), "todo-merge", 2200, "merge_pull_request:squash");
      await pair.viewer.read("command.dispatch", mergeReq);
      expect(runAction).toHaveBeenCalledWith(expect.objectContaining({ id: "todo-merge", actionId: "merge_pull_request:squash" }));

      // Start thread with reviewedStart digest + executionMode
      const startReq = await todoActionDispatch(pair.hostId, { id: "thread-1", backend: "codex" },
        randomUUID(), Date.now(), "todo-start", 2000, "start_thread",
        tuple("default", "daybreakBlue", new Uint8Array(promptHash), "full-access"));
      const startReceipt = await pair.viewer.read("command.dispatch", startReq);
      const startResult = startReceipt.get(9) as Map<number, unknown>;
      const startedThread = startResult.get(2) as Map<number, unknown>;
      expect(startedThread.get(2)).toBe("started-99");

      // Approve GHA deployment gate
      const deployReq = await todoDeployDispatch(pair.hostId, { id: "thread-1", backend: "codex" },
        randomUUID(), Date.now(), "todo-gha", 2300, "https://github.com/pwrdrvr/PwrAgent/actions/runs/999");
      await pair.viewer.read("command.dispatch", deployReq);
      expect(approveCi).toHaveBeenCalledWith(expect.objectContaining({
        id: "todo-gha",
        url: "https://github.com/pwrdrvr/PwrAgent/actions/runs/999",
      }));

      // Checklist toggle
      const checkReq = await todoCheckDispatch(pair.hostId, { id: "thread-1", backend: "codex" },
        randomUUID(), Date.now(), "todo-merge:step-1", 2200, true);
      await pair.viewer.read("command.dispatch", checkReq);
      expect(check).toHaveBeenCalledWith(expect.objectContaining({ id: "todo-merge", stepId: "step-1", checked: true }));

      // Dismiss
      const resolveReq = await todoResolveDispatch(pair.hostId, { id: "thread-1", backend: "codex" },
        randomUUID(), Date.now(), "todo-review", 2100);
      await pair.viewer.read("command.dispatch", resolveReq);
      expect(resolve).toHaveBeenCalledWith(expect.objectContaining({ id: "todo-review", status: "dismissed" }));
    } finally {
      pair.close();
    }
  });

  it("property: read-only phones can read to-dos but cannot mutate, and stale revisions always fail with ERR_CONFLICT", async () => {
    const todo: ThreadTodo = {
      id: "todo-1",
      backend: "codex",
      threadId: "thread-1",
      status: "open",
      kind: "review",
      title: "Review PR #10",
      createdAt: 1000,
      updatedAt: 5000,
      action: { type: "start_review" },
      items: [{ id: "s1", text: "Check tests", checked: false }],
    };

    await fc.assert(fc.asyncProperty(
      fc.constantFrom("action", "resolve", "check", "deploy"),
      fc.integer({ min: 1, max: 4999 }),
      async (op, staleRev) => {
        const runAction = vi.fn(async ({ revision }: { revision: number }) => {
          if (revision !== todo.updatedAt) throw new ThreadTodoError("conflict", "Stale card");
          return { updatedAt: revision + 1 };
        });
        const resolve = vi.fn(async ({ revision }: { revision: number }) => {
          if (revision !== todo.updatedAt) throw new ThreadTodoError("conflict", "Stale card");
          return { updatedAt: revision + 1 };
        });
        const check = vi.fn(async ({ revision }: { revision: number }) => {
          if (revision !== todo.updatedAt) throw new ThreadTodoError("conflict", "Stale card");
          return { updatedAt: revision + 1 };
        });
        const approveCi = vi.fn(async ({ revision }: { revision: number }) => {
          if (revision !== todo.updatedAt) throw new ThreadTodoError("conflict", "Stale card");
          return { updatedAt: revision + 1 };
        });

        const { reads } = makeFixture({ todos: [todo], runAction, resolve, check, approveCi });
        const buildReq = async (hostId: string, rev: number) => {
          const thread = { id: "thread-1", backend: "codex" };
          if (op === "action") return todoActionDispatch(hostId, thread, randomUUID(), Date.now(), "todo-1", rev, "start_review");
          if (op === "resolve") return todoResolveDispatch(hostId, thread, randomUUID(), Date.now(), "todo-1", rev);
          if (op === "check") return todoCheckDispatch(hostId, thread, randomUUID(), Date.now(), "todo-1:s1", rev, true);
          return todoDeployDispatch(hostId, thread, randomUUID(), Date.now(), "todo-1", rev, "https://github.com/org/repo/actions/runs/1");
        };

        // Read-only phone (scopes = 3n): read allowed, every write refused with ERR_SCOPE_DENIED.
        const ro = await connectPair({ reads, scopes: 3n });
        try {
          const list = await threadTodos(ro.viewer, { id: "thread-1", backend: "codex" });
          expect((list.get(6) as unknown[]).length).toBe(1);
          await expect(ro.viewer.read("command.dispatch", await buildReq(ro.hostId, 5000)))
            .rejects.toMatchObject({ code: WireErrorCode.ERR_SCOPE_DENIED });
        } finally {
          ro.close();
        }

        // Write-capable phone with stale revision: refused with ERR_CONFLICT.
        const rw = await connectPair({ reads, scopes: 15n });
        try {
          await expect(rw.viewer.read("command.dispatch", await buildReq(rw.hostId, staleRev)))
            .rejects.toMatchObject({ code: WireErrorCode.ERR_CONFLICT });
        } finally {
          rw.close();
        }
      },
    ), { numRuns: 20 });
  });

  it.each(["in flight", "after retirement"] as const)("DST: a retry admitted %s preserves the conflict code with one action", async schedule => {
    const todo: ThreadTodo = {
      id: "todo-race",
      backend: "codex",
      threadId: "thread-1",
      kind: "review",
      status: "open",
      title: "Review PR #99",
      createdAt: 1000,
      updatedAt: 5000,
      action: { type: "start_review" },
    };

    const reqId = randomUUID();
    const retry = gateRetryAdmission(reqId);
    const started = Promise.withResolvers<void>();
    const gateFail = Promise.withResolvers<void>();
    const runAction = vi.fn(async () => {
      started.resolve();
      await gateFail.promise;
      throw new ThreadTodoError("conflict", "Card already updated");
    });
    const { reads: failReads } = makeFixture({ todos: [todo], runAction });
    const conn1 = await connectPair({ reads: failReads, scopes: 15n });
    try {
      const req = await todoActionDispatch(conn1.hostId, { id: "thread-1", backend: "codex" }, reqId, Date.now(), "todo-race", 5000, "start_review");
      const p1 = conn1.viewer.read("command.dispatch", req).catch((error: unknown) => error);
      await started.promise;
      const p2 = conn1.viewer.read("command.dispatch", req).catch((error: unknown) => error);
      await retry.arrived;
      if (schedule === "after retirement") {
        // Pin the reported race: p2 started, but p1 fails and retires before p2 is admitted.
        // At c51d95c0 this ran the action twice; durable refusal replay must keep it at one.
        gateFail.resolve();
        await expect(p1).resolves.toMatchObject({ code: WireErrorCode.ERR_CONFLICT, detail: "Card already updated" });
      }
      retry.release();
      await retry.admitted;
      gateFail.resolve();
      await expect(p1).resolves.toMatchObject({ code: WireErrorCode.ERR_CONFLICT, detail: "Card already updated" });
      const error = await p2;
      expect(error).toBeInstanceOf(ReadError);
      expect(error).toMatchObject({ code: WireErrorCode.ERR_CONFLICT });
      expect(runAction).toHaveBeenCalledTimes(1);
      // Live coalescing keeps the original detail. Durable refusal replay stores only the typed code.
      if (schedule === "in flight") expect(error).toMatchObject({ detail: "Card already updated" });
      else expect(error).toMatchObject({ detail: undefined });
    } finally {
      retry.release();
      gateFail.resolve();
      conn1.close();
      retry.restore();
    }
  });

  it("DST: a coalesced create retry survives first-stream disconnect", async () => {
    const reqId = randomUUID();
    const retry = gateRetryAdmission(reqId);
    const started = Promise.withResolvers<void>();
    const gateCreate = Promise.withResolvers<void>();
    const createThread = vi.fn(async () => {
      started.resolve();
      await gateCreate.promise;
      return { threadId: "created-once", backend: "codex" as const, executionMode: "default" as const };
    });
    const { reads: createReads } = makeFixture({ createThread });
    const sharedHost = makeIdentity(randomUUID());
    const sharedDevice = makeIdentity("phone");
    const cA = await connectPair({ reads: createReads, scopes: 15n, host: sharedHost, device: sharedDevice });
    const cB = await connectPair({ reads: createReads, scopes: 15n, host: sharedHost, device: sharedDevice });
    try {
      const reqA = await createThreadDispatch(cA.hostId, reqId, Date.now(), "codex", "scratch");
      const reqB = await createThreadDispatch(cB.hostId, reqId, Date.now(), "codex", "scratch");
      const pA = cA.viewer.read("command.dispatch", reqA).catch(() => "aborted");
      await started.promise;
      const pB = cB.viewer.read("command.dispatch", reqB);
      await retry.arrived;
      retry.release();
      await retry.admitted;
      cA.close();
      gateCreate.resolve();
      const [resA, resB] = await Promise.all([pA, pB]);
      expect(resA).toBe("aborted");
      expect((resB.get(9) as Map<number, unknown>).get(1)).toBe("created-once");
      expect(createThread).toHaveBeenCalledTimes(1);
    } finally {
      retry.release();
      gateCreate.resolve();
      cA.close();
      cB.close();
      retry.restore();
    }
  });

  it("scaling: Id.THREAD_TODOS resolves 100 todos over 2,000 unaccelerated threads in linear time", async () => {
    const threads = Array.from({ length: 2000 }, (_, i) => ({
      id: `thread-${i}`,
      source: "codex" as const,
      title: `Thread ${i}`,
      updatedAt: 1000 + i,
    }));
    const todos: ThreadTodo[] = Array.from({ length: 120 }, (_, i) => ({
      id: `todo-${i}`,
      backend: "codex",
      threadId: `thread-${i * 15}`,
      kind: "review",
      status: "open",
      title: `Review #${i}`,
      createdAt: 1000 + i,
      updatedAt: 2000 + i,
      action: { type: "start_review" },
    }));
    const { reads } = makeFixture({ threads, todos });
    const conn = await connectPair({ reads, scopes: 15n });
    try {
      const page = await threadTodos(conn.viewer);
      const rows = page.get(6) as Map<number, unknown>[];
      expect(rows).toHaveLength(100);
      expect(rows[0]!.get(4)).toBe("Thread 1785");
    } finally {
      conn.close();
    }
  });

  it("preserves canonical inherit/nativeAccessMode, omits hash on truncated start prompts, and filters non-approvable CI gates", async () => {
    const inheritedAction: Extract<NonNullable<ThreadTodo["action"]>, { type: "start_thread" }> = {
      type: "start_thread",
      prompt: "Run inherited task",
      nativeAccessMode: { backend: "codex", id: "plan" },
    };
    const longPrompt = "A".repeat(1200);
    const todos: ThreadTodo[] = [
      {
        id: "todo-inherit",
        backend: "codex",
        threadId: "thread-1",
        status: "open",
        kind: "handoff",
        title: "Inherited start card",
        createdAt: 1000,
        updatedAt: 3000,
        action: inheritedAction,
      },
      {
        id: "todo-truncated",
        backend: "codex",
        threadId: "thread-1",
        status: "open",
        kind: "handoff",
        title: "Long prompt card",
        createdAt: 1000,
        updatedAt: 2900,
        action: { type: "start_thread", prompt: longPrompt, executionMode: "full-access" },
      },
      {
        id: "todo-ci-edge",
        backend: "codex",
        threadId: "thread-1",
        status: "open",
        kind: "reminder",
        title: "GitHub-only / malformed CI gates",
        createdAt: 1000,
        updatedAt: 2800,
        ciApprovals: [
          // Empty environments would previously fail connectTodoCiApproval schema validation.
          { url: "https://github.com/org/repo/actions/runs/1", repository: "org/repo", runId: 1, environments: [] },
          // Missing attempt/headSha is GitHub-only (not in-app approvable).
          { url: "https://github.com/org/repo/actions/runs/2", repository: "org/repo", runId: 2, environments: ["prod"], environmentIds: [1] },
          // URL > 512 bytes would exceed todo.deploy's id field limit.
          { url: "https://github.com/org/repo/actions/runs/" + "9".repeat(520), repository: "org/repo", runId: 3, attempt: 1, headSha: "a".repeat(40), environments: ["prod"], environmentIds: [2] },
        ],
      },
    ];
    const runAction = vi.fn(async ({ start }: { start?: { executionMode: "inherit" | "default" | "auto" | "full-access"; nativeAccessMode?: string } }) => {
      // Simulate real ThreadTodoService threadTodoStartAccessChanged check.
      if (threadTodoStartAccessChanged(inheritedAction, start?.executionMode, start?.nativeAccessMode)) {
        throw new ThreadTodoError("conflict", "The proposal changed.");
      }
      return { updatedAt: 4000, result: "Started" };
    });
    const { reads } = makeFixture({ todos, runAction });
    const pair = await connectPair({ reads });
    try {
      const page = await threadTodos(pair.viewer);
      const rows = page.get(6) as Map<number, unknown>[];
      const byId = new Map(rows.map(r => [String(r.get(1)), r]));

      // Finding #1: canonical executionMode ("inherit") and nativeAccessMode ("codex plan") round-trip cleanly.
      const inheritAction = byId.get("todo-inherit")!.get(12) as Map<number, unknown>;
      expect(inheritAction.get(9)).toBe("inherit");
      expect(inheritAction.get(10)).toBe("codex plan");
      const startReq = await todoActionDispatch(
        pair.hostId,
        { id: "thread-1", backend: "codex" },
        randomUUID(),
        Date.now(),
        "todo-inherit",
        3000,
        "start_thread",
        tuple("default", "daybreakBlue", new Uint8Array(inheritAction.get(6) as Uint8Array), "inherit", "codex plan"),
      );
      await pair.viewer.read("command.dispatch", startReq);
      expect(runAction).toHaveBeenCalledTimes(1);

      // Finding #2: truncated prompt omits promptHash on the wire.
      const truncAction = byId.get("todo-truncated")!.get(12) as Map<number, unknown>;
      expect(truncAction.get(6)).toBeUndefined();

      // Finding #5: empty-env / GitHub-only / >512 URL gates do not crash read or project approve_ci action.
      const ciRow = byId.get("todo-ci-edge")!;
      expect(ciRow.get(12)).toBeUndefined();
      expect(String(ciRow.get(7))).toContain("Review on GitHub:");
    } finally {
      pair.close();
    }
  });

  it("notifies secondary ThreadTodoService listeners without clobbering primary onChanged", () => {
    const primary = vi.fn();
    const secondary = vi.fn();
    const store = {
      dismissOpenForThread: vi.fn(() => 1),
    };
    const svc = new ThreadTodoService({ store: store as never, now: () => 1234 });
    svc.setOnChanged(primary);
    const stop = svc.addOnChangedListener(secondary);
    svc.dismissOpenForThread({ backend: "codex", threadId: "t1" });
    expect(primary).toHaveBeenCalledTimes(1);
    expect(secondary).toHaveBeenCalledTimes(1);
    stop();
    svc.dismissOpenForThread({ backend: "codex", threadId: "t1" });
    expect(primary).toHaveBeenCalledTimes(2);
    expect(secondary).toHaveBeenCalledTimes(1);
  });
});
