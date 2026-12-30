import { expect, it, onTestFinished, vi } from "vitest";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import * as navigation from "../app-server/navigation-query-source";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { SqliteThreadReviewStorage } from "../storage/thread-review-storage-sqlite";
import { ThreadReviewService } from "../thread-reviews/thread-review-service";
import * as todoRuntime from "../thread-todos/thread-todo-runtime";
import * as reviewRuntime from "../thread-reviews/thread-review-runtime";
import { localThreadTodoOperations } from "../thread-todos/thread-todo-operations";
import { FederatedThreadTodoService, remoteThreadTodoId, type ThreadTodoOperation, type ThreadTodoOperationResponse } from "../federation/federation-thread-todos";
import { normalizeThreadReview, type ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import {
  requestNativeThreadTodoOperation as todo, requestNativeResearchOperation as research,
  requestNativeOperatorQuestionOperation as operator, requestNativeAgentNotifications as notices,
} from "../federation/pwf3-desktop-remote-services";
import { NativeEventSubscriptionManager } from "../federation/pwf3-desktop-remote-services";
import { resetPwf3Telemetry, snapshotPwf3Telemetry } from "../federation/pwf3-telemetry";
import { FederationShutdown } from "../federation/federation-shutdown";
import { network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "T" } as const;
const card = {
  ...thread, id: "c", kind: "reminder", title: "Check", status: "open", createdAt: 10, updatedAt: 20,
  items: [{ id: "step", text: "step one", checked: false }],
  action: { type: "send_message", prompt: "check", target: thread },
} as const;

async function fixture(routed: boolean) {
  const { owner, client } = await network(routed, false, true);
  owner.caps.push("thread_todos", "operator_questions", "operator_requests", "pending_request_control", "agent_notifications", "thread_research");
  return { desktop: owner.desktop, client };
}

it.each([false, true])("retains owner dispositions and normalized findings across the wire, routed=%s", async routed => {
  const { desktop, client } = await fixture(routed);
  const review: ThreadReview = {
    ...thread, id: "r", sourceKey: "branch", title: "Review", status: "open", createdAt: 1, updatedAt: 2,
    items: ["a", "b"].map(id => ({ id, title: id, status: "open", createdAt: 1, updatedAt: 2 })),
  };
  const disposition = { id: "c", status: "dismissed", resolution: "handled_elsewhere", allowOpenItems: true };
  const finding = { id: "r", itemId: "b", status: "deferred", note: "later", todoId: "c" };
  let stored = { ...card, status: "open" };
  Object.assign(desktop.reviews, {
    resolveTodo(input: typeof disposition) {
      expect(input).toEqual(disposition);
      stored = { ...stored, status: input.status };
      return { todo: stored };
    },
    updateReview(input: typeof finding) {
      expect(input).toEqual(finding);
      review.items.find(item => item.id === input.itemId)!.status = "deferred";
      return { review };
    },
    listReviews: () => ({ reviews: [review] }),
  });
  expect(await todo(client, "resolveTodo", disposition)).toEqual({ todo: { ...card, status: "dismissed" } });
  expect(stored.status).toBe("dismissed");
  const result = await todo(client, "updateReview", finding) as { review: ThreadReview };
  expect(normalizeThreadReview(result.review)).toEqual(review);
  expect(review.items.map(item => item.status)).toEqual(["open", "deferred"]);
  expect(await todo(client, "listReviews", { status: "open" })).toEqual({ reviews: [review] });
});

it.each([false, true])("reads the whole filtered owner inventory, routed=%s", async routed => {
  const { desktop, client } = await fixture(routed);
  const todos = Array.from({ length: 401 }, (_, i) => ({ ...card, id: String(i) }));
  const listTodos = vi.fn(() => ({ todos, mergeMethods: { defaultMethod: "merge", byProject: { p: "squash" } } }));
  Object.assign(desktop.reviews, { listTodos });
  expect(await todo(client, "listTodos", { status: "open" })).toEqual(listTodos.mock.results[0]?.value);
  expect(listTodos.mock.calls).toEqual([[{ status: "open" }]]);
});

it.each([false, true])("preserves research identity, empty runs and intent, routed=%s", async routed => {
  const { desktop, client } = await fixture(routed);
  const snapshot = vi.fn(() => ({ runs: [], writableRunIds: [] }));
  const prepare = vi.fn(() => ({ intentId: "prepared" }));
  Object.assign(desktop.research, { snapshot, prepare });
  const input = { ...thread, objective: "study", workers: 2, minutes: 45, workspaceMode: "none" };
  expect(await research(client, "snapshot", { ...thread, runId: "R" })).toEqual({ runs: [], writableRunIds: [] });
  expect(snapshot).toHaveBeenCalledWith({ ...thread, runId: "R" });
  expect(await research(client, "prepare", input)).toEqual({ intentId: "prepared" });
  expect(prepare).toHaveBeenCalledWith(input);
});

it.each([false, true])("keeps approvals, question actions and notification buckets separate, routed=%s", async routed => {
  const { desktop, client } = await fixture(routed);
  const pending = [{ backend: "codex", notification: { method: "item/commandExecution/requestApproval",
    params: { threadId: "T", requestId: "p", command: "build" } }, createdAt: 2 }];
  const queued = { ...thread, queueStatus: "queued", queueEntryId: "queue" };
  const reply = vi.fn(() => queued);
  const dismiss = vi.fn();
  const markSeen = vi.fn();
  Object.assign(desktop.questions, { listPending: () => pending, dismiss, markSeen, reply });
  const item = { ...thread, id: "n", title: "Due", body: "a", urgency: "normal", scheduledFor: 15 };
  const snapshot = { unread: [], scheduled: [{ ...item, status: "scheduled" }], earlier: [{ ...item, id: "d", status: "started", deliveredAt: 25 }] };
  const manage = vi.fn(async () => ({ ok: true, snapshot }));
  Object.assign(desktop, { notices: manage });
  const queue = { serverRequests: [], seenKeys: ["seen"], questions: [{ ...thread, messageId: "m", createdAt: 1,
    questions: [{ title: "Continue?", options: ["yes", "no"] }] }] };
  Object.assign(desktop.questions, { list: () => queue });
  expect(await operator(client, "list")).toEqual(queue);
  expect(await operator(client, "listPending")).toEqual(pending);
  const message = { ...thread, input: [{ type: "image", url: "data:image/png;base64,YQ==" }] };
  expect(await operator(client, "reply", message)).toEqual(queued);
  expect(reply).toHaveBeenCalledWith(message);
  await operator(client, "dismiss", { ...thread, messageId: "m" });
  await operator(client, "markSeen", { keys: ["a", "b"] });
  expect(dismiss).toHaveBeenCalledWith({ ...thread, messageId: "m" });
  expect(markSeen).toHaveBeenCalledWith({ keys: ["a", "b"] });
  expect(manage).not.toHaveBeenCalled();
  expect(await notices(client, { action: "snapshot" })).toEqual({ ok: true, snapshot });
  await notices(client, { action: "dismiss_all" });
  await notices(client, { action: "dismiss_all", ids: [] });
  expect(manage.mock.calls).toEqual([[{ action: "snapshot" }], [{ action: "dismiss_all" }], [{ action: "dismiss_all", ids: [] }]]);
});

it.each([false, true])("preserves owner action options and partial results, routed=%s", async routed => {
  const { desktop, client } = await fixture(routed);
  const status = { armedTurnIds: ["turn"], runs: { turn: { phase: "running", at: 19 } } };
  const project = { key: "p", label: "Project", path: "/project" };
  const input = { id: card.id };
  const cases = [
    ["resolveTodosBatch", { items: [{ ...input, status: "dismissed" }, { id: "bad", status: "done" }] },
      { todos: [{ ...card, status: "dismissed" }], failed: [{ id: "bad", error: "missing" }] }],
    ["setProject", { ...input, projectKey: null }, { todo: card }],
    ["setItemChecked", { ...input, itemId: "step", checked: true }, { todo: card }],
    ["setAccess", { ...input, executionMode: "default" }, { todo: card }],
    ["setAccess", { ...input, executionMode: "auto" }, { todo: card }],
    ["setAccess", { ...input, executionMode: "full-access", nativeAccessMode: { backend: "codex", id: "native" } }, { todo: card }],
    ["runAction", { ...input, startNewThread: true, placement: "sibling", messageTarget: thread }, { todo: card }],
    ["viewerStart", { ...input, phase: "claim", seenPrompt: "reviewed" }, { todo: card, token: "claim" }],
    ["viewerStart", { ...input, phase: "complete", token: "claim", error: "cancelled" }, { todo: card }],
    ["listProjects", {}, { projects: [project] }],
    ["snapshotFeed", {}, { epoch: "epoch", revision: 4, todos: [card] }],
    ["listDispatchEnvironments", { project, repositoryOnly: true },
      { projectFound: true, environments: [{ id: "env", name: "Prod" }], defaultEnvironmentId: "env", defaultSource: "project" }],
    ["readReviewAutoFix", thread, { status }],
    ["disarmReviewAutoFix", { ...thread, turnId: "other" }, { disarmed: false, status }],
    ["raisePlan", { ...thread, title: "plan", items: ["a\nb", "c"] }, { todo: { ...card, id: "created" } }],
    ["reviewCiDeployment", { ...input, url: "https://example.org", repository: "org/repo", runId: 9, attempt: 3,
      headSha: "a".repeat(40), environments: ["Prod", "Dev"], environmentIds: [1, 2] }, { todo: card }],
  ] as const;
  for (const [name, request, response] of cases) {
    // The owner's own window also sees next steps, which no released viewer can decode.
    const perform = vi.fn(() => "status" in response
      ? { ...response, status: { ...response.status, nextSteps: { turn: "Make a PR" } } } : response);
    Object.assign(desktop.reviews, { [name]: perform });
    expect(await todo(client, name, request), name).toEqual(response);
    expect(perform.mock.calls, name).toEqual([[request]]);
  }
});

it.each([false, true])("preserves research pages, work versions and run receipts, routed=%s", async routed => {
  const { desktop, client } = await fixture(routed);
  const scope = { backend: "acp:custom", threadId: "a:b", runId: "R" };
  const receipt = { runId: "R", revision: 19, status: "running" };
  const cursor = { revision: 19, seq: 3, id: "last", filters: "f" };
  const context = {
    run: { id: "R", revision: 19, status: "running", objective: "run", workspaceMode: "none",
      coordinator: thread, workerLimit: 2, activeWorkers: 1 },
    item: { id: "a", approachId: "a", version: 4, type: "approach", createdSeq: 1, updatedAt: 7,
      work: { state: "completed" }, record: { id: "a", title: "task", task: "test", state: "ended" } },
  };
  const cases = [
    ["work", { ...scope, requestId: "work", command: { action: "work", itemId: "a", expectedVersion: 3,
      state: "completed", reason: "verified" } }, context],
    ["readItem", { ...scope, itemId: "a" }, context],
    ["update", { ...scope, requestId: "review", command: { action: "review", submissionId: "s",
      decision: "revision_requested", reason: "incomplete" } }, receipt],
    ["changes", { ...scope, after: { version: 3, id: "a" } }, { runId: "R", revision: 19, items: [context.item],
      state: { status: "running", revision: 19, workerLimit: 2, activeWorkers: 1, unreviewed: 0, accepted: 0, findings: 1, candidates: 0 },
      next: { version: 4, id: "a" }, writable: true }],
    ["events", { ...scope, range: { beforeSeq: 7, limit: 2 } }, { runId: "R", revision: 19, events: [], nextBeforeSeq: 5 }],
    ["search", { ...scope, query: { query: "term", review: "accepted", limit: 5, cursor } },
      { runId: "R", revision: 19, total: 5, items: [], nextCursor: { ...cursor, seq: 2 } }],
    ["harnessStart", { ...thread, requestId: "launch", mode: "import", project: "p", session: "s", swarm: "a",
      objective: "find", minutes: 4, workers: 2, budgetAcknowledged: true }, receipt],
    ["harnessReconcile", scope, receipt],
  ] as const;
  for (const [name, request, response] of cases) {
    const perform = vi.fn(() => response);
    Object.assign(desktop.research, { [name]: perform });
    expect(await research(client, name, request), name).toEqual(response);
    expect(perform.mock.calls, name).toEqual([[request]]);
  }
});

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
it.each([false, true])("delivers scoped owner changes only while authorized and watching, routed=%s", async routed => {
  const { client, owner, legacy } = await network(routed);
  owner.caps.push("thread_todo_feed", "thread_todos", "agent_notifications", "scheduled_actions", "thread_dependencies_v1", "event_subscriptions");
  const received = vi.fn();
  const failed = vi.fn();
  const ready = vi.fn();
  const topics = ["agent_notifications", "scheduled_actions", "todo_feed", "thread_dependencies"] as const;
  const watches = topics.map(topic => client.watchOwner(topic, received, failed, ready));
  await Promise.all(watches.map(watch => watch.resume()));
  await flush();
  expect(failed.mock.calls).toEqual([]);
  expect(ready).toHaveBeenCalledTimes(4);
  received.mockClear();
  const { publisher } = owner.engine;
  const delta = { epoch: "epoch", revision: 9, removedIds: ["a"] };
  publisher.ownerChanged({ interest: "todo_feed", delta });
  publisher.notificationsChanged(undefined);
  publisher.agent("viewer", { backend: "codex", notification: {
    method: "navigation/invalidated", params: { sourceMethod: "thread/scheduledAction/updated" },
  } });
  publisher.agent("viewer", { backend: "codex", notification: {
    method: "thread/dependencies/updated", params: { threadId: "T", dependencyId: "cpu-wait-1" },
  } });
  await flush();
  expect(received).toHaveBeenCalledWith({ interest: "todo_feed", delta });
  expect(received).toHaveBeenCalledWith({ interest: "scheduled_actions" });
  expect(received).toHaveBeenCalledWith({ interest: "agent_notifications" });
  expect(received).toHaveBeenCalledWith({ interest: "thread_dependencies" });
  owner.caps.splice(owner.caps.indexOf("thread_todo_feed"), 1);
  owner.caps.splice(owner.caps.indexOf("thread_dependencies_v1"), 1);
  publisher.ownerChanged({ interest: "todo_feed", delta });
  publisher.agent("viewer", { backend: "codex", notification: {
    method: "thread/dependencies/updated", params: { threadId: "T", dependencyId: "cpu-wait-2" },
  } });
  watches.forEach(watch => watch.suspend());
  await flush();
  publisher.notificationsChanged(undefined);
  await flush();
  expect(received).toHaveBeenCalledTimes(4);
  expect(legacy).not.toHaveBeenCalled();
});

it("invalidates history before readiness and fences snapshot callbacks from replaced sessions", () => {
  resetPwf3Telemetry();
  const order: string[] = [];
  const manager = new NativeEventSubscriptionManager({
    onEvent: event => order.push(event.notification.method),
    onStreamReady: () => order.push("ready"),
    onStreamCleared: () => order.push("cleared"),
  });
  function link() {
    let install: (() => void) | undefined;
    let ack: (() => void) | undefined;
    const suspend = vi.fn();
    const client: Parameters<typeof manager.sync>[1] = {
      sessionSignal: new AbortController().signal,
      subscribeThread(_key, _change, _fail, read, ready) {
        install = read;
        ack = ready;
        return { suspend, resume: async () => {} };
      },
    };
    manager.sync("owner", client, { eventClasses: new Set(["navigation", "transcript"]),
      threadSelection: { kind: "threads", threads: [thread, thread] } });
    return { install, ack, suspend };
  }
  const old = link();
  old.install!();
  expect(order).toEqual(["federation/eventStream/changed"]);
  expect(snapshotPwf3Telemetry().history).toEqual({ "viewer.install": 1 });
  old.ack!();
  const current = link();
  expect(old.suspend).toHaveBeenCalledOnce();
  expect(order.at(-1)).toBe("cleared");
  order.length = 0;
  old.install!();
  old.ack!();
  current.install!();
  current.ack!();
  expect(order).toEqual(["federation/eventStream/changed", "ready"]);
  expect(snapshotPwf3Telemetry().history).toEqual({ "viewer.install": 2 });
  current.install!();
  current.ack!();
  manager.clearAll();
  current.install!();
  expect(snapshotPwf3Telemetry().history).toEqual({ "viewer.install": 2, "viewer.reset": 1 });
  expect(current.suspend).toHaveBeenCalledOnce();
});

it("converges shutdown revisions and assignment snapshots over native owner watches", async () => {
  const { owner, client, legacy } = await network(false);
  owner.caps.push("shutdown_notice");
  const viewer = new FederationShutdown({
    connections: () => [{ peerId: "owner", wireVersion: 3, capabilities: ["shutdown_notice"], sendEnvelope: vi.fn() }],
    now: () => 100, instanceId: () => "viewer", label: id => id, changed: vi.fn(),
  });
  const host = new FederationShutdown({
    connections: () => [], instanceId: () => "owner", label: id => id, changed: vi.fn(), now: () => 10,
    localChanged: () => owner.engine.publisher.ownerChanged(host.localNotice()),
  });
  const assignment = { instanceId: "owner", source: "override", updatedAt: 7 } as const;
  const identity = { interest: "identity", entries: [{ ...assignment, basis: "machine", shortLabel: "one" }],
    assignments: [{ ...assignment, icon: "sun" }] } as const;
  owner.desktop.ownerState = topic => topic === "shutdown" ? host.localNotice()
    : { ...identity, assignments: [...identity.assignments], entries: [...identity.entries] };
  host.begin(20);
  const failed = vi.fn();
  const identities = vi.fn();
  const control = client.watchOwner("shutdown", event => {
    if (event.interest === "shutdown") viewer.receiveNative("owner", event.sentAt, event.notice);
  }, failed);
  const names = client.watchOwner("identity", identities, failed);
  await Promise.all([names.resume(), control.resume()]);
  await flush();
  expect(failed.mock.calls).toEqual([]);
  expect(viewer.snapshot()).toMatchObject([{ state: "scheduled", deadlineAt: 110 }]);
  expect(identities).toHaveBeenCalledWith(identity);
  host.cancel();
  owner.engine.publisher.ownerChanged({ interest: "identity", entries: [{ ...identity.entries[0], shortLabel: "two" }],
    assignments: [{ ...assignment, icon: "moon" }] });
  await flush();
  expect(viewer.snapshot()).toEqual([]);
  expect(identities).toHaveBeenLastCalledWith(expect.objectContaining({
    entries: [expect.objectContaining({ shortLabel: "two" })], assignments: [expect.objectContaining({ icon: "moon" })],
  }));
  host.exiting();
  await flush();
  expect(viewer.snapshot()).toMatchObject([{ state: "exiting" }]);
  names.suspend();
  control.suspend();
  expect(legacy).not.toHaveBeenCalled();
});

it.each([false, true])("persists a dismissal and a same-thread deferral through the production viewer, routed=%s", async routed => {
  const { db, owner, client } = await network(routed);
  owner.caps.push("thread_todos");
  const cards = new ThreadTodoService({ store: new ThreadTodoStore(db) });
  const reviews = new ThreadReviewService(new SqliteThreadReviewStorage(db));
  const getCards = vi.spyOn(todoRuntime, "getThreadTodoService").mockReturnValue(cards);
  const getReviews = vi.spyOn(reviewRuntime, "getThreadReviewService").mockReturnValue(reviews);
  onTestFinished(() => { getCards.mockRestore(); getReviews.mockRestore(); });
  Object.assign(owner.desktop.reviews, localThreadTodoOperations);
  const viewer = new FederatedThreadTodoService({
    local: localThreadTodoOperations, mountedThreads: async () => [],
    remote: async <K extends ThreadTodoOperation>(_target: unknown, name: K, request: object | undefined) =>
      await todo(client, name, { ...request }) as ThreadTodoOperationResponse<K>,
  });
  const target = { scope: "remote" as const, instanceId: "owner" };
  const create = (threadId: string, title: string) => cards.add({ ...thread, threadId, input: { title } }).todo;
  const dismissed = create("T", "Dismiss me");
  const later = create("T", "Track deferral");
  const unrelated = create("other", "Other thread");
  const review = reviews.record(thread, { sourceKey: "test", title: "Review", items: [{ title: "First" }, { title: "Second" }] });
  const resolved = await viewer.request("resolveTodo", { id: dismissed.id, status: "dismissed" }, target);
  expect(resolved.todo).toMatchObject({ federationTarget: target, status: "dismissed" });
  expect(cards.get(dismissed.id)?.status).toBe("dismissed");
  const request = { id: review.id, itemId: review.items[1]!.id, status: "deferred" as const, note: "tracked" };
  await expect(viewer.request("updateReview", { ...request, todoId: unrelated.id }, target)).rejects.toThrow();
  expect(reviews.get(review.id)?.items[1]?.status).toBe("open");
  const response = await viewer.request("updateReview", { ...request, todoId: remoteThreadTodoId(target, later.id) }, target);
  const persisted = reviews.get(review.id);
  expect(persisted?.items.map(item => item.status)).toEqual(["open", "deferred"]);
  expect(persisted?.items[1]?.resolution?.todo).toEqual({ id: later.id, title: later.title });
  expect(response.review).toEqual({ ...persisted, federationTarget: target });
});

it("marks owner queue keys without agent notices or turn control and refuses unsupported reply parts", async () => {
  const { owner, client } = await network(false);
  owner.caps.push("operator_requests");
  owner.caps.splice(owner.caps.indexOf("turn_control"), 1);
  const markSeen = vi.fn();
  const reply = vi.fn();
  Object.assign(owner.desktop.questions, { markSeen, reply });
  await operator(client, "markSeen", { keys: ["seen"] });
  expect(markSeen).toHaveBeenCalledWith({ keys: ["seen"] });
  await expect(operator(client, "reply", { ...thread, input: [{ type: "localImage", path: "/not-shared" }] })).rejects.toThrow();
  expect(reply).not.toHaveBeenCalled();
});

it("refuses unbound controls before creating an uncertain receipt", async () => {
  const { owner, client } = await network(false);
  owner.caps.push("thread_todos", "service_forward_v2");
  owner.permissions.portForwarding = true;
  const stream = { lease: "lease", port: 9000, streamId: 1, expiresAtMs: 200n };
  const attempts = [
    { tag: "todo.ack", target: { feedId: "unknown" }, typedInput: { seq: 5n } },
    { tag: "tcp.open", target: { serviceId: "service" }, typedInput: stream },
    { tag: "tcp.close", target: { serviceId: "service" }, typedInput: stream },
  ] as const;
  for (const call of attempts) {
    await expect(client.dispatch({ ...call, createdAtMs: BigInt(Date.now()), requestId: call.tag }))
      .rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
  }
});

it("reports missing commit authors explicitly and refuses arbitrary comparisons", async () => {
  const { client, owner } = await network(false);
  const index = vi.spyOn(navigation, "loadLocalNavigationQueryIndex").mockResolvedValue({
    directories: [], threads: [{ id: "t", source: "codex", linkedDirectories: [{ path: "/project" }] }],
  } as never);
  onTestFinished(() => index.mockRestore());
  const patch = vi.fn();
  Object.assign(owner.desktop.backend, {
    listWorktreeUnpublishedCommits: async () => ({ commits: [{ sha: "a".repeat(40), shortSha: "aaaaaaa", subject: "Change", committedAt: 4 }] }),
    getWorktreeUnpublishedCommitDiff: patch,
  });
  const selector = { dirId: "/project" };
  expect(await client.read({ tag: "git.commits", selector })).toMatchObject({ items: [{ author: "Unavailable", summary: "Change" }] });
  await expect(client.read({ tag: "git.diff", selector: { ...selector, base: "a", head: "b" } }))
    .rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
  expect(patch).not.toHaveBeenCalled();
});
