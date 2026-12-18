import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AppServerPendingRequestNotification,
  AppServerThreadSummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  buildThreadIdentityKey,
  classifyPendingServerRequestAttentionKind,
  NAVIGATION_ATTENTION_SCOPES,
  type NavigationAttentionScope,
  type NavigationCounts,
  type NavigationQuery,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { buildDirectorySummaries } from "@pwragent/shared/directory-navigation";
import { createNavigationQuerySnapshot } from "@pwragent/owner-core/navigation-query-projection";
import { NavigationQueryStore } from "@pwragent/owner-core/navigation-query-store";
import { LiveNavigationIndex } from "../app-server/live-navigation-index";

type RequestKind = "command-approval" | "mcp-approval" | "mcp-input" | "mcp-url" | "questionnaire";

type PendingReq = {
  requestId: string;
  threadId: string;
  notification: AppServerPendingRequestNotification;
};

function makeNotification(kind: RequestKind, threadId: string, requestId: string): AppServerPendingRequestNotification {
  switch (kind) {
    case "command-approval":
      return {
        method: "item/commandExecution/requestApproval",
        params: { requestId, threadId, turnId: "turn-1", itemId: "item-1" },
      };
    case "mcp-approval":
      return {
        method: "mcpServer/elicitation/request",
        params: {
          requestId,
          threadId,
          serverName: "github",
          message: "Approve tool call?",
          mode: "form",
          requestedSchema: { type: "object", properties: {} },
        },
      };
    case "mcp-input":
      return {
        method: "mcpServer/elicitation/request",
        params: {
          requestId,
          threadId,
          serverName: "github",
          message: "Enter token",
          mode: "form",
          requestedSchema: { type: "object", properties: { token: { type: "string" } } },
        },
      };
    case "mcp-url":
      return {
        method: "mcpServer/elicitation/request",
        params: {
          requestId,
          threadId,
          serverName: "oauth",
          message: "Authorize",
          mode: "url",
          url: "https://example.com/auth",
          elicitationId: `elicit-${requestId}`,
        },
      };
    case "questionnaire":
      return {
        method: "item/tool/requestUserInput",
        params: { requestId, threadId, turnId: "turn-1", itemId: "item-1", questions: [] },
      };
  }
}

type Op =
  | { kind: "request"; id: string; reqKind: RequestKind }
  | { kind: "resolve"; id: string; reqKind: RequestKind }
  | { kind: "question"; id: string; open: boolean }
  | { kind: "fail"; id: string }
  | { kind: "seen"; id: string }
  | { kind: "status"; id: string; active: boolean }
  | { kind: "snooze"; id: string; on: boolean }
  | { kind: "toggleArchive"; id: string }
  | {
    kind: "toggleArchiveWithConcurrentKeyChange";
    archiveId: string;
    otherId: string;
    target: "approval" | "input" | "question";
    on: boolean;
  };

const threadIdArb = fc.constantFrom("a", "b", "c", "d");
const reqKindArb = fc.constantFrom<RequestKind>(
  "command-approval",
  "mcp-approval",
  "mcp-input",
  "mcp-url",
  "questionnaire",
);

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("request" as const), id: threadIdArb, reqKind: reqKindArb }),
  fc.record({ kind: fc.constant("resolve" as const), id: threadIdArb, reqKind: reqKindArb }),
  fc.record({ kind: fc.constant("question" as const), id: threadIdArb, open: fc.boolean() }),
  fc.record({ kind: fc.constant("fail" as const), id: threadIdArb }),
  fc.record({ kind: fc.constant("seen" as const), id: threadIdArb }),
  fc.record({ kind: fc.constant("status" as const), id: threadIdArb, active: fc.boolean() }),
  fc.record({ kind: fc.constant("snooze" as const), id: threadIdArb, on: fc.boolean() }),
  fc.record({ kind: fc.constant("toggleArchive" as const), id: threadIdArb }),
  fc.record({
    kind: fc.constant("toggleArchiveWithConcurrentKeyChange" as const),
    archiveId: threadIdArb,
    otherId: threadIdArb,
    target: fc.constantFrom<"approval" | "input" | "question">("approval", "input", "question"),
    on: fc.boolean(),
  }),
);

