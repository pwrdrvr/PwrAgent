import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import {
  threadTodoStartAccessChanged,
  type ThreadTodo,
} from "@pwragent/shared/contracts/thread-todos";
import type {
  MessagingBindingRecord,
  MessagingCapabilityProfile,
  MessagingChannelKind,
  MessagingChannelRef,
  MessagingDeliveryResult,
  MessagingInboundCallbackEvent,
  MessagingInboundCommandEvent,
  MessagingSurfaceAction,
  MessagingSurfaceIntent,
  MessagingSurfaceRef,
} from "@pwragent/messaging-interface";
import { PERMISSIVE_CAPABILITY_PROFILE } from "@pwragent/messaging-interface/testing";
import { MessagingController } from "../messaging/core/messaging-controller";
import { messagingModules } from "./fixtures/messaging-controller-modules";
import type { MessagingAdapter, MessagingBackendBridge } from "../messaging/core/messaging-adapter";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { MessagingStore } from "../messaging/core/messaging-store";
import {
  buildTodoFullAccessConfirmIntent,
  buildTodoNavigatorIntent,
  type MessagingTodoMachineTarget,
} from "../messaging/core/messaging-todo-navigator";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

type SupportedPlatform = "telegram" | "discord" | "slack" | "mattermost" | "feishu" | "line";

/** Real capability profiles matching all 6 shipped messaging providers. */
const ALL_PLATFORM_PROFILES: Record<SupportedPlatform, MessagingCapabilityProfile> = {
  telegram: {
    ...PERMISSIVE_CAPABILITY_PROFILE,
    actions: {
      maxActions: 100,
      maxActionsPerRow: 8,
      maxLabelLength: 64,
      supportsStyles: false,
      supportsDisabled: false,
      supportsLayoutHints: true,
      maxCallbackPayloadBytes: 64,
    },
    text: { ...PERMISSIVE_CAPABILITY_PROFILE.text, maxLength: 4096, supportsMessageEdit: true },
  },
  discord: {
    ...PERMISSIVE_CAPABILITY_PROFILE,
    actions: {
      maxActions: 25,
      maxActionsPerRow: 5,
      maxRows: 5,
      maxLabelLength: 80,
      supportsStyles: true,
      supportsDisabled: true,
      supportsLayoutHints: true,
      maxCallbackPayloadBytes: 100,
    },
    text: { ...PERMISSIVE_CAPABILITY_PROFILE.text, maxLength: 2000, supportsMessageEdit: true },
  },
  slack: {
    ...PERMISSIVE_CAPABILITY_PROFILE,
    actions: {
      maxActions: 25,
      maxActionsPerRow: 5,
      maxRows: 5,
      maxLabelLength: 75,
      supportsStyles: true,
      supportsDisabled: false,
      supportsLayoutHints: true,
      maxCallbackPayloadBytes: 2_000,
    },
    text: { ...PERMISSIVE_CAPABILITY_PROFILE.text, maxLength: 40_000, supportsMessageEdit: true },
  },
  mattermost: {
    ...PERMISSIVE_CAPABILITY_PROFILE,
    actions: {
      maxActions: 25,
      maxActionsPerRow: 5,
      maxRows: 5,
      maxLabelLength: 40,
      supportsStyles: true,
      supportsDisabled: false,
      supportsLayoutHints: false,
      maxCallbackPayloadBytes: 16_000,
    },
    text: { ...PERMISSIVE_CAPABILITY_PROFILE.text, maxLength: 16_383, supportsMessageEdit: true },
  },
  feishu: {
    ...PERMISSIVE_CAPABILITY_PROFILE,
    actions: {
      maxActions: 20,
      maxActionsPerRow: 4,
      maxRows: 5,
      maxLabelLength: 20,
      supportsStyles: true,
      supportsDisabled: false,
      supportsLayoutHints: true,
      maxCallbackPayloadBytes: 2_000,
    },
    text: { ...PERMISSIVE_CAPABILITY_PROFILE.text, maxLength: 30_000, supportsMessageEdit: true },
  },
  line: {
    ...PERMISSIVE_CAPABILITY_PROFILE,
    actions: {
      maxActions: 13,
      maxActionsPerRow: 4,
      maxRows: 7,
      maxLabelLength: 20,
      supportsStyles: true,
      supportsDisabled: false,
      supportsLayoutHints: true,
      maxCallbackPayloadBytes: 300,
    },
    text: { ...PERMISSIVE_CAPABILITY_PROFILE.text, maxLength: 5_000, supportsMessageEdit: false },
  },
};

function intentActions(intent: MessagingSurfaceIntent): MessagingSurfaceAction[] {
  if (intent.kind === "status" || intent.kind === "confirmation") {
    return intent.actions ?? [];
  }
  if (intent.kind === "single_select" || intent.kind === "multi_select") {
    return intent.choices ?? [];
  }
  return [];
}

function assertIntentMeetsPlatformContract(
  platform: MessagingChannelKind,
  profile: MessagingCapabilityProfile,
  intent: MessagingSurfaceIntent,
): void {
  const actions = intentActions(intent);
  const maxActions = profile.actions?.maxActions ?? 0;
  const maxLabelLength = profile.actions?.maxLabelLength ?? 0;
  expect(actions.length, `${platform} ${intent.id} maxActions`).toBeLessThanOrEqual(maxActions);

  const seenHandles = new Set<string>();
  for (const action of actions) {
    expect(action.disabled, `${platform} ${intent.id} ${action.id} should not emit disabled slot`).not.toBe(true);
    expect(
      action.label.length,
      `${platform} ${intent.id} ${action.id} label "${action.label}" exceeds ${maxLabelLength}`,
    ).toBeLessThanOrEqual(maxLabelLength);
    // Telegram, Discord, Feishu, and LINE hash [intent.id, action.id, action.value ?? null].
    const handleKey = JSON.stringify([action.id, action.value ?? null]);
    expect(
      seenHandles.has(handleKey),
      `${platform} ${intent.id} duplicate callback handle for ${handleKey}`,
    ).toBe(false);
    seenHandles.add(handleKey);
  }
}

