import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ThreadTurnQueue } from "@pwragent/owner-core/thread-turn-queue";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import type { ScheduledThreadAction } from "@pwragent/shared/contracts/scheduled-thread-actions";
import { onTestFinished, vi } from "vitest";
import { DesktopBackendRegistry } from "../../app-server/backend-registry";
import { queueRow } from "../../app-server/pwf3-owner-projections";
import { ThreadDependencyCoordinator } from "../../app-server/thread-dependency-coordinator";
import { checkoutCommand } from "../../federation/pwf3-checkout-operations";
import { disposeOperatorRequestService, installOperatorRequestService, localOperatorQuestionOperations } from "../../operator-requests/operator-request-runtime";
import { OperatorRequestService } from "../../operator-requests/operator-request-service";
import { readExternalCheckoutBindings } from "../../resource-checkouts/checkout-configuration";
import { DesktopResourceCheckoutService } from "../../resource-checkouts/resource-checkout-service";
import { AgentNotificationCenter } from "../../scheduled-actions/agent-notification-center";
import { manageLocalAgentNotifications } from "../../scheduled-actions/agent-notification-operations";
import { ScheduledThreadActionService } from "../../scheduled-actions/scheduled-thread-action-service";
import { ThreadDependencyStore } from "../../state/thread-dependency-store";
import { OperatorRequestStore } from "../../storage/operator-request-store";
import { openFederationCheckoutStorage } from "../../storage/resource-checkout-storage";
import { ScheduledThreadActionStore } from "../../storage/scheduled-thread-action-store";
import { SqliteThreadReviewStorage } from "../../storage/thread-review-storage-sqlite";
import { ThreadTodoStore } from "../../storage/thread-todo-store";
import * as reviewRuntime from "../../thread-reviews/thread-review-runtime";
import { ThreadReviewService } from "../../thread-reviews/thread-review-service";
import { listLocalThreadEnvironments, localThreadTodoOperations } from "../../thread-todos/thread-todo-operations";
import * as todoRuntime from "../../thread-todos/thread-todo-runtime";
import { ThreadTodoService } from "../../thread-todos/thread-todo-service";
import type { network } from "./pwf3-desktop-network";

type Graph = Awaited<ReturnType<typeof network>>;
type Command = Parameters<Graph["client"]["dispatch"]>[0];
type Body = Omit<Command, "requestId" | "createdAtMs">;

const thread = { backend: "codex", threadId: "t" } as const;
export const resourceId = "lab:render";

export interface OwnerFamily {
  capability: FederationCapability;
  /** "one" is the valid command. Any other text is a different payload. */
  body: (text: string) => Body;
  /** Read from the service that owns the state, never from a call count. */
  state: () => unknown;
  /** What the owner holds after exactly one application of the command. */
  applied: unknown;
}

/**
 * Real owner services behind the native engine's own bindings. Each keeps its
 * production store or FIFO. Only a provider, a clock and window plumbing are
 * replaced, so a wrong binding cannot pass here as it can with a recorder.
 */