function scopeCount(counts: NavigationCounts, scope: NavigationAttentionScope): number {
  const remote = counts.activeRemote ?? 0;
  switch (scope) {
    case "active":
      return counts.active;
    case "active-local":
      return counts.active - remote;
    case "active-remote":
      return remote;
    case "review":
      return counts.review;
    case "approval":
      return counts.approval ?? 0;
    case "input":
      return counts.input ?? 0;
    case "question":
      return counts.question ?? 0;
    case "failed":
      return counts.failed ?? 0;
    case "held":
      return counts.held ?? 0;
    case "delivery":
      return counts.delivery ?? 0;
    case "blocked":
      return counts.blocked ?? 0;
    case "waiting":
      return counts.waiting ?? 0;
  }
}

function makeFixture(threadIds: readonly string[] = ["a", "b", "c", "d"], observe?: (event: AgentEvent) => void) {
  let clock = 1_000;
  const providers = new Map<string, AppServerThreadSummary>(
    threadIds.map((id) => [
      id,
      {
        id,
        source: "codex",
        title: `Thread ${id}`,
        titleSource: "explicit",
        updatedAt: 500,
        linkedDirectories: [{ id: "project", label: "Project", path: "/project", kind: "local" }],
        threadStatus: "idle",
      },
    ]),
  );
  const archived = new Set<string>();
  const overlays = new Map<string, Partial<NavigationThreadSummary>>();
  const pendingRequests = new Map<string, PendingReq>();
  const openQuestions = new Set<string>();

  const rows = () => [...providers.values()].filter((row) => !archived.has(row.id));
  const projectRows = (threads: AppServerThreadSummary[]): NavigationThreadSummary[] =>
    threads.map((row) => ({
      ...row,
      inbox: { inInbox: false, lastSeenAt: 500 },
      ...overlays.get(row.id),
    }));
  const directories = (threads: NavigationThreadSummary[]) => ({
    directories: buildDirectorySummaries({ threads }),
  });

  const inputKeys = (): ReadonlySet<string> => {
    const keys = new Set<string>();
    for (const req of pendingRequests.values()) {
      keys.add(buildThreadIdentityKey("codex", req.threadId));
    }
    return keys;
  };
  const requestKindKeys = () => {
    const approvalRequestThreadKeys = new Set<string>();
    const userInputRequestThreadKeys = new Set<string>();
    for (const req of pendingRequests.values()) {
      const key = buildThreadIdentityKey("codex", req.threadId);
      if (classifyPendingServerRequestAttentionKind(req.notification) === "input") {
        userInputRequestThreadKeys.add(key);
      } else {
        approvalRequestThreadKeys.add(key);
      }
    }
    return { approvalRequestThreadKeys, userInputRequestThreadKeys };
  };
  const openQuestionKeys = (): ReadonlySet<string> => new Set(openQuestions);

  let version = 0;
  const directoryPass = vi.fn(directories);
  const join = vi.fn(async (input: AppServerThreadSummary[], coverage: { state: "complete" }) => {
    const threads = projectRows(input);
    return {
      threads,
      coverage,
      ...directories(threads),
      evaluatedAt: Date.now(),
      inputRequestThreadKeys: inputKeys(),
      ...requestKindKeys(),
      openQuestionThreadKeys: openQuestionKeys(),
    };
  });

  const live = new LiveNavigationIndex({
    backend: "all",
    version: () => `${version}:0`,
    changedKeys: () => [],
    sqlite: async (known) => structuredClone(rows().filter((row) => known.some((old) => old.id === row.id))),
    list: async () => ({ rows: structuredClone(rows()), coverage: { state: "complete" } }),
    join,
    cached: (_, id) => providers.get(id),
    projectRows: async (input) => projectRows(input),
    directories: async (threads) => directoryPass(threads),
    inputKeys,
    requestKindKeys,
    openQuestionKeys,
    retentionChanged: () => undefined,
    notify: () => undefined,
    failed: (error) => { throw error; },
  });

  const emit = (notification: AgentEvent["notification"]) => {
    const event: AgentEvent = { backend: "codex", notification };
    observe?.(event);
    live.event(event);
  };

  const freshOracleIndex = (evaluatedAt: number) => {
    const threads = projectRows(rows());
    return createNavigationQuerySnapshot({
      threads,
      ...directories(threads),
      coverage: { state: "complete" },
      evaluatedAt,
      inputRequestThreadKeys: inputKeys(),
      ...requestKindKeys(),
      openQuestionThreadKeys: openQuestionKeys(),
    });
  };

  const applyPendingChange = (id: string, reqKind: RequestKind, add: boolean, emitEvent: boolean) => {
    const reqKey = `${id}:${reqKind}`;
    if (add) {
      const notification = makeNotification(reqKind, id, reqKey);
      pendingRequests.set(reqKey, { requestId: reqKey, threadId: id, notification });
      if (emitEvent) emit(notification);
    } else if (pendingRequests.has(reqKey)) {
      pendingRequests.delete(reqKey);
      if (emitEvent) {
        if (reqKind === "mcp-url") {
          emit({
            method: "mcpServer/elicitation/complete",
            params: { threadId: id, elicitationId: `elicit-${reqKey}`, requestId: reqKey },
          });
        } else {
          emit({ method: "serverRequest/resolved", params: { threadId: id, requestId: reqKey } });
        }
      }
    }
  };

  const nextTime = () => {
    clock += 100;
    return clock;
  };

  return {
    live,
    providers,
    archived,
    overlays,
    pendingRequests,
    openQuestions,
    directoryPass,
    join,
    emit,
    freshOracleIndex,
    applyPendingChange,
    nextTime,
    close: () => live.close(),
  };
}