function makeTodo(overrides: Partial<ThreadTodo> & { id: string }): ThreadTodo {
  return {
    backend: "codex",
    threadId: "thread-1",
    kind: overrides.action?.type === "start_thread" ? "handoff" : "reminder",
    status: "open",
    title: `Todo ${overrides.id}`,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function makeBackends(): BackendSummary[] {
  const capabilities = {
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
  const executionModes = [
    { mode: "default" as const, label: "Default", available: true, isDefault: true },
    { mode: "auto" as const, label: "Auto", available: true },
    { mode: "full-access" as const, label: "Full Access", available: true },
  ];
  return [
    {
      kind: "codex",
      label: "Codex",
      available: true,
      codexFastAllowed: true,
      methods: [],
      capabilities,
      executionModes,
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
          {
            id: "gpt-5.4-ultra-only",
            label: "GPT-5.4 Ultra",
            supportsReasoning: false,
            supportsFast: false,
            serviceTiers: ["ultrafast"],
          },
        ],
        reasoningEfforts: ["low", "medium", "high"],
        supportsFastMode: true,
      },
    },
    {
      kind: "claude",
      label: "Claude Code",
      available: true,
      methods: [],
      capabilities,
      executionModes,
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
}

function scheduledBoundary<T extends object>(target: T, schedule?: <V>(value: Promise<V>, label: string) => Promise<V>, prefix = "store"): T {
  if (!schedule) return target;
  return new Proxy(target, {
    get(object, key) {
      const member = Reflect.get(object, key);
      if (typeof member !== "function") return member;
      return (...args: unknown[]) => {
        const result: unknown = Reflect.apply(member, object, args);
        return result instanceof Promise ? schedule(result, `${prefix}.${String(key)}`) : result;
      };
    },
  });
}

async function createPlatformHarness(options: {
  platform: SupportedPlatform;
  initialTodos?: ThreadTodo[];
  failPrerequisite?: boolean;
  schedule?: <V>(value: Promise<V>, label: string) => Promise<V>;
  now?: () => number;
  extraBindingsCount?: number;
  deliverDelayMs?: number;
  runActionDelayMs?: number;
  failFirstDispatch?: boolean;
  machines?: MessagingTodoMachineTarget[];
}) {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `pwragent-todo-mbt-${options.platform}-`));
  tempDirs.push(tempDir);
  const rawStore = new MessagingStore(path.join(tempDir, "messaging-state.json"));
  const store = scheduledBoundary(rawStore, options.schedule);
  const profile = ALL_PLATFORM_PROFILES[options.platform];
  const channel: MessagingChannelRef = {
    channel: options.platform,
    conversation: { id: "conv-1", kind: "channel", title: "Main chat" },
  };
  let todos: ThreadTodo[] = [...(options.initialTodos ?? [])];
  let surfaceSeq = 0;
  let clock = 10_000;
  let dispatchFailRemaining = options.failFirstDispatch ? 1 : 0;

  const delivered: MessagingSurfaceIntent[] = [];
  const discardedLineUpdates: MessagingSurfaceIntent[] = [];
  const runActionCalls: Array<Parameters<NonNullable<MessagingBackendBridge["runThreadTodoAction"]>>[0]> = [];
  let listThreadTodosCount = 0;
  let listBackendsCount = 0;
  let deliverWaiters: Array<() => void> = [];

  const adapter: MessagingAdapter = {
    capabilityProfile: profile,
    deliver: vi.fn(async (intent: MessagingSurfaceIntent): Promise<MessagingDeliveryResult> => {
      if (options.deliverDelayMs) {
        await new Promise<void>((resolve) => setTimeout(resolve, options.deliverDelayMs));
      }
      if (deliverWaiters.length > 0) {
        const waiters = deliverWaiters;
        deliverWaiters = [];
        for (const wake of waiters) wake();
      }
      delivered.push(intent);
      if (intent.kind === "dismiss") {
        return {
          channel: options.platform,
          deliveredAt: ++clock,
          outcome: "dismissed",
          surface: intent.targetSurface,
        };
      }
      // Mirror real LINE adapter's `shouldDiscardLineStatusUpdate`.
      if (
        options.platform === "line"
        && intent.kind === "status"
        && intent.delivery?.mode === "update"
        && intent.targetSurface !== undefined
      ) {
        discardedLineUpdates.push(intent);
        return { channel: "line", deliveredAt: ++clock, outcome: "discarded" };
      }
      const existing = "targetSurface" in intent && profile.text.supportsMessageEdit
        ? intent.targetSurface
        : undefined;
      const surface: MessagingSurfaceRef = existing ?? {
        channel: options.platform,
        id: `msg-${++surfaceSeq}`,
      };
      const supportsPin = options.platform === "telegram"
        || options.platform === "discord"
        || options.platform === "mattermost";
      const pinned = supportsPin && intent.kind === "status" && intent.delivery?.pin === true;
      return {
        channel: options.platform,
        deliveredAt: ++clock,
        outcome: pinned ? "pinned" : existing ? "updated" : "presented",
        surface,
      };
    }),
  };

  const backends = makeBackends();
  const makeThreadSummary = (threadId: string) => ({
    id: threadId,
    source: "codex" as const,
    title: `Thread ${threadId}`,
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
      threads: [makeThreadSummary("thread-1")],
      launchpadDefaults: { backend: "codex" as const, model: "gpt-5.4", reasoningEffort: "medium", executionMode: "default" as const },
    })),
    getNavigationSelectedDetail: vi.fn(async (request) => ({
      protocol: 2 as const,
      ref: request.ref,
      revision: "mbt",
      readiness: "ready" as const,
      identity: "present" as const,
      thread: makeThreadSummary(request.ref.threadId),
    })),
    getThreadAdmissionState: vi.fn(async (req) => ({
      threadStatus: "idle" as const,
      thread: makeThreadSummary(req.threadId),
    })),
    startTurn: vi.fn(async (req) => ({ backend: req.backend, threadId: req.threadId, turnId: "turn-1" })),
    listBackends: vi.fn(async () => {
      listBackendsCount += 1;
      return { backends, fetchedAt: clock };
    }),
    listThreadTodos: vi.fn(async (req) => {
      listThreadTodosCount += 1;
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
    setThreadTodoItemChecked: vi.fn(async (req) => {
      if (options.failPrerequisite) throw new Error("Prerequisite save failed");
      const found = todos.find((todo) => todo.id === req.id);
      const item = found?.items?.find((entry) => entry.id === req.itemId);
      if (!found || !item) throw new Error("Not found");
      item.checked = req.checked;
      found.updatedAt = ++clock;
      return { todo: { ...found } };
    }),
    setThreadTodoAccess: vi.fn(async (req) => {
      const found = todos.find((todo) => todo.id === req.id);
      if (!found || found.action?.type !== "start_thread") throw new Error("Not found");
      found.action = { ...found.action, executionMode: req.executionMode };
      return { todo: { ...found } };
    }),
    runThreadTodoAction: vi.fn(async (req) => {
      runActionCalls.push(req);
      if (options.runActionDelayMs) {
        await new Promise<void>((resolve) => setTimeout(resolve, options.runActionDelayMs));
      }
      const found = todos.find((todo) => todo.id === req.id);
      if (!found) throw new Error("Not found");
      if (
        found.action?.type === "start_thread"
        && threadTodoStartAccessChanged(found.action, req.seenExecutionMode, req.seenNativeAccessMode)
      ) {
        throw new Error("This card's access changed after you saw it. Review it and start it again.");
      }
      if (dispatchFailRemaining > 0) {
        dispatchFailRemaining -= 1;
        return { todo: { ...found, error: "Transient launch failure" } };
      }
      found.status = "done";
      found.updatedAt = ++clock;
      found.result = "Started thread";
      found.startedThread = {
        backend: req.modelSettings?.backend ?? "codex",
        threadId: `started-${runActionCalls.length}`,
      };
      return { todo: { ...found } };
    }),
    listTodoMachineTargets: vi.fn(async () => options.machines ?? [
      { label: "This machine", isLocal: true },
      { instanceId: "peer-1", label: "Peer Mac", isLocal: false },
    ]),
  };

  const binding: MessagingBindingRecord = await store.upsertBinding({
    id: "binding-1",
    backend: "codex",
    threadId: "thread-1",
    authorizedActorIds: ["actor-a", "actor-b"],
    channel,
    createdAt: 1_000,
    updatedAt: 1_000,
  });

  for (let i = 0; i < (options.extraBindingsCount ?? 0); i += 1) {
    await store.upsertBinding({
      id: `binding-extra-${i}`,
      backend: "codex",
      threadId: `thread-extra-${i}`,
      authorizedActorIds: ["actor-a"],
      channel: {
        channel: options.platform,
        conversation: { id: `conv-extra-${i}`, kind: "channel", title: `Extra ${i}` },
      },
      createdAt: 1_000,
      updatedAt: 1_000,
    });
  }

  const controller = new MessagingController({
    adapter: scheduledBoundary(adapter, options.schedule, "provider"),
    authorizedActorIds: ["actor-a", "actor-b"],
    backend: scheduledBoundary(backend, options.schedule, "owner"),
    channel: options.platform,
    now: options.now ?? (() => ++clock),
    store,
    fullAccessControls: {
      allowEscalation: true,
      allowThreadResume: true,
      warningPolicy: "always",
      authorizedUsers: {},
    },
  });

  const makeCommand = (command: string, actorId = "actor-a"): MessagingInboundCommandEvent => ({
    id: `cmd-${++clock}`,
    kind: "command",
    channel,
    actor: { platformUserId: actorId, displayName: actorId },
    command,
    args: [],
    rawText: `/${command}`,
    receivedAt: clock,
  });

  const makeCallback = (
    actionId: string,
    value?: Record<string, unknown>,
    actorId = "actor-a",
  ): MessagingInboundCallbackEvent => ({
    id: `cb-${++clock}`,
    kind: "callback",
    channel,
    actor: { platformUserId: actorId, displayName: actorId },
    interaction: { channel: options.platform, id: `${actionId}-${clock}` },
    actionId,
    value: value as MessagingInboundCallbackEvent["value"],
    receivedAt: clock,
  });

  return {
    binding,
    channel,
    controller,
    delivered,
    discardedLineUpdates,
    makeCallback,
    makeCommand,
    profile,
    runActionCalls,
    store,
    rawStore,
    get listThreadTodosCount() {
      return listThreadTodosCount;
    },
    get listBackendsCount() {
      return listBackendsCount;
    },
    resetCounts() {
      listThreadTodosCount = 0;
      listBackendsCount = 0;
    },
    setTodos(next: ThreadTodo[]) {
      todos = [...next];
    },
    getTodos() {
      return todos;
    },
  };
}

describe("messaging todo navigator MBT, 6-platform contract & scaling probes", () => {
  it("pinned: aligns button & confirmation labels with existing messaging surfaces and fits all 6 platforms", () => {
    const backends = makeBackends();
    const claudeSummary = backends.find((b) => b.kind === "claude")!;
    const codexSummary = backends.find((b) => b.kind === "codex")!;
    const todo = makeTodo({
      id: "t-labels",
      title: "Ship follow-up",
      action: {
        type: "start_thread",
        prompt: "Implement feature",
        backend: "claude",
        workMode: "worktree",
        placement: "sub_thread",
      },
    });
    const blockedTodo = makeTodo({
      id: "t-blocked",
      title: "Blocked card",
      items: [{ id: "step-1", text: "Wait for CI", checked: false, prerequisite: true }],
      action: { type: "start_thread", prompt: "Wait" },
    });
    const ultraOnlyRemoteTodo = makeTodo({
      id: "t-remote-ultra",
      title: "Remote ultra check",
      action: {
        type: "start_thread",
        prompt: "Run on peer",
        backend: "codex",
        model: "gpt-5.4-ultra-only",
      },
    });

    for (const [platform, profile] of Object.entries(ALL_PLATFORM_PROFILES) as Array<
      [SupportedPlatform, MessagingCapabilityProfile]
    >) {
      const binding: MessagingBindingRecord = {
        id: "b-1",
        backend: "codex",
        threadId: "thread-1",
        authorizedActorIds: ["actor-a"],
        channel: { channel: platform, conversation: { id: "c-1", kind: "channel" } },
        createdAt: 1_000,
        updatedAt: 1_000,
      };
      const intent = buildTodoNavigatorIntent({
        id: `todo-nav:${platform}`,
        binding,
        todo,
        index: 0,
        total: 2,
        destinationBackendSummary: claudeSummary,
        availableBackends: backends,
        machineTargets: [
          { label: "This machine", isLocal: true },
          { instanceId: "peer-1", label: "Peer Mac", isLocal: false },
        ],
        canChooseMachine: true,
        capabilityProfile: profile,
        createdAt: 2_000,
      });
      assertIntentMeetsPlatformContract(platform, profile, intent);

      // Consistent labels with messaging-status-card.ts and messaging-new-thread-workflow.ts.
      expect(intent.text).toContain("Permissions: Default Access");
      expect(intent.text).toContain("Workspace: Worktree");
      const accessBtn = intent.actions?.find((a) => a.id === "todo:config:access");
      expect(accessBtn?.label).toBe("Permissions: Default");
      const providerBtn = intent.actions?.find((a) => a.id === "todo:config:provider");
      if ((profile.actions?.maxLabelLength ?? 0) >= "Provider: Claude Code".length) {
        expect(providerBtn?.label).toBe("Provider: Claude Code");
      } else {
        expect(providerBtn?.label).toBe("Provider: Claude Co…");
      }
      const workBtn = intent.actions?.find((a) => a.id === "todo:config:work-mode");
      expect(workBtn?.label).toBe("Workspace: Worktree");

      // Blocked card must NOT emit a disabled dispatch button that wastes a button slot.
      const blockedIntent = buildTodoNavigatorIntent({
        id: `todo-blocked:${platform}`,
        binding,
        todo: blockedTodo,
        index: 0,
        total: 1,
        destinationBackendSummary: codexSummary,
        availableBackends: backends,
        capabilityProfile: profile,
        createdAt: 2_000,
      });
      assertIntentMeetsPlatformContract(platform, profile, blockedIntent);
      expect(blockedIntent.actions?.some((a) => a.id === "todo:dispatch:start_thread")).toBe(false);

      // Remote machine must hide Speed button when only ultrafast was available.
      const remoteUltraIntent = buildTodoNavigatorIntent({
        id: `todo-remote-ultra:${platform}`,
        binding,
        todo: ultraOnlyRemoteTodo,
        index: 0,
        total: 1,
        draft: { instanceId: "peer-1", instanceLabel: "Peer Mac" },
        destinationBackendSummary: codexSummary,
        availableBackends: backends,
        capabilityProfile: profile,
        createdAt: 2_000,
      });
      assertIntentMeetsPlatformContract(platform, profile, remoteUltraIntent);
      expect(remoteUltraIntent.actions?.some((a) => a.id === "todo:config:speed")).toBe(false);

      // Full Access confirmation matches messaging-access-control.ts and never truncates "Yes".
      const confirmIntent = buildTodoFullAccessConfirmIntent({
        id: `todo-fa:${platform}`,
        binding,
        todo,
        canDismiss: true,
        capabilityProfile: profile,
        createdAt: 2_000,
      });
      assertIntentMeetsPlatformContract(platform, profile, confirmIntent);
      expect(confirmIntent.title).toBe("Enable Full Access?");
      expect(confirmIntent.actions?.find((a) => a.id === "todo:full-access:accept")?.label).toBe("Yes");
    }
  });

  it("pinned: LINE navigates with present mode instead of silently discarding updates, and skips auto-spam", async () => {
    const todo1 = makeTodo({ id: "t-1", title: "Card one" });
    const todo2 = makeTodo({ id: "t-2", title: "Card two" });
    const harness = await createPlatformHarness({
      platform: "line",
      initialTodos: [todo1, todo2],
    });

    // Initial automatic sync posts once.
    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-1",
      at: 10_001,
    });
    expect(harness.delivered).toHaveLength(1);
    expect(harness.discardedLineUpdates).toHaveLength(0);

    // Subsequent automatic update on LINE must NOT spam another Flex Bubble.
    todo1.title = "Card one updated";
    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-1",
      at: 10_002,
    });
    expect(harness.delivered).toHaveLength(1);

    // Explicit Next tap on LINE MUST deliver a fresh present intent (never discarded!).
    await harness.controller.handleInboundEvent(
      harness.makeCallback("todo:next", { todoId: "t-1" }),
    );
    expect(harness.discardedLineUpdates).toHaveLength(0);
    const last = harness.delivered.at(-1);
    expect(last?.kind).toBe("status");
    if (last?.kind === "status") {
      expect(last.text).toContain("To-do 2 of 2");
      expect(last.text).toContain("Card two");
    }
  });

  it("pinned: switching model clears incompatible speed, and returning to local machine restores placement", async () => {
    const todo = makeTodo({
      id: "t-switch",
      title: "Configurable handoff",
      action: {
        type: "start_thread",
        prompt: "Do work",
        backend: "codex",
        model: "gpt-5.4",
        placement: "sub_thread",
      },
    });
    const harness = await createPlatformHarness({
      platform: "discord",
      initialTodos: [todo],
    });

    await harness.controller.handleInboundEvent(harness.makeCommand("todos"));
    await harness.controller.handleInboundEvent(
      harness.makeCallback("todo:config:set-speed", { todoId: "t-switch", speed: "fast" }),
    );
    // Switch to gpt-5.4-mini which has supportsFast: false -> speed must clear!
    await harness.controller.handleInboundEvent(
      harness.makeCallback("todo:config:set-model", { todoId: "t-switch", model: "gpt-5.4-mini" }),
    );
    // Switch to Peer Mac -> placement forced to Top-level; then back to This machine -> Sub-thread restored!
    await harness.controller.handleInboundEvent(
      harness.makeCallback("todo:config:set-machine", {
        todoId: "t-switch",
        instanceId: "peer-1",
        instanceLabel: "Peer Mac",
      }),
    );
    await harness.controller.handleInboundEvent(
      harness.makeCallback("todo:config:set-machine", {
        todoId: "t-switch",
        instanceLabel: "This machine",
      }),
    );

    const last = harness.delivered.at(-1);
    expect(last?.kind).toBe("status");
    if (last?.kind === "status") {
      expect(last.text).toContain("Placement: Sub-thread");
      expect(last.text).not.toContain("Speed: Fast");
    }
    // Dispatch and verify incompatible fast speed was NOT sent to ThreadTodoService.
    await harness.controller.handleInboundEvent(
      harness.makeCallback("todo:dispatch:start_thread", { todoId: "t-switch" }),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
    expect(harness.runActionCalls).toHaveLength(1);
    expect(harness.runActionCalls[0]?.speed).toBeUndefined();
    expect(harness.runActionCalls[0]?.placement).toBe("sub_thread");
  });

  it("pinned: concurrent double-dispatch runs runThreadTodoAction only once and picker cannot be clobbered", async () => {
    const todo = makeTodo({
      id: "t-race",
      title: "Race test",
      action: { type: "start_thread", prompt: "Launch once" },
    });
    const harness = await createPlatformHarness({
      platform: "telegram",
      initialTodos: [todo],
      deliverDelayMs: 5,
      runActionDelayMs: 15,
    });

    await harness.controller.handleInboundEvent(harness.makeCommand("todos"));

    // Overlap an automatic sync with opening the Model picker: picker must win, not be overwritten.
    await Promise.all([
      harness.controller.handleThreadTodosChanged({
        backend: "codex",
        threadId: "thread-1",
        at: 10_100,
      }),
      harness.controller.handleInboundEvent(
        harness.makeCallback("todo:config:model", { todoId: "t-race" }),
      ),
    ]);
    expect(harness.delivered.at(-1)?.kind).toBe("single_select");

    // Return to navigator and fire two concurrent dispatch callbacks.
    await harness.controller.handleInboundEvent(
      harness.makeCallback("todo:config:back", { todoId: "t-race" }),
    );
    await Promise.all([
      harness.controller.handleInboundEvent(
        harness.makeCallback("todo:dispatch:start_thread", { todoId: "t-race" }),
      ),
      harness.controller.handleInboundEvent(
        harness.makeCallback("todo:dispatch:start_thread", { todoId: "t-race" }),
      ),
    ]);
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
    expect(harness.runActionCalls).toHaveLength(1);
  });

  it("pinned: Full Access confirmation is scoped to the confirming actor in shared chats", async () => {
    const todo = makeTodo({
      id: "t-shared-fa",
      title: "Shared Full Access card",
      action: {
        type: "start_thread",
        prompt: "Run host command",
        executionMode: "full-access",
      },
    });
    const harness = await createPlatformHarness({
      platform: "slack",
      initialTodos: [todo],
      failFirstDispatch: true,
    });

    await harness.controller.handleInboundEvent(harness.makeCommand("todos", "actor-a"));
    // Actor A accepts Full Access, dispatch hits transient failure.
    await harness.controller.handleInboundEvent(
      harness.makeCallback("todo:full-access:accept", { todoId: "t-shared-fa" }, "actor-a"),
    );
    await messagingModules(harness.controller).todos.waitForInFlightDispatches();
    expect(harness.runActionCalls).toHaveLength(1);

    // Actor B taps Start thread -> MUST see Full Access confirmation, NOT reuse Actor A's confirmation!
    await harness.controller.handleInboundEvent(
      harness.makeCallback("todo:dispatch:start_thread", { todoId: "t-shared-fa" }, "actor-b"),
    );
    expect(harness.runActionCalls).toHaveLength(1);
    const confirm = harness.delivered.at(-1);
    expect(confirm?.kind).toBe("confirmation");
    if (confirm?.kind === "confirmation") {
      expect(confirm.title).toBe("Enable Full Access?");
    }
  });

  it("scaling probe: coalesces event bursts, skips unchanged edits, scopes untargeted refreshes, and caches /status counts", async () => {
    const todo1 = makeTodo({
      id: "t-1",
      title: "Visible card",
      action: { type: "start_thread", prompt: "One" },
    });
    const todo2 = makeTodo({
      id: "t-2",
      title: "Off-page card",
      action: { type: "start_thread", prompt: "Two" },
    });
    const harness = await createPlatformHarness({
      platform: "telegram",
      initialTodos: [todo1, todo2],
      extraBindingsCount: 20,
    });

    // Initial render of binding-1 only.
    await harness.controller.handleThreadTodosChanged({
      backend: "codex",
      threadId: "thread-1",
      at: 20_000,
    });
    expect(harness.delivered).toHaveLength(1);
    expect(harness.listBackendsCount).toBe(1);

    // 1. Burst of 20 targeted events where ONLY off-page card #2's detail changes:
    //    - Coalesces concurrent syncs (O(1) listThreadTodos)
    //    - Fingerprint dedup prevents redundant outbound deliver() edits (0 extra edits!)
    harness.resetCounts();
    const deliveredBeforeBurst = harness.delivered.length;
    await Promise.all(
      Array.from({ length: 20 }, (_, idx) => {
        todo2.detail = `Updated detail ${idx}`;
        return harness.controller.handleThreadTodosChanged({
          backend: "codex",
          threadId: "thread-1",
          at: 20_001 + idx,
        });
      }),
    );
    expect(harness.delivered.length - deliveredBeforeBurst).toBe(0);
    expect(harness.listThreadTodosCount).toBeLessThanOrEqual(3);

    // 2. Untargeted refresh (as emitted on navigation/providerThreads/refreshed):
    //    Must NOT scan the 20 unrelated extra bindings that have no todoSurface!
    harness.resetCounts();
    const deliveredBeforeUntargeted = harness.delivered.length;
    await harness.controller.handleThreadTodosChanged({ at: 21_000 });
    expect(harness.listThreadTodosCount).toBeLessThanOrEqual(1);
    expect(harness.delivered.length - deliveredBeforeUntargeted).toBe(0);

    // 3. Repeated /status commands hit openCountByBindingId cache without re-listing todos!
    harness.resetCounts();
    for (let i = 0; i < 5; i += 1) {
      await harness.controller.handleInboundEvent(harness.makeCommand("status"));
    }
    expect(harness.listThreadTodosCount).toBe(0);
  });

  it("MBT: cross-layer workflow preserves platform contracts and never double-dispatches across all 6 platforms", async () => {
    type Step =
      | { kind: "add" }
      | { kind: "autoSync"; untargeted: boolean }
      | { kind: "cmdTodos" }
      | { kind: "next" }
      | { kind: "prev" }
      | { kind: "openPicker"; picker: "provider" | "model" | "reasoning" | "machine" | "access" | "work_mode" | "placement" }
      | { kind: "back" }
      | { kind: "dismiss" }
      | { kind: "dispatch" };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.constant({ kind: "add" as const }),
      fc.record({ kind: fc.constant("autoSync" as const), untargeted: fc.boolean() }),
      fc.constant({ kind: "cmdTodos" as const }),
      fc.constant({ kind: "next" as const }),
      fc.constant({ kind: "prev" as const }),
      fc.record({
        kind: fc.constant("openPicker" as const),
        picker: fc.constantFrom(
          "provider" as const,
          "model" as const,
          "reasoning" as const,
          "machine" as const,
          "access" as const,
          "work_mode" as const,
          "placement" as const,
        ),
      }),
      fc.constant({ kind: "back" as const }),
      fc.constant({ kind: "dismiss" as const }),
      fc.constant({ kind: "dispatch" as const }),
    );

    const platformArb = fc.constantFrom<SupportedPlatform>(
      "telegram",
      "discord",
      "slack",
      "mattermost",
      "feishu",
      "line",
    );

    await fc.assert(
      fc.asyncProperty(
        platformArb,
        fc.array(stepArb, { minLength: 4, maxLength: 16, size: "max" }),
        async (platform, steps) => {
          let seq = 1;
          const initial = makeTodo({
            id: "t-1",
            title: "Initial handoff",
            action: { type: "start_thread", prompt: "Start 1" },
          });
          const harness = await createPlatformHarness({
            platform,
            initialTodos: [initial],
          });
          const dispatchedIds = new Set<string>();

          for (const step of steps) {
            const currentOpen = harness.getTodos().filter((t) => t.status === "open");
            const activeTodoId = currentOpen[0]?.id ?? "t-1";

            switch (step.kind) {
              case "add": {
                const nextId = `t-${++seq}`;
                harness.setTodos([
                  ...harness.getTodos(),
                  makeTodo({
                    id: nextId,
                    title: `Follow-up ${nextId}`,
                    action: { type: "start_thread", prompt: `Run ${nextId}` },
                  }),
                ]);
                await harness.controller.handleThreadTodosChanged({
                  backend: "codex",
                  threadId: "thread-1",
                  at: seq * 1_000,
                });
                break;
              }
              case "autoSync":
                await harness.controller.handleThreadTodosChanged(
                  step.untargeted
                    ? { at: seq * 1_000 + 1 }
                    : { backend: "codex", threadId: "thread-1", at: seq * 1_000 + 1 },
                );
                break;
              case "cmdTodos":
                await harness.controller.handleInboundEvent(harness.makeCommand("todos"));
                break;
              case "next":
                await harness.controller.handleInboundEvent(
                  harness.makeCallback("todo:next", { todoId: activeTodoId }),
                );
                break;
              case "prev":
                await harness.controller.handleInboundEvent(
                  harness.makeCallback("todo:prev", { todoId: activeTodoId }),
                );
                break;
              case "openPicker": {
                const actionMap = {
                  provider: "todo:config:provider",
                  model: "todo:config:model",
                  reasoning: "todo:config:reasoning",
                  machine: "todo:config:machine",
                  access: "todo:config:access",
                  work_mode: "todo:config:work-mode",
                  placement: "todo:config:placement",
                } as const;
                await harness.controller.handleInboundEvent(
                  harness.makeCallback(actionMap[step.picker], { todoId: activeTodoId }),
                );
                break;
              }
              case "back":
                await harness.controller.handleInboundEvent(
                  harness.makeCallback("todo:config:back", { todoId: activeTodoId }),
                );
                break;
              case "dismiss":
                await harness.controller.handleInboundEvent(
                  harness.makeCallback("todo:dismiss", { todoId: activeTodoId }),
                );
                break;
              case "dispatch":
                await harness.controller.handleInboundEvent(
                  harness.makeCallback("todo:dispatch:start_thread", { todoId: activeTodoId }),
                );
                break;
            }
          }

          await messagingModules(harness.controller).todos.waitForInFlightDispatches();

          // Every delivered intent must satisfy the platform's exact capability contract.
          for (const intent of harness.delivered) {
            assertIntentMeetsPlatformContract(platform, harness.profile, intent);
          }
          // On LINE, no user-initiated navigator render may ever be discarded.
          if (platform === "line") {
            expect(harness.discardedLineUpdates).toEqual([]);
          }
          // No to-do card may ever be dispatched more than once.
          for (const call of harness.runActionCalls) {
            expect(dispatchedIds.has(call.id)).toBe(false);
            dispatchedIds.add(call.id);
          }
        },
      ),
      { numRuns: Number(process.env.MBT_RUNS ?? 12) },
    );
  });
});

