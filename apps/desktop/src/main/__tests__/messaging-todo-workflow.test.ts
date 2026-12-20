import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { ScheduledThreadAction } from "@pwragent/shared/contracts/scheduled-thread-actions";
import {
  BUILT_IN_ROLES,
  resolveEffectivePermissions,
  type RbacPolicy,
} from "@pwragent/shared/contracts/rbac";
import {
  threadTodoStartAccessChanged,
  type ThreadTodo,
  type ThreadTodoStartedThread,
} from "@pwragent/shared/contracts/thread-todos";
import type {
  MessagingBindingRecord,
  MessagingChannelRef,
  MessagingDeliveryResult,
  MessagingInboundCallbackEvent,
  MessagingInboundCommandEvent,
  MessagingSurfaceIntent,
  MessagingSurfaceRef,
} from "@pwragent/messaging-interface";
import { PERMISSIVE_CAPABILITY_PROFILE } from "@pwragent/messaging-interface/testing";
import { MessagingController } from "../messaging/core/messaging-controller";
import type { PerKeyAsyncLock } from "../util/per-key-async-lock";
import { messagingModules } from "./fixtures/messaging-controller-modules";
import type { MessagingAdapter, MessagingBackendBridge } from "../messaging/core/messaging-adapter";
import { MessagingStore } from "../messaging/core/messaging-store";
import type { MessagingRbacPolicyProvider } from "../messaging/rbac-policy-service";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