const attentionView = { id: "main-window", promoteOnTurnEnd: true } as const;

async function replay(ops: readonly Op[]) {
  const actualStore = new NavigationQueryStore();
  const oracleStore = new NavigationQueryStore();
  const f = makeFixture(["a", "b", "c", "d"], (event) => {
    actualStore.observeAttentionEvent(event);
    oracleStore.observeAttentionEvent(event);
  });
  try {
    await f.live.read();
    for (const [step, op] of ops.entries()) {
      if (op.kind === "request") {
        f.applyPendingChange(op.id, op.reqKind, true, true);
      } else if (op.kind === "resolve") {
        f.applyPendingChange(op.id, op.reqKind, false, true);
      } else if (op.kind === "question") {
        const key = buildThreadIdentityKey("codex", op.id);
        if (op.open) f.openQuestions.add(key);
        else f.openQuestions.delete(key);
        f.emit({
          method: "thread/operatorRequests/changed",
          params: { reason: "questions", backend: "codex", threadId: op.id },
        });
      } else if (op.kind === "fail") {
        const ts = f.nextTime();
        const provider = f.providers.get(op.id)!;
        provider.threadStatus = "idle";
        provider.updatedAt = ts;
        const overlay = f.overlays.get(op.id) ?? {};
        const prevSeen = overlay.inbox?.lastSeenAt ?? 500;
        f.overlays.set(op.id, {
          ...overlay,
          lastTurnFailedAt: ts,
          inbox: { inInbox: true, lastSeenAt: prevSeen },
        });
        f.emit({
          method: "turn/failed",
          params: {
            threadId: op.id,
            turnId: `t-${ts}`,
            turn: { id: `t-${ts}`, status: "failed", error: { message: "boom" } },
          },
        });
      } else if (op.kind === "seen") {
        const ts = f.nextTime();
        const overlay = f.overlays.get(op.id) ?? {};
        f.overlays.set(op.id, {
          ...overlay,
          inbox: { inInbox: false, lastSeenAt: ts },
        });
        f.emit({ method: "navigation/thread/seen", params: { threadId: op.id } });
      } else if (op.kind === "status") {
        const provider = f.providers.get(op.id)!;
        provider.threadStatus = op.active ? "active" : "idle";
        f.emit({
          method: "thread/status/changed",
          params: { threadId: op.id, status: { type: provider.threadStatus } },
        });
      } else if (op.kind === "snooze") {
        const now = Date.now();
        const overlay = f.overlays.get(op.id) ?? {};
        f.overlays.set(op.id, {
          ...overlay,
          snoozedAt: op.on ? now - 10 : undefined,
          snoozedUntil: op.on ? now + 600_000 : undefined,
        });
        f.emit({ method: "thread/snooze/updated", params: { threadId: op.id } });
      } else if (op.kind === "toggleArchive") {
        const nowArchived = !f.archived.has(op.id);
        if (nowArchived) f.archived.add(op.id);
        else f.archived.delete(op.id);
        f.emit(
          nowArchived
            ? { method: "thread/archived", params: { threadId: op.id } }
            : { method: "thread/unarchived", params: { threadId: op.id } },
        );
      } else if (op.kind === "toggleArchiveWithConcurrentKeyChange") {
        if (op.target === "question") {
          const key = buildThreadIdentityKey("codex", op.otherId);
          if (op.on) f.openQuestions.add(key);
          else f.openQuestions.delete(key);
        } else {
          f.applyPendingChange(op.otherId, op.target === "approval" ? "command-approval" : "questionnaire", op.on, false);
        }
        const nowArchived = !f.archived.has(op.archiveId);
        if (nowArchived) f.archived.add(op.archiveId);
        else f.archived.delete(op.archiveId);
        f.emit(
          nowArchived
            ? { method: "thread/archived", params: { threadId: op.archiveId } }
            : { method: "thread/unarchived", params: { threadId: op.archiveId } },
        );
      }

      let index = await f.live.read();
      for (let attempt = 0; attempt < 20 && !f.live.isCurrent(index); attempt++) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        index = await f.live.read();
      }
      const oracle = f.freshOracleIndex(index.evaluatedAt ?? Date.now());
      const readCounts = async (store: NavigationQueryStore, source: typeof index) =>
        (await store.readPage({
          scopeKey: "viewer",
          loadIndex: async () => source,
          incremental: true,
          request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer", attentionView, query: { kind: "directory-index" } },
        })).counts;
      const readScope = async (store: NavigationQueryStore, source: typeof index, scope: NavigationAttentionScope) =>
        store.readPage({
          scopeKey: "viewer",
          loadIndex: async () => source,
          incremental: true,
          request: {
            protocol: 2,
            consumer: "main-sidebar",
            inventory: "viewer",
            attentionView,
            pageSize: 100,
            query: { kind: "lens", lens: "attention", attention: scope } as NavigationQuery,
          },
        });

      const actualCounts = await readCounts(actualStore, index);
      const expectedCounts = await readCounts(oracleStore, oracle);
      expect({ step, op, counts: actualCounts }).toEqual({ step, op, counts: expectedCounts });

      for (const scope of NAVIGATION_ATTENTION_SCOPES) {
        const actualPage = await readScope(actualStore, index, scope);
        const expectedPage = await readScope(oracleStore, oracle, scope);
        const actualIds = actualPage.entries.map((entry) => entry.row.ref.threadId);
        const expectedIds = expectedPage.entries.map((entry) => entry.row.ref.threadId);
        expect({ step, op, scope, lensCounts: actualPage.counts }).toEqual({
          step,
          op,
          scope,
          lensCounts: expectedPage.counts,
        });
        expect({ step, op, scope, ids: actualIds }).toEqual({ step, op, scope, ids: expectedIds });
        expect({ step, op, scope, count: actualIds.length }).toEqual({
          step,
          op,
          scope,
          count: scopeCount(actualCounts, scope),
        });
      }
    }
  } finally {
    f.close();
  }
}

