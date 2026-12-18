import fc from "fast-check";
import { expect, it } from "vitest";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import {
  buildThreadIdentityKey,
  classifyPendingServerRequestAttentionKind,
  NAVIGATION_ATTENTION_SCOPES,
  type NavigationAttentionScope,
  type NavigationCounts,
  type NavigationQuery,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { AppServerPendingRequestNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { projectNavigationQuery, type NavigationQueryIndex } from "../navigation-query-projection";
import { NavigationQueryStore } from "../navigation-query-store";

// The rule: picking a row on the Attention card lists exactly the threads
// that row counted. The card's numbers are the owner's population counts
// (the `directory-index` page the sidebar reads), so the oracle is two-sided:
// a slow predicate written from the thread's raw fields, and the count the
// operator clicked.

type Spec = {
  turn: boolean;
  subAgent: boolean;
  backgroundTasks: boolean;
  unread: boolean;
  remote: boolean;
  approval: boolean;
  input: boolean;
  question: boolean;
  failed: boolean;
  held: boolean;
  delivery: boolean;
  /** A Continue After prerequisite held on the operator. Optional so examples written before it stay as they were. */
  blocked?: boolean;
  waiting: boolean;
  updatedAt: number;
};

const spec = fc.record({
  turn: fc.boolean(),
  subAgent: fc.boolean(),
  backgroundTasks: fc.boolean(),
  unread: fc.boolean(),
  remote: fc.boolean(),
  approval: fc.boolean(),
  input: fc.boolean(),
  question: fc.boolean(),
  failed: fc.boolean(),
  held: fc.boolean(),
  delivery: fc.boolean(),
  blocked: fc.boolean(),
  waiting: fc.boolean(),
  updatedAt: fc.integer({ min: 1, max: 50 }),
});

function thread(node: Spec, index: number): NavigationThreadSummary {
  const seenAt = 10;
  return {
    id: `thread-${index}`, source: "codex", title: `Thread ${index}`, titleSource: "explicit",
    linkedDirectories: [], updatedAt: node.updatedAt,
    threadStatus: node.turn ? "active" : "idle",
    ...(node.subAgent ? { hasActiveSubAgent: true } : {}),
    ...(node.backgroundTasks ? { hasBackgroundTasks: true } : {}),
    inbox: { inInbox: node.unread, lastSeenAt: seenAt },
    ...(node.question ? { hasOpenQuestion: true } : {}),
    ...(node.failed ? { lastTurnFailedAt: seenAt + 5 } : {}),
    ...(node.held ? { queueHeld: true as const } : {}),
    ...(node.delivery ? { dependencyReview: true as const } : {}),
    ...(node.blocked ? { dependencyBlocked: true as const } : {}),
    ...(node.waiting ? { dependencyWaiting: true as const } : {}),
    ...(node.remote ? { federation: { ref: buildFederatedThreadRef({ backend: "codex", threadId: `thread-${index}`,
      instanceId: "peer" }), instanceLabel: "Peer" } } : {}),
  };
}

/** Slow oracle, from the raw fields rather than the projection's helpers. */
function inScope(node: Spec, scope: NavigationAttentionScope): boolean {
  const running = node.turn || node.subAgent || node.backgroundTasks;
  const localApproval = node.approval && !node.remote;
  const localInput = node.input && !node.remote;
  // A held message waits on the operator, so it keeps a read thread in
  // Attention like an approval does. Waiting on Continue After does not.
  // So does a Continue After delivery only the operator can retire, and a
  // prerequisite held on the operator.
  const inAttention = running || node.unread || localApproval || localInput || node.held || node.delivery || node.blocked === true;
  if (!inAttention) return false;
  switch (scope) {
    case "review":
      return !running;
    case "active":
      return running;
    case "active-local":
      return running && !node.remote;
    case "active-remote":
      return running && node.remote;
    case "approval":
      return localApproval;
    case "input":
      return localInput;
    case "question":
      return node.question;
    case "failed":
      return node.failed;
    case "held":
      return node.held;
    case "delivery":
      return node.delivery;
    case "blocked":
      return node.blocked === true;
    case "waiting":
      return node.waiting;
  }
}

/** The number the Attention card shows beside the row for `scope`. */
function cardCount(counts: NavigationCounts, scope: NavigationAttentionScope): number {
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

function read(index: NavigationQueryIndex, query: NavigationQuery) {
  return projectNavigationQuery({ index, request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer",
    query, pageSize: 100 } });
}

function checkScopes(nodes: Spec[]): void {
  const approvalRequestThreadKeys = new Set<string>();
  const userInputRequestThreadKeys = new Set<string>();
  const inputRequestThreadKeys = new Set<string>();
  const openQuestionThreadKeys = new Set<string>();
  nodes.forEach((node, idx) => {
    const key = buildThreadIdentityKey("codex", `thread-${idx}`);
    if (!node.remote && node.approval) {
      approvalRequestThreadKeys.add(key);
      inputRequestThreadKeys.add(key);
    }
    if (!node.remote && node.input) {
      userInputRequestThreadKeys.add(key);
      inputRequestThreadKeys.add(key);
    }
    if (!node.remote && node.question) {
      openQuestionThreadKeys.add(key);
    }
  });
  const index: NavigationQueryIndex = {
    threads: nodes.map(thread),
    directories: [],
    inputRequestThreadKeys,
    approvalRequestThreadKeys,
    userInputRequestThreadKeys,
    openQuestionThreadKeys,
  };
  const ids = (page: ReturnType<typeof read>) => page.entries.map((entry) => entry.row.ref.threadId);
  const whole = ids(read(index, { kind: "lens", lens: "attention" }));
  // Membership itself follows the oracle: In progress and To review split it.
  expect([...whole].sort(), "Attention members").toEqual(nodes.flatMap((node, idx) =>
    inScope(node, "active") || inScope(node, "review") ? [`thread-${idx}`] : []).sort());
  const counts = read(index, { kind: "directory-index" }).counts;
  for (const scope of NAVIGATION_ATTENTION_SCOPES) {
    const narrowed = ids(read(index, { kind: "lens", lens: "attention", attention: scope }));
    // Exactly the members of that kind, in the whole queue's order: a
    // narrowed lens never re-orders what it keeps.
    expect(narrowed, scope).toEqual(whole.filter((id) => inScope(nodes[Number(id.slice("thread-".length))]!, scope)));
    expect(narrowed.length, scope).toBe(cardCount(counts, scope));
  }
}

it("lists a running unread thread as in progress, not as to review", () => {
  checkScopes([
    { turn: true, subAgent: false, backgroundTasks: false, unread: true, remote: false, approval: true, input: false, question: false, failed: false, held: false, delivery: false, waiting: false, updatedAt: 3 },
    { turn: false, subAgent: false, backgroundTasks: false, unread: true, remote: false, approval: false, input: true, question: true, failed: true, held: false, delivery: false, waiting: false, updatedAt: 2 },
    { turn: false, subAgent: true, backgroundTasks: false, unread: false, remote: true, approval: false, input: false, question: false, failed: false, held: false, delivery: false, waiting: false, updatedAt: 1 },
  ]);
});

// The dispatch race that started this: an Antigravity turn finished before
// steering was accepted, so the steer sat "Held for retry" behind a
// Continuing dependency. Once read, the thread left Attention entirely.
it("keeps a read thread with a held message in Attention, counted to review and held", () => {
  const held = { turn: false, subAgent: false, backgroundTasks: false, unread: false, remote: false, approval: false,
    input: false, question: false, failed: false, held: true, delivery: false, waiting: true, updatedAt: 4 };
  const quietWait = { ...held, held: false, updatedAt: 3 };
  checkScopes([held, quietWait]);
  const index: NavigationQueryIndex = { threads: [thread(held, 0), thread(quietWait, 1)], directories: [] };
  const counts = read(index, { kind: "directory-index" }).counts;
  expect(counts).toMatchObject({ review: 1, held: 1, waiting: 1 });
  expect(read(index, { kind: "lens", lens: "attention" }).entries.map((entry) => entry.row.ref.threadId)).toEqual(["thread-0"]);
});

it("narrows Attention to exactly the threads each card row counts", () => {
  fc.assert(fc.property(fc.array(spec, { maxLength: 60 }), checkScopes), { numRuns: 300 });
});

it("classifies pending server requests into approval vs input buckets", () => {
  const commandApproval: AppServerPendingRequestNotification = {
    method: "item/commandExecution/requestApproval",
    params: { requestId: "r1", threadId: "t1", turnId: "turn1", itemId: "item1" },
  };
  const mcpEmptyFormApproval: AppServerPendingRequestNotification = {
    method: "mcpServer/elicitation/request",
    params: {
      requestId: "r2",
      threadId: "t2",
      serverName: "github",
      message: "Approve?",
      mode: "form",
      requestedSchema: { type: "object", properties: {} },
    },
  };
  const mcpFormInput: AppServerPendingRequestNotification = {
    method: "mcpServer/elicitation/request",
    params: {
      requestId: "r3",
      threadId: "t3",
      serverName: "github",
      message: "Enter token",
      mode: "form",
      requestedSchema: { type: "object", properties: { token: { type: "string" } } },
    },
  };
  const mcpUrlInput: AppServerPendingRequestNotification = {
    method: "mcpServer/elicitation/request",
    params: {
      requestId: "r4",
      threadId: "t4",
      serverName: "oauth",
      message: "Sign in",
      mode: "url",
      url: "https://example.com/auth",
    },
  };
  const questionnaire: AppServerPendingRequestNotification = {
    method: "item/tool/requestUserInput",
    params: { requestId: "r5", threadId: "t5", turnId: "turn5", itemId: "item5", questions: [] },
  };
  expect(classifyPendingServerRequestAttentionKind(commandApproval)).toBe("approval");
  expect(classifyPendingServerRequestAttentionKind(mcpEmptyFormApproval)).toBe("approval");
  expect(classifyPendingServerRequestAttentionKind(mcpFormInput)).toBe("input");
  expect(classifyPendingServerRequestAttentionKind(mcpUrlInput)).toBe("input");
  expect(classifyPendingServerRequestAttentionKind(questionnaire)).toBe("input");
});

it("refuses a scope outside Attention or outside the vocabulary", async () => {
  const store = new NavigationQueryStore();
  const index: NavigationQueryIndex = { threads: [], directories: [] };
  const readPage = (query: NavigationQuery) => store.readPage({ scopeKey: "viewer", loadIndex: async () => index,
    request: { protocol: 2, consumer: "main-sidebar", inventory: "viewer", query } });
  await expect(readPage({ kind: "lens", lens: "inbox", attention: "review" }))
    .rejects.toMatchObject({ code: "navigation_invalid_request" });
  await expect(readPage({ kind: "lens", lens: "attention", attention: "unread" as NavigationAttentionScope }))
    .rejects.toMatchObject({ code: "navigation_invalid_request" });
  await expect(readPage({ kind: "lens", lens: "attention", attention: "review" })).resolves.toBeDefined();
});

// The same race's other face: the continuation was admitted but its delivery
// could not be confirmed, so the red Continuing chip asked for review. Read,
// the thread had left Attention, and no card row counted it.
it("keeps a read thread with a Continue After delivery to review in Attention", () => {
  const review = { turn: false, subAgent: false, backgroundTasks: false, unread: false, remote: false, approval: false,
    input: false, question: false, failed: false, held: false, delivery: true, waiting: true, updatedAt: 4 };
  checkScopes([review, { ...review, delivery: false, updatedAt: 3 }]);
  const index: NavigationQueryIndex = { threads: [thread(review, 0)], directories: [] };
  expect(read(index, { kind: "directory-index" }).counts).toMatchObject({ review: 1, delivery: 1, waiting: 1 });
  expect(read(index, { kind: "lens", lens: "attention", attention: "delivery" }).entries.map((entry) => entry.row.ref.threadId))
    .toEqual(["thread-0"]);
});

// 2026-12-13: a child held its parent's wait for a review only the operator
// could start. The parent was read and idle, so it sat outside Attention
// with nothing to say it was waiting on the operator.
it("keeps a read thread whose prerequisite is held on the operator in Attention", () => {
  const blocked = { turn: false, subAgent: false, backgroundTasks: false, unread: false, remote: false, approval: false,
    input: false, question: false, failed: false, held: false, delivery: false, blocked: true, waiting: true, updatedAt: 4 };
  checkScopes([blocked, { ...blocked, blocked: false, updatedAt: 3 }]);
  const index: NavigationQueryIndex = { threads: [thread(blocked, 0)], directories: [] };
  expect(read(index, { kind: "directory-index" }).counts).toMatchObject({ review: 1, blocked: 1, waiting: 1 });
  expect(read(index, { kind: "lens", lens: "attention", attention: "blocked" }).entries.map((entry) => entry.row.ref.threadId))
    .toEqual(["thread-0"]);
});