function makeTodo(overrides: Partial<ThreadTodo> & { id: string }): ThreadTodo {
  const action = overrides.action;
  return {
    backend: "codex",
    threadId: "thread-1",
    kind: action?.type === "start_thread"
      ? "handoff"
      : action?.type === "merge_pull_request"
        ? "merge"
        : action?.type === "start_review"
          ? "review"
          : "reminder",
    status: "open",
    title: `Todo ${overrides.id}`,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function makeTopicChannel(topicId = "topic-100"): MessagingChannelRef {
  return {
    channel: "telegram",
    conversation: {
      id: topicId,
      kind: "topic",
      parentId: "-10012345",
      parentTitle: "Engineering",
      title: "Main thread",
    },
  };
}

function makeCallbackEvent(params: {
  actionId: string;
  handle?: string;
  actorId?: string;
  channel?: MessagingChannelRef;
  sourceSurface?: MessagingSurfaceRef;
  value?: Record<string, unknown>;
}): MessagingInboundCallbackEvent {
  return {
    id: `cb-${Math.random().toString(36).slice(2)}`,
    kind: "callback",
    channel: params.channel ?? makeTopicChannel(),
    actor: { platformUserId: params.actorId ?? "user-1", displayName: "Alice" },
    interaction: {
      channel: (params.channel ?? makeTopicChannel()).channel,
      id: params.handle ?? params.actionId,
    },
    actionId: params.actionId,
    sourceSurface: params.sourceSurface,
    value: params.value as MessagingInboundCallbackEvent["value"],
    receivedAt: 2_000,
  };
}

function makeCommandEvent(params: {
  command: string;
  actorId?: string;
  channel?: MessagingChannelRef;
}): MessagingInboundCommandEvent {
  const channel = params.channel ?? makeTopicChannel();
  return {
    id: `cmd-${Math.random().toString(36).slice(2)}`,
    kind: "command",
    channel,
    actor: { platformUserId: params.actorId ?? "user-1", displayName: "Alice" },
    command: params.command,
    args: [],
    rawText: `/${params.command}`,
    receivedAt: 2_000,
  };
}

function createRbacProvider(policy: RbacPolicy): MessagingRbacPolicyProvider {
  const resolve: MessagingRbacPolicyProvider["resolve"] = (input) =>
    resolveEffectivePermissions({
      platform: "telegram",
      actorId: input.actorId,
      conversationId: input.conversationId,
      admittedVia: input.admittedVia,
      roles: [...BUILT_IN_ROLES, ...policy.roles],
      attachments: policy.attachments,
    });
  return {
    isEnforcing: () => policy.enforced,
    resolve,
    resolveIfEnforcing: (input) => (policy.enforced ? resolve(input) : null),
  };
}

async function createTodoHarness(options: {
  initialTodos?: ThreadTodo[];
  reviewAdmission?: "started" | "queued" | "failed";
  failTodoRetirementOnce?: boolean;
  rejectSchedulerRead?: boolean;
  publishBeforeReviewAdmission?: boolean;
  pauseReviewPicker?: () => Promise<void>;
  supportsPin?: boolean;
  supportsChildTopics?: boolean;
  rbacPolicy?: RbacPolicy;
  allowFullAccessEscalation?: boolean;
  warningPolicy?: "always" | "dismissable" | "never";
  channel?: MessagingChannelRef;
  federatedThread?: MessagingBindingRecord["federatedThread"];
  codexExecutionModes?: BackendSummary["executionModes"];
  localInstanceId?: string;
} = {}) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pwragent-todo-wf-"));
  tempDirs.push(tempDir);
  const store = new MessagingStore(path.join(tempDir, "messaging-state.json"));
  const channel = options.channel ?? makeTopicChannel();
  let todos: ThreadTodo[] = [...(options.initialTodos ?? [])];
  let failTodoRetirement = options.failTodoRetirementOnce;
  const scheduledActions: ScheduledThreadAction[] = [];
  let surfaceCounter = 0;
  let clock = 5_000;
  const delivered: MessagingSurfaceIntent[] = [];
  const createdTopics: Array<{ title?: string; id: string }> = [];
  const runActionCalls: Array<Parameters<NonNullable<MessagingBackendBridge["runThreadTodoAction"]>>[0]> = [];
  const setAccessCalls: Array<Parameters<NonNullable<MessagingBackendBridge["setThreadTodoAccess"]>>[0]> = [];
  const resolveCalls: Array<Parameters<NonNullable<MessagingBackendBridge["resolveThreadTodo"]>>[0]> = [];

  const defaultCapabilities = {
    listThreads: true,
    createThread: true,
    resumeThread: true,
    renameThread: true,
    readThread: true,
    startTurn: true,
    interruptTurn: true,
    steerTurn: true,
    transcriptPagination: true,
    toolUse: true,
    approvalRequests: true,
    multiDirectoryThreads: true,
    startReview: true,
  };
  const defaultExecutionModes = [
    { mode: "default" as const, label: "Default", available: true, isDefault: true },
    { mode: "auto" as const, label: "Auto", available: true },
    { mode: "full-access" as const, label: "Full Access", available: true },
  ];

  const backends: BackendSummary[] = [
    {
      kind: "codex",
      label: "Codex",
      available: true,
      codexFastAllowed: true,
      methods: [],
      capabilities: defaultCapabilities,
      executionModes: options.codexExecutionModes ?? defaultExecutionModes,
      launchpadOptions: {
        models: [
          {
            id: "gpt-5.4",
            label: "GPT-5.4",
            supportsReasoning: true,
            supportsFast: true,
            serviceTiers: ["ultrafast"],
            reasoningEfforts: ["low", "medium", "high"],
          },
          {
            id: "gpt-5.4-mini",
            label: "GPT-5.4 Mini",
            supportsReasoning: true,
            supportsFast: false,
            reasoningEfforts: ["low", "medium"],
          },
        ],
        reasoningEfforts: ["low", "medium", "high"],
        supportsFastMode: true,
      },
    },
    {
      kind: "claude",
      label: "Claude",
      available: true,
      methods: [],
      capabilities: defaultCapabilities,
      executionModes: defaultExecutionModes,
      launchpadOptions: {
        models: [
          {
            id: "claude-sonnet-4-6",
            label: "Claude Sonnet 4.6",
            supportsReasoning: true,
            reasoningEfforts: ["medium", "high"],
          },
        ],
        reasoningEfforts: ["medium", "high"],
      },
    },
  ];

  const adapter: MessagingAdapter = {
    capabilityProfile: PERMISSIVE_CAPABILITY_PROFILE,
    deliver: vi.fn(async (intent: MessagingSurfaceIntent): Promise<MessagingDeliveryResult> => {
      delivered.push(intent);
      if (intent.kind === "review") await options.pauseReviewPicker?.();
      if (failTodoRetirement && intent.id.startsWith("todo-retire:")) {
        failTodoRetirement = false;
        return { channel: channel.channel, deliveredAt: ++clock, outcome: "failed" };
      }
      if (intent.kind === "dismiss") {
        return {
          channel: channel.channel,
          deliveredAt: ++clock,
          outcome: "dismissed",
          surface: intent.targetSurface,
        };
      }
      const existingSurface = "targetSurface" in intent ? intent.targetSurface : undefined;
      const surface: MessagingSurfaceRef = existingSurface ?? {
        channel: channel.channel,
        id: `msg-${++surfaceCounter}`,
      };
      const pinned =
        options.supportsPin !== false
        && intent.kind === "status"
        && intent.delivery?.pin === true;
      return {
        channel: channel.channel,
        deliveredAt: ++clock,
        outcome: pinned ? "pinned" : existingSurface ? "updated" : "presented",
        surface,
      };
    }),
    ...(options.supportsChildTopics
      ? {
          getManagedConversationRights: vi.fn(async () => ({
            channel: channel.channel,
            conversation: channel.conversation,
            outcome: "ok" as const,
            updatedAt: clock,
            operations: [{ operation: "create_child" as const, supported: true }],
          })),
          createManagedConversation: vi.fn(async (req) => {
            const topicId = `topic-child-${createdTopics.length + 1}`;
            createdTopics.push({ id: topicId, title: req.title });
            return {
              channel: channel.channel,
              outcome: "created" as const,
              updatedAt: ++clock,
              conversation: {
                id: topicId,
                kind: "topic" as const,
                parentId: channel.conversation.parentId ?? "-10012345",
                parentTitle: channel.conversation.parentTitle ?? "Engineering",
                title: req.title ?? "Follow-up",
              },
            };
          }),
        }
      : {}),
  };

  const makeThreadSummary = (
    backendKind: "codex" | "claude",
    threadId: string,
  ) => ({
    id: threadId,
    source: backendKind,
    title: threadId === "thread-child-1" ? "Follow-up work" : "Main thread",
    titleSource: "explicit" as const,
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt: clock,
    createdAt: 1_000,
    archived: false,
    pinned: false,
    unread: false,
    status: "idle" as const,
    sourceKey: `${backendKind}:${threadId}`,
  });

  const backend: MessagingBackendBridge = {
    getNavigationLaunchpadConfig: vi.fn(async () => ({
      protocol: 2 as const,
      revision: "todo-fixture",
      unchanged: false as const,
      defaults: { backend: "codex" as const, model: "gpt-5.4", reasoningEffort: "medium", executionMode: "default" as const },
    })),
    submitReview: vi.fn(async (req) => ({
      status: "started" as const,
      response: { backend: req.backend, threadId: req.threadId, reviewThreadId: req.threadId, turnId: "review-turn" },
    })),
    listScheduledThreadActions: vi.fn(async () => {
      if (options.rejectSchedulerRead) throw new Error("scheduled_actions access denied");
      return { actions: scheduledActions.filter((action) => action.status === "queued" || action.status === "scheduled") };
    }),
    createScheduledThreadAction: vi.fn(async (request) => {
      const action: ScheduledThreadAction = {
        ...request,
        id: `review-${scheduledActions.length + 1}`,
        origin: "messaging",
        status: options.reviewAdmission ?? "queued",
        createdAt: clock,
        updatedAt: clock,
      };
      scheduledActions.push(action);
      if (options.publishBeforeReviewAdmission) {
        const result = action.status;
        const publish = async () => await controller.handleBackendEvent({
          backend: action.backend, notification: { method: "thread/scheduledAction/updated", params: { action } },
        });
        action.status = "scheduled";
        await publish();
        action.status = result;
        await publish();
      }
      if (action.status === "started") {
        todos = todos.map((todo) => todo.id === action.review?.todo?.id ? { ...todo, status: "done" } : todo);
      }
      return { action };
    }),
    getNavigationSnapshot: vi.fn(async () => ({
      backend: "codex" as const,
      fetchedAt: clock,
      unchanged: false,
      inboxThreadKeys: [],
      directories: [],
      threads: [
        makeThreadSummary("codex", "thread-1"),
        makeThreadSummary("codex", "thread-child-1"),
      ],
      launchpadDefaults: { backend: "codex" as const, model: "gpt-5.4", reasoningEffort: "medium", executionMode: "default" as const },
    })),
    getNavigationSelectedDetail: vi.fn(async (request) => ({
      protocol: 2 as const,
      ref: request.ref,
      revision: "todo-fixture",
      readiness: "ready" as const,
      identity: "present" as const,
      thread: makeThreadSummary(
        request.ref.backend === "claude" ? "claude" : "codex",
        request.ref.threadId,
      ),
    })),
    getThreadAdmissionState: vi.fn(async (req) => ({
      threadStatus: "idle" as const,
      thread: makeThreadSummary(
        req.backend === "claude" ? "claude" : "codex",
        req.threadId,
      ),
    })),
    resolveThreadTarget: vi.fn(async (req) => {
      const thread = makeThreadSummary(
        req.backend === "claude" ? "claude" : "codex",
        req.threadId,
      );
      if (req.instanceId) {
        return {
          thread,
          federatedThread: {
            backend: req.backend,
            threadId: req.threadId,
            target: { scope: "remote" as const, instanceId: req.instanceId },
          },
        };
      }
      return { thread };
    }),
    startTurn: vi.fn(async (req) => ({ backend: req.backend, threadId: req.threadId, turnId: "turn-1" })),
    listBackends: vi.fn(async () => ({ backends, fetchedAt: clock })),
    listThreadTodos: vi.fn(async (req) => ({
      todos: todos.filter(
        (todo) =>
          (!req.status || req.status === "all" || todo.status === req.status)
          && (!req.backend || todo.backend === req.backend)
          && (!req.threadId || todo.threadId === req.threadId),
      ),
      mergeMethods: { defaultMethod: "squash" as const, byProject: {} },
    })),
    resolveThreadTodo: vi.fn(async (req) => {
      resolveCalls.push(req);
      const found = todos.find((todo) => todo.id === req.id);
      if (!found) throw new Error("Not found");
      found.status = req.status;
      found.updatedAt = ++clock;
      return { todo: { ...found } };
    }),
    setThreadTodoAccess: vi.fn(async (req) => {
      setAccessCalls.push(req);
      const found = todos.find((todo) => todo.id === req.id);
      if (!found || found.action?.type !== "start_thread") throw new Error("Not found");
      found.action = { ...found.action, executionMode: req.executionMode };
      return { todo: { ...found } };
    }),
    runThreadTodoAction: vi.fn(async (req) => {
      runActionCalls.push(req);
      const found = todos.find((todo) => todo.id === req.id);
      if (!found) throw new Error("Not found");
      if (
        found.action?.type === "start_thread"
        && threadTodoStartAccessChanged(found.action, req.seenExecutionMode, req.seenNativeAccessMode)
      ) {
        throw new Error("This card's access changed after you saw it. Review it and start it again.");
      }
      found.status = "done";
      if (found.action?.type === "start_thread") {
        const startedThread: ThreadTodoStartedThread = {
          backend: req.modelSettings?.backend ?? found.action.backend ?? "codex",
          threadId: "thread-child-1",
          ...(req.startOnInstanceId
            ? { instanceId: req.startOnInstanceId, instanceLabel: "Peer Mac" }
            : {}),
        };
        found.startedThread = startedThread;
        found.result = req.startOnInstanceId
          ? "Started thread on Peer Mac"
          : "Started thread";
      } else {
        found.result = "Completed action";
      }
      return { todo: { ...found } };
    }),
    listTodoMachineTargets: vi.fn(async () => [
      {
        ...(options.localInstanceId ? { instanceId: options.localInstanceId } : {}),
        label: "This machine",
        isLocal: true,
      },
      { instanceId: "peer-mac", label: "Peer Mac", isLocal: false },
    ]),
  };

  const binding: MessagingBindingRecord = await store.upsertBinding({
    id: "binding-1",
    backend: "codex",
    threadId: "thread-1",
    ...(options.federatedThread ? { federatedThread: options.federatedThread } : {}),
    authorizedActorIds: ["user-1", "chat-only-user", "power-user", "fa-no-new-user"],
    channel,
    createdAt: 1_000,
    updatedAt: 1_000,
  });

  const controller = new MessagingController({
    adapter,
    authorizedActorIds: ["user-1", "chat-only-user", "power-user", "fa-no-new-user"],
    backend,
    channel: channel.channel,
    now: () => ++clock,
    store,
    ...(options.rbacPolicy ? { rbacPolicy: createRbacProvider(options.rbacPolicy) } : {}),
    fullAccessControls: {
      allowEscalation: options.allowFullAccessEscalation ?? true,
      allowThreadResume: true,
      warningPolicy: options.warningPolicy ?? "always",
      authorizedUsers: {},
    },
  });

  return {
    adapter,
    backend,
    binding,
    channel,
    controller,
    createdTopics,
    delivered,
    resolveCalls,
    runActionCalls,
    scheduledActions,
    setAccessCalls,
    store,
    setTodos(next: ThreadTodo[]) {
      todos = [...next];
    },
  };
}

describe("messaging todo navigator workflow", () => {
  it("hides an admitted queued review across Refresh and reopens it if the owner rejects it", async () => {
    const todo = makeTodo({ id: "review", action: { type: "start_review" } });
    const next = makeTodo({ id: "next" });
    const harness = await createTodoHarness({ initialTodos: [todo, next] });
    await harness.controller.handleThreadTodosChanged({ backend: "codex", threadId: "thread-1", at: 6000 });
    const surface = (await harness.store.getBinding(harness.binding.id))?.todoSurface;
    const open = () => harness.controller.handleInboundEvent(makeCallbackEvent({
      actionId: "todo:dispatch:start_review", sourceSurface: surface, value: { todoId: todo.id },
    }));
    await open();
    const start = () => harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "review:summary:start" }));
    await Promise.all([start(), start()]);
    expect(harness.scheduledActions, JSON.stringify(harness.delivered.at(-1))).toHaveLength(1);
    expect(harness.scheduledActions[0]?.review?.todo).toEqual({ id: todo.id });
    expect(harness.resolveCalls).toHaveLength(0);
    const refresh = () => harness.controller.handleInboundEvent(makeCallbackEvent({
      actionId: "todo:refresh", sourceSurface: surface, value: { todoId: todo.id },
    }));
    await refresh();
    expect(harness.delivered.at(-1)).toMatchObject({ text: expect.stringContaining(next.title) });
    expect(harness.backend.listScheduledThreadActions).toHaveBeenLastCalledWith(expect.objectContaining({ kind: "review" }));
    await open();
    await start();
    expect(harness.scheduledActions).toHaveLength(1);

    const action = harness.scheduledActions[0]!;
    action.status = "failed";
    await harness.controller.handleBackendEvent({
      backend: "codex",
      notification: { method: "thread/scheduledAction/updated", params: { action } },
    });
    await refresh();
    expect(harness.delivered.at(-1)).toMatchObject({ text: expect.stringContaining(todo.title) });
  });

  it("retries a failed keyboard cleanup on Refresh without admitting the review again", async () => {
    const todo = makeTodo({ id: "review", action: { type: "start_review" } });
    const harness = await createTodoHarness({
      initialTodos: [todo], reviewAdmission: "started", failTodoRetirementOnce: true,
    });
    await harness.controller.handleThreadTodosChanged({ backend: "codex", threadId: "thread-1", at: 6000 });
    const surface = (await harness.store.getBinding(harness.binding.id))?.todoSurface;
    await harness.controller.handleInboundEvent(makeCallbackEvent({
      actionId: "todo:dispatch:start_review", sourceSurface: surface, value: { todoId: todo.id },
    }));
    await harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "review:summary:start", sourceSurface: surface }));
    expect(harness.delivered.at(-1)).toMatchObject({ title: "Review started" });
    expect((await harness.store.getBinding(harness.binding.id))?.todoSurface).toEqual(surface);
    const beforeRefresh = harness.delivered.length;
    await harness.controller.handleInboundEvent(makeCallbackEvent({
      actionId: "todo:refresh", sourceSurface: surface, value: { todoId: todo.id },
    }));
    expect(harness.delivered.slice(beforeRefresh)).toContainEqual(expect.objectContaining({
      kind: "status", targetSurface: surface, delivery: expect.objectContaining({ replaceMarkup: true }), actions: [],
    }));
    expect((await harness.store.getBinding(harness.binding.id))?.todoSurface).toBeUndefined();
    await harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "review:summary:start", sourceSurface: surface }));
    expect(harness.scheduledActions).toHaveLength(1);
  });

  it("keeps the picker available on refused admission and restores the to-do on Cancel", async () => {
    const todo = makeTodo({ id: "review", action: { type: "start_review" } });
    const harness = await createTodoHarness({ initialTodos: [todo], reviewAdmission: "failed", publishBeforeReviewAdmission: true });
    await harness.controller.handleThreadTodosChanged({ backend: "codex", threadId: "thread-1", at: 6000 });
    const surface = (await harness.store.getBinding(harness.binding.id))?.todoSurface;
    await harness.controller.handleInboundEvent(makeCallbackEvent({
      actionId: "todo:dispatch:start_review", sourceSurface: surface, value: { todoId: todo.id },
    }));
    const pending = harness.delivered.at(-1)!;
    await harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "review:summary:start", sourceSurface: surface }));
    expect(harness.delivered.at(-1)).toMatchObject({ title: "Review could not start", recoverable: true });
    expect(await harness.store.getPendingIntent(pending.id, { now: 6000 })).toBeDefined();
    await harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "review:cancel", sourceSurface: surface }));
    expect(harness.delivered.at(-1)).toMatchObject({ kind: "status", targetSurface: surface, text: expect.stringContaining(todo.title) });
    expect(harness.resolveCalls).toHaveLength(0);
  });

  it("keeps ordinary to-dos actionable when the owner denies scheduler reads", async () => {
    const review = makeTodo({ id: "review", action: { type: "start_review" } });
    const next = makeTodo({ id: "next" });
    const harness = await createTodoHarness({ initialTodos: [review, next], rejectSchedulerRead: true });
    await harness.controller.handleInboundEvent(makeCommandEvent({ command: "todos" }));
    await harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "todo:dismiss", value: { todoId: next.id } }));
    expect(harness.resolveCalls).toEqual([{ id: next.id, status: "dismissed" }]);
    await harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "todo:dispatch:start_review", value: { todoId: review.id } }));
    await harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "review:summary:start" }));
    expect(harness.delivered.at(-1)).toMatchObject({ title: "Review could not start" });
    expect(harness.scheduledActions).toHaveLength(0);
  });

  it("reports an unavailable owner on Refresh and leaves the pinned card in place", async () => {
    const todo = makeTodo({ id: "review", action: { type: "start_review" } });
    const harness = await createTodoHarness({ initialTodos: [todo] });
    await harness.controller.handleThreadTodosChanged({ backend: "codex", threadId: "thread-1", at: 6000 });
    const surface = (await harness.store.getBinding(harness.binding.id))?.pinnedTodoSurface;
    expect(surface).toBeDefined();
    vi.mocked(harness.backend.listThreadTodos!).mockResolvedValueOnce({
      todos: [], unavailableInstances: [{ instanceId: "peer", label: "Peer", reason: "disconnected" }],
    });
    await harness.controller.handleInboundEvent(makeCallbackEvent({
      actionId: "todo:refresh", sourceSurface: surface, value: { todoId: todo.id },
    }));
    expect(harness.delivered.at(-1)).toMatchObject({ kind: "error", recoverable: true });
    expect((await harness.store.getBinding(harness.binding.id))?.pinnedTodoSurface).toEqual(surface);
  });

  it("ignores old Refresh controls queued behind review picker delivery", async () => {
    const todo = makeTodo({ id: "review", action: { type: "start_review" } });
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const harness = await createTodoHarness({ initialTodos: [todo], pauseReviewPicker: async () => {
      entered.resolve();
      await resume.promise;
    } });
    await harness.controller.handleThreadTodosChanged({ backend: "codex", threadId: "thread-1", at: 6000 });
    const open = harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "todo:dispatch:start_review", value: { todoId: todo.id } }));
    await entered.promise;
    const refreshQueued = Promise.withResolvers<void>();
    const workflow = messagingModules(harness.controller).todos;
    const { renderLock } = workflow as unknown as { renderLock: PerKeyAsyncLock };
    const run = renderLock.run.bind(renderLock);
    vi.spyOn(renderLock, "run").mockImplementationOnce((key, operation) => {
      const queued = run(key, operation);
      refreshQueued.resolve();
      return queued;
    });
    const refresh = harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "todo:refresh", value: { todoId: todo.id } }));
    await refreshQueued.promise;
    resume.resolve();
    await Promise.all([open, refresh]);
    expect(harness.delivered.at(-1)?.kind).toBe("review");
  });

  it("keeps a replacement picker when the old Cancel reaches the render lock late", async () => {
    const todo = makeTodo({ id: "review", action: { type: "start_review" } });
    const replacementEntered = Promise.withResolvers<void>();
    const replacementMayFinish = Promise.withResolvers<void>();
    let pauseReplacement = false;
    const harness = await createTodoHarness({ initialTodos: [todo], pauseReviewPicker: async () => {
      if (pauseReplacement) {
        replacementEntered.resolve();
        await replacementMayFinish.promise;
      }
    } });
    await harness.controller.handleThreadTodosChanged({ backend: "codex", threadId: "thread-1", at: 6000 });
    const surface = (await harness.store.getBinding(harness.binding.id))?.todoSurface;
    const open = () => harness.controller.handleInboundEvent(makeCallbackEvent({
      actionId: "todo:dispatch:start_review", sourceSurface: surface, value: { todoId: todo.id },
    }));
    await open();

    const oldPickerDeleted = Promise.withResolvers<void>();
    const remove = harness.store.deletePendingIntent.bind(harness.store);
    vi.spyOn(harness.store, "deletePendingIntent").mockImplementationOnce(async (id) => {
      await remove(id);
      oldPickerDeleted.resolve();
      await replacementEntered.promise;
    });
    const cancel = harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "review:cancel", sourceSurface: surface }));
    await oldPickerDeleted.promise;
    pauseReplacement = true;
    const replacement = open();
    await replacementEntered.promise;

    const cancelQueued = Promise.withResolvers<void>();
    const { renderLock } = messagingModules(harness.controller).todos as unknown as { renderLock: PerKeyAsyncLock };
    const run = renderLock.run.bind(renderLock);
    vi.spyOn(renderLock, "run").mockImplementationOnce((key, operation) => {
      const queued = run(key, operation);
      cancelQueued.resolve();
      return queued;
    });
    await cancelQueued.promise;
    replacementMayFinish.resolve();
    await Promise.all([cancel, replacement]);
    expect(harness.delivered.at(-1)).toMatchObject({ kind: "review", targetSurface: surface });
  });

  it("does not recreate a picker cancelled before its delivery returns", async () => {
    const todo = makeTodo({ id: "review", action: { type: "start_review" } });
    const shown = Promise.withResolvers<void>();
    const delivered = Promise.withResolvers<void>();
    const harness = await createTodoHarness({ initialTodos: [todo], pauseReviewPicker: async () => {
      shown.resolve();
      await delivered.promise;
    } });
    await harness.controller.handleThreadTodosChanged({ backend: "codex", threadId: "thread-1", at: 6000 });
    const open = harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "todo:dispatch:start_review", value: { todoId: todo.id } }));
    await shown.promise;
    const pickerId = harness.delivered.at(-1)!.id;
    const deleted = Promise.withResolvers<void>();
    const remove = harness.store.deletePendingIntent.bind(harness.store);
    vi.spyOn(harness.store, "deletePendingIntent").mockImplementationOnce(async (id) => {
      await remove(id);
      deleted.resolve();
    });
    const cancel = harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "review:cancel" }));
    await deleted.promise;
    delivered.resolve();
    await Promise.all([open, cancel]);
    expect(await harness.store.getPendingIntent(pickerId, { now: 6000 })).toBeUndefined();
    await harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "review:summary:start" }));
    expect(harness.scheduledActions).toHaveLength(0);
  });

  it("clears the review controls and confirms Cancel when the owner cannot redraw the to-do", async () => {
    const todo = makeTodo({ id: "review", action: { type: "start_review" } });
    const harness = await createTodoHarness({ initialTodos: [todo] });
    await harness.controller.handleThreadTodosChanged({ backend: "codex", threadId: "thread-1", at: 6000 });
    const surface = (await harness.store.getBinding(harness.binding.id))?.todoSurface;
    await harness.controller.handleInboundEvent(makeCallbackEvent({
      actionId: "todo:dispatch:start_review", sourceSurface: surface, value: { todoId: todo.id },
    }));
    vi.mocked(harness.backend.listThreadTodos!).mockRejectedValueOnce(new Error("Owner offline"));
    await harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "review:cancel", sourceSurface: surface }));
    expect(harness.delivered.at(-1)).toMatchObject({
      kind: "confirmation", title: "Review cancelled", body: expect.stringContaining("/todos"),
      targetSurface: surface, delivery: expect.objectContaining({ replaceMarkup: true }),
    });
  });

  it("rejects a superseded review picker handle even when a newer picker reuses its surface", async () => {
    const todo = makeTodo({ id: "review", action: { type: "start_review" } });
    const harness = await createTodoHarness({ initialTodos: [todo] });
    await harness.controller.handleThreadTodosChanged({ backend: "codex", threadId: "thread-1", at: 6000 });
    const surface = (await harness.store.getBinding(harness.binding.id))?.todoSurface;
    const open = () => harness.controller.handleInboundEvent(makeCallbackEvent({
      actionId: "todo:dispatch:start_review", sourceSurface: surface, value: { todoId: todo.id },
    }));
    await open();
    const oldPicker = harness.delivered.at(-1)!;
    await harness.store.upsertCallbackHandle({
      id: "old-picker-handle", handle: "old-picker-handle", actionId: "review:summary:start",
      channel: harness.channel, bindingId: harness.binding.id, allowedActorIds: ["user-1"],
      surface, pendingIntentId: oldPicker.id, createdAt: 1_000, updatedAt: 1_000, expiresAt: 10_000,
    });
    await harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "review:cancel", sourceSurface: surface }));
    await open();
    expect(harness.delivered.at(-1)).toMatchObject({ kind: "review", targetSurface: surface });
    await harness.controller.handleInboundEvent(makeCallbackEvent({
      actionId: "review:summary:start", sourceSurface: surface, handle: "old-picker-handle",
    }));
    expect(harness.scheduledActions).toHaveLength(0);
    await harness.controller.handleInboundEvent(makeCallbackEvent({ actionId: "review:summary:start", sourceSurface: surface }));
    expect(harness.scheduledActions).toHaveLength(1);
  });

  it("replaces the pinned to-do controls with review setup when Start review is tapped", async () => {
    const todo = makeTodo({ id: "review", action: { type: "start_review" } });
    const harness = await createTodoHarness({ initialTodos: [todo] });
    await harness.controller.handleThreadTodosChanged({ backend: "codex", threadId: "thread-1", at: 6000 });
    const surface = (await harness.store.getBinding(harness.binding.id))?.todoSurface;
    expect(surface).toBeDefined();
    await harness.controller.handleInboundEvent(makeCallbackEvent({
      actionId: "todo:dispatch:start_review", sourceSurface: surface, value: { todoId: todo.id },
    }));
    expect(harness.delivered.at(-1)).toMatchObject({
      kind: "review",
      targetSurface: surface,
      delivery: { mode: "update", replaceMarkup: true },
    });
    expect(harness.resolveCalls).toHaveLength(0);
  });

  it("never posts or edits the navigator for a contained agent draft", async () => {
    const card = makeTodo({ id: "proposal", title: "Review", action: { type: "start_thread", prompt: "Review" } });
    const harness = await createTodoHarness({ initialTodos: [card] });
    const event = { backend: "codex" as const, threadId: "thread-1", at: 6000, viewerOnly: true as const };
    await harness.controller.handleThreadTodosChanged(event);
    harness.setTodos([{ ...card, title: "Updated" }]);
    await harness.controller.handleThreadTodosChanged({ ...event, at: 6100 });
    expect(harness.delivered).toEqual([]);
    expect(harness.runActionCalls).toEqual([]);
  });

  it("pins navigator on ThreadTodosChangedEvent, edits in place without duplicate posts or extra binding writes, and unpins when empty", async () => {
    const todo1 = makeTodo({
      id: "t-1",
      title: "Start follow-up build",
      detail: "Run tests in a clean worktree",
      action: { type: "start_thread", prompt: "Run tests", workMode: "worktree" },
    });
    const harness = await createTodoHarness({ initialTodos: [todo1] });
    const upsertSpy = vi.spyOn(harness.store, "upsertBinding");

    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-1",
      at: 6_000,
    });

    let stored = await harness.store.getBinding("binding-1");
    expect(stored?.pinnedTodoSurface?.id).toBe("msg-1");
    expect(stored?.todoSurface?.id).toBe("msg-1");
    expect(upsertSpy).toHaveBeenCalledTimes(1);

    // Live update adds a second card: navigator edits msg-1 in place without re-pinning or writing SQLite.
    const todo2 = makeTodo({ id: "t-2", title: "Review release notes" });
    harness.setTodos([todo1, todo2]);
    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-1",
      at: 6_100,
    });

    expect(harness.delivered).toHaveLength(2);
    const updateIntent = harness.delivered[1]!;
    expect(updateIntent.kind).toBe("status");
    if (updateIntent.kind === "status") {
      expect(updateIntent.delivery?.mode).toBe("update");
      expect(updateIntent.delivery?.pin).toBeUndefined();
      expect(updateIntent.targetSurface?.id).toBe("msg-1");
      expect(updateIntent.text).toContain("To-do 1 of 2");
    }
    // No redundant binding write on in-place edit!
    expect(upsertSpy).toHaveBeenCalledTimes(1);

    // Clearing all open to-dos retires the text, unpins msg-1, and clears surface refs.
    harness.setTodos([]);
    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-1",
      at: 6_200,
    });

    stored = await harness.store.getBinding("binding-1");
    expect(stored?.pinnedTodoSurface).toBeUndefined();
    expect(stored?.todoSurface).toBeUndefined();
    const unpinIntent = harness.delivered.at(-1);
    expect(unpinIntent?.kind).toBe("dismiss");
    if (unpinIntent?.kind === "dismiss") {
      expect(unpinIntent.delivery?.unpin).toBe(true);
      expect(unpinIntent.targetSurface.id).toBe("msg-1");
    }
  });

  it("supports /todos command, /status entry indicator, Prev/Next pagination, Dismiss, Done, and stale callback rejection", async () => {
    const todo1 = makeTodo({
      id: "t-1",
      title: "Reminder card",
      detail: "Remember to tag v2",
    });
    const todo2 = makeTodo({
      id: "t-2",
      title: "Blocked reminder",
      items: [{ id: "step-1", text: "Verify changelog", checked: false }],
    });
    const harness = await createTodoHarness({ initialTodos: [todo1, todo2] });

    // /status includes open to-dos indicator and button
    await harness.controller.handleInboundEvent(makeCommandEvent({ command: "status" }));
    const statusIntent = harness.delivered.at(-1);
    expect(statusIntent?.kind).toBe("status");
    if (statusIntent?.kind === "status") {
      expect(statusIntent.text).toContain("Open to-dos: 2");
      expect(statusIntent.actions?.some((a) => a.id === "status:todos")).toBe(true);
    }

    // /todos presents To-do 1 of 2
    await harness.controller.handleInboundEvent(makeCommandEvent({ command: "todos" }));
    const nav1 = harness.delivered.at(-1);
    expect(nav1?.kind).toBe("status");
    if (nav1?.kind === "status") {
      expect(nav1.text).toContain("To-do 1 of 2");
      expect(nav1.text).toContain("Reminder card");
    }

    // Next -> To-do 2 of 2
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:next", value: { todoId: "t-1" } }),
    );
    const nav2 = harness.delivered.at(-1);
    expect(nav2?.kind).toBe("status");
    if (nav2?.kind === "status") {
      expect(nav2.text).toContain("To-do 2 of 2");
      expect(nav2.text).toContain("Blocked reminder");
      expect(nav2.text).toContain("[ ] Verify changelog");
    }

    // Mark Done on blocked reminder refuses
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:done", value: { todoId: "t-2" } }),
    );
    expect(harness.resolveCalls).toHaveLength(0);
    expect(harness.delivered.at(-1)?.kind).toBe("error");

    // Prev -> back to t-1, Mark Done succeeds
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:prev", value: { todoId: "t-2" } }),
    );
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:done", value: { todoId: "t-1" } }),
    );
    expect(harness.resolveCalls).toContainEqual({ id: "t-1", status: "done" });

    // Stale callback targeting already-resolved t-1 does NOT touch t-2
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:dismiss", value: { todoId: "t-1" } }),
    );
    expect(harness.resolveCalls).toHaveLength(1);
    expect(harness.delivered.some((i) => i.kind === "error" && i.title === "To-do unavailable")).toBe(true);
  });

  it("configures pre-dispatch start_thread options and auto-attaches a Telegram Forum Topic on dispatch", async () => {
    const startTodo = makeTodo({
      id: "t-start",
      title: "Fix auth flow",
      detail: "Patch token refresh race",
      action: {
        type: "start_thread",
        title: "Fix auth flow",
        prompt: "Fix the refresh race and add tests",
        workMode: "local",
        placement: "sibling",
      },
      dispatchDefaults: {
        thread: { backend: "codex", model: "gpt-5.4", reasoningEffort: "medium" },
        threadExecutionMode: "default",
      },
    });
    const harness = await createTodoHarness({
      initialTodos: [startTodo],
      supportsChildTopics: true,
      warningPolicy: "never",
    });

    await harness.controller.handleInboundEvent(makeCommandEvent({ command: "todos" }));

    // Switch model -> gpt-5.4-mini, reasoning -> low, workMode -> worktree, placement -> sub_thread, access -> auto
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:config:model", value: { todoId: "t-start" } }),
    );
    expect(harness.delivered.at(-1)?.kind).toBe("single_select");

    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:config:set-model",
        value: { todoId: "t-start", model: "gpt-5.4-mini" },
      }),
    );
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:config:set-reasoning",
        value: { todoId: "t-start", reasoningEffort: "low" },
      }),
    );
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:config:set-work-mode",
        value: { todoId: "t-start", workMode: "worktree" },
      }),
    );
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:config:set-placement",
        value: { todoId: "t-start", placement: "sub_thread" },
      }),
    );
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:config:set-access",
        value: { todoId: "t-start", executionMode: "auto" },
      }),
    );

    // Dispatch!
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:dispatch:start_thread", value: { todoId: "t-start" } }),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();

    expect(harness.setAccessCalls).toEqual([
      { id: "t-start", executionMode: "auto" },
    ]);
    expect(harness.runActionCalls).toHaveLength(1);
    expect(harness.runActionCalls[0]).toMatchObject({
      id: "t-start",
      modelSettings: {
        backend: "codex",
        model: "gpt-5.4-mini",
        reasoningEffort: "low",
      },
      workMode: "worktree",
      placement: "sub_thread",
      seenExecutionMode: "auto",
    });

    // Auto-attached a new Telegram Forum Topic!
    expect(harness.createdTopics).toEqual([
      { id: "topic-child-1", title: "Fix auth flow" },
    ]);
    const childBinding = await harness.store.findActiveBindingForChannel({
      channel: "telegram",
      conversation: {
        id: "topic-child-1",
        kind: "topic",
        parentId: "-10012345",
      },
    });
    expect(childBinding?.threadId).toBe("thread-child-1");

    const confirmation = harness.delivered.find(
      (intent) => intent.kind === "confirmation" && intent.title.includes("Dispatched: Fix auth flow"),
    );
    expect(confirmation?.kind).toBe("confirmation");
    if (confirmation?.kind === "confirmation") {
      expect(confirmation.body).toContain("Attached topic: Fix auth flow");
    }
  });

  it("enforces RBAC and Full Access escalation confirmation before dispatching", async () => {
    const startTodo = makeTodo({
      id: "t-fa",
      title: "Run host maintenance",
      action: {
        type: "start_thread",
        prompt: "Run maintenance",
        executionMode: "full-access",
      },
    });
    const policy: RbacPolicy = {
      policyVersion: 1,
      enforced: true,
      roles: [],
      attachments: [
        {
          subject: { platform: "telegram", kind: "actor", actorId: "chat-only-user" },
          roleIds: ["chat_user"],
        },
        {
          subject: { platform: "telegram", kind: "actor", actorId: "power-user" },
          roleIds: ["power_user"],
        },
        {
          subject: { platform: "telegram", kind: "actor", actorId: "user-1" },
          roleIds: ["admin"],
        },
      ],
    };
    const harness = await createTodoHarness({
      initialTodos: [startTodo],
      rbacPolicy: policy,
      allowFullAccessEscalation: true,
      warningPolicy: "always",
    });

    // chat_user can view /todos, but cannot dismiss or dispatch
    await harness.controller.handleInboundEvent(
      makeCommandEvent({ command: "todos", actorId: "chat-only-user" }),
    );
    expect(harness.delivered.at(-1)?.kind).toBe("status");

    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dismiss",
        actorId: "chat-only-user",
        value: { todoId: "t-fa" },
      }),
    );
    expect(harness.resolveCalls).toHaveLength(0);

    // power_user cannot escalate to full-access or pick remote machine
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        actorId: "power-user",
        value: { todoId: "t-fa" },
      }),
    );
    expect(harness.runActionCalls).toHaveLength(0);

    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:config:machine",
        actorId: "power-user",
        value: { todoId: "t-fa" },
      }),
    );
    expect(harness.delivered.at(-1)?.kind).toBe("error");

    // admin sees Full Access warning confirmation first, then dispatches on accept
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        actorId: "user-1",
        value: { todoId: "t-fa" },
      }),
    );
    expect(harness.runActionCalls).toHaveLength(0);
    const confirm = harness.delivered.at(-1);
    expect(confirm?.kind).toBe("confirmation");
    if (confirm?.kind === "confirmation") {
      expect(confirm.title).toContain("Full Access");
    }

    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:full-access:accept",
        actorId: "user-1",
        value: { todoId: "t-fa" },
      }),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
    expect(harness.runActionCalls).toHaveLength(1);
    expect(harness.runActionCalls[0]?.seenExecutionMode).toBe("full-access");
  });

  it("degrades cleanly on non-pinning platforms and supports remote machine dispatch", async () => {
    const startTodo = makeTodo({
      id: "t-remote",
      title: "Build on Peer Mac",
      action: { type: "start_thread", prompt: "Build remotely", workMode: "worktree" },
    });
    const dmChannel: MessagingChannelRef = {
      channel: "slack",
      conversation: { id: "D12345", kind: "dm", isDirectMessage: true },
    };
    const harness = await createTodoHarness({
      initialTodos: [startTodo],
      supportsPin: false,
      supportsChildTopics: false,
      channel: dmChannel,
    });

    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-1",
      at: 7_000,
    });
    const stored = await harness.store.getBinding("binding-1");
    expect(stored?.todoSurface?.id).toBe("msg-1");
    expect(stored?.pinnedTodoSurface).toBeUndefined();

    // Pick remote machine -> dispatches via startOnInstanceId
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:config:set-machine",
        channel: dmChannel,
        value: { todoId: "t-remote", instanceId: "peer-mac", instanceLabel: "Peer Mac" },
      }),
    );
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        channel: dmChannel,
        value: { todoId: "t-remote" },
      }),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
    expect(harness.runActionCalls).toHaveLength(1);
    expect(harness.runActionCalls[0]?.startOnInstanceId).toBe("peer-mac");
    expect(harness.runActionCalls[0]?.seenExecutionMode).toBe("inherit");
    // Current DM binding remains intact (not replaced)
    const afterBinding = await harness.store.findActiveBindingForChannel(dmChannel);
    expect(afterBinding?.threadId).toBe("thread-1");
  });

  it("enforces thread.new on Full Access confirmation acceptance", async () => {
    const startTodo = makeTodo({
      id: "t-fa-no-new",
      title: "Protected host task",
      action: { type: "start_thread", prompt: "Run", executionMode: "full-access" },
    });
    const policy: RbacPolicy = {
      policyVersion: 1,
      enforced: true,
      roles: [
        {
          id: "fa_without_new",
          name: "FA without new",
          description: "Has full_access but not thread.new",
          builtIn: false,
          danger: true,
          permissions: ["thread.status.view", "thread.execution.full_access"],
        },
      ],
      attachments: [
        {
          subject: { platform: "telegram", kind: "actor", actorId: "fa-no-new-user" },
          roleIds: ["fa_without_new"],
        },
      ],
    };
    const harness = await createTodoHarness({
      initialTodos: [startTodo],
      rbacPolicy: policy,
      allowFullAccessEscalation: true,
      warningPolicy: "always",
    });

    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:full-access:accept",
        actorId: "fa-no-new-user",
        value: { todoId: "t-fa-no-new" },
      }),
    );
    expect(harness.runActionCalls).toHaveLength(0);
  });

  it("persists pendingIntent for submode pickers so text replies answer the picker instead of sending a turn", async () => {
    const startTodo = makeTodo({
      id: "t-text-reply",
      title: "Text reply picker test",
      action: { type: "start_thread", prompt: "Run work" },
    });
    const harness = await createTodoHarness({ initialTodos: [startTodo] });

    await harness.controller.handleInboundEvent(makeCommandEvent({ command: "todos" }));
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:config:work-mode", value: { todoId: "t-text-reply" } }),
    );
    expect(harness.delivered.at(-1)?.kind).toBe("single_select");

    // Reply "1" (Worktree) via plain text -> must answer picker, NOT call startTurn!
    await harness.controller.handleInboundEvent({
      id: "txt-1",
      kind: "text",
      channel: harness.channel,
      actor: { platformUserId: "user-1", displayName: "Alice" },
      text: "1",
      receivedAt: 9_000,
    });
    expect(harness.backend.startTurn).not.toHaveBeenCalled();
    const afterPick = harness.delivered.at(-1);
    expect(afterPick?.kind).toBe("status");
    if (afterPick?.kind === "status") {
      expect(afterPick.text).toContain("Workspace: Worktree");
    }
    const remainingPending = await harness.store.findActivePendingIntentForChannel({
      actorId: "user-1",
      channel: harness.channel,
      now: 10_000,
    });
    expect(remainingPending).toBeUndefined();
  });

  it.each([false, true])("unpins the previous binding after switching threads (markup edit fails: %s)", async (failTodoRetirementOnce) => {
    const startTodo = makeTodo({
      id: "t-switch-thread",
      title: "Old thread card",
      action: { type: "start_thread", prompt: "Run" },
    });
    const harness = await createTodoHarness({ initialTodos: [startTodo], failTodoRetirementOnce });

    // Concurrent status render + todo navigator sync must keep BOTH surfaces persisted.
    await Promise.all([
      harness.controller.handleInboundEvent(makeCommandEvent({ command: "status" })),
      harness.controller.handleThreadTodosChanged({
        backend: "codex",
        threadId: "thread-1",
        at: 6_500,
      }),
    ]);
    const both = await harness.store.getBinding("binding-1");
    expect(both?.statusSurface).toBeDefined();
    expect(both?.todoSurface).toBeDefined();
    expect(both?.pinnedTodoSurface).toBeDefined();

    // Switching the conversation to another thread must retire & unpin the old binding's todo surface.
    const deliveredBeforeSwitch = harness.delivered.length;
    await messagingModules(harness.controller).bindings.bindChannelToThread(
      makeCommandEvent({ command: "resume" }),
      {
        backend: "codex",
        threadId: "thread-child-1",
      },
    );
    const switchIntents = harness.delivered.slice(deliveredBeforeSwitch);
    expect(
      switchIntents.some(
        (intent) => intent.kind === "dismiss" && intent.delivery?.unpin === true,
      ),
    ).toBe(true);
  });

  it("filters Permissions picker by destination executionModes and prevents resurrecting inherited Codex speed", async () => {
    const startTodo = makeTodo({
      id: "t-modes-speed",
      title: "Provider mode and speed guard",
      dispatchDefaults: {
        thread: { backend: "codex", model: "gpt-5.4" },
        threadSpeed: { serviceTier: "ultrafast" },
      },
      action: { type: "start_thread", prompt: "Run fast" },
    });
    const harness = await createTodoHarness({
      initialTodos: [startTodo],
      codexExecutionModes: [
        { mode: "default", label: "Default", available: true, isDefault: true },
        { mode: "auto", label: "Auto", available: false },
        { mode: "full-access", label: "Full Access", available: true },
      ],
    });

    await harness.controller.handleInboundEvent(makeCommandEvent({ command: "todos" }));
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:config:access", value: { todoId: "t-modes-speed" } }),
    );
    const accessPicker = harness.delivered.at(-1);
    expect(accessPicker?.kind).toBe("single_select");
    if (accessPicker?.kind === "single_select") {
      const offeredModes = accessPicker.choices
        .map((choice) => (choice.value && typeof choice.value === "object" && !Array.isArray(choice.value)
          ? choice.value.executionMode
          : undefined))
        .filter(Boolean);
      expect(offeredModes).toEqual(["default", "full-access"]);
    }

    // Switch to gpt-5.4-mini (supportsFast: false, no ultrafast) -> inherited ultrafast must NOT be resurrected!
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:config:set-model",
        value: { todoId: "t-modes-speed", model: "gpt-5.4-mini" },
      }),
    );
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        value: { todoId: "t-modes-speed" },
      }),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
    expect(harness.runActionCalls).toHaveLength(1);
    expect(harness.runActionCalls[0]?.speed).toBe("standard");
  });

  it("handles remote-bound threads (owner machine default, placement, remote child auto-attach) and start_review pullRequest", async () => {
    const startTodo = makeTodo({
      id: "t-remote-owner",
      title: "Peer sub-thread task",
      action: { type: "start_thread", prompt: "Run on peer owner", placement: "sub_thread" },
    });
    const reviewTodo = makeTodo({
      id: "t-review-pr",
      title: "Review PR #42",
      action: { type: "start_review", pullRequest: "https://github.com/org/repo/pull/42" },
    });
    const harness = await createTodoHarness({
      initialTodos: [startTodo, reviewTodo],
      supportsChildTopics: true,
      localInstanceId: "local-gw",
      federatedThread: {
        backend: "codex",
        threadId: "thread-1",
        target: { scope: "remote", instanceId: "peer-mac" },
      },
    });

    await harness.controller.handleInboundEvent(makeCommandEvent({ command: "todos" }));
    const navIntent = harness.delivered.at(-1);
    expect(navIntent?.kind).toBe("status");
    if (navIntent?.kind === "status") {
      expect(navIntent.text).toContain("Machine: Peer Mac");
      expect(navIntent.text).toContain("Placement: Sub-thread");
      expect(navIntent.text).not.toContain("(fixed)");
    }

    // Dispatch on the card's own remote owner: omit startOnInstanceId, preserve sub_thread,
    // and auto-attach child topic targeting the remote peer (peer-mac)!
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        value: { todoId: "t-remote-owner" },
      }),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
    expect(harness.runActionCalls).toHaveLength(1);
    expect(harness.runActionCalls[0]?.startOnInstanceId).toBeUndefined();
    expect(harness.runActionCalls[0]?.placement).toBe("sub_thread");
    expect(harness.runActionCalls[0]?.seenExecutionMode).toBe("inherit");
    expect(harness.createdTopics).toHaveLength(1);
    const childBinding = await harness.store.findActiveBindingForChannel({
      channel: "telegram",
      conversation: {
        id: "topic-child-1",
        kind: "topic",
        parentId: "-10012345",
        parentTitle: "Engineering",
        title: "Peer sub-thread task",
      },
    });
    expect(childBinding?.federatedThread?.target).toEqual({
      scope: "remote",
      instanceId: "peer-mac",
    });

    // Dispatch start_review card -> forwards action.pullRequest to review picker!
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_review",
        value: { todoId: "t-review-pr" },
      }),
    );
    const reviewIntent = harness.delivered.find((intent) => intent.kind === "review");
    expect(reviewIntent?.kind).toBe("review");
    if (reviewIntent?.kind === "review") {
      expect(reviewIntent.review.target).toEqual({
        type: "pullRequest",
        url: "https://github.com/org/repo/pull/42",
      });
    }
  });
});