// Shrunk counterexample (seed -269811013): mcpServer/elicitation/request was missing
// from ROW_CHANGE_METHODS, so LiveNavigationIndex ignored arriving MCP approvals/inputs.
it("refreshes live Attention counts and scopes when mcpServer/elicitation/request arrives", () =>
  replay([
    { kind: "request", id: "a", reqKind: "mcp-input" },
    { kind: "request", id: "b", reqKind: "mcp-approval" },
    { kind: "resolve", id: "a", reqKind: "mcp-input" },
  ]));

// Shrunk counterexample (seed 55217433): replaceNavigationQueryMember passed `next`
// instead of `index` when subtracting a removed thread, producing negative counts.
it("keeps lens counts non-negative when archiving a thread concurrently with a request key change", () =>
  replay([
    { kind: "toggleArchiveWithConcurrentKeyChange", archiveId: "a", otherId: "a", target: "approval", on: true },
  ]));

// Companion counterexample: archiving one thread while another thread gains an approval
// must also update cached snapshot counts for the surviving thread.
it("updates cached counts for surviving threads when another thread is archived in the same wave", () =>
  replay([
    { kind: "toggleArchiveWithConcurrentKeyChange", archiveId: "a", otherId: "b", target: "approval", on: true },
    { kind: "toggleArchiveWithConcurrentKeyChange", archiveId: "a", otherId: "c", target: "question", on: true },
  ]));

