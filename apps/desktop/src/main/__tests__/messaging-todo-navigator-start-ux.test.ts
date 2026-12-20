import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type {
  MessagingBindingRecord,
  MessagingChannelRef,
  MessagingDeliveryResult,
  MessagingInboundCallbackEvent,
  MessagingSurfaceIntent,
  MessagingSurfaceRef,
} from "@pwragent/messaging-interface";
import { PERMISSIVE_CAPABILITY_PROFILE } from "@pwragent/messaging-interface/testing";
import {
  TelegramAdapter,
  type TelegramBotApi,
  type TelegramEditMessageTextRequest,
  type TelegramPinChatMessageRequest,
  type TelegramSendMessageRequest,
  type TelegramUnpinChatMessageRequest,
} from "@pwragent/messaging-provider-telegram";
import { MessagingController } from "../messaging/core/messaging-controller";
import { messagingModules } from "./fixtures/messaging-controller-modules";
import type { MessagingAdapter, MessagingBackendBridge } from "../messaging/core/messaging-adapter";
import { MessagingStore } from "../messaging/core/messaging-store";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeStartTodo(overrides: Partial<ThreadTodo> & { id: string; title: string }): ThreadTodo {
  return {
    backend: "codex",
    threadId: "thread-manager",
    kind: "handoff",
    status: "open",
    action: {
      type: "start_thread",
      title: overrides.title,
      prompt: `Work on ${overrides.title}`,
      workMode: "worktree",
      placement: "sibling",
    },
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function makeTopicChannel(topicId = "1281"): MessagingChannelRef {
  return {
    channel: "telegram",
    conversation: {
      id: topicId,
      kind: "topic",
      parentId: "-10012345",
      parentTitle: "Manager Group",
      title: "Manager Topic",
    },
  };
}

function makeCallbackEvent(params: {
  actionId: string;
  actorId?: string;
  channel?: MessagingChannelRef;
  value?: Record<string, unknown>;
  sourceSurface?: MessagingSurfaceRef;
}): MessagingInboundCallbackEvent {
  const channel = params.channel ?? makeTopicChannel();
  return {
    id: `cb-${Math.random().toString(36).slice(2)}`,
    kind: "callback",
    channel,
    actor: { platformUserId: params.actorId ?? "harold-1", displayName: "Harold" },
    interaction: {
      channel: channel.channel,
      id: params.actionId,
    },
    ...(params.sourceSurface ? { sourceSurface: params.sourceSurface } : {}),
    actionId: params.actionId,
    value: params.value as MessagingInboundCallbackEvent["value"],
    receivedAt: 2_000,
  };
}

async function createStartUxHarness(options: {
  initialTodos?: ThreadTodo[];
  runThreadTodoAction?: (
    req: Parameters<NonNullable<MessagingBackendBridge["runThreadTodoAction"]>>[0],
    todos: ThreadTodo[],
  ) => Promise<{ todo: ThreadTodo }>;
  onDeliver?: (
    intent: MessagingSurfaceIntent,
    defaultDeliver: () => Promise<MessagingDeliveryResult>,
  ) => Promise<MessagingDeliveryResult>;
  listThreadTodosImpl?: (
    req: Parameters<NonNullable<MessagingBackendBridge["listThreadTodos"]>>[0],
    todos: ThreadTodo[],
  ) => Promise<{ todos: ThreadTodo[]; mergeMethods?: { defaultMethod: "squash"; byProject: Record<string, never> } }>;
  existingStore?: MessagingStore;
  existingBinding?: MessagingBindingRecord;
  supportsChildTopics?: boolean;
} = {}) {
  let store = options.existingStore;
  if (!store) {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pwragent-todo-start-ux-"));
    tempDirs.push(tempDir);
    store = new MessagingStore(path.join(tempDir, "messaging-state.json"));
  }
  const channel = makeTopicChannel();
  let todos: ThreadTodo[] = [...(options.initialTodos ?? [])];
  let surfaceCounter = 0;
  let clock = 10_000;
  const delivered: MessagingSurfaceIntent[] = [];
  const deliveryResults: Array<{ intent: MessagingSurfaceIntent; result: MessagingDeliveryResult }> = [];
  const runActionCalls: Array<Parameters<NonNullable<MessagingBackendBridge["runThreadTodoAction"]>>[0]> = [];
  const auditRecords: Array<Record<string, unknown>> = [];
  const createdTopics: Array<{ id: string; title?: string }> = [];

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
  };
  const backends: BackendSummary[] = [
    {
      kind: "codex",
      label: "Codex",
      available: true,
      codexFastAllowed: true,
      methods: [],
      capabilities: defaultCapabilities,
      executionModes: [
        { mode: "default", label: "Default", available: true, isDefault: true },
        { mode: "auto", label: "Auto", available: true },
        { mode: "full-access", label: "Full Access", available: true },
      ],
      launchpadOptions: {
        models: [
          {
            id: "gpt-5.4",
            label: "GPT-5.4",
            supportsReasoning: true,
            supportsFast: true,
            reasoningEfforts: ["low", "medium", "high"],
          },
        ],
        reasoningEfforts: ["low", "medium", "high"],
        supportsFastMode: true,
      },
    },
  ];

  const defaultDeliver = async (intent: MessagingSurfaceIntent): Promise<MessagingDeliveryResult> => {
    if (intent.kind === "dismiss") {
      return {
        channel: channel.channel,
        deliveredAt: ++clock,
        outcome: intent.delivery?.unpin ? "unpinned" : "dismissed",
        surface: intent.targetSurface,
      };
    }
    const existingSurface = "targetSurface" in intent && intent.delivery?.mode === "update"
      ? intent.targetSurface
      : undefined;
    const surface: MessagingSurfaceRef = existingSurface ?? {
      channel: channel.channel,
      id: `msg-${++surfaceCounter}`,
    };
    const pinned = intent.kind === "status" && intent.delivery?.pin === true;
    return {
      channel: channel.channel,
      deliveredAt: ++clock,
      outcome: pinned ? "pinned" : existingSurface ? "updated" : "presented",
      surface,
    };
  };

  const adapter: MessagingAdapter = {
    capabilityProfile: {
      ...PERMISSIVE_CAPABILITY_PROFILE,
      text: { ...PERMISSIVE_CAPABILITY_PROFILE.text, supportsMessageEdit: true },
    },
    deliver: vi.fn(async (intent: MessagingSurfaceIntent): Promise<MessagingDeliveryResult> => {
      delivered.push(intent);
      const result = options.onDeliver
        ? await options.onDeliver(intent, () => defaultDeliver(intent))
        : await defaultDeliver(intent);
      deliveryResults.push({ intent, result });
      return result;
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
                parentTitle: channel.conversation.parentTitle ?? "Manager Group",
                title: req.title ?? "Started thread",
              },
            };
          }),
        }
      : {}),
  };

  const makeThreadSummary = (threadId: string) => ({
    id: threadId,
    source: "codex" as const,
    title: threadId === "thread-manager" ? "Manager thread" : `Started ${threadId}`,
    titleSource: "explicit" as const,
    linkedDirectories: [],
    inbox: { inInbox: false },
    updatedAt: clock,
    createdAt: 1_000,
    archived: false,
    pinned: false,
    unread: false,
    status: "idle" as const,
    sourceKey: `codex:${threadId}`,
  });

  const backend: MessagingBackendBridge = {
    getNavigationSnapshot: vi.fn(async () => ({
      backend: "codex" as const,
      fetchedAt: clock,
      unchanged: false,
      inboxThreadKeys: [],
      directories: [],
      threads: [makeThreadSummary("thread-manager")],
      launchpadDefaults: {
        backend: "codex" as const,
        model: "gpt-5.4",
        reasoningEffort: "medium",
        executionMode: "default" as const,
      },
    })),
    getNavigationSelectedDetail: vi.fn(async (request) => ({
      protocol: 2 as const,
      ref: request.ref,
      revision: "start-ux-fixture",
      readiness: "ready" as const,
      identity: "present" as const,
      thread: makeThreadSummary(request.ref.threadId),
    })),
    getThreadAdmissionState: vi.fn(async (req) => ({
      threadStatus: "idle" as const,
      thread: makeThreadSummary(req.threadId),
    })),
    resolveThreadTarget: vi.fn(async (req) => ({
      thread: makeThreadSummary(req.threadId),
    })),
    startTurn: vi.fn(async (req) => ({ backend: req.backend, threadId: req.threadId, turnId: "turn-1" })),
    listBackends: vi.fn(async () => ({ backends, fetchedAt: clock })),
    listThreadTodos: vi.fn(async (req) => {
      if (options.listThreadTodosImpl) {
        return await options.listThreadTodosImpl(req, todos);
      }
      return {
        todos: todos.filter(
          (todo) =>
            (!req.status || req.status === "all" || todo.status === req.status)
            && (!req.backend || todo.backend === req.backend)
            && (!req.threadId || todo.threadId === req.threadId),
        ),
        mergeMethods: { defaultMethod: "squash" as const, byProject: {} },
      };
    }),
    resolveThreadTodo: vi.fn(async (req) => {
      const found = todos.find((todo) => todo.id === req.id);
      if (!found) throw new Error("Not found");
      found.status = req.status;
      found.updatedAt = ++clock;
      return { todo: { ...found } };
    }),
    runThreadTodoAction: vi.fn(async (req) => {
      runActionCalls.push(req);
      if (options.runThreadTodoAction) {
        return await options.runThreadTodoAction(req, todos);
      }
      const found = todos.find((todo) => todo.id === req.id);
      if (!found) throw new Error("Not found");
      found.status = "done";
      found.updatedAt = ++clock;
      found.result = "Started thread";
      found.startedThread = {
        backend: req.modelSettings?.backend ?? "codex",
        threadId: `started-${runActionCalls.length}`,
      };
      return { todo: { ...found } };
    }),
    listTodoMachineTargets: vi.fn(async () => [{ label: "This machine", isLocal: true }]),
  };

  const binding = options.existingBinding ?? await store.upsertBinding({
    id: "binding-manager",
    backend: "codex",
    threadId: "thread-manager",
    authorizedActorIds: ["harold-1"],
    channel,
    statusSurface: { channel: "telegram", id: "msg-manager-status" },
    pinnedStatusSurface: { channel: "telegram", id: "msg-manager-status" },
    createdAt: 1_000,
    updatedAt: 1_000,
  });

  const controller = new MessagingController({
    adapter,
    authorizedActorIds: ["harold-1"],
    backend,
    channel: "telegram",
    now: () => ++clock,
    store,
    activityLog: () => ({
      record: (entry: Record<string, unknown>) => {
        auditRecords.push(entry);
      },
      recordPlatformResponseActivity: () => {},
    }) as never,
    fullAccessControls: {
      allowEscalation: true,
      allowThreadResume: true,
      warningPolicy: "never",
      authorizedUsers: {},
    },
  });

  return {
    adapter,
    auditRecords,
    backend,
    binding,
    channel,
    controller,
    createdTopics,
    delivered,
    deliveryResults,
    runActionCalls,
    store,
    getTodos: () => todos,
    setTodos: (next: ThreadTodo[]) => {
      todos = [...next];
    },
    syncTodos: async () => {
      await controller.handleThreadTodosChanged({
        backend: "codex",
        threadId: "thread-manager",
        at: ++clock,
      });
    },
  };
}