it("requires explicit current prerequisite acknowledgement before exposing Start Thread", async () => {
  const todo = makeTodo({ id: "blocked-start", action: { type: "start_thread", prompt: "Work" },
    items: [{ id: "clone", text: "Clone the repository", checked: false, prerequisite: true }] });
  const h = await createPlatformHarness({ platform: "telegram", initialTodos: [todo] });
  await h.controller.handleInboundEvent(h.makeCommand("todos"));
  await h.controller.handleInboundEvent(h.makeCallback("todo:blockers", { todoId: todo.id }));
  const inspect = h.delivered.at(-1);
  expect(inspect?.kind).toBe("status");
  if (inspect?.kind !== "status") throw new Error("Expected prerequisite inspection");
  expect(inspect.text).toContain("Clone the repository");
  const ack = inspect.actions?.find((a) => a.id === "todo:item:complete");
  expect(ack?.label).toBe("I completed this prerequisite");
  expect(todo.items?.[0]?.checked).toBe(false);
  await h.controller.handleInboundEvent(h.makeCallback("todo:dispatch:start_thread", { todoId: todo.id }));
  expect(h.runActionCalls).toHaveLength(0);
  await h.controller.handleInboundEvent(h.makeCallback("todo:item:complete", ack?.value as Record<string, unknown>));
  expect(todo.items?.[0]?.checked).toBe(true);
  const ready = h.delivered.at(-1);
  expect(ready?.kind === "status" && ready.actions?.[0]?.id).toBe("todo:dispatch:start_thread");
  // Once legitimately satisfied, duplicate Starts still use the existing guard.
  await Promise.all([1, 2].map(() => h.controller.handleInboundEvent(
    h.makeCallback("todo:dispatch:start_thread", { todoId: todo.id }),
  )));
  await messagingModules(h.controller).todos.waitForInFlightDispatches();
  expect(h.runActionCalls).toHaveLength(1);
  todo.status = "open";
  // A stale acknowledgement cannot check a replacement requirement.
  todo.items = [{ id: "replacement", text: "Obtain approval", checked: false, prerequisite: true }];
  await h.controller.handleInboundEvent(h.makeCallback("todo:item:complete", ack?.value as Record<string, unknown>));
  expect(todo.items[0]?.checked).toBe(false);
  expect(h.runActionCalls).toHaveLength(1);
});