export async function ownerFamilies({ db, owner, viewer, gateway, root }: Graph) {
  const { desktop } = owner;
  for (const node of [owner, viewer, gateway]) {
    node?.caps.push("thread_todos", "scheduled_actions", "agent_notifications", "thread_dependencies_v1", "factory_federation_v2");
  }

  const cards = new ThreadTodoService({ store: new ThreadTodoStore(db) });
  const unavailable = async () => { throw new Error("This fixture runs merge actions only"); };
  cards.setRunners({
    mergePullRequest: async () => ({ summary: "Merged." }), startReview: unavailable, startThread: unavailable,
  } as unknown as Parameters<typeof cards.setRunners>[0]);
  const reviews = new ThreadReviewService(new SqliteThreadReviewStorage(db));
  const getCards = vi.spyOn(todoRuntime, "getThreadTodoService").mockReturnValue(cards);
  const getReviews = vi.spyOn(reviewRuntime, "getThreadReviewService").mockReturnValue(reviews);
  Object.assign(desktop.reviews, localThreadTodoOperations);
  Object.assign(desktop, {
    reviewedStart: { get: (id: string) => cards.get(id), run: localThreadTodoOperations.runAction } satisfies typeof desktop.reviewedStart,
    readReview: (id: string) => reviews.get(id),
    listThreadEnvironments: listLocalThreadEnvironments,
  });
  const card = (threadId: string, title: string) => cards.add({ ...thread, threadId, input: { title } }).todo;
  const review = reviews.record(thread, { sourceKey: "family", title: "Review", items: [{ title: "Finding" }] });
  const dismissed = card("t", "Dismiss");

  // A question and its seen mark live in the owner's own store. Only the turn
  // that would carry a reply is recorded, because it needs a provider.
  const stored = new OperatorRequestStore(db);
  stored.insertQuestion({ ...thread, messageId: "question", questions: [{ title: "Which environment?", options: null }], now: 1 });
  const questions = new OperatorRequestService({
    store: stored, broadcast: vi.fn(), now: () => 100,
    registry: { getThreadInfo: () => undefined, listPendingServerRequests: () => [], onEvent: () => () => undefined },
  });
  installOperatorRequestService(questions);
  const submitted: unknown[] = [];
  Object.assign(desktop, { questions: { ...localOperatorQuestionOperations, reply: async (request: unknown) => { submitted.push(request); } } });

  const actions = new ScheduledThreadActionStore(db);
  const schedule = new ScheduledThreadActionService({
    registry: Object.assign(desktop.registry, { publishLocalEvent: vi.fn() }),
    store: actions, ownerId: "isolated-scheduler", now: () => 100,
  });
  Object.assign(desktop, { scheduledAction: async (id: string) => schedule.get(id) });
  Object.assign(desktop.backend, {
    createScheduledThreadAction: schedule.create.bind(schedule),
    updateScheduledThreadAction: schedule.update.bind(schedule),
    cancelScheduledThreadAction: schedule.cancel.bind(schedule),
    listScheduledThreadActions: async (input: typeof thread) => schedule.list(input),
  });

  const waits = new ThreadDependencyStore(db.raw);
  const coordinator = new ThreadDependencyCoordinator({
    store: waits, now: () => 100, changed: async () => undefined,
    readThread: async () => ({ activeTurnId: "running", turns: [{ id: "running", status: "in_progress" }], prs: [] }),
    submit: async () => { throw new Error("A waiting prerequisite must not start a turn"); },
  });
  Object.assign(desktop.backend, {
    manageThreadDependencies: (request: Parameters<typeof coordinator.manage>[0], options: { requesterInstanceId: string }) =>
      coordinator.manage(request, undefined, "peer:" + options.requesterInstanceId),
  });

  const notices: ScheduledThreadAction[] = ["n1", "n2"].map(id => ({
    ...thread, id, kind: "notification", origin: "agent", status: "started", scheduledFor: 50, displayText: id,
    createdAt: 1, updatedAt: 50, notification: { title: id, body: "Done.", urgency: "normal" },
  }));
  const center = new AgentNotificationCenter({
    now: () => 100, listNotices: () => notices, nativeNotificationsEnabled: () => false, notifyNative: vi.fn(),
    clearNative: vi.fn(), showThread: vi.fn(), threadLabel: async () => undefined, publishChanged: vi.fn(),
  });
  Object.assign(desktop, { notices: (request: Parameters<typeof manageLocalAgentNotifications>[0], options?: { titled?: boolean }) =>
    manageLocalAgentNotifications(request, options, { center: () => center, service: () => schedule }) });

  // Use the registry's own wrappers so cancellation keeps its production
  // disposition mapping instead of a copy in this fixture.
  const queue = new ThreadTurnQueue({ startTurn: async () => { throw new Error("A held turn must not start"); } });
  const registry = Object.create(DesktopBackendRegistry.prototype) as DesktopBackendRegistry;
  Object.assign(registry, { threadTurnQueue: queue });
  Object.assign(desktop.registry, {
    getQueuedTurnsForThread: registry.getQueuedTurnsForThread.bind(registry),
    cancelQueuedTurnWithDisposition: registry.cancelQueuedTurnWithDisposition.bind(registry),
  });
  for (const id of ["q1", "q2"]) {
    await queue.submitHeld({ ...thread, id, createdAt: 12, origin: "manual", input: [{ type: "text", text: id }] }, "Fixture hold");
  }
  await Promise.all(notices.map(notice => center.deliver(notice)));

  writeFileSync(join(root, "resource-checkout-authorities.json"), JSON.stringify({
    version: 1, domains: [{
      canonicalKey: resourceId, displayName: "Render", kindLabel: "GPU", authorityInstanceId: "owner",
      authorityMachineId: "host", capacity: 4, epoch: 1, queueOrder: "fifo", maxHoldMs: 14400000,
      revision: 2, updatedAt: 2, instructions: "Fixture",
    }],
  }));
  const authority = new DesktopResourceCheckoutService({
    ...readExternalCheckoutBindings(root),
    viewer: { instanceId: "owner", machineId: "host", instanceLabel: "Owner", profile: "fixture" },
    externalStore: openFederationCheckoutStorage(root, "identity"),
    checkoutPeers: () => new Map([["viewer", "connected"]]),
    now: () => 10, warn: vi.fn(), requestPeer: async () => { throw new Error("Unexpected relay"); },
  });
  Object.assign(desktop, { checkoutAction: authority.receivePeer.bind(authority) });
  const subject = { backend: "codex", threadId: "render" } as const;
  const allocations = () => {
    const view = authority.receivePeer("viewer", { operation: "read", subject, resourceId, epoch: 1 }) as
      { resource: { allocations: { allocationId: string; generation: number }[] } };
    return view.resource.allocations;
  };

  onTestFinished(async () => {
    disposeOperatorRequestService();
    getCards.mockRestore();
    getReviews.mockRestore();
    coordinator.dispose();
    queue.close();
    await authority.close();
  });

  const pick = (text: string, id: string) => text === "one" ? id : text;
  const queued = () => desktop.registry.getQueuedTurnsForThread(thread).map(queueRow);
  const first = queued()[0]!;
  const families: Record<string, OwnerFamily> = {
    todo: {
      capability: "thread_todos",
      body: text => ({ tag: "todo.change", target: { owner: "owner" },
        typedInput: { kind: "resolveTodo", value: { id: pick(text, dismissed.id), status: "dismissed" } } }),
      state: () => cards.get(dismissed.id)?.status,
      applied: "dismissed",
    },
    review: {
      capability: "thread_todos",
      body: text => ({ tag: "todo.change", target: { owner: "owner" }, typedInput: { kind: "updateReview",
        value: { id: review.id, itemId: review.items[0]!.id, status: "declined", note: text } } }),
      state: () => reviews.get(review.id)?.items.map(item => [item.status, item.resolution?.note]),
      applied: [["declined", "one"]],
    },
    schedule: {
      capability: "scheduled_actions",
      body: text => ({ tag: "schedule.upsert", target: thread,
        typedInput: { scheduledAt: 4000n, target: { kind: "thread", input: text } } }),
      state: () => schedule.list(thread).actions.map(action => [action.scheduledFor, action.status, action.turn?.input]),
      applied: [[4000, "scheduled", [{ type: "text", text: "one" }]]],
    },
    dependency: {
      capability: "thread_dependencies_v1",
      body: text => ({ tag: "dependency.write", target: thread, typedInput: { dependencyMutation: {
        action: "create", mode: "all", onFailure: "notify", continuation: text,
        conditions: [{ backend: "codex", threadId: "foundation", when: "turn_completed" }],
      } } }),
      state: () => waits.active().map(item => [item.threadId, item.status, item.continuation]),
      applied: [["t", "waiting", "one"]],
    },
    notification: {
      capability: "agent_notifications",
      body: text => ({ tag: "notifications.change", target: { owner: "owner" },
        typedInput: { kind: "dismiss", value: { action: "dismiss", id: pick(text, "n1") } } }),
      state: () => center.snapshot().unread.map(item => item.id),
      applied: ["n2"],
    },
    queue: {
      capability: "turn_control",
      body: text => ({ tag: "queue.cancel", target: thread,
        typedInput: { queueEntryId: pick(text, first.queueEntryId), expectedRevision: first.revision } }),
      state: () => queued().map(row => row.queueEntryId),
      applied: ["q2", "q1"].filter(id => id !== first.queueEntryId),
    },
    checkout: {
      capability: "factory_federation_v2",
      body: text => checkoutCommand("owner", "viewer", { operation: "perform", resourceId, epoch: 1, subject,
        action: { kind: "request", resourceId, purpose: text, expectedDurationMs: 10000, units: 1, idempotencyKey: "take" } }),
      state: () => allocations().length,
      applied: 1,
    },
  };
  return { cards, card, reviews, review, questions, submitted, schedule, actions, waits, coordinator, center, notices, queue, authority, allocations, families };
}