describe("messaging todo navigator start_thread UX regressions", () => {
  it("immediately updates card to 'Starting thread: <title>', removes launch buttons, unpins/retires owned navigator before slow worktree creation finishes, and starts a fresh navigator for the next card", async () => {
    const slowWorktree = createDeferred<{ todo: ThreadTodo }>();
    const todoA = makeStartTodo({
      id: "todo-antigravity",
      title: "Investigate Antigravity handoff",
    });
    const harness = await createStartUxHarness({
      initialTodos: [todoA],
      supportsChildTopics: true,
      runThreadTodoAction: async () => await slowWorktree.promise,
    });

    // Present initial pinned navigator (msg-1).
    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-manager",
      at: 10_001,
    });
    const initialBinding = await harness.store.getBinding("binding-manager");
    expect(initialBinding?.todoSurface?.id).toBe("msg-1");
    expect(initialBinding?.pinnedTodoSurface?.id).toBe("msg-1");
    expect(initialBinding?.pinnedStatusSurface?.id).toBe("msg-manager-status");

    // Click Start thread while worktree creation is still pending.
    // Must return BEFORE slowWorktree resolves!
    let callbackSettled = false;
    const clickPromise = harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        value: { todoId: "todo-antigravity" },
        sourceSurface: initialBinding?.todoSurface,
      }),
    ).then(() => {
      callbackSettled = true;
    });
    await clickPromise;
    expect(callbackSettled).toBe(true);
    expect(harness.runActionCalls).toHaveLength(1);

    // BEFORE worktree creation finishes:
    // 1) Visible card msg-1 updated to "Starting thread: Investigate Antigravity handoff" with buttons stripped!
    const startingEdit = harness.delivered.find(
      (intent) =>
        intent.kind === "status"
        && intent.targetSurface?.id === "msg-1"
        && intent.text.includes("Starting thread: Investigate Antigravity handoff"),
    );
    expect(startingEdit).toBeDefined();
    if (startingEdit?.kind === "status") {
      expect(startingEdit.delivery?.mode).toBe("update");
      expect(startingEdit.delivery?.replaceMarkup).toBe(true);
      expect(startingEdit.actions ?? []).toEqual([]);
    }

    // 2) Owned navigator msg-1 was unpinned; manager pinnedStatusSurface was NOT touched!
    const unpins = harness.delivered.filter(
      (intent) => intent.kind === "dismiss" && intent.delivery?.unpin === true,
    );
    expect(unpins).toHaveLength(1);
    expect(unpins[0]?.kind === "dismiss" && unpins[0].targetSurface.id).toBe("msg-1");

    // 3) Active navigator identity is retired (todoSurface & pinnedTodoSurface cleared);
    //    manager status pin remains intact!
    const retiredBinding = await harness.store.getBinding("binding-manager");
    expect(retiredBinding?.todoSurface).toBeUndefined();
    expect(retiredBinding?.pinnedTodoSurface).toBeUndefined();
    expect(retiredBinding?.pinnedStatusSurface?.id).toBe("msg-manager-status");

    // Duplicate callback while worktree creation is still running must deduplicate silently.
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        value: { todoId: "todo-antigravity" },
        sourceSurface: initialBinding?.todoSurface,
      }),
    );
    expect(harness.runActionCalls).toHaveLength(1);
    expect(harness.delivered.some((intent) => intent.kind === "error")).toBe(false);

    // Now finish worktree + thread creation.
    todoA.status = "done";
    todoA.result = "Started thread";
    todoA.startedThread = { backend: "codex", threadId: "thread-new-1" };
    slowWorktree.resolve({ todo: { ...todoA } });
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();

    const confirmation = harness.delivered.find(
      (intent) => intent.kind === "confirmation" && intent.title.includes("Dispatched: Investigate Antigravity handoff"),
    );
    expect(confirmation).toBeDefined();
    if (confirmation?.kind === "confirmation") {
      expect(confirmation.body).toContain("codex:thread-new-1");
    }
    expect(harness.auditRecords.length).toBeGreaterThanOrEqual(1);

    // Next new pending card must create a FRESH pinned navigator (msg-2), never reviving msg-1!
    const todoB = makeStartTodo({
      id: "todo-next",
      title: "Second investigation",
    });
    harness.setTodos([todoA, todoB]);
    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-manager",
      at: 10_200,
    });
    const freshBinding = await harness.store.getBinding("binding-manager");
    expect(freshBinding?.todoSurface?.id).toBeDefined();
    expect(freshBinding?.todoSurface?.id).not.toBe("msg-1");
    expect(freshBinding?.pinnedTodoSurface?.id).toBe(freshBinding?.todoSurface?.id);
  });

  it("lets user immediately inspect and start next pending cards concurrently while earlier starts are in flight, then retires when pending count reaches zero", async () => {
    const startA = createDeferred<{ todo: ThreadTodo }>();
    const startB = createDeferred<{ todo: ThreadTodo }>();
    const startC = createDeferred<{ todo: ThreadTodo }>();
    const deferredById = new Map<string, Deferred<{ todo: ThreadTodo }>>([
      ["todo-a", startA],
      ["todo-b", startB],
      ["todo-c", startC],
    ]);
    const todoA = makeStartTodo({ id: "todo-a", title: "Card Alpha" });
    const todoB = makeStartTodo({ id: "todo-b", title: "Card Beta" });
    const todoC = makeStartTodo({ id: "todo-c", title: "Card Gamma" });
    const harness = await createStartUxHarness({
      initialTodos: [todoA, todoB, todoC],
      runThreadTodoAction: async (req) => await deferredById.get(req.id)!.promise,
    });

    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-manager",
      at: 10_001,
    });
    expect((await harness.store.getBinding("binding-manager"))?.pinnedTodoSurface?.id).toBe("msg-1");

    // 1) Click Start on Alpha -> callback returns immediately; msg-1 stays pinned,
    //    shows "Starting thread: Card Alpha" and advances to Card Beta (1 of 2 pending, 1 starting).
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:dispatch:start_thread", value: { todoId: "todo-a" } }),
    );
    expect(harness.runActionCalls.map((call) => call.id)).toEqual(["todo-a"]);
    const afterStartA = harness.delivered.at(-1);
    expect(afterStartA?.kind).toBe("status");
    if (afterStartA?.kind === "status") {
      expect(afterStartA.targetSurface?.id).toBe("msg-1");
      expect(afterStartA.text).toContain("Starting thread: Card Alpha");
      expect(afterStartA.text).toContain("Card Beta");
      expect(afterStartA.text).toContain("1 of 2");
      expect(afterStartA.text).toContain("1 starting");
      // Launch button now targets Beta, NOT Alpha!
      const startBtn = afterStartA.actions?.find((action) => action.id === "todo:dispatch:start_thread");
      expect(startBtn?.value).toEqual({ todoId: "todo-b" });
    }
    // Navigator is NOT unpinned while Beta and Gamma remain pending.
    expect((await harness.store.getBinding("binding-manager"))?.pinnedTodoSurface?.id).toBe("msg-1");

    // 2) Navigate to Gamma while Alpha is STILL starting -> Alpha's starting status stays visible!
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:next", value: { todoId: "todo-b" } }),
    );
    const onGamma = harness.delivered.at(-1);
    expect(onGamma?.kind).toBe("status");
    if (onGamma?.kind === "status") {
      expect(onGamma.text).toContain("Card Gamma");
      expect(onGamma.text).toContain("2 of 2");
      expect(onGamma.text).toContain("1 starting");
      expect(onGamma.text).toContain("Card Alpha");
    }

    // 3) Start Gamma concurrently while Alpha is STILL starting!
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:dispatch:start_thread", value: { todoId: "todo-c" } }),
    );
    expect(harness.runActionCalls.map((call) => call.id)).toEqual(["todo-a", "todo-c"]);
    const afterStartC = harness.delivered.at(-1);
    expect(afterStartC?.kind).toBe("status");
    if (afterStartC?.kind === "status") {
      expect(afterStartC.text).toContain("Starting thread: Card Gamma");
      expect(afterStartC.text).toContain("Card Beta");
      expect(afterStartC.text).toContain("1 of 1");
      expect(afterStartC.text).toContain("2 starting");
    }

    // 4) Start Beta (last pending card) while Alpha and Gamma are still starting!
    //    Pending actionable count hits 0 -> update msg-1, remove buttons, unpin & retire msg-1!
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:dispatch:start_thread", value: { todoId: "todo-b" } }),
    );
    expect(harness.runActionCalls.map((call) => call.id)).toEqual(["todo-a", "todo-c", "todo-b"]);
    const bindingAtZero = await harness.store.getBinding("binding-manager");
    expect(bindingAtZero?.todoSurface).toBeUndefined();
    expect(bindingAtZero?.pinnedTodoSurface).toBeUndefined();

    const startingBetaEdit = harness.delivered.find(
      (intent) =>
        intent.kind === "status"
        && intent.targetSurface?.id === "msg-1"
        && intent.text.includes("Starting thread: Card Beta"),
    );
    expect(startingBetaEdit).toBeDefined();
    if (startingBetaEdit?.kind === "status") {
      expect(startingBetaEdit.actions ?? []).toEqual([]);
      expect(startingBetaEdit.delivery?.replaceMarkup).toBe(true);
    }

    // 5) Complete all three starts out of order -> confirmations delivered, msg-1 never revived.
    todoC.status = "done";
    todoC.startedThread = { backend: "codex", threadId: "thread-c" };
    startC.resolve({ todo: { ...todoC } });
    todoA.status = "done";
    todoA.startedThread = { backend: "codex", threadId: "thread-a" };
    startA.resolve({ todo: { ...todoA } });
    todoB.status = "done";
    todoB.startedThread = { backend: "codex", threadId: "thread-b" };
    startB.resolve({ todo: { ...todoB } });
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();

    const confirmations = harness.delivered.filter((intent) => intent.kind === "confirmation");
    expect(confirmations.map((intent) => intent.kind === "confirmation" ? intent.title : "")).toEqual(
      expect.arrayContaining([
        "Dispatched: Card Alpha",
        "Dispatched: Card Beta",
        "Dispatched: Card Gamma",
      ]),
    );
    expect((await harness.store.getBinding("binding-manager"))?.todoSurface).toBeUndefined();
  });

  it("handles a new card arriving during zero->unpin retirement and concurrent completion without unpinning the newly active navigator", async () => {
    const startA = createDeferred<{ todo: ThreadTodo }>();
    const unpinGate = createDeferred<void>();
    const unpinStarted = createDeferred<void>();
    const todoA = makeStartTodo({ id: "todo-a", title: "First task" });
    const todoD = makeStartTodo({ id: "todo-d", title: "Arrived mid-unpin" });

    const harness = await createStartUxHarness({
      initialTodos: [todoA],
      runThreadTodoAction: async () => await startA.promise,
      onDeliver: async (intent, fallback) => {
        if (intent.kind === "dismiss" && intent.targetSurface.id === "msg-1") {
          unpinStarted.resolve();
          await unpinGate.promise;
        }
        return await fallback();
      },
    });

    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-manager",
      at: 10_001,
    });
    expect((await harness.store.getBinding("binding-manager"))?.pinnedTodoSurface?.id).toBe("msg-1");

    // Start A -> enters zero->unpin retirement and pauses inside msg-1's unpin.
    const startClick = harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:dispatch:start_thread", value: { todoId: "todo-a" } }),
    );
    await unpinStarted.promise;

    // While msg-1 is mid-unpin, new card D arrives!
    harness.setTodos([todoA, todoD]);
    const newCardSync = harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-manager",
      at: 10_050,
    });

    // Release msg-1's unpin -> both operations complete cleanly.
    unpinGate.resolve();
    await Promise.all([startClick, newCardSync]);

    // D MUST have a fresh pinned navigator (msg-2), NOT msg-1!
    const bindingWithD = await harness.store.getBinding("binding-manager");
    expect(bindingWithD?.todoSurface?.id).toBeDefined();
    expect(bindingWithD?.todoSurface?.id).not.toBe("msg-1");
    expect(bindingWithD?.pinnedTodoSurface?.id).toBe(bindingWithD?.todoSurface?.id);
    const freshNavId = bindingWithD!.pinnedTodoSurface!.id;

    // Now A finishes -> MUST NOT unpin msg-2!
    todoA.status = "done";
    todoA.startedThread = { backend: "codex", threadId: "thread-a" };
    startA.resolve({ todo: { ...todoA } });
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();

    const bindingAfterA = await harness.store.getBinding("binding-manager");
    expect(bindingAfterA?.pinnedTodoSurface?.id).toBe(freshNavId);
    const unpinnedIds = harness.delivered
      .filter((intent) => intent.kind === "dismiss" && intent.delivery?.unpin === true)
      .map((intent) => intent.kind === "dismiss" ? intent.targetSurface.id : "");
    expect(unpinnedIds).toEqual(["msg-1"]);
    expect(unpinnedIds).not.toContain(freshNavId);
  });

  it("delivers fallback visible feedback and still launches & unpins when provider edit fails", async () => {
    const startA = createDeferred<{ todo: ThreadTodo }>();
    const todoA = makeStartTodo({ id: "todo-edit-fail", title: "Edit failure resilience" });

    const harness = await createStartUxHarness({
      initialTodos: [todoA],
      runThreadTodoAction: async () => await startA.promise,
      onDeliver: async (intent, fallback) => {
        if (
          intent.kind === "status"
          && intent.delivery?.mode === "update"
          && intent.targetSurface?.id === "msg-1"
          && intent.text.includes("Starting thread:")
        ) {
          return {
            channel: "telegram",
            deliveredAt: 10_100,
            outcome: "failed",
            errorMessage: "Telegram 500 edit failed",
            surface: intent.targetSurface,
          };
        }
        return await fallback();
      },
    });

    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-manager",
      at: 10_001,
    });

    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:dispatch:start_thread", value: { todoId: "todo-edit-fail" } }),
    );

    // Fallback visible "Starting thread:" notice was presented even though edit failed!
    const fallbackNotice = harness.delivered.find(
      (intent) =>
        intent.kind === "status"
        && intent.delivery?.mode === "present"
        && intent.delivery?.pin !== true
        && intent.text.includes("Starting thread: Edit failure resilience"),
    );
    expect(fallbackNotice).toBeDefined();
    // Launch still started and old pinned navigator was still unpinned & retired!
    expect(harness.runActionCalls).toHaveLength(1);
    const retired = await harness.store.getBinding("binding-manager");
    expect(retired?.todoSurface).toBeUndefined();
    expect(retired?.pinnedTodoSurface).toBeUndefined();

    todoA.status = "done";
    todoA.startedThread = { backend: "codex", threadId: "thread-ok" };
    startA.resolve({ todo: { ...todoA } });
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
  });

  it("recovers from startup failure by presenting a fresh pinned navigator with safe Retry start", async () => {
    const firstAttempt = createDeferred<{ todo: ThreadTodo }>();
    const todoA = makeStartTodo({ id: "todo-fail-retry", title: "Flaky worktree task" });
    let attempts = 0;

    const harness = await createStartUxHarness({
      initialTodos: [todoA],
      runThreadTodoAction: async (req) => {
        attempts += 1;
        if (attempts === 1) {
          return await firstAttempt.promise;
        }
        todoA.status = "done";
        todoA.error = undefined;
        todoA.result = "Started thread";
        todoA.startedThread = { backend: req.modelSettings?.backend ?? "codex", threadId: "thread-retry-ok" };
        return { todo: { ...todoA } };
      },
    });

    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-manager",
      at: 10_001,
    });
    expect((await harness.store.getBinding("binding-manager"))?.pinnedTodoSurface?.id).toBe("msg-1");

    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:dispatch:start_thread", value: { todoId: "todo-fail-retry" } }),
    );
    expect((await harness.store.getBinding("binding-manager"))?.pinnedTodoSurface).toBeUndefined();

    // First attempt fails with a known error while leaving card open.
    todoA.error = "git worktree add failed: branch locked";
    firstAttempt.resolve({ todo: { ...todoA } });
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();

    // Fresh pinned navigator (NOT msg-1) offers safe Retry start with the error visible!
    const retryBinding = await harness.store.getBinding("binding-manager");
    expect(retryBinding?.pinnedTodoSurface?.id).toBeDefined();
    expect(retryBinding?.pinnedTodoSurface?.id).not.toBe("msg-1");

    const retryNav = [...harness.delivered].reverse().find(
      (intent) => intent.kind === "status" && intent.text.includes("Last error: git worktree add failed"),
    );
    expect(retryNav?.kind).toBe("status");
    if (retryNav?.kind === "status") {
      const retryBtn = retryNav.actions?.find((action) => action.id === "todo:dispatch:start_thread");
      expect(retryBtn?.label).toBe("Retry start");
    }

    // Clicking Retry start launches once and succeeds!
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:dispatch:start_thread", value: { todoId: "todo-fail-retry" } }),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
    expect(harness.runActionCalls).toHaveLength(2);
    expect(
      harness.delivered.some(
        (intent) => intent.kind === "confirmation" && intent.body.includes("codex:thread-retry-ok"),
      ),
    ).toBe(true);
  });

  it("reconciles unknown startup outcomes before retry and exposes an already-completed thread without creating a duplicate", async () => {
    const todoA = makeStartTodo({ id: "todo-unknown", title: "Remote start with dropped RPC" });
    let ownerUnreachable = false;

    const harness = await createStartUxHarness({
      initialTodos: [todoA],
      listThreadTodosImpl: async (req, todos) => {
        if (ownerUnreachable) {
          throw new Error("Federation peer temporarily unreachable");
        }
        return {
          todos: todos.filter(
            (todo) =>
              (!req.status || req.status === "all" || todo.status === req.status)
              && (!req.backend || todo.backend === req.backend)
              && (!req.threadId || todo.threadId === req.threadId),
          ),
          mergeMethods: { defaultMethod: "squash" as const, byProject: {} },
        };
      },
      runThreadTodoAction: async () => {
        // Simulate: owner actually finished creating the thread, then transport dropped!
        todoA.status = "done";
        todoA.result = "Started thread";
        todoA.startedThread = {
          backend: "codex",
          threadId: "thread-already-created-77",
        };
        ownerUnreachable = true;
        throw new Error("Federation RPC timed out");
      },
    });

    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-manager",
      at: 10_001,
    });

    // Click Start thread -> RPC rejects and immediate reconcile cannot reach owner.
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:dispatch:start_thread", value: { todoId: "todo-unknown" } }),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
    expect(harness.runActionCalls).toHaveLength(1);

    // Card must show unknown outcome with Check status button, NOT a blind Start thread button!
    const unknownNav = [...harness.delivered].reverse().find(
      (intent) => intent.kind === "status" && intent.text.includes("Start outcome unknown"),
    );
    expect(unknownNav?.kind).toBe("status");
    if (unknownNav?.kind === "status") {
      expect(unknownNav.actions?.some((action) => action.id === "todo:reconcile:start_thread")).toBe(true);
      expect(unknownNav.actions?.some((action) => action.id === "todo:dispatch:start_thread")).toBe(false);
    }

    // Even if a stale Start thread callback arrives while unknown, it MUST reconcile instead of blindly launching!
    ownerUnreachable = false;
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:dispatch:start_thread", value: { todoId: "todo-unknown" } }),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();

    // ZERO duplicate runThreadTodoAction calls! Existing thread exposed!
    expect(harness.runActionCalls).toHaveLength(1);
    const exposed = harness.delivered.find(
      (intent) => intent.kind === "confirmation" && intent.body.includes("codex:thread-already-created-77"),
    );
    expect(exposed).toBeDefined();
    expect((await harness.store.getBinding("binding-manager"))?.pinnedTodoSurface).toBeUndefined();
  });

  it("Check status unlocks safe Retry start only after owner confirms card is still open with no started thread", async () => {
    const todoA = makeStartTodo({ id: "todo-unknown-open", title: "Dropped request before owner" });
    let attempts = 0;

    const harness = await createStartUxHarness({
      initialTodos: [todoA],
      runThreadTodoAction: async (req) => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("Socket closed unexpectedly");
        }
        todoA.status = "done";
        todoA.result = "Started thread";
        todoA.startedThread = { backend: req.modelSettings?.backend ?? "codex", threadId: "thread-after-reconcile" };
        return { todo: { ...todoA } };
      },
    });

    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-manager",
      at: 10_001,
    });

    // First attempt throws transport error while card remains open without error -> unknown state.
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:dispatch:start_thread", value: { todoId: "todo-unknown-open" } }),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
    expect(harness.runActionCalls).toHaveLength(1);
    const unknownNav = [...harness.delivered].reverse().find(
      (intent) => intent.kind === "status" && intent.text.includes("Start outcome unknown"),
    );
    expect(unknownNav?.kind).toBe("status");
    if (unknownNav?.kind === "status") {
      expect(unknownNav.actions?.some((action) => action.id === "todo:reconcile:start_thread")).toBe(true);
      expect(unknownNav.actions?.some((action) => action.id === "todo:dispatch:start_thread")).toBe(false);
    }

    // Operator taps Check status -> owner confirms still open -> Retry start is now offered!
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:reconcile:start_thread", value: { todoId: "todo-unknown-open" } }),
    );
    const checkedNav = harness.delivered.at(-1);
    expect(checkedNav?.kind).toBe("status");
    if (checkedNav?.kind === "status") {
      expect(checkedNav.text).toContain("Status checked: no started thread recorded");
      const retryBtn = checkedNav.actions?.find((action) => action.id === "todo:dispatch:start_thread");
      expect(retryBtn?.label).toBe("Retry start");
    }

    // Operator taps Retry start -> succeeds cleanly!
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:dispatch:start_thread", value: { todoId: "todo-unknown-open" } }),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
    expect(harness.runActionCalls).toHaveLength(2);
    expect(
      harness.delivered.some(
        (intent) => intent.kind === "confirmation" && intent.body.includes("codex:thread-after-reconcile"),
      ),
    ).toBe(true);
  });

  it("retries transient unpin failure for retired msg-1 without ever unpinning a newly pinned navigator or manager status pin", async () => {
    const todoA = makeStartTodo({ id: "todo-unpin-a", title: "Card A" });
    const todoB = makeStartTodo({ id: "todo-unpin-b", title: "Card B" });
    let failFirstUnpin = true;

    const harness = await createStartUxHarness({
      initialTodos: [todoA],
      onDeliver: async (intent, fallback) => {
        if (intent.kind === "dismiss" && intent.targetSurface.id === "msg-1" && failFirstUnpin) {
          failFirstUnpin = false;
          return {
            channel: "telegram",
            deliveredAt: 10_050,
            outcome: "failed",
            errorMessage: "Telegram 502 bad gateway",
            surface: intent.targetSurface,
          };
        }
        return await fallback();
      },
    });

    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-manager",
      at: 10_001,
    });
    expect((await harness.store.getBinding("binding-manager"))?.pinnedTodoSurface?.id).toBe("msg-1");

    // Start A -> msg-1 unpin fails transiently, but active navigator identity STILL retires!
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:dispatch:start_thread", value: { todoId: "todo-unpin-a" } }),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
    expect((await harness.store.getBinding("binding-manager"))?.todoSurface).toBeUndefined();
    expect((await harness.store.getBinding("binding-manager"))?.pinnedTodoSurface).toBeUndefined();

    // New card B arrives -> gets fresh pinned msg-2, AND queued retry unpins ONLY msg-1!
    harness.setTodos([todoA, todoB]);
    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-manager",
      at: 10_200,
    });
    const afterB = await harness.store.getBinding("binding-manager");
    expect(afterB?.pinnedTodoSurface?.id).toBeDefined();
    expect(afterB?.pinnedTodoSurface?.id).not.toBe("msg-1");
    expect(afterB?.pinnedStatusSurface?.id).toBe("msg-manager-status");

    const unpinnedTargets = harness.delivered
      .filter((intent) => intent.kind === "dismiss" && intent.delivery?.unpin === true)
      .map((intent) => intent.kind === "dismiss" ? intent.targetSurface.id : "");
    // msg-1 was retried and unpinned; the new navigator and msg-manager-status were NEVER unpinned!
    expect(unpinnedTargets.filter((id) => id === "msg-1").length).toBeGreaterThanOrEqual(2);
    expect(unpinnedTargets).not.toContain(afterB?.pinnedTodoSurface?.id);
    expect(unpinnedTargets).not.toContain("msg-manager-status");
  });

  it("after restart, a stale Start thread callback on an already-completed card exposes the existing thread and unpins the old navigator without duplicating", async () => {
    const todoA = makeStartTodo({
      id: "todo-restarted",
      title: "Completed before restart",
      status: "done",
      result: "Started thread",
      startedThread: { backend: "codex", threadId: "thread-before-restart" },
    });
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pwragent-todo-restart-"));
    tempDirs.push(tempDir);
    const store = new MessagingStore(path.join(tempDir, "messaging-state.json"));
    const persistedBinding = await store.upsertBinding({
      id: "binding-manager",
      backend: "codex",
      threadId: "thread-manager",
      authorizedActorIds: ["harold-1"],
      channel: makeTopicChannel(),
      todoSurface: { channel: "telegram", id: "msg-old-pin" },
      pinnedTodoSurface: { channel: "telegram", id: "msg-old-pin" },
      statusSurface: { channel: "telegram", id: "msg-manager-status" },
      pinnedStatusSurface: { channel: "telegram", id: "msg-manager-status" },
      createdAt: 1_000,
      updatedAt: 1_000,
    });

    const harness = await createStartUxHarness({
      initialTodos: [todoA],
      existingStore: store,
      existingBinding: persistedBinding,
    });

    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        value: { todoId: "todo-restarted" },
        sourceSurface: persistedBinding.todoSurface,
      }),
    );

    expect(harness.runActionCalls).toHaveLength(0);
    const exposed = harness.delivered.find(
      (intent) => intent.kind === "confirmation" && intent.body.includes("codex:thread-before-restart"),
    );
    expect(exposed).toBeDefined();
    const afterBinding = await store.getBinding("binding-manager");
    expect(afterBinding?.todoSurface).toBeUndefined();
    expect(afterBinding?.pinnedTodoSurface).toBeUndefined();
    expect(afterBinding?.pinnedStatusSurface?.id).toBe("msg-manager-status");
  });

  it("synthetic TelegramAdapter fixture: acknowledges callback immediately, strips inline keyboard on Starting thread edit, unpins ONLY owned navigator message, and pins fresh message for next card", async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pwragent-tg-todo-e2e-"));
    tempDirs.push(tempDir);
    const store = new MessagingStore(path.join(tempDir, "messaging-state.json"));

    let nextMessageId = 500;
    const sentMessages: Array<{ req: TelegramSendMessageRequest; messageId: number }> = [];
    const editedMessages: TelegramEditMessageTextRequest[] = [];
    const pinnedMessages: TelegramPinChatMessageRequest[] = [];
    const unpinnedMessages: TelegramUnpinChatMessageRequest[] = [];
    const answeredCallbacks: Array<{ callback_query_id: string; text?: string }> = [];

    const api: TelegramBotApi = {
      answerCallbackQuery: vi.fn(async (params) => {
        answeredCallbacks.push(params);
        return true;
      }),
      closeForumTopic: vi.fn(async () => true),
      createForumTopic: vi.fn(async (req) => ({ message_thread_id: 2001, name: req.name })),
      deleteForumTopic: vi.fn(async () => true),
      deleteWebhook: vi.fn(async () => true),
      editForumTopic: vi.fn(async () => true),
      editMessageText: vi.fn(async (req) => {
        editedMessages.push(req);
        return { chat: { id: Number(req.chat_id), type: "supergroup" as const }, message_id: req.message_id };
      }),
      getChatMember: vi.fn(async () => ({ status: "administrator" as const, can_manage_topics: true })),
      getFile: vi.fn(async () => ({ file_path: "files/sample" })),
      getMe: vi.fn(async () => ({ id: 999, is_bot: true, first_name: "PwrAgent", username: "pwragent_bot" })),
      getWebhookInfo: vi.fn(async () => ({ url: "" })),
      pinChatMessage: vi.fn(async (req) => {
        pinnedMessages.push(req);
        return true;
      }),
      reopenForumTopic: vi.fn(async () => true),
      sendChatAction: vi.fn(async () => true),
      sendDocument: vi.fn(async (req) => ({
        chat: { id: Number(req.chat_id), type: "supergroup" as const },
        message_id: ++nextMessageId,
      })),
      sendMessage: vi.fn(async (req) => {
        const messageId = ++nextMessageId;
        sentMessages.push({ req, messageId });
        return { chat: { id: Number(req.chat_id), type: "supergroup" as const }, message_id: messageId };
      }),
      sendPhoto: vi.fn(async (req) => ({
        chat: { id: Number(req.chat_id), type: "supergroup" as const },
        message_id: ++nextMessageId,
      })),
      setMyCommands: vi.fn(async () => true),
      unpinChatMessage: vi.fn(async (req) => {
        unpinnedMessages.push(req);
        return true;
      }),
    };

    let clock = 50_000;
    const adapter = new TelegramAdapter({
      api,
      pollOnStart: false,
      config: {
        channel: "telegram",
        authorizedActorIds: [{ id: "777", displayName: "Harold" }],
        authorizedSupergroupIds: [{ id: "-10012345", displayName: "Manager Group" }],
        botToken: "123456:TEST-TOKEN",
      },
      now: () => ++clock,
      store,
      waitForReplyDelay: async (delayMs) => {
        clock += delayMs;
      },
    });

    const slowWorktree = createDeferred<{ todo: ThreadTodo }>();
    const todoA = makeStartTodo({
      id: "a1f73ee3-7498-4966-96bd-3eaa27953578",
      title: "Antigravity investigation",
      items: [{ id: "clone", text: "Clone the fixture repository", checked: false, prerequisite: true }],
    });
    let todos: ThreadTodo[] = [todoA];
    const runActionCalls: Array<Parameters<NonNullable<MessagingBackendBridge["runThreadTodoAction"]>>[0]> = [];

    const backend: MessagingBackendBridge = {
      setThreadTodoItemChecked: vi.fn(async (request) => {
        expect(request.prerequisiteAcknowledgement).toEqual({ text: "Clone the fixture repository", updatedAt: todoA.updatedAt });
        todoA.items![0]!.checked = true;
        todoA.updatedAt = ++clock;
        return { todo: todoA };
      }),
      getNavigationSnapshot: vi.fn(async () => ({
        backend: "codex" as const,
        fetchedAt: clock,
        unchanged: false,
        inboxThreadKeys: [],
        directories: [],
        threads: [],
        launchpadDefaults: { backend: "codex" as const, executionMode: "default" as const },
      })),
      getNavigationSelectedDetail: vi.fn(async () => ({
        protocol: 2 as const,
        ref: { backend: "codex" as const, threadId: "thread-manager" },
        revision: "tg-fixture",
        readiness: "ready" as const,
        identity: "unresolved" as const,
      })),
      getThreadAdmissionState: vi.fn(async () => ({
        threadStatus: "idle" as const,
        thread: {
          id: "thread-manager",
          source: "codex" as const,
          title: "Manager",
          titleSource: "explicit" as const,
          linkedDirectories: [],
          inbox: { inInbox: false },
          updatedAt: clock,
          createdAt: 1_000,
          archived: false,
          pinned: false,
          unread: false,
          status: "idle" as const,
          sourceKey: "codex:thread-manager",
        },
      })),
      startTurn: vi.fn(async () => ({ backend: "codex" as const, threadId: "thread-manager", turnId: "t-1" })),
      listBackends: vi.fn(async () => ({ backends: [], fetchedAt: clock })),
      listThreadTodos: vi.fn(async (req) => ({
        todos: todos.filter(
          (todo) => !req.status || req.status === "all" || todo.status === req.status,
        ),
        mergeMethods: { defaultMethod: "squash" as const, byProject: {} },
      })),
      runThreadTodoAction: vi.fn(async (req) => {
        runActionCalls.push(req);
        return await slowWorktree.promise;
      }),
      listTodoMachineTargets: vi.fn(async () => [{ label: "This machine", isLocal: true }]),
    };

    const channel = makeTopicChannel("1281");
    await store.upsertBinding({
      id: "binding-topic-1281",
      backend: "codex",
      threadId: "thread-manager",
      authorizedActorIds: ["777"],
      channel,
      statusSurface: {
        channel: "telegram",
        id: "100",
        state: { opaque: { chatId: -10012345, messageId: 100, messageThreadId: 1281 } },
      },
      pinnedStatusSurface: {
        channel: "telegram",
        id: "100",
        state: { opaque: { chatId: -10012345, messageId: 100, messageThreadId: 1281 } },
      },
      createdAt: 1_000,
      updatedAt: 1_000,
    });

    const controller = new MessagingController({
      adapter,
      authorizedActorIds: ["777"],
      backend,
      channel: "telegram",
      now: () => ++clock,
      store,
      fullAccessControls: {
        allowEscalation: true,
        allowThreadResume: true,
        warningPolicy: "never",
        authorizedUsers: {},
      },
    });
    await adapter.start(async (event) => {
      await controller.handleInboundEvent(event);
    });

    // 1) Post and pin initial navigator in topic 1281 -> message 501.
    await controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-manager",
      at: 50_100,
    });
    expect(sentMessages).toHaveLength(1);
    const nav1MessageId = sentMessages[0]!.messageId;
    expect(pinnedMessages).toEqual([
      expect.objectContaining({ chat_id: -10012345, message_id: nav1MessageId }),
    ]);

    // Exercise the real adapter's opaque handles, 64-byte payload cap, and
    // replaceMarkup behavior before starting. Inspecting never checks anything.
    const initialKeyboard = sentMessages[0]!.req.reply_markup?.inline_keyboard ?? [];
    expect(initialKeyboard.flat()[0]?.text).toBe("Review blockers (1)");
    expect(initialKeyboard.flat().some((button) => button.text === "Start thread")).toBe(false);
    const clickBlockerButton = async (data: string, sequence: number) => adapter.handleUpdate({
      update_id: sequence,
      callback_query: { id: `blocker-${sequence}`, from: { id: 777, is_bot: false, first_name: "Fixture operator" }, data,
        message: { message_id: nav1MessageId, chat: { id: -10012345, type: "supergroup", is_forum: true },
          message_thread_id: 1281, is_topic_message: true, date: 50_200 } },
    });
    await clickBlockerButton(initialKeyboard.flat()[0]!.callback_data!, 8998);
    expect(todoA.items![0]!.checked).toBe(false);
    const inspection = editedMessages.at(-1)!;
    expect(inspection.text).toContain("Clone the fixture repository");
    const acknowledgement = inspection.reply_markup?.inline_keyboard.flat()[0];
    expect(acknowledgement?.text).toBe("I completed this prerequisite");
    expect(Buffer.byteLength(acknowledgement!.callback_data!)).toBeLessThanOrEqual(64);
    await clickBlockerButton(acknowledgement!.callback_data!, 8999);
    expect(todoA.items![0]!.checked).toBe(true);
    expect(runActionCalls).toHaveLength(0);
    const keyboard = editedMessages.at(-1)!.reply_markup?.inline_keyboard ?? [];
    expect(keyboard.flat()[0]?.text).toBe("Start thread");
    editedMessages.length = 0;
    answeredCallbacks.length = 0;

    // Extract the real opaque callback_data for Start from the refreshed keyboard!
    const startButton = keyboard.flat().find((button) => button.text === "Start thread");
    expect(startButton?.callback_data).toBeDefined();

    // 2) Simulate Harold clicking "Start thread" via Telegram callback_query update!
    await adapter.handleUpdate({
      update_id: 9001,
      callback_query: {
        id: "cbq-1",
        from: { id: 777, is_bot: false, first_name: "Harold" },
        data: startButton!.callback_data!,
        message: {
          message_id: nav1MessageId,
          chat: { id: -10012345, type: "supergroup", is_forum: true, title: "Manager Group" },
          message_thread_id: 1281,
          is_topic_message: true,
          date: 50_200,
        },
      },
    });

    // Callback acknowledged immediately; worktree creation is STILL pending!
    expect(answeredCallbacks).toEqual([{ callback_query_id: "cbq-1" }]);
    expect(runActionCalls).toHaveLength(1);

    // Visible message edited immediately to "Starting thread: Antigravity investigation"
    // with inline_keyboard cleared!
    expect(editedMessages).toHaveLength(1);
    expect(editedMessages[0]!.message_id).toBe(nav1MessageId);
    expect(editedMessages[0]!.text).toContain("Starting thread: Antigravity investigation");
    expect(editedMessages[0]!.reply_markup).toEqual({ inline_keyboard: [] });

    // ONLY nav1MessageId unpinned; manager status pin (100) untouched!
    expect(unpinnedMessages).toEqual([
      { chat_id: -10012345, message_id: nav1MessageId },
    ]);

    // 3) Simulate duplicate callback delivery while worktree is still creating!
    await adapter.handleUpdate({
      update_id: 9002,
      callback_query: {
        id: "cbq-2",
        from: { id: 777, is_bot: false, first_name: "Harold" },
        data: startButton!.callback_data!,
        message: {
          message_id: nav1MessageId,
          chat: { id: -10012345, type: "supergroup", is_forum: true, title: "Manager Group" },
          message_thread_id: 1281,
          is_topic_message: true,
          date: 50_201,
        },
      },
    });
    expect(answeredCallbacks).toHaveLength(2);
    expect(runActionCalls).toHaveLength(1);

    // 4) Finish slow worktree, then raise a new card -> MUST post & pin fresh message 502+!
    todoA.status = "done";
    todoA.result = "Started thread";
    todoA.startedThread = { backend: "codex", threadId: "thread-tg-1" };
    slowWorktree.resolve({ todo: { ...todoA } });
    await messagingModules(controller).todos.waitForInFlightDispatches();

    const todoB = makeStartTodo({ id: "todo-fresh-tg", title: "Follow-up task" });
    todos = [todoA, todoB];
    await controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-manager",
      at: 50_500,
    });

    const nav2Pin = pinnedMessages.at(-1);
    expect(nav2Pin?.message_id).toBeDefined();
    expect(nav2Pin?.message_id).not.toBe(nav1MessageId);
    expect(nav2Pin?.message_id).not.toBe(100);
    await adapter.stop();
  });

  it("rolls back starting state if immediate feedback throws or binding is revoked before launch", async () => {
    const todoA = makeStartTodo({ id: "todo-rollback", title: "Rollback check" });
    let failNextList = false;
    const harness = await createStartUxHarness({
      initialTodos: [todoA],
      listThreadTodosImpl: async (req, todos) => {
        if (failNextList) {
          failNextList = false;
          throw new Error("transient RPC list timeout");
        }
        return {
          todos: todos.filter((todo) => !req.status || req.status === "all" || todo.status === req.status),
        };
      },
    });

    await harness.syncTodos();
    // Inject a transient list failure during presentImmediateStartFeedback (second list call).
    const originalList = harness.backend.listThreadTodos!;
    let callCount = 0;
    harness.backend.listThreadTodos = vi.fn(async (req) => {
      callCount += 1;
      if (callCount === 2) {
        failNextList = true;
      }
      return await originalList(req);
    });

    // First click fails during immediate feedback; card must NOT be wedged in starting state.
    await expect(
      harness.controller.handleInboundEvent(
        makeCallbackEvent({
          actionId: "todo:dispatch:start_thread",
          value: { todoId: todoA.id },
        }),
      ),
    ).rejects.toThrow("transient RPC list timeout");
    expect(harness.runActionCalls).toHaveLength(0);

    // Next click succeeds cleanly because starting state was rolled back.
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        value: { todoId: todoA.id },
      }),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
    expect(harness.runActionCalls).toHaveLength(1);
    expect(harness.runActionCalls[0]!.id).toBe(todoA.id);

    // Second scenario: binding revoked mid-dispatch before presentImmediateStartFeedback enters renderLock.
    const todoRevoke = makeStartTodo({ id: "todo-revoke-before-launch", title: "Revoked launch" });
    const harness2 = await createStartUxHarness({
      initialTodos: [todoRevoke],
    });
    await harness2.syncTodos();
    const originalList2 = harness2.backend.listThreadTodos!;
    let revokeOnFirstCall = true;
    harness2.backend.listThreadTodos = vi.fn(async (req) => {
      const result = await originalList2(req);
      if (revokeOnFirstCall) {
        revokeOnFirstCall = false;
        await harness2.store.revokeBinding({
          bindingId: harness2.binding.id,
          revokedAt: 99_999,
        });
      }
      return result;
    });

    await harness2.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        value: { todoId: todoRevoke.id },
      }),
    );
    await messagingModules(harness2.controller).todos.waitForInFlightDispatches();
    expect(harness2.runActionCalls).toHaveLength(0);
  });

  it("handles rejections inside fire-and-forget background start launches without unhandled rejections", async () => {
    const todoA = makeStartTodo({ id: "todo-bg-reject", title: "Offline remote start" });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      let offline = false;
      const harness = await createStartUxHarness({
        initialTodos: [todoA],
        listThreadTodosImpl: async (req, todos) => {
          if (offline) {
            throw new Error("remote owner offline");
          }
          return {
            todos: todos.filter((todo) => !req.status || req.status === "all" || todo.status === req.status),
          };
        },
        runThreadTodoAction: async () => {
          offline = true;
          throw new Error("Cannot start thread while blocking items remain");
        },
        onDeliver: async (intent, defaultDeliver) => {
          if (intent.kind === "error") {
            throw new Error("telegram gateway unavailable");
          }
          return await defaultDeliver();
        },
      });

      await harness.syncTodos();
      await harness.controller.handleInboundEvent(
        makeCallbackEvent({
          actionId: "todo:dispatch:start_thread",
          value: { todoId: todoA.id },
        }),
      );
      await messagingModules(harness.controller).todos.waitForInFlightDispatches();
      // Give Node a macrotask tick to surface any unhandledRejection.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("preserves starting-card draft overrides across Prev, Next, and Refresh navigation clicks", async () => {
    const todoA = makeStartTodo({ id: "todo-draft-a", title: "Draft Card A" });
    const todoB = makeStartTodo({ id: "todo-draft-b", title: "Draft Card B" });
    const todoC = makeStartTodo({ id: "todo-draft-c", title: "Draft Card C" });
    const launchA = createDeferred<{ todo: ThreadTodo }>();
    let attempt = 0;

    const harness = await createStartUxHarness({
      initialTodos: [todoA, todoB, todoC],
      runThreadTodoAction: async (req, todos) => {
        attempt += 1;
        if (attempt === 1) {
          return await launchA.promise;
        }
        const found = todos.find((todo) => todo.id === req.id)!;
        found.status = "done";
        found.error = undefined;
        found.result = "Started thread";
        found.startedThread = { backend: "codex", threadId: "thread-draft-retry" };
        return { todo: { ...found } };
      },
    });

    await harness.syncTodos();
    // Override card A's workMode to "local" before starting.
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:config:set-work-mode",
        value: { todoId: todoA.id, workMode: "local" },
      }),
    );

    // Start A -> navigator advances to B while A is starting.
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        value: { todoId: todoA.id },
      }),
    );
    expect(harness.runActionCalls).toHaveLength(1);
    expect(harness.runActionCalls[0]!.workMode).toBe("local");

    // Navigate Next -> C, Prev -> B, Refresh -> B while A is still starting.
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:next", value: { todoId: todoB.id } }),
    );
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:prev", value: { todoId: todoC.id } }),
    );
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({ actionId: "todo:refresh", value: { todoId: todoB.id } }),
    );

    // Fail A's launch -> A returns with its preserved workMode: "local" draft intact!
    todoA.error = "Worktree setup failed";
    launchA.resolve({ todo: { ...todoA } });
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();

    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        value: { todoId: todoA.id },
      }),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();

    expect(harness.runActionCalls).toHaveLength(2);
    expect(harness.runActionCalls[1]!.workMode).toBe("local");
  });

  it("does not report a started thread when unknown-outcome reconciliation finds a manual done todo without startedThread", async () => {
    const todoA = makeStartTodo({ id: "todo-manual-done", title: "Manual done card" });
    const harness = await createStartUxHarness({
      initialTodos: [todoA],
      runThreadTodoAction: async (_req, todos) => {
        const found = todos.find((todo) => todo.id === todoA.id)!;
        // Someone clicked Mark Done on desktop without starting a thread.
        found.status = "done";
        found.startedThread = undefined;
        found.result = undefined;
        throw new Error("This to-do is already resolved.");
      },
    });

    await harness.syncTodos();
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        value: { todoId: todoA.id },
      }),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();

    const confirmations = harness.delivered.filter(
      (intent) => intent.kind === "confirmation" && intent.title.includes(todoA.title),
    );
    expect(confirmations).toHaveLength(0);
    expect(
      harness.auditRecords.some((record) => String(record.summary ?? "").includes("Started thread")),
    ).toBe(false);
  });

  it("retires the navigator in starting mode when remaining pending cards clear while another launch is in flight", async () => {
    const todoA = makeStartTodo({ id: "todo-in-flight", title: "Slow Card A" });
    const todoB = makeStartTodo({ id: "todo-dismissed-elsewhere", title: "Pending Card B" });
    const launchA = createDeferred<{ todo: ThreadTodo }>();

    const harness = await createStartUxHarness({
      initialTodos: [todoA, todoB],
      runThreadTodoAction: async () => await launchA.promise,
    });

    await harness.syncTodos();
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        value: { todoId: todoA.id },
      }),
    );
    expect(harness.runActionCalls).toHaveLength(1);

    // Card B is dismissed elsewhere while A is still starting -> actionable hits 0.
    const markDelivered = harness.delivered.length;
    todoB.status = "dismissed";
    await harness.syncTodos();

    const retireEdits = harness.delivered
      .slice(markDelivered)
      .filter((intent) => intent.kind === "status" && intent.delivery?.mode === "update");
    expect(retireEdits).toHaveLength(1);
    expect(retireEdits[0]!.kind === "status" ? retireEdits[0]!.text : "").toContain(
      "Starting thread: Slow Card A",
    );
    expect(retireEdits[0]!.kind === "status" ? retireEdits[0]!.text : "").not.toContain(
      "all open to-dos resolved",
    );

    todoA.status = "done";
    todoA.startedThread = { backend: "codex", threadId: "thread-in-flight-done" };
    launchA.resolve({ todo: { ...todoA } });
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
  });

  it("dequeues a pending unpin when retry throws a permanent unpin error", async () => {
    const todoA = makeStartTodo({ id: "todo-perm-unpin", title: "Permanent unpin retry" });
    const todoB = makeStartTodo({ id: "todo-next-sync", title: "Second card" });
    let unpinAttempts = 0;

    const harness = await createStartUxHarness({
      initialTodos: [todoA],
      onDeliver: async (intent, defaultDeliver) => {
        if (intent.kind === "dismiss" && intent.delivery?.unpin) {
          unpinAttempts += 1;
          if (unpinAttempts === 1) {
            return {
              channel: "telegram",
              deliveredAt: 20_000,
              outcome: "failed",
              errorMessage: "temporary timeout",
            };
          }
          throw new Error("Bad Request: message to unpin not found");
        }
        return await defaultDeliver();
      },
    });

    await harness.syncTodos();
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        value: { todoId: todoA.id },
      }),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
    // 1st attempt failed transiently (queued); completion sync retried and threw permanent error (must dequeue!).
    const attemptsAfterPermanentError = unpinAttempts;
    expect(attemptsAfterPermanentError).toBe(2);

    // Subsequent syncs must NOT keep retrying the permanently-gone message.
    harness.setTodos([todoA, todoB]);
    await harness.syncTodos();
    await harness.syncTodos();
    expect(unpinAttempts).toBe(attemptsAfterPermanentError);
  });

  it("clears launch and pending-unpin state on revocation and skips post-revocation launch writes", async () => {
    const todoA = makeStartTodo({ id: "todo-revoked-inflight", title: "In-flight revoked card" });
    const launchA = createDeferred<{ todo: ThreadTodo }>();
    let failUnpin = true;

    const harness = await createStartUxHarness({
      initialTodos: [todoA],
      runThreadTodoAction: async () => await launchA.promise,
      onDeliver: async (intent, defaultDeliver) => {
        if (intent.kind === "dismiss" && intent.delivery?.unpin && failUnpin) {
          return {
            channel: "telegram",
            deliveredAt: 20_000,
            outcome: "failed",
            errorMessage: "transient network hiccup",
          };
        }
        return await defaultDeliver();
      },
    });

    await harness.syncTodos();
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        value: { todoId: todoA.id },
      }),
    );
    expect(harness.runActionCalls).toHaveLength(1);

    // Retire & revoke the binding while launchA is still in flight.
    await messagingModules(harness.controller).todos.retireBindingTodo(harness.binding);
    await harness.store.revokeBinding({
      bindingId: harness.binding.id,
      revokedAt: 55_000,
    });
    failUnpin = false;
    const deliveredAtRevoke = harness.delivered.length;

    // Now the in-flight launch fails -> must NOT deliver stale errors or re-populate launch state.
    launchA.reject(new Error("remote connection dropped"));
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
    expect(harness.delivered.slice(deliveredAtRevoke)).toHaveLength(0);
  });

  it("deduplicates concurrent starting summary lines by todoId rather than title", async () => {
    const todo1 = makeStartTodo({ id: "todo-dup-1", title: "Run tests" });
    const todo2 = makeStartTodo({ id: "todo-dup-2", title: "Run tests" });
    const todo3 = makeStartTodo({ id: "todo-dup-3", title: "Inspect coverage" });
    const launch1 = createDeferred<{ todo: ThreadTodo }>();
    const launch2 = createDeferred<{ todo: ThreadTodo }>();

    const harness = await createStartUxHarness({
      initialTodos: [todo1, todo2, todo3],
      runThreadTodoAction: async (req) =>
        req.id === todo1.id ? await launch1.promise : await launch2.promise,
    });

    await harness.syncTodos();
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        value: { todoId: todo1.id },
      }),
    );

    const beforeSecondStart = harness.delivered.length;
    await harness.controller.handleInboundEvent(
      makeCallbackEvent({
        actionId: "todo:dispatch:start_thread",
        value: { todoId: todo2.id },
      }),
    );

    const secondStartUpdate = harness.delivered
      .slice(beforeSecondStart)
      .find((intent) => intent.kind === "status");
    expect(secondStartUpdate?.kind).toBe("status");
    const text = secondStartUpdate?.kind === "status" ? secondStartUpdate.text : "";
    expect(text).toContain("Starting thread: Run tests");
    expect(text).toContain("To-do 1 of 1 pending (2 starting)");
    expect(text).toContain("Starting: Run tests");

    // Also verify zero-pending starting retirement preserves duplicate-title "Also starting:".
    const beforeDismissThird = harness.delivered.length;
    todo3.status = "dismissed";
    await harness.syncTodos();
    const zeroPendingText = harness.delivered
      .slice(beforeDismissThird)
      .find((intent) => intent.kind === "status" && intent.delivery?.mode === "update");
    expect(zeroPendingText?.kind === "status" ? zeroPendingText.text : "").toContain(
      "Also starting: Run tests",
    );

    todo1.status = "done";
    todo1.startedThread = { backend: "codex", threadId: "thread-dup-1" };
    todo2.status = "done";
    todo2.startedThread = { backend: "codex", threadId: "thread-dup-2" };
    launch1.resolve({ todo: { ...todo1 } });
    launch2.resolve({ todo: { ...todo2 } });
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
  });
});