it("preserves blockers on failed acknowledgement and traverses every blocker on all providers", async () => {
  for (const platform of Object.keys(ALL_PLATFORM_PROFILES) as SupportedPlatform[]) {
    const todo = makeTodo({ id: "multi", action: { type: "start_thread", prompt: "Work" }, items: [
      { id: "first", text: "First requirement", checked: false, prerequisite: true },
      { id: "second", text: "Second requirement", checked: false, prerequisite: true },
    ] });
    const h = await createPlatformHarness({ platform, initialTodos: [todo], failPrerequisite: true });
    await h.controller.handleInboundEvent(h.makeCommand("todos"));
    await h.controller.handleInboundEvent(h.makeCallback("todo:blockers", { todoId: todo.id }));
    const first = h.delivered.at(-1);
    if (first?.kind !== "status") throw new Error("Expected blocker");
    assertIntentMeetsPlatformContract(platform, h.profile, first);
    const next = first.actions?.find((a) => a.id === "todo:blockers");
    await h.controller.handleInboundEvent(h.makeCallback("todo:blockers", next?.value as Record<string, unknown>));
    const second = h.delivered.at(-1);
    if (second?.kind !== "status") throw new Error("Expected second blocker");
    assertIntentMeetsPlatformContract(platform, h.profile, second);
    expect(h.discardedLineUpdates).toEqual([]);
    if (h.profile.text.supportsMessageEdit === false) {
      expect(first.delivery?.mode).toBe("present");
      expect(first.targetSurface).toBeUndefined();
      expect(second.delivery?.mode).toBe("present");
      expect(second.targetSurface).toBeUndefined();
    }
    expect(second.text).toContain("Second requirement");
    const ack = second.actions?.find((a) => a.id === "todo:item:complete");
    await h.controller.handleInboundEvent(h.makeCallback("todo:item:complete", ack?.value as Record<string, unknown>));
    expect(todo.items?.every((item) => !item.checked)).toBe(true);
    expect(h.runActionCalls).toHaveLength(0);
    expect(h.delivered.some((i) => i.kind === "error")).toBe(true);
  }
});

