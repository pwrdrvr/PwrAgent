import fc from "fast-check";
import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPullRequestStatusKey,
  buildThreadIdentityKey,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import * as backendRegistry from "../app-server/backend-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { getDesktopAppServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { PR_OFFER_RETIRE_RESULTS } from "../pr-status/pr-review-readiness";
import * as appState from "../state/app-state";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import {
  buildTerminalPullRequestObservation,
  extractOpenPullRequestCardEntry,
  type TerminalPullRequestLifecycle,
} from "../thread-todos/terminal-pr-merge-todos";
import { getThreadTodoService, resetThreadTodoServiceForTests } from "../thread-todos/thread-todo-runtime";
import { ThreadTodoError, ThreadTodoService } from "../thread-todos/thread-todo-service";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { drainSchedulerUntil } from "./helpers/dst-kit";
import { createTempStateDb, openInMemoryStateDb } from "./sqlite-test-utils";

const cleanups: Array<() => Promise<void> | void> = [];

function createTestProfile(db: StateDb = openInMemoryStateDb()): {
  db: StateDb;
  appServer: ReturnType<typeof getDesktopAppServerService>;
  todos: ThreadTodoService;
} {
  resetAppServerServiceForTests();
  resetThreadTodoServiceForTests();
  cleanups.push(() => db.close());
  vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
  const appServer = getDesktopAppServerService();
  const todos = getThreadTodoService();
  return { db, appServer, todos };
}