it("matches fresh oracle across live pending requests, questions, failures, snoozes, and membership edits", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 16, size: "max" }), replay),
    { numRuns: Number(process.env.MBT_RUNS ?? 5) },
  );
});

// Scaling regression guard: pending request and question arrivals/resolutions must
// update Attention via sparse deltas (O(1) per changed thread), not full O(n) scans.
it("keeps Attention work O(1) per request/question transition regardless of inventory size", async () => {
  const n = 400;
  const ids = Array.from({ length: n }, (_, i) => `t-${i}`);
  const work: Record<string, number> = {};
  const store = new NavigationQueryStore({
    onAttentionWork: (stage, count) => { work[stage] = (work[stage] ?? 0) + count; },
  });
  const f = makeFixture(ids, (event) => store.observeAttentionEvent(event));
  try {
    await f.live.read();
    await store.readPage({
      scopeKey: "viewer",
      loadIndex: async () => f.live.read(),
      incremental: true,
      request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer", attentionView, pageSize: 20, query: { kind: "lens", lens: "attention" } },
    });
    await store.readPage({
      scopeKey: "viewer",
      loadIndex: async () => f.live.read(),
      incremental: true,
      request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer", attentionView, pageSize: 20, query: { kind: "lens", lens: "attention", attention: "approval" } },
    });
    f.directoryPass.mockClear();
    f.join.mockClear();
    for (const k of Object.keys(work)) delete work[k];

    for (let i = 0; i < 10; i++) {
      const kind: RequestKind = i % 2 === 0 ? "command-approval" : "mcp-approval";
      f.applyPendingChange("t-0", kind, true, true);
      let idx = await f.live.read();
      const narrowed = await store.readPage({
        scopeKey: "viewer",
        loadIndex: async () => idx,
        incremental: true,
        request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer", attentionView, pageSize: 20, query: { kind: "lens", lens: "attention", attention: "approval" } },
      });
      expect(narrowed.counts.approval).toBe(1);
      expect(narrowed.entries.map((e) => e.row.ref.threadId)).toEqual(["t-0"]);

      f.applyPendingChange("t-0", kind, false, true);
      idx = await f.live.read();
      const cleared = await store.readPage({
        scopeKey: "viewer",
        loadIndex: async () => idx,
        incremental: true,
        request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer", attentionView, pageSize: 20, query: { kind: "lens", lens: "attention", attention: "approval" } },
      });
      expect(cleared.counts.approval).toBeUndefined();
      expect(cleared.entries).toEqual([]);
    }

    // 20 single-thread transitions in a 400-thread inventory: sparse deltas touch
    // only the changed thread (20), never all n=400 threads (which was 8,000 before fix).
    expect(work.rank ?? 0).toBeLessThanOrEqual(20);
    expect(work.membership ?? 0).toBeLessThanOrEqual(20);
    expect(work["remote-membership"] ?? 0).toBe(0);
    expect(f.directoryPass).not.toHaveBeenCalled();
    expect(f.join).not.toHaveBeenCalled();
  } finally {
    f.close();
  }
});
