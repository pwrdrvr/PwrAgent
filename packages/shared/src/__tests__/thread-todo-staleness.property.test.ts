import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { buildThreadIdentityKey } from "../contracts/navigation";
import {
  threadTodoThreadKey,
  type ThreadTodo,
  type ThreadTodoAction,
  type ThreadTodoItem,
  type ThreadTodoKind,
} from "../contracts/thread-todos";
import {
  classifyThreadTodoStaleness,
  DEFAULT_STALE_TODO_IDLE_AFTER_TERMINAL_PR_MS,
  partitionThreadTodosByStaleness,
  type ThreadTodoStalenessPrSummary,
  type ThreadTodoStalenessThreadContext,
} from "../thread-todo-staleness";

const NOW = 1_800_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function makeTodo(overrides: Partial<ThreadTodo> = {}): ThreadTodo {
  return {
    id: overrides.id ?? "todo-1",
    backend: overrides.backend ?? "codex",
    threadId: overrides.threadId ?? "thread-1",
    kind: overrides.kind ?? "reminder",
    status: overrides.status ?? "open",
    title: overrides.title ?? "Plan: PWR-226 Agent memory",
    createdAt: overrides.createdAt ?? NOW - 16 * DAY_MS,
    updatedAt: overrides.updatedAt ?? NOW - 16 * DAY_MS,
    ...overrides,
  };
}

function makeSteps(total: number, checkedCount: number): ThreadTodoItem[] {
  return Array.from({ length: total }, (_, idx) => ({
    id: `step-${idx + 1}`,
    text: `Step ${idx + 1}`,
    checked: idx < checkedCount,
  }));
}

const prSummaryArb: fc.Arbitrary<ThreadTodoStalenessPrSummary> = fc.record({
  number: fc.integer({ min: 1, max: 9999 }),
  lifecycleState: fc.constantFrom("open" as const, "merged" as const, "closed" as const, undefined),
  mergedAt: fc.option(fc.integer({ min: NOW - 30 * DAY_MS, max: NOW }), { nil: undefined }),
  closedAt: fc.option(fc.integer({ min: NOW - 30 * DAY_MS, max: NOW }), { nil: undefined }),
});

const kindArb: fc.Arbitrary<ThreadTodoKind> = fc.constantFrom("reminder", "handoff", "review", "merge");

const actionArb: fc.Arbitrary<ThreadTodoAction | undefined> = fc.constantFrom<ThreadTodoAction | undefined>(
  undefined,
  { type: "merge_pull_request", pullRequest: "https://github.com/org/repo/pull/42" },
  { type: "start_review", pullRequest: "https://github.com/org/repo/pull/42" },
  { type: "start_thread", prompt: "Follow up" },
  { type: "send_message", prompt: "Ping", target: { backend: "codex", threadId: "thread-2" } },
);

const stepsArb: fc.Arbitrary<ThreadTodoItem[] | undefined> = fc.oneof(
  fc.constant(undefined),
  fc.integer({ min: 1, max: 8 }).chain((total) =>
    fc.integer({ min: 0, max: total }).map((checked) => makeSteps(total, checked))),
);

const todoArb: fc.Arbitrary<ThreadTodo> = fc.record({
  id: fc.constantFrom("todo-a", "todo-b", "todo-c"),
  kind: kindArb,
  action: actionArb,
  items: stepsArb,
  ageDays: fc.integer({ min: 0, max: 30 }),
  hasCiApprovals: fc.boolean(),
}).map((r) => makeTodo({
  id: r.id,
  kind: r.kind,
  ...(r.action ? { action: r.action } : {}),
  ...(r.items ? { items: r.items } : {}),
  ...(r.hasCiApprovals ? {
    ciApprovals: [{
      url: "https://github.com/org/repo/actions/runs/1",
      repository: "org/repo",
      runId: 1,
      environments: ["prod"],
    }],
  } : {}),
  createdAt: NOW - r.ageDays * DAY_MS,
  updatedAt: NOW - r.ageDays * DAY_MS,
}));