afterEach(async () => {
  resetAppServerServiceForTests();
  resetThreadTodoServiceForTests();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

type InternalAppServer = {
  rememberPrStatuses: (
    prs: PrSummary[],
    fetchedAt: number,
    source: string,
    options?: { deferTerminalTodoDismissal?: boolean; transcriptOnlyPrs?: PrSummary[] },
  ) => unknown;
  observeTranscriptPullRequests: (prs: PrSummary[], fetchedAt: number) => void;
  learnPullRequestRepository: (requestedUrl: string, returned: PrSummary | undefined) => void;
  seedPrStatusRegistryFromThreads: (threads: Array<{ id: string; source: AppServerBackendKind; prs?: PrSummary[] }>) => void;
  reconcileOpenMergeTodosWithKnownTerminalPrs: () => void;
  attachedPrsByThreadKey: Map<string, { backend: AppServerBackendKind; prs: PrSummary[]; primaryRepoKey?: string }>;
  rememberThreadPrAttachments: (
    threads: Array<{ id: string; source: AppServerBackendKind; prs?: PrSummary[]; gitOriginUrl?: string; linkedDirectories?: unknown[] }>,
    options?: { replace?: boolean; isCurrent?: () => boolean },
  ) => Promise<void>;
  threadPullRequestLookup: {
    loadPrLookupRegistry: () => Promise<void>;
  };
  getOverlayStore: () => {
    readPrLookupCache: () => Promise<Record<string, { branch: string; directoryPaths: string[]; prs: PrSummary[]; fetchedAt: number }>>;
    syncThreadPrAutoDispatchCandidatesBatch: (params: unknown) => Promise<unknown>;
  };
  transcriptPrSubscriptions: {
    set: (
      sender: number,
      request: { updates: Array<{ url: string; visible: boolean }>; removedUrls: string[] },
      publish: () => void,
    ) => void;
  };
  backgroundPrPollingEnabled: boolean;
  prReviewOfferCoordinator: unknown;
};

function makePr(overrides: Partial<PrSummary> = {}): PrSummary {
  const provider = overrides.provider ?? "github.com";
  const org = overrides.org ?? "pwrdrvr";
  const repo = overrides.repo ?? "riser";
  const number = overrides.number ?? 42;
  return {
    provider,
    org,
    repo,
    number,
    url: overrides.url ?? `https://${provider}/${org}/${repo}/pull/${number}`,
    title: "Auth accounting",
    headRefName: `feat/pr-${number}`,
    baseRefName: "main",
    headSha: "f84e19d000000000000000000000000000000000",
    state: "passing",
    checkState: "passing",
    lifecycleState: "open",
    ...overrides,
  };
}

describe("terminal PR merge to-do dismissal regressions", () => {
  it("dismisses a forge-merge tool card on a coordinator thread when the PR merges", () => {
    const { appServer, todos } = createTestProfile();
    const internal = appServer as unknown as InternalAppServer;
    // Background PR polling off: coordinator is never created.
    internal.backgroundPrPollingEnabled = false;
    expect(internal.prReviewOfferCoordinator).toBeUndefined();

    const { todo } = todos.add({
      backend: "codex",
      threadId: "coord-thread",
      input: {
        key: "forge-merge:github.com/pwrdrvr/riser#42",
        title: "Merge #42",
        detail: "Requested for pwrdrvr/riser #42 at f84e19d. Suggested method: squash.",
        action: {
          type: "merge_pull_request",
          pullRequest: "https://github.com/pwrdrvr/riser/pull/42",
          expectedHeadSha: "f84e19d000000000000000000000000000000000",
        },
      },
    });
    expect(todo.status).toBe("open");

    internal.rememberPrStatuses([makePr({ lifecycleState: "open" })], 1_000, "background-poll");
    expect(todos.get(todo.id).status).toBe("open");

    internal.rememberPrStatuses([makePr({ lifecycleState: "merged", mergedAt: 2_000 })], 2_000, "background-poll");
    const after = todos.get(todo.id);
    expect(after.status).toBe("dismissed");
    expect(after.result).toBe("The pull request merged");
  });

  it("dismisses open merge cards when terminal status arrives only via mention/transcript observation", () => {
    const { appServer, todos } = createTestProfile();
    const internal = appServer as unknown as InternalAppServer;

    const { todo } = todos.add({
      backend: "codex",
      threadId: "coord-thread",
      input: {
        key: "forge-merge:github.com/pwrdrvr/riser#42",
        title: "Merge #42",
        action: {
          type: "merge_pull_request",
          pullRequest: "https://github.com/pwrdrvr/riser/pull/42",
        },
      },
    });

    const pr = makePr({ lifecycleState: "merged", mergedAt: 2_000 });
    internal.transcriptPrSubscriptions.set(1, { updates: [{ url: pr.url, visible: true }], removedUrls: [] }, () => undefined);
    internal.observeTranscriptPullRequests([pr], 2_000);

    expect(todos.get(todo.id).status).toBe("dismissed");
    expect(todos.get(todo.id).result).toBe("The pull request merged");
  });

  it("dismisses all merge and pr-offer cards across threads on first terminal observation without touching non-offer review or reminder cards", () => {
    const { appServer, todos } = createTestProfile();
    const internal = appServer as unknown as InternalAppServer;
    const pr = makePr();
    const prKey = buildPullRequestStatusKey(pr);

    const addTodoMerge = todos.add({
      backend: "codex",
      threadId: "thread-a",
      input: {
        title: "Merge #42 from add_todo",
        action: { type: "merge_pull_request", pullRequest: "https://github.com/PwrDrvr/Riser/pull/42/files" },
      },
    }).todo;
    const offerMerge = todos.reconcileOffer({
      backend: "codex",
      threadId: "thread-b",
      raise: {
        offerId: `pr-offer:merge:${prKey}:sha:${pr.headSha}`,
        key: `pr-offer:${prKey}`,
        title: "Merge #42",
        action: { type: "merge_pull_request", pullRequest: pr.url },
      },
    }).raised!;
    const offerReview = todos.reconcileOffer({
      backend: "claude",
      threadId: "thread-c",
      raise: {
        offerId: `pr-offer:review:${prKey}:sha:${pr.headSha}`,
        key: `pr-offer:${prKey}`,
        title: "Review #42",
        action: { type: "start_review", pullRequest: pr.url },
      },
    }).raised!;
    const manualReview = todos.add({
      backend: "codex",
      threadId: "thread-d",
      input: {
        title: "Post-merge audit #42",
        action: { type: "start_review", pullRequest: pr.url },
      },
    }).todo;
    const reminder = todos.add({
      backend: "codex",
      threadId: "thread-d",
      input: { title: "Update docs after #42" },
    }).todo;

    // First observation is already closed (legacy state without lifecycleState, no previous entry).
    internal.rememberPrStatuses(
      [makePr({ lifecycleState: undefined, state: "closed" })],
      5_000,
      "pr-status-cache",
    );

    expect(todos.get(addTodoMerge.id).status).toBe("dismissed");
    expect(todos.get(addTodoMerge.id).result).toBe("The pull request closed");
    expect(todos.get(offerMerge.id).status).toBe("dismissed");
    expect(todos.get(offerMerge.id).result).toBe(PR_OFFER_RETIRE_RESULTS.closed);
    expect(todos.get(offerReview.id).status).toBe("dismissed");
    expect(todos.get(offerReview.id).result).toBe(PR_OFFER_RETIRE_RESULTS.closed);
    expect(todos.get(manualReview.id).status).toBe("open");
    expect(todos.get(reminder.id).status).toBe("open");
  });

  it("matches bare PR numbers by project repository or unambiguous thread attachment without touching other repos or ambiguous threads", () => {
    const { appServer, todos } = createTestProfile();
    const internal = appServer as unknown as InternalAppServer;
    const riserPr = makePr({ org: "pwrdrvr", repo: "riser", number: 42 });
    const otherPr = makePr({ org: "pwrdrvr", repo: "other", number: 42 });

    const byProject = todos.add({
      backend: "codex",
      threadId: "thread-project",
      sourceProject: {
        key: "dir:riser",
        label: "riser",
        path: "/work/riser",
        repositoryKey: "github.com/pwrdrvr/riser",
      },
      input: {
        title: "Merge #42",
        action: { type: "merge_pull_request", pullRequest: "42" },
      },
    }).todo;
    const otherProject = todos.add({
      backend: "codex",
      threadId: "thread-other",
      sourceProject: {
        key: "dir:other",
        label: "other",
        path: "/work/other",
        repositoryKey: "github.com/pwrdrvr/other",
      },
      input: {
        title: "Merge #42 in other",
        action: { type: "merge_pull_request", pullRequest: "42" },
      },
    }).todo;
    const byAttachment = todos.add({
      backend: "codex",
      threadId: "thread-attached",
      input: {
        title: "Merge #42 attached",
        action: { type: "merge_pull_request", pullRequest: "#42" },
      },
    }).todo;
    const ambiguous = todos.add({
      backend: "codex",
      threadId: "thread-ambiguous",
      input: {
        title: "Merge #42 ambiguous",
        action: { type: "merge_pull_request", pullRequest: "42" },
      },
    }).todo;

    internal.attachedPrsByThreadKey.set(buildThreadIdentityKey("codex", "thread-attached"), {
      backend: "codex",
      prs: [riserPr],
    });
    internal.attachedPrsByThreadKey.set(buildThreadIdentityKey("codex", "thread-ambiguous"), {
      backend: "codex",
      prs: [riserPr, otherPr],
    });

    internal.rememberPrStatuses([makePr({ ...riserPr, lifecycleState: "merged", mergedAt: 3_000 })], 3_000, "background-poll");

    expect(todos.get(byProject.id).status).toBe("dismissed");
    expect(todos.get(byAttachment.id).status).toBe("dismissed");
    expect(todos.get(otherProject.id).status).toBe("open");
    expect(todos.get(ambiguous.id).status).toBe("open");
  });

  it("dismisses and guards cards across repository renames in either order", async () => {
    const { appServer, todos } = createTestProfile();
    const internal = appServer as unknown as InternalAppServer;
    const oldUrl = "https://github.com/pwrdrvr/old-riser/pull/42";
    const newPr = makePr({ org: "pwrdrvr", repo: "riser", number: 42, lifecycleState: "merged", mergedAt: 4_000 });

    const card = todos.add({
      backend: "codex",
      threadId: "thread-rename",
      input: {
        title: "Merge #42",
        action: { type: "merge_pull_request", pullRequest: oldUrl },
      },
    }).todo;

    // Terminal status lands under the new name BEFORE the rename alias is learned.
    internal.rememberPrStatuses([newPr], 4_000, "background-poll");
    expect(todos.get(card.id).status).toBe("open");

    // Learning the alias queues microtask reconciliation and dismisses the old-URL card.
    internal.learnPullRequestRepository(oldUrl, newPr);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    expect(todos.get(card.id).status).toBe("dismissed");

    // Creating a new merge card under the old URL is now refused immediately.
    expect(() => todos.add({
      backend: "codex",
      threadId: "thread-rename",
      input: {
        title: "Merge #42 again",
        action: { type: "merge_pull_request", pullRequest: oldUrl },
      },
    })).toThrowError(ThreadTodoError);
  });

  it("preserves pr-offer reopen after closed PR reopens, while refusing Undo on terminal merge cards", () => {
    const { appServer, todos } = createTestProfile();
    const internal = appServer as unknown as InternalAppServer;
    const pr = makePr();
    const prKey = buildPullRequestStatusKey(pr);

    const offer = todos.reconcileOffer({
      backend: "codex",
      threadId: "thread-reopen",
      raise: {
        offerId: `pr-offer:merge:${prKey}:sha:${pr.headSha}`,
        key: `pr-offer:${prKey}`,
        title: "Merge #42",
        action: { type: "merge_pull_request", pullRequest: pr.url },
      },
    }).raised!;

    internal.rememberPrStatuses([makePr({ lifecycleState: "closed" })], 1_000, "background-poll");
    expect(todos.get(offer.id).status).toBe("dismissed");
    expect(todos.get(offer.id).result).toBe(PR_OFFER_RETIRE_RESULTS.closed);

    // Operator Undo while still closed is refused.
    expect(() => todos.resolve({ id: offer.id, status: "open" })).toThrowError(ThreadTodoError);

    // PR reopens on GitHub -> reconcileOffer reopens the withdrawn pr-offer card.
    internal.rememberPrStatuses([makePr({ lifecycleState: "open" })], 2_000, "background-poll");
    const reopened = todos.reconcileOffer({
      backend: "codex",
      threadId: "thread-reopen",
      raise: {
        offerId: `pr-offer:merge:${prKey}:sha:${pr.headSha}`,
        key: `pr-offer:${prKey}`,
        title: "Merge #42",
        action: { type: "merge_pull_request", pullRequest: pr.url },
        withdrawnResults: Object.values(PR_OFFER_RETIRE_RESULTS),
      },
    }).raised;
    expect(reopened?.id).toBe(offer.id);
    expect(todos.get(offer.id).status).toBe("open");

    // Once merged, it dismisses again and cannot be reopened.
    internal.rememberPrStatuses([makePr({ lifecycleState: "merged", mergedAt: 3_000 })], 3_000, "background-poll");
    expect(todos.get(offer.id).status).toBe("dismissed");
    expect(() => todos.resolve({ id: offer.id, status: "open" })).toThrowError(ThreadTodoError);
  });

  it("dismisses a running merge card if its action fails after the PR already merged", async () => {
    const { appServer, todos } = createTestProfile();
    const internal = appServer as unknown as InternalAppServer;
    const pr = makePr();

    const card1 = todos.add({
      backend: "codex",
      threadId: "thread-1",
      input: {
        key: "forge-merge:github.com/pwrdrvr/riser#42",
        title: "Merge #42",
        action: { type: "merge_pull_request", pullRequest: pr.url },
      },
    }).todo;
    const card2 = todos.add({
      backend: "codex",
      threadId: "thread-2",
      input: {
        title: "Merge #42 duplicate",
        action: { type: "merge_pull_request", pullRequest: pr.url },
      },
    }).todo;

    let rejectMerge!: (error: Error) => void;
    todos.setRunners({
      mergePullRequest: () => new Promise((_, reject) => { rejectMerge = reject; }),
      startThread: async () => { throw new Error("unused"); },
    });

    const running = todos.runAction(card1.id);
    // PR merges while card1 is actively executing.
    internal.rememberPrStatuses([makePr({ lifecycleState: "merged", mergedAt: 2_000 })], 2_000, "background-poll");
    // Sibling card2 dismisses immediately; running card1 waits for its run to finish.
    expect(todos.get(card2.id).status).toBe("dismissed");
    expect(todos.get(card1.id).status).toBe("open");

    // Card1's merge call now fails (e.g. network hiccup or head mismatch after external merge).
    rejectMerge(new Error("Head branch was modified"));
    const settled = await running;
    expect(settled.status).toBe("dismissed");
    expect(settled.result).toBe("The pull request merged");
    expect(todos.get(card1.id).status).toBe("dismissed");
  });

  it("finds and dismisses open merge cards even when more than 500 other open todos exist", () => {
    const { db, appServer, todos } = createTestProfile();
    const internal = appServer as unknown as InternalAppServer;
    const pr = makePr();

    // Seed two old merge cards FIRST (older timestamps than 520 reminders).
    const mergeA = todos.add({
      backend: "codex",
      threadId: "thread-old-a",
      input: {
        title: "Merge #42 A",
        action: { type: "merge_pull_request", pullRequest: pr.url },
      },
    }).todo;
    const mergeB = todos.add({
      backend: "codex",
      threadId: "thread-old-b",
      input: {
        title: "Merge #42 B",
        action: { type: "merge_pull_request", pullRequest: pr.url },
      },
    }).todo;

    // Bulk-insert 520 newer reminder cards directly so default list(limit=500) would truncate mergeA & mergeB.
    const insert = db.raw.prepare(
      `INSERT INTO thread_todos (
        todo_id, backend, thread_id, todo_key, kind, status, title,
        created_at, updated_at
      ) VALUES (?, 'codex', ?, NULL, 'reminder', 'open', ?, ?, ?)`,
    );
    const now = Date.now() + 10_000;
    db.raw.transaction(() => {
      for (let i = 0; i < 520; i += 1) {
        insert.run(`bulk-rem-${i}`, `thread-rem-${i % 40}`, `Reminder ${i}`, now + i, now + i);
      }
    })();

    // Reset service to ensure cold index load reads from SQLite via listOpenPullRequestCards().
    resetThreadTodoServiceForTests();
    const freshTodos = getThreadTodoService();
    internal.rememberPrStatuses([makePr({ lifecycleState: "merged", mergedAt: now + 1_000 })], now + 1_000, "background-poll");

    expect(freshTodos.get(mergeA.id).status).toBe("dismissed");
    expect(freshTodos.get(mergeB.id).status).toBe("dismissed");
  });

  it("prefers fresher reopened status over stale closed observations across aliases, transcript cache, and stale attachment rows", () => {
    const { appServer, todos } = createTestProfile();
    const internal = appServer as unknown as InternalAppServer;
    const oldUrl = "https://github.com/pwrdrvr/old-riser/pull/42";
    const oldClosedPr = makePr({ org: "pwrdrvr", repo: "old-riser", number: 42, url: oldUrl, lifecycleState: "closed" });
    const newOpenPr = makePr({ org: "pwrdrvr", repo: "riser", number: 42, lifecycleState: "open" });

    // (1) Repo rename: old key holds a stale closed observation (t=1000), canonical key reopens (t=2000).
    internal.rememberPrStatuses([oldClosedPr], 1_000, "background-poll");
    internal.learnPullRequestRepository(oldUrl, newOpenPr);
    internal.rememberPrStatuses([newOpenPr], 2_000, "background-poll");

    // Reopened PR allows adding a merge card and survives reconciliation.
    const renamedCard = todos.add({
      backend: "codex",
      threadId: "thread-reopen-alias",
      input: {
        title: "Merge reopened #42",
        action: { type: "merge_pull_request", pullRequest: newOpenPr.url },
      },
    }).todo;
    internal.reconcileOpenMergeTodosWithKnownTerminalPrs();
    expect(todos.get(renamedCard.id).status).toBe("open");

    // (2) Mention-only transcript observation reopens a PR cached closed in prStatusRegistry.
    const pr43Closed = makePr({ number: 43, lifecycleState: "closed" });
    const pr43Open = makePr({ number: 43, lifecycleState: "open" });
    internal.rememberPrStatuses([pr43Closed], 1_000, "pr-status-cache");
    internal.transcriptPrSubscriptions.set(1, { updates: [{ url: pr43Open.url, visible: true }], removedUrls: [] }, () => undefined);
    internal.observeTranscriptPullRequests([pr43Open], 3_000);

    const mentionCard = todos.add({
      backend: "codex",
      threadId: "thread-reopen-mention",
      input: {
        title: "Merge reopened #43",
        action: { type: "merge_pull_request", pullRequest: pr43Open.url },
      },
    }).todo;
    internal.reconcileOpenMergeTodosWithKnownTerminalPrs();
    expect(todos.get(mentionCard.id).status).toBe("open");

    // (3) Bare-number card whose attachment row still says closed does not override authoritative open status.
    internal.attachedPrsByThreadKey.set(buildThreadIdentityKey("codex", "thread-reopen-bare"), {
      backend: "codex",
      prs: [pr43Closed],
    });
    const bareCard = todos.add({
      backend: "codex",
      threadId: "thread-reopen-bare",
      input: {
        title: "Merge bare #43",
        action: { type: "merge_pull_request", pullRequest: "43" },
      },
    }).todo;
    internal.reconcileOpenMergeTodosWithKnownTerminalPrs();
    expect(todos.get(bareCard.id).status).toBe("open");
  });

  it("reconciles bare-number merge cards when bulk rememberThreadPrAttachments hydrates attachments after status cache load", async () => {
    const { appServer, todos } = createTestProfile();
    const internal = appServer as unknown as InternalAppServer;
    const mergedPr = makePr({ number: 77, lifecycleState: "merged", mergedAt: 5_000 });

    // Bare-number merge card with no sourceProject.repositoryKey (relies on thread attachment).
    const bareCard = todos.add({
      backend: "codex",
      threadId: "thread-bulk-bare",
      input: {
        title: "Merge #77",
        action: { type: "merge_pull_request", pullRequest: "77" },
      },
    }).todo;

    // Status cache loads BEFORE rememberThreadPrAttachments populates attachedPrsByThreadKey.
    internal.rememberPrStatuses([mergedPr], 5_000, "pr-status-cache");
    expect(todos.get(bareCard.id).status).toBe("open");

    vi.spyOn(backendRegistry, "getDesktopBackendRegistry").mockReturnValue({
      getThreadInfo: () => undefined,
    } as unknown as DesktopBackendRegistry);
    vi.spyOn(internal, "getOverlayStore").mockReturnValue({
      readPrLookupCache: async () => ({}),
      syncThreadPrAutoDispatchCandidatesBatch: async () => [],
    });
    await internal.rememberThreadPrAttachments([
      { id: "thread-bulk-bare", source: "codex", linkedDirectories: [], prs: [mergedPr] },
    ], { replace: false });

    expect(todos.get(bareCard.id).status).toBe("dismissed");
    expect(todos.get(bareCard.id).result).toBe("The pull request merged");
  });

  it("batches terminal todo dismissals into one SQLite commit during loadPrLookupRegistry hydration", async () => {
    const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    const { dbPath, tempDir } = createTempStateDb("pwragent-lookup-cache-batch-");
    const db = StateDb.open(dbPath);
    cleanups.push(async () => {
      if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
      else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
      await rm(tempDir, { recursive: true, force: true });
    });

    const { appServer, todos } = createTestProfile(db);
    const internal = appServer as unknown as InternalAppServer;

    const card1 = todos.add({
      backend: "codex",
      threadId: "thread-lookup-1",
      input: {
        title: "Merge #81",
        action: { type: "merge_pull_request", pullRequest: "https://github.com/pwrdrvr/riser/pull/81" },
      },
    }).todo;
    const card2 = todos.add({
      backend: "codex",
      threadId: "thread-lookup-2",
      input: {
        title: "Merge #82",
        action: { type: "merge_pull_request", pullRequest: "https://github.com/pwrdrvr/riser/pull/82" },
      },
    }).todo;

    vi.spyOn(internal, "getOverlayStore").mockReturnValue({
      readPrLookupCache: async () => ({
        "entry-1": {
          branch: "feat/81",
          directoryPaths: ["/work/riser"],
          prs: [makePr({ number: 81, lifecycleState: "merged", mergedAt: 1_000 })],
          fetchedAt: 1_000,
        },
        "entry-2": {
          branch: "feat/82",
          directoryPaths: ["/work/riser"],
          prs: [makePr({ number: 82, lifecycleState: "closed" })],
          fetchedAt: 2_000,
        },
      }),
      syncThreadPrAutoDispatchCandidatesBatch: async () => [],
    });

    const measured = await measureSqliteWrites(async () => {
      await internal.threadPullRequestLookup.loadPrLookupRegistry();
    });

    expect(todos.get(card1.id).status).toBe("dismissed");
    expect(todos.get(card2.id).status).toBe("dismissed");
    expect(measured.writes.commits).toBe(1);
    expect(measured.writes.rowsChanged).toBe(2);
  });

  it("tailors refusal wording for reopening review offers, reopening merge cards, updating merge cards, and adding merge cards", () => {
    const { appServer, todos } = createTestProfile();
    const internal = appServer as unknown as InternalAppServer;
    const openPr = makePr({ number: 91, lifecycleState: "open" });
    const mergedPr = makePr({ number: 92, lifecycleState: "merged", mergedAt: 5_000 });
    const mergedKey = buildPullRequestStatusKey(mergedPr);

    const reviewOffer = todos.reconcileOffer({
      backend: "codex",
      threadId: "thread-msg",
      raise: {
        offerId: `pr-offer:review:${mergedKey}:sha:${mergedPr.headSha}`,
        key: `pr-offer:${mergedKey}`,
        title: "Review #92",
        action: { type: "start_review", pullRequest: mergedPr.url },
      },
    }).raised!;
    const mergeCard = todos.add({
      backend: "codex",
      threadId: "thread-msg",
      input: {
        title: "Merge #91",
        action: { type: "merge_pull_request", pullRequest: openPr.url },
      },
    }).todo;
    const mergedCard = todos.add({
      backend: "codex",
      threadId: "thread-msg",
      input: {
        title: "Merge #92",
        action: { type: "merge_pull_request", pullRequest: mergedPr.url },
      },
    }).todo;

    internal.rememberPrStatuses([mergedPr], 5_000, "background-poll");
    expect(todos.get(reviewOffer.id).status).toBe("dismissed");
    expect(todos.get(mergedCard.id).status).toBe("dismissed");

    expect(() => todos.resolve({ id: reviewOffer.id, status: "open" }))
      .toThrowError("This pull request is already merged and cannot be reopened as a review to-do.");
    expect(() => todos.resolve({ id: mergedCard.id, status: "open" }))
      .toThrowError("This pull request is already merged and cannot be reopened as a merge to-do.");
    expect(() => todos.update({ id: mergeCard.id, action: { pullRequest: mergedPr.url } }))
      .toThrowError("This pull request is already merged. The merge to-do card was not updated.");
    expect(() => todos.add({
      backend: "codex",
      threadId: "thread-msg",
      input: {
        title: "Merge #92 again",
        action: { type: "merge_pull_request", pullRequest: mergedPr.url },
      },
    })).toThrowError("This pull request is already merged. No merge to-do card was raised.");
  });
});

describe("MBT & DST state-machine verification for terminal PR merge cards", () => {
  type ModelCommand =
    | { kind: "add_merge"; thread: number; pr: number; form: "url" | "bare" }
    | { kind: "add_offer"; thread: number; pr: number; offerKind: "merge" | "review" }
    | { kind: "add_reminder"; thread: number }
    | { kind: "resolve_random"; pick: number; status: "done" | "dismissed" | "open" }
    | { kind: "archive_thread"; thread: number }
    | { kind: "observe_pr"; pr: number; lifecycle: "open" | "merged" | "closed" };

  const modelCommandArb: fc.Arbitrary<ModelCommand> = fc.oneof(
    fc.record({
      kind: fc.constant("add_merge" as const),
      thread: fc.integer({ min: 0, max: 3 }),
      pr: fc.integer({ min: 1, max: 4 }),
      form: fc.constantFrom("url" as const, "bare" as const),
    }),
    fc.record({
      kind: fc.constant("add_offer" as const),
      thread: fc.integer({ min: 0, max: 3 }),
      pr: fc.integer({ min: 1, max: 4 }),
      offerKind: fc.constantFrom("merge" as const, "review" as const),
    }),
    fc.record({
      kind: fc.constant("add_reminder" as const),
      thread: fc.integer({ min: 0, max: 3 }),
    }),
    fc.record({
      kind: fc.constant("resolve_random" as const),
      pick: fc.integer({ min: 0, max: 20 }),
      status: fc.constantFrom("done" as const, "dismissed" as const, "open" as const),
    }),
    fc.record({
      kind: fc.constant("archive_thread" as const),
      thread: fc.integer({ min: 0, max: 3 }),
    }),
    fc.record({
      kind: fc.constant("observe_pr" as const),
      pr: fc.integer({ min: 1, max: 4 }),
      lifecycle: fc.constantFrom("open" as const, "merged" as const, "closed" as const),
    }),
  );

  it("keeps the in-memory PR card index exact vs SQLite and leaves zero open merge/offer cards for terminal PRs", () => {
    fc.assert(
      fc.property(
        fc.array(modelCommandArb, { minLength: 5, maxLength: 35, size: "max" }),
        (commands) => {
          const db = openInMemoryStateDb();
          try {
            const store = new ThreadTodoStore(db);
            let clock = 1_000;
            let seq = 0;
            const prState = new Map<number, "open" | "merged" | "closed">();
            const service = new ThreadTodoService({
              store,
              now: () => ++clock,
              newId: () => `mbt-${++seq}`,
            });
            const repoKey = "github.com/pwrdrvr/riser";
            const prUrlFor = (num: number) => `https://github.com/pwrdrvr/riser/pull/${num}`;
            const prKeyFor = (num: number) => `${repoKey}#${num}`;
            const allIds: string[] = [];

            service.setTerminalPullRequestLookup((card) => {
              if (card.prKey) {
                for (const [num, state] of prState) {
                  if (prKeyFor(num) === card.prKey && state !== "open") return state;
                }
              }
              if (card.bareNumber !== undefined && card.projectRepoKeys.includes(repoKey)) {
                const state = prState.get(card.bareNumber);
                if (state && state !== "open") return state;
              }
              return undefined;
            });

            for (const cmd of commands) {
              if (cmd.kind === "add_merge") {
                const threadId = `t-${cmd.thread}`;
                const state = prState.get(cmd.pr);
                const call = () => service.add({
                  backend: "codex",
                  threadId,
                  sourceProject: { key: "dir:riser", label: "riser", path: "/work/riser", repositoryKey: repoKey },
                  input: {
                    title: `Merge #${cmd.pr}`,
                    action: {
                      type: "merge_pull_request",
                      pullRequest: cmd.form === "url" ? prUrlFor(cmd.pr) : String(cmd.pr),
                    },
                  },
                });
                if (state === "merged" || state === "closed") {
                  expect(call).toThrowError(ThreadTodoError);
                } else {
                  try {
                    const added = call();
                    allIds.push(added.todo.id);
                  } catch (error) {
                    if (!(error instanceof ThreadTodoError && error.code === "limit_reached")) throw error;
                  }
                }
              } else if (cmd.kind === "add_offer") {
                const prKey = prKeyFor(cmd.pr);
                const raised = service.reconcileOffer({
                  backend: "codex",
                  threadId: `t-${cmd.thread}`,
                  raise: {
                    offerId: `pr-offer:${cmd.offerKind}:${prKey}:sha:${String(seq).padStart(7, "0")}`,
                    key: `pr-offer:${prKey}`,
                    title: `${cmd.offerKind} #${cmd.pr}`,
                    action: cmd.offerKind === "merge"
                      ? { type: "merge_pull_request", pullRequest: prUrlFor(cmd.pr) }
                      : { type: "start_review", pullRequest: prUrlFor(cmd.pr) },
                    withdrawnResults: Object.values(PR_OFFER_RETIRE_RESULTS),
                  },
                }).raised;
                if (raised) allIds.push(raised.id);
              } else if (cmd.kind === "add_reminder") {
                try {
                  const added = service.add({
                    backend: "codex",
                    threadId: `t-${cmd.thread}`,
                    input: { title: `Reminder ${seq}` },
                  });
                  allIds.push(added.todo.id);
                } catch (error) {
                  if (!(error instanceof ThreadTodoError && error.code === "limit_reached")) throw error;
                }
              } else if (cmd.kind === "resolve_random" && allIds.length > 0) {
                const id = allIds[cmd.pick % allIds.length]!;
                try {
                  service.resolve({ id, status: cmd.status });
                } catch (error) {
                  if (!(error instanceof ThreadTodoError)) throw error;
                }
              } else if (cmd.kind === "archive_thread") {
                service.dismissOpenForThread({ backend: "codex", threadId: `t-${cmd.thread}` });
              } else if (cmd.kind === "observe_pr") {
                // Merged PRs cannot reopen on GitHub/GitLab; closed PRs can reopen.
                if (prState.get(cmd.pr) === "merged") continue;
                prState.set(cmd.pr, cmd.lifecycle);
                if (cmd.lifecycle !== "open") {
                  const obs = buildTerminalPullRequestObservation(
                    makePr({ number: cmd.pr, lifecycleState: cmd.lifecycle }),
                  )!;
                  service.dismissForTerminalPullRequests([obs]);
                }
              }

              // Oracle check after every step:
              // 1. No open merge or pr-offer card remains for any currently terminal PR.
              const sqlOpenPrCards = store.listOpenPullRequestCards();
              for (const card of sqlOpenPrCards) {
                const entry = extractOpenPullRequestCardEntry(card);
                expect(entry).toBeDefined();
                const prNum = entry?.bareNumber ?? Number(entry?.prKey?.split("#").at(-1));
                const state = prState.get(prNum);
                expect(state === "merged" || state === "closed").toBe(false);
              }
              // 2. In-memory index matches SQLite exactly.
              expect(service.hasOpenPullRequestCards()).toBe(sqlOpenPrCards.length > 0);
            }
          } finally {
            db.close();
          }
        },
      ),
      { numRuns: 5 },
    );
  });

  it("DST: preserves terminal dismissal invariants across arbitrary async interleavings of running merges, card creation, mentions, and renames", async () => {
    type DstStep =
      | { kind: "spawn_add"; thread: number; viaOldUrl: boolean }
      | { kind: "spawn_run"; outcome: "succeed" | "fail" }
      | { kind: "observe_terminal"; source: "poll" | "mention"; lifecycle: TerminalPullRequestLifecycle }
      | { kind: "learn_rename" };

    const stepArb: fc.Arbitrary<DstStep> = fc.oneof(
      fc.record({ kind: fc.constant("spawn_add" as const), thread: fc.integer({ min: 0, max: 2 }), viaOldUrl: fc.boolean() }),
      fc.record({ kind: fc.constant("spawn_run" as const), outcome: fc.constantFrom("succeed" as const, "fail" as const) }),
      fc.record({
        kind: fc.constant("observe_terminal" as const),
        source: fc.constantFrom("poll" as const, "mention" as const),
        lifecycle: fc.constantFrom("merged" as const, "closed" as const),
      }),
      fc.constant({ kind: "learn_rename" as const }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(stepArb, { minLength: 4, maxLength: 16, size: "max" }),
        async (scheduler, steps) => {
          const { appServer, todos } = createTestProfile();
          const internal = appServer as unknown as InternalAppServer;
          const oldUrl = "https://github.com/pwrdrvr/old-riser/pull/42";
          const newPr = makePr({ org: "pwrdrvr", repo: "riser", number: 42 });

          // Seed one initial open merge card and one unrelated reminder card.
          const initial = todos.add({
            backend: "codex",
            threadId: "t-0",
            input: {
              title: "Initial merge #42",
              action: { type: "merge_pull_request", pullRequest: newPr.url },
            },
          }).todo;
          const reminder = todos.add({
            backend: "codex",
            threadId: "t-0",
            input: { title: "Unrelated reminder" },
          }).todo;

          let fetchedAt = 1_000;
          let terminalObserved: TerminalPullRequestLifecycle | undefined;
          let renameLearned = false;
          let runSucceededCardId: string | undefined;
          let activeTasks = 0;
          let mergeOutcome: "succeed" | "fail" = "fail";

          todos.setRunners({
            mergePullRequest: async () => {
              await scheduler.schedule(Promise.resolve(), "merge-rpc");
              if (mergeOutcome === "fail") {
                throw new Error("Simulated merge transport failure");
              }
              return { summary: "Merged #42" };
            },
            startThread: async () => { throw new Error("unused"); },
          });

          const trackTask = (work: Promise<unknown>): void => {
            activeTasks += 1;
            void work.finally(() => { activeTasks -= 1; });
          };

          for (const [idx, step] of steps.entries()) {
            if (step.kind === "spawn_add") {
              trackTask((async () => {
                // Simulate async preflight/cwd resolution before todos.add commits.
                await scheduler.schedule(Promise.resolve(), `add-preflight-${idx}`);
                try {
                  todos.add({
                    backend: "codex",
                    threadId: `t-${step.thread}`,
                    input: {
                      title: `Merge #42 (${idx})`,
                      action: {
                        type: "merge_pull_request",
                        pullRequest: step.viaOldUrl ? oldUrl : newPr.url,
                      },
                    },
                  });
                } catch (error) {
                  if (!(error instanceof ThreadTodoError && error.code === "conflict")) throw error;
                }
              })());
            } else if (step.kind === "spawn_run") {
              trackTask((async () => {
                await scheduler.schedule(Promise.resolve(), `run-start-${idx}`);
                const candidate = todos.list({ status: "open" }).find((card) =>
                  card.action?.type === "merge_pull_request" && !todos.isRunning(card.id),
                );
                if (!candidate) return;
                mergeOutcome = step.outcome;
                const result = await todos.runAction(candidate.id);
                if (result.status === "done") runSucceededCardId = candidate.id;
              })());
            } else if (step.kind === "observe_terminal") {
              trackTask((async () => {
                await scheduler.schedule(Promise.resolve(), `observe-${idx}`);
                // Merged PRs do not revert to closed.
                if (terminalObserved === "merged") return;
                terminalObserved = step.lifecycle;
                fetchedAt += 100;
                const terminalPr = makePr({
                  ...newPr,
                  lifecycleState: step.lifecycle,
                  ...(step.lifecycle === "merged" ? { mergedAt: fetchedAt } : {}),
                });
                if (step.source === "mention") {
                  internal.transcriptPrSubscriptions.set(
                    1,
                    { updates: [{ url: terminalPr.url, visible: true }], removedUrls: [] },
                    () => undefined,
                  );
                  internal.observeTranscriptPullRequests([terminalPr], fetchedAt);
                } else {
                  internal.rememberPrStatuses([terminalPr], fetchedAt, "background-poll");
                }
              })());
            } else if (step.kind === "learn_rename") {
              trackTask((async () => {
                await scheduler.schedule(Promise.resolve(), `rename-${idx}`);
                renameLearned = true;
                internal.learnPullRequestRepository(oldUrl, newPr);
              })());
            }
          }

          await drainSchedulerUntil(scheduler, () => activeTasks === 0 && scheduler.count() === 0);
          // Flush any rename reconciliation microtask.
          await new Promise<void>((resolve) => setImmediate(resolve));

          // Universal Invariant 1: unrelated reminder is never dismissed.
          expect(todos.get(reminder.id).status).toBe("open");

          // Universal Invariant 2: a succeeded merge action finishes as "done".
          if (runSucceededCardId) {
            expect(todos.get(runSucceededCardId).status).toBe("done");
          }

          // Universal Invariant 3: if PR #42 reached a terminal state, ZERO open merge cards
          // pointing to its known URL (or old URL once rename is learned) may remain open.
          if (terminalObserved) {
            const openCards: ThreadTodo[] = todos.list({ status: "open" });
            for (const card of openCards) {
              if (card.action?.type !== "merge_pull_request") continue;
              const isNew = card.action.pullRequest === newPr.url;
              const isOldKnown = renameLearned && card.action.pullRequest === oldUrl;
              expect(isNew || isOldKnown).toBe(false);
            }
            if (todos.get(initial.id).status !== "done") {
              expect(todos.get(initial.id).status).toBe("dismissed");
            }
          }
        },
      ),
      { numRuns: 5 },
    );
  });
});

describe("scaling & SQLite write budgets for terminal PR dismissal", () => {
  it("keeps non-matching terminal PR observations O(1) with zero SQLite commits across 250, 500, and 1,000 PRs and commits once for batched dismissal", async () => {
    const prevEnv = process.env[SQLITE_WRITE_METRICS_ENV];
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    const { dbPath, tempDir } = createTempStateDb("pwragent-terminal-pr-budget-");
    const db = StateDb.open(dbPath);
    cleanups.push(async () => {
      if (prevEnv === undefined) delete process.env[SQLITE_WRITE_METRICS_ENV];
      else process.env[SQLITE_WRITE_METRICS_ENV] = prevEnv;
      await rm(tempDir, { recursive: true, force: true });
    });

    const { appServer, todos } = createTestProfile(db);
    const internal = appServer as unknown as InternalAppServer;

    // Seed 20 open merge cards for PRs #1..#20 outside measurement.
    const seededIds: string[] = [];
    for (let i = 1; i <= 20; i += 1) {
      const { todo } = todos.add({
        backend: "codex",
        threadId: `thread-${i % 5}`,
        input: {
          key: `forge-merge:github.com/pwrdrvr/riser#${i}`,
          title: `Merge #${i}`,
          action: {
            type: "merge_pull_request",
            pullRequest: `https://github.com/pwrdrvr/riser/pull/${i}`,
          },
        },
      });
      seededIds.push(todo.id);
    }

    // Warm the lazy open-PR index once outside the scaling probe, then spy on SQLite reads.
    const store = (todos as unknown as { store: ThreadTodoStore }).store;
    const listSpy = vi.spyOn(store, "listOpenPullRequestCards");
    expect(todos.hasOpenPullRequestCards()).toBe(true);
    listSpy.mockClear();

    // Probe 1: 1,000 non-matching terminal PRs across 250 / 500 / 1,000 scale points -> 0 SQLite reads, 0 SQLite commits.
    const nonMatchingMeasurement = await measureSqliteWrites(() => {
      for (const batchSize of [250, 500, 1_000]) {
        const batch: PrSummary[] = [];
        for (let i = 0; i < batchSize; i += 1) {
          const num = 10_000 + batchSize * 10 + i;
          batch.push(makePr({
            org: "pwrdrvr",
            repo: "unrelated",
            number: num,
            lifecycleState: "merged",
            mergedAt: 100_000 + i,
          }));
        }
        internal.rememberPrStatuses(batch, 200_000 + batchSize, "background-poll");
      }
    });
    expect(listSpy).toHaveBeenCalledTimes(0);
    expect(nonMatchingMeasurement.writes.commits).toBe(0);
    expectSqliteWriteBudget({
      scenario: "thread-todo-terminal-pr-noop-1750",
      note: "1,750 non-matching terminal PR observations across 250/500/1000 scale points hit the O(1) in-memory index with 0 SQLite reads and 0 commits (0 MB/day).",
      writes: nonMatchingMeasurement.writes,
    });

    // Probe 2: Dismiss 10 matching open merge cards across 5 threads in ONE batched SQLite commit,
    // then replay the same 10 terminal PRs for 0 additional commits.
    const matchingBatch: PrSummary[] = [];
    for (let i = 1; i <= 10; i += 1) {
      matchingBatch.push(makePr({
        org: "pwrdrvr",
        repo: "riser",
        number: i,
        lifecycleState: "merged",
        mergedAt: 300_000 + i,
      }));
    }
    const batchDismissMeasurement = await measureSqliteWrites(() => {
      internal.rememberPrStatuses(matchingBatch, 400_000, "background-poll");
      // Repeat the same terminal batch: must be a zero-commit no-op.
      internal.observeTranscriptPullRequests(matchingBatch, 400_100);
    });
    expect(listSpy).toHaveBeenCalledTimes(0);
    for (let i = 0; i < 10; i += 1) {
      expect(todos.get(seededIds[i]!).status).toBe("dismissed");
    }
    for (let i = 10; i < 20; i += 1) {
      expect(todos.get(seededIds[i]!).status).toBe("open");
    }
    expect(batchDismissMeasurement.writes.commits).toBe(1);
    expectSqliteWriteBudget({
      scenario: "thread-todo-terminal-pr-dismiss-batch-10",
      note: "Batched dismissal of 10 open merge cards across 5 threads plus duplicate terminal replay commits once in one IMMEDIATE transaction.",
      writes: batchDismissMeasurement.writes,
    });
  });
});