it("returns from blocker acknowledgement and resumes automatic refresh after every outcome", async () => {
  for (const outcome of ["success", "failed", "stale", "removed"] as const) {
    const todo = makeTodo({ id: "return-from-blocker", action: { type: "start_thread", prompt: "Work" },
      items: [{ id: "clone", text: "Clone repository", checked: false, prerequisite: true }] });
    const h = await createPlatformHarness({ platform: "telegram", initialTodos: [todo], failPrerequisite: outcome === "failed" });
    await h.controller.handleInboundEvent(h.makeCommand("todos"));
    await h.controller.handleInboundEvent(h.makeCallback("todo:blockers", { todoId: todo.id }));
    const inspect = h.delivered.at(-1);
    if (inspect?.kind !== "status") throw new Error("Expected blocker view");
    const ack = inspect.actions?.find((a) => a.id === "todo:item:complete");
    const pending = await h.store.findActivePendingIntentForChannel({ actorId: "actor-a", channel: h.channel, now: 0 });
    expect(pending).toBeDefined();
    if (outcome === "stale") todo.updatedAt += 1;
    if (outcome === "removed") h.setTodos([]);
    await h.controller.handleInboundEvent(h.makeCallback("todo:item:complete", ack?.value as Record<string, unknown>));
    expect(await h.store.getPendingIntent(pending!.id, { now: 0 })).toBeUndefined();
    if (outcome === "removed") continue;
    todo.title = `Updated after ${outcome}`;
    todo.updatedAt += 1;
    const deliveredBefore = h.delivered.length;
    await h.controller.handleThreadTodosChanged({ backend: "codex", threadId: "thread-1", at: 30_000 });
    expect(h.delivered.length).toBeGreaterThan(deliveredBefore);
    const refreshed = h.delivered.at(-1);
    expect(refreshed?.kind === "status" && refreshed.text).toContain(todo.title);
    expect(h.runActionCalls).toHaveLength(0);
  }
});