const threadContextArb: fc.Arbitrary<ThreadTodoStalenessThreadContext> = fc.record({
  running: fc.boolean(),
  locked: fc.boolean(),
  archived: fc.boolean(),
  settled: fc.boolean(),
  ageDays: fc.integer({ min: 0, max: 30 }),
  prs: fc.array(prSummaryArb, { maxLength: 3 }),
}).map((r) => ({
  threadKey: buildThreadIdentityKey("codex", "thread-1"),
  running: r.running,
  ...(r.locked ? { locked: true } : {}),
  ...(r.archived ? { archived: true } : {}),
  ...(r.settled ? { settled: true } : {}),
  updatedAt: NOW - r.ageDays * DAY_MS,
  prs: r.prs,
}));

describe("thread-todo-staleness classifier properties & examples", () => {
  it("hard guard: never marks a card stale while its owning thread is actively running", () => {
    fc.assert(
      fc.property(todoArb, threadContextArb, (todo, ctx) => {
        const runningCtx = { ...ctx, running: true };
        const result = classifyThreadTodoStaleness(todo, runningCtx, { now: NOW });
        expect(result.stale).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  it("hard guard: never marks a card stale when operator marked it Keep active", () => {
    fc.assert(
      fc.property(todoArb, threadContextArb, (todo, ctx) => {
        const result = classifyThreadTodoStaleness(todo, ctx, {
          now: NOW,
          keepActiveIds: new Set([todo.id]),
        });
        expect(result.stale).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  it("hard guard: never marks merge_pull_request, start_review, or CI approval offers stale for an open PR", () => {
    const offerArb: fc.Arbitrary<ThreadTodo> = fc.constantFrom(
      makeTodo({
        id: "merge-offer",
        kind: "merge",
        action: { type: "merge_pull_request", pullRequest: "https://github.com/org/repo/pull/99" },
      }),
      makeTodo({
        id: "review-offer",
        kind: "review",
        action: { type: "start_review", pullRequest: "https://github.com/org/repo/pull/99" },
      }),
      makeTodo({
        id: "ci-offer",
        kind: "reminder",
        ciApprovals: [{
          url: "https://github.com/org/repo/actions/runs/5",
          repository: "org/repo",
          runId: 5,
          environments: ["production"],
        }],
      }),
    );

    fc.assert(
      fc.property(offerArb, threadContextArb, (todo, ctx) => {
        const openPrCtx: ThreadTodoStalenessThreadContext = {
          ...ctx,
          running: false,
          prs: [...(ctx.prs ?? []), { number: 99, lifecycleState: "open" }],
        };
        const result = classifyThreadTodoStaleness(todo, openPrCtx, { now: NOW });
        expect(result.stale).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  it("hard guard: never marks a card with an open PR stale unless 100% of its steps are checked (or thread archived)", () => {
    fc.assert(
      fc.property(todoArb, threadContextArb, (todo, ctx) => {
        const items = todo.items ?? [];
        const allChecked = items.length > 0 && items.every((item) => item.checked);
        fc.pre(!allChecked);
        const nonArchivedOpenPrCtx: ThreadTodoStalenessThreadContext = {
          ...ctx,
          running: false,
          archived: undefined,
          prs: [...(ctx.prs ?? []), { number: 512, lifecycleState: "open" }],
        };
        const result = classifyThreadTodoStaleness(todo, nonArchivedOpenPrCtx, { now: NOW });
        expect(result.stale).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  it("classifies completed 8-of-8 plan checklist on a locked merged-PR thread as stale (done)", () => {
    const todo = makeTodo({
      id: "plan-pwr-226",
      title: "Plan: PWR-226 Agent memory",
      items: makeSteps(8, 8),
      updatedAt: NOW - 16 * DAY_MS,
    });
    const ctx: ThreadTodoStalenessThreadContext = {
      threadKey: threadTodoThreadKey(todo),
      running: false,
      locked: true,
      prs: [{ number: 4015, lifecycleState: "merged", mergedAt: NOW - 16 * DAY_MS }],
    };

    const result = classifyThreadTodoStaleness(todo, ctx, { now: NOW });
    expect(result.stale).toBe(true);
    expect(result.reasonCode).toBe("all_steps_checked");
    expect(result.suggestedResolution).toBe("done");
    expect(result.reason).toContain("All 8 steps checked");
    expect(result.reason).toContain("PR #4015 merged");
    expect(result.reason).toContain("thread locked");
  });

  it("classifies leftover unchecked plan item as stale once all attached PRs are terminal and idle past threshold", () => {
    const todo = makeTodo({
      id: "plan-leftover",
      title: "Plan: follow-up questions",
      items: makeSteps(5, 4),
      updatedAt: NOW - 10 * DAY_MS,
    });
    const ctx: ThreadTodoStalenessThreadContext = {
      threadKey: threadTodoThreadKey(todo),
      running: false,
      updatedAt: NOW - 9 * DAY_MS,
      prs: [{ number: 4015, lifecycleState: "merged", mergedAt: NOW - 9 * DAY_MS }],
    };

    // Under threshold -> active
    const fresh = classifyThreadTodoStaleness(todo, ctx, {
      now: NOW - 9 * DAY_MS + DEFAULT_STALE_TODO_IDLE_AFTER_TERMINAL_PR_MS - 1_000,
    });
    expect(fresh.stale).toBe(false);

    // Past threshold -> stale with crisp 1-line reason
    const stale = classifyThreadTodoStaleness(todo, ctx, { now: NOW });
    expect(stale.stale).toBe(true);
    expect(stale.reasonCode).toBe("terminal_prs_idle");
    expect(stale.suggestedResolution).toBe("dismissed");
    expect(stale.reason).toBe("PR #4015 merged 9d ago · 1 unchecked item");
  });

  it("matches federated thread keys cleanly and scales O(T + C) across 8,000 dormant threads + 300 cards", () => {
    const threads = new Map<string, ThreadTodoStalenessThreadContext>();
    for (let i = 0; i < 8_000; i += 1) {
      const key = buildThreadIdentityKey("codex", `dormant-${i}`);
      threads.set(key, {
        threadKey: key,
        running: false,
        locked: i % 3 === 0,
        updatedAt: NOW - 10 * DAY_MS,
        prs: i % 2 === 0
          ? [{ number: 1000 + i, lifecycleState: "merged", mergedAt: NOW - 10 * DAY_MS }]
          : undefined,
      });
    }

    const remoteTodo = makeTodo({
      id: "remote-todo:peer-a:card-1",
      threadId: "remote-1",
      federationTarget: { scope: "remote", instanceId: "peer-a" },
      items: makeSteps(3, 3),
    });
    const remoteKey = threadTodoThreadKey(remoteTodo);
    threads.set(remoteKey, {
      threadKey: remoteKey,
      running: false,
      locked: true,
    });

    const todos: ThreadTodo[] = [remoteTodo];
    for (let i = 0; i < 299; i += 1) {
      todos.push(makeTodo({
        id: `card-${i}`,
        threadId: `dormant-${i * 10}`,
        items: i % 5 === 0 ? makeSteps(4, 4) : makeSteps(4, 3),
      }));
    }

    const start = Date.now();
    const result = partitionThreadTodosByStaleness(todos, threads, { now: NOW });
    const elapsedMs = Date.now() - start;

    expect(result.stale.some((entry) => entry.todo.id === remoteTodo.id)).toBe(true);
    expect(result.active.length + result.stale.length).toBe(300);
    expect(elapsedMs).toBeLessThan(250);
  });

  it("preserves the completed-checklist grace window when card updatedAt is ahead of local now (clock skew)", () => {
    const skewedTodo = makeTodo({
      id: "remote-clock-skew",
      items: makeSteps(4, 4),
      createdAt: NOW - 60_000,
      updatedAt: NOW + 15_000, // remote peer clock 15s ahead of local clock
    });
    const ordinaryIdleCtx: ThreadTodoStalenessThreadContext = {
      threadKey: threadTodoThreadKey(skewedTodo),
      running: false,
    };

    const result = classifyThreadTodoStaleness(skewedTodo, ordinaryIdleCtx, { now: NOW });
    expect(result.stale).toBe(false);
  });
});