async function replayRevokedAcknowledgement(scheduler: fc.Scheduler, clockJump: number): Promise<void> {
  const clock = createSimulatedClock(10_000);
  let scheduling = false;
  const todo = makeTodo({ id: "revoked-ack", action: { type: "start_thread", prompt: "Work" },
    items: [{ id: "clone", text: "Clone repository", checked: false, prerequisite: true }] });
  try {
    const h = await createPlatformHarness({ platform: "telegram", initialTodos: [todo], now: clock.now,
      schedule: (value, label) => scheduling ? scheduler.schedule(value, label) : value });
    await h.controller.handleInboundEvent(h.makeCommand("todos"));
    await h.controller.handleInboundEvent(h.makeCallback("todo:blockers", { todoId: todo.id }));
    const view = h.delivered.at(-1);
    if (view?.kind !== "status") throw new Error("Expected blocker view");
    const ack = view.actions?.find((action) => action.id === "todo:item:complete");
    expect(ack).toBeDefined();
    const reads = h.listThreadTodosCount;
    scheduling = true;
    let done = false;
    const pending = h.controller.handleInboundEvent(h.makeCallback("todo:item:complete", ack!.value as Record<string, unknown>))
      .finally(() => { done = true; });
    // Revocation commits while the owner's read response is still in flight.
    await drainSchedulerUntil(scheduler, () => h.listThreadTodosCount > reads);
    clock.jump(clockJump);
    await h.rawStore.revokeBinding({ bindingId: h.binding.id, revokedAt: clock.now() });
    await drainSchedulerUntil(scheduler, () => done);
    await pending;
    expect(todo.items?.[0]?.checked).toBe(false);
    expect(h.runActionCalls).toHaveLength(0);
    h.controller.dispose();
  } finally {
    clock.restore();
  }
}

it("pinned DST: revoking a binding while its acknowledgement read is in flight prevents checkbox mutation", async () => {
  await replayRevokedAcknowledgement(fc.schedulerFor(Array.from({ length: 100 }, (_, index) => index + 1)), -100);
});

it("DST: fences delayed acknowledgements after binding revocation across clock jumps", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: -500, max: 500 }), replayRevokedAcknowledgement), {
    numRuns: dstRunCount(5),
  });
});
