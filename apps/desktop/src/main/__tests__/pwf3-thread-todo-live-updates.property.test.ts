import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeCbor, encodeCbor } from "@pwragent/federation/pwf3/cbor";
import { CommandError } from "@pwragent/owner-core/pwf3-command-receipts";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  FederationCapability,
  FederationEventSubscription,
  FederationProtocolEnvelope,
  FederationRemoteTarget,
} from "@pwragent/shared/contracts/federation";
import type { AppServerBackendKind, ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { todoDelta } from "@pwragent/shared/contracts/pwf3-owner-work";
import { ownerEvent, type OwnerEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeCanonical, encodeCanonical } from "@pwragent/shared/contracts/pwf3-schema";
import type {
  ResolvedInitialThreadContinueAfter,
  ResolvedInitialThreadDependencyCondition,
  ThreadDependencyCiRun,
} from "@pwragent/shared/contracts/thread-dependencies";
import { threadReviewTodo, type ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type {
  DirectorTodoDestination,
  ListThreadTodosRequest,
  ListThreadTodosResponse,
  ThreadTodo,
  ThreadTodoAction,
  ThreadTodoCiApproval,
  ThreadTodoFeedDelta,
  ThreadTodoFeedSnapshot,
  ThreadTodoItem,
  ThreadTodoMergeMethod,
  ThreadTodoMergeMethodPreferences,
  ThreadTodoMessageTarget,
  ThreadTodoModelSettings,
  ThreadTodosChangedEvent,
  ThreadTodoParentThread,
  ThreadTodoProject,
  ThreadTodoStartedThread,
  TodoUnavailableInstance,
} from "@pwragent/shared/contracts/thread-todos";
import type { ThreadTodoNativeAccessMode } from "@pwragent/shared/thread-todo-access";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { FederationRouter } from "../federation/federation-router";
import { ThreadTodoStore } from "../storage/thread-todo-store";
import { ThreadTodoFeed } from "../thread-todos/thread-todo-feed";
import { ThreadTodoService } from "../thread-todos/thread-todo-service";
import { ThreadTodoViewHub } from "../thread-todos/thread-todo-views";
import { network } from "./helpers/pwf3-desktop-network";
import { schemaCompleteRecord, type SchemaArbitrary } from "./helpers/schema-arbitrary";

const canonicalCodec = { encodeCbor, decodeCbor };
const nonEmptyId = fc.stringMatching(/^[a-zA-Z0-9_-]{1,24}$/);
const shortText = fc.string({ minLength: 1, maxLength: 32 }).filter((value) => !/[\uD800-\uDFFF]/u.test(value));
const backendArb: fc.Arbitrary<AppServerBackendKind> = fc.constantFrom("codex", "claude", "acp:custom-agent");
const executionModeArb: fc.Arbitrary<ThreadExecutionMode> = fc.constantFrom("default", "auto", "full-access");
const mergeMethodArb: fc.Arbitrary<ThreadTodoMergeMethod> = fc.constantFrom("squash", "rebase", "merge");
const remoteTargetArb: fc.Arbitrary<FederationRemoteTarget> = schemaCompleteRecord<FederationRemoteTarget>({
  scope: fc.constant("remote" as const),
  instanceId: nonEmptyId,
});
const modelSettingsArb: fc.Arbitrary<ThreadTodoModelSettings> = schemaCompleteRecord<ThreadTodoModelSettings>({
  backend: backendArb,
  model: shortText,
  reasoningEffort: fc.constantFrom("low", "medium", "high"),
});
const parentThreadArb: fc.Arbitrary<ThreadTodoParentThread> = schemaCompleteRecord<ThreadTodoParentThread>({
  backend: backendArb,
  threadId: nonEmptyId,
  instanceId: nonEmptyId,
});
type DispatchDefaults = NonNullable<ThreadTodo["dispatchDefaults"]>;
const dispatchDefaultsArb: fc.Arbitrary<DispatchDefaults> = schemaCompleteRecord<DispatchDefaults>({
  startThroughViewer: fc.constant(true as const),
  thread: modelSettingsArb,
  lastDispatch: modelSettingsArb,
  threadSpeed: schemaCompleteRecord<NonNullable<DispatchDefaults["threadSpeed"]>>({
    serviceTier: fc.constantFrom("flex", "priority"),
    fastMode: fc.boolean(),
  }),
  threadExecutionMode: executionModeArb,
  threadParent: parentThreadArb,
});
const ciApprovalArb: fc.Arbitrary<ThreadTodoCiApproval> = schemaCompleteRecord<ThreadTodoCiApproval>({
  url: fc.constant("https://github.com/org/repo/actions/runs/42"),
  repository: fc.constant("org/repo"),
  runId: fc.integer({ min: 1, max: 10_000 }),
  environments: fc.array(shortText, { minLength: 1, maxLength: 3 }),
  environmentIds: fc.array(fc.integer({ min: 1, max: 10_000 }), { minLength: 1, maxLength: 3 }),
  attempt: fc.integer({ min: 1, max: 5 }),
  ref: shortText,
  headSha: fc.constant("a".repeat(40)),
});
const todoItemArb: fc.Arbitrary<ThreadTodoItem> = schemaCompleteRecord<ThreadTodoItem>({
  id: nonEmptyId,
  text: shortText,
  checked: fc.boolean(),
  prerequisite: fc.constant(true as const),
});
const messageTargetArb: fc.Arbitrary<ThreadTodoMessageTarget> = schemaCompleteRecord<ThreadTodoMessageTarget>({
  backend: backendArb,
  threadId: nonEmptyId,
  instanceId: nonEmptyId,
  title: shortText,
  instanceLabel: shortText,
});
const nativeAccessModeArb: fc.Arbitrary<ThreadTodoNativeAccessMode> = schemaCompleteRecord<ThreadTodoNativeAccessMode>({
  backend: backendArb,
  id: nonEmptyId,
});
const directorDestinationArb: fc.Arbitrary<DirectorTodoDestination> = schemaCompleteRecord<DirectorTodoDestination>({
  instanceId: nonEmptyId,
  instanceLabel: shortText,
  isLocal: fc.boolean(),
});
const ciRunArb: fc.Arbitrary<ThreadDependencyCiRun> = schemaCompleteRecord<ThreadDependencyCiRun>({
  url: fc.constant("https://github.com/org/repo/actions/runs/99"),
  on: fc.constantFrom(["finished"], ["approval_gate", "job_failed"]),
  environments: fc.array(shortText, { minLength: 1, maxLength: 2 }),
});
const continueAfterConditionArb: fc.Arbitrary<ResolvedInitialThreadDependencyCondition> =
  schemaCompleteRecord<ResolvedInitialThreadDependencyCondition>({
    backend: backendArb,
    threadId: nonEmptyId,
    when: fc.constantFrom(
      "turn_completed", "pr_attached", "ci_passed", "pr_merged",
      "pr_terminal", "merge_build", "marked_done", "ci_run",
    ),
    turnId: nonEmptyId,
    prUrl: fc.constant("https://github.com/org/repo/pull/1"),
    headSha: fc.constant("b".repeat(40)),
    title: shortText,
    subject: shortText,
    target: remoteTargetArb,
    ciRun: ciRunArb,
  });
const continueAfterArb: fc.Arbitrary<ResolvedInitialThreadContinueAfter> =
  schemaCompleteRecord<ResolvedInitialThreadContinueAfter>({
    conditions: fc.array(continueAfterConditionArb, { minLength: 1, maxLength: 2 }),
    mode: fc.constantFrom("all" as const, "any" as const),
    onFailure: fc.constantFrom("notify" as const, "wait" as const),
    continuation: shortText,
    deliver: fc.constantFrom("agent" as const, "operator" as const),
    handoff: fc.boolean(),
    steps: fc.array(shortText, { minLength: 1, maxLength: 2 }),
    holdMerge: fc.boolean(),
    wakeOn: fc.constant("failure" as const),
    coalesceWindowMs: fc.integer({ min: 0, max: 60_000 }),
  });
const todoActionArb: fc.Arbitrary<ThreadTodoAction> = fc.oneof(
  schemaCompleteRecord<Extract<ThreadTodoAction, { type: "start_review" }>>({
    type: fc.constant("start_review" as const),
    pullRequest: fc.constant("https://github.com/org/repo/pull/12"),
  }),
  schemaCompleteRecord<Extract<ThreadTodoAction, { type: "send_message" }>>({
    type: fc.constant("send_message" as const),
    prompt: shortText,
    target: messageTargetArb,
  }),
  schemaCompleteRecord<Extract<ThreadTodoAction, { type: "merge_pull_request" }>>({
    type: fc.constant("merge_pull_request" as const),
    pullRequest: fc.constant("https://github.com/org/repo/pull/12"),
    expectedHeadSha: fc.constant("c".repeat(40)),
    commitTitle: shortText,
    commitMessage: shortText,
  }),
  schemaCompleteRecord<Extract<ThreadTodoAction, { type: "mark_dependency_done" }>>({
    type: fc.constant("mark_dependency_done" as const),
    dependencyId: nonEmptyId,
    conditionIndex: fc.integer({ min: 0, max: 8 }),
  }),
  schemaCompleteRecord<Extract<ThreadTodoAction, { type: "add_forge_hands_off_rule" }>>({
    type: fc.constant("add_forge_hands_off_rule" as const),
    repository: fc.constant("org/repo"),
    label: shortText,
  }),
  schemaCompleteRecord<Extract<ThreadTodoAction, { type: "start_thread" }>>({
    type: fc.constant("start_thread" as const),
    prompt: shortText,
    title: shortText,
    backend: backendArb,
    model: shortText,
    reasoningEffort: fc.constantFrom("low", "medium", "high"),
    executionMode: executionModeArb,
    nativeAccessMode: nativeAccessModeArb,
    directorDestination: directorDestinationArb,
    workMode: fc.constantFrom("local" as const, "worktree" as const),
    placement: fc.constantFrom("sibling" as const, "sub_thread" as const, "top_level" as const),
    continueAfter: continueAfterArb,
  }),
);
const projectArb: fc.Arbitrary<ThreadTodoProject> = schemaCompleteRecord<ThreadTodoProject>({
  key: nonEmptyId.map((id) => `directory:/repo/${id}`),
  label: shortText,
  path: nonEmptyId.map((id) => `/repo/${id}`),
  repositoryKey: fc.constant("github.com/org/repo"),
  repositoryKeys: fc.constant(["github.com/org/repo"]),
});
const startedThreadArb: fc.Arbitrary<ThreadTodoStartedThread> = schemaCompleteRecord<ThreadTodoStartedThread>({
  backend: backendArb,
  threadId: nonEmptyId,
  instanceId: nonEmptyId,
  instanceLabel: shortText,
  setupFailure: shortText,
});
const threadTodoSpec: SchemaArbitrary<ThreadTodo> = {
  id: nonEmptyId,
  ownerKind: fc.constant("project" as const),
  reviewId: nonEmptyId,
  federationTarget: remoteTargetArb,
  mergeMethod: mergeMethodArb,
  dispatchDefaults: dispatchDefaultsArb,
  backend: backendArb,
  threadId: nonEmptyId,
  threadTitle: shortText,
  key: nonEmptyId,
  dependencyId: nonEmptyId,
  ciApprovals: fc.array(ciApprovalArb, { minLength: 1, maxLength: 2 }),
  kind: fc.constantFrom("reminder" as const, "review" as const, "merge" as const, "handoff" as const),
  status: fc.constantFrom("open" as const, "done" as const, "dismissed" as const),
  title: shortText,
  detail: shortText,
  items: fc.array(todoItemArb, { minLength: 1, maxLength: 2 }),
  action: todoActionArb,
  cwd: fc.constant("/repo/work"),
  sourceProject: projectArb,
  targetProject: projectArb,
  result: shortText,
  startedThread: startedThreadArb,
  error: shortText,
  createdAt: fc.integer({ min: 1, max: 10_000_000 }),
  updatedAt: fc.integer({ min: 1, max: 10_000_000 }),
  resolvedAt: fc.integer({ min: 1, max: 10_000_000 }),
};
const threadTodoArb = schemaCompleteRecord<ThreadTodo>(threadTodoSpec);
const mergeMethodsArb: fc.Arbitrary<ThreadTodoMergeMethodPreferences> = schemaCompleteRecord<ThreadTodoMergeMethodPreferences>({
  defaultMethod: mergeMethodArb,
  byProject: fc.dictionary(nonEmptyId.map((id) => `directory:/p/${id}`), mergeMethodArb, { maxKeys: 3 }),
});
const unavailableInstanceArb: fc.Arbitrary<TodoUnavailableInstance> = schemaCompleteRecord<TodoUnavailableInstance>({
  instanceId: nonEmptyId,
  label: shortText,
  reason: fc.constantFrom("disconnected" as const, "unsupported" as const),
});
const todoDeltaSpec: SchemaArbitrary<ThreadTodoFeedDelta> = {
  epoch: nonEmptyId,
  revision: fc.integer({ min: 0, max: 100_000 }),
  backend: backendArb,
  threadId: nonEmptyId,
  upserts: fc.array(threadTodoArb, { minLength: 1, maxLength: 2 }),
  removedIds: fc.array(nonEmptyId, { minLength: 1, maxLength: 2 }),
  mergeMethods: mergeMethodsArb,
  errors: fc.array(shortText, { minLength: 1, maxLength: 2 }),
  unavailableInstances: fc.array(unavailableInstanceArb, { minLength: 1, maxLength: 2 }),
  resync: fc.constant(true as const),
};
const todoDeltaArb = schemaCompleteRecord<ThreadTodoFeedDelta>(todoDeltaSpec);

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

type RuntimePublic = Pick<
  DesktopFederationRuntime,
  | "onRemoteBackendEvent"
  | "publishThreadTodoDelta"
  | "publishThreadTodosChanged"
  | "remotePeerSupportsTodoFeed"
  | "setTodoFeedWatches"
  | "setRendererEventSubscriptions"
  | "clearRendererEventSubscriptions"
>;

type RuntimeInternals = RuntimePublic & {
  localInstanceId: string;
  router: FederationRouter;
  gatewayInstanceId?: string;
  visiblePeers: () => unknown[];
  application?: {
    client: (peer: string) => unknown;
    publisher: { ownerChanged: (value: OwnerEvent) => void };
  };
  applyEventSubscription: (envelope: FederationProtocolEnvelope, peerId: string) => boolean;
  publishRemoteBackendEvent: (envelope: FederationProtocolEnvelope, peerId: string) => boolean;
  syncNativeWatches: (peer: string, wanted: ReadonlySet<string>, control: boolean, existingClient?: unknown) => void;
};

const FULL_CAPS: FederationCapability[] = [
  "gateway_relay",
  "thread_navigation",
  "thread_detail",
  "event_subscriptions",
  "thread_todos",
  "thread_todo_feed",
];

function makeRuntime(id: string): RuntimeInternals {
  const rt = new DesktopFederationRuntime() as unknown as RuntimeInternals;
  rt.localInstanceId = id;
  rt.router = new FederationRouter({ localInstanceId: id });
  return rt;
}

describe("PWFv3 to-do schema and live update parity", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("round-trips every schema-complete ThreadTodo and ThreadTodoFeedDelta through ownerEvent canonically", () => {
    fc.assert(
      fc.property(todoDeltaArb, (rawDelta) => {
        // fast-check records can use a null prototype; normalize to plain objects like runtime payloads.
        const delta = structuredClone(rawDelta);
        const event: OwnerEvent = { interest: "todo_feed", delta };
        const encoded = encodeCanonical(canonicalCodec, ownerEvent, event);
        const decoded = decodeCanonical(canonicalCodec, ownerEvent, encoded);
        expect(decoded).toEqual(event);

        const deltaBytes = encodeCanonical(canonicalCodec, todoDelta, delta);
        expect(decodeCanonical(canonicalCodec, todoDelta, deltaBytes)).toEqual(delta);
      }),
      { numRuns: 30 },
    );
  });

  it("publishes live start_thread/send_message/review cards over PWFv3 todo_feed without closing the desktop subscription", async () => {
    const { db, owner, client } = await network(false);
    owner.caps.push("thread_todo_feed", "thread_todos", "event_subscriptions");

    const store = new ThreadTodoStore(db);
    const service = new ThreadTodoService({ store });
    service.setDispatchSettingsReader(async (thread) => ({
      thread: { backend: thread.backend, model: undefined, reasoningEffort: undefined },
      threadExecutionMode: undefined,
    }));

    const ownerRuntime = makeRuntime("owner");
    ownerRuntime.application = {
      client: () => undefined,
      publisher: owner.engine.publisher,
    };

    const received: OwnerEvent[] = [];
    const failed = vi.fn();
    const ready = vi.fn();
    const watch = client.watchOwner("todo_feed", (event) => received.push(event), failed, ready);
    await watch.resume();
    await flush();
    expect(ready).toHaveBeenCalledTimes(1);
    received.length = 0;

    // 1. Live start_thread card projected through real withDispatchDefaults (unset lastDispatch/model/effort/mode).
    const added = service.add({
      backend: "codex",
      threadId: "t",
      input: {
        title: "Start follow-up",
        action: { type: "start_thread", prompt: "Do the follow-up work." },
      },
    }).todo;
    const [projectedAdded] = await service.withDispatchDefaults([added]);
    expect(projectedAdded?.dispatchDefaults).toBeDefined();

    // 2. Live send_message card projected through real withDispatchDefaults.
    const messageTodo = service.add({
      backend: "codex",
      threadId: "t",
      input: {
        title: "Notify peer thread",
        action: { type: "send_message", prompt: "Ping", target: { backend: "codex", threadId: "other" } },
      },
    }).todo;
    const [projectedMessage] = await service.withDispatchDefaults([messageTodo]);

    // 3. Resolved review card without resolution note (detail potentially undefined).
    const review: ThreadReview = {
      id: "rev-1",
      backend: "codex",
      threadId: "t",
      sourceKey: "branch",
      title: "Code review",
      status: "handled",
      items: [],
      createdAt: 1,
      updatedAt: 2,
    };
    const projectedReview = threadReviewTodo(review);

    const prefs: ThreadTodoMergeMethodPreferences = { defaultMethod: "squash", byProject: {} };
    ownerRuntime.publishThreadTodoDelta({
      epoch: "ep-1", revision: 1, backend: "codex", threadId: "t", upserts: [projectedAdded!], mergeMethods: prefs,
    });
    ownerRuntime.publishThreadTodoDelta({
      epoch: "ep-1", revision: 2, backend: "codex", threadId: "t", upserts: [projectedMessage!], mergeMethods: prefs,
    });
    ownerRuntime.publishThreadTodoDelta({
      epoch: "ep-1", revision: 3, backend: "codex", threadId: "t", upserts: [projectedReview], mergeMethods: prefs,
    });
    ownerRuntime.publishThreadTodoDelta({
      epoch: "ep-1", revision: 4, backend: "codex", threadId: "t", removedIds: [added.id], mergeMethods: prefs,
    });

    await flush();
    expect(failed).not.toHaveBeenCalled();
    expect(received.map((event) => event.interest === "todo_feed" ? event.delta?.revision : undefined))
      .toEqual([1, 2, 3, 4]);
    watch.suspend();
  });

  it.each([
    { routed: false, seedOwnerFeed: true, label: "direct PWFv3 with live owner feed" },
    { routed: false, seedOwnerFeed: false, label: "direct PWFv3 with idle owner feed (headless Outpost)" },
    { routed: true, seedOwnerFeed: true, label: "gateway-relayed PWFv3 with live owner feed" },
    { routed: true, seedOwnerFeed: false, label: "gateway-relayed PWFv3 with idle owner feed" },
  ])("keeps mounted/pinned thread to-dos in parity with Local and PWFv2 over $label", async ({ routed, seedOwnerFeed }) => {
    const { db, owner, client } = await network(routed);
    owner.caps.push("thread_todo_feed", "thread_todos", "event_subscriptions");

    const ownerStore = new ThreadTodoStore(db);
    const ownerService = new ThreadTodoService({
      store: ownerStore,
      runners: {
        mergePullRequest: async () => ({ summary: "Merged" }),
        startThread: async () => ({ backend: "codex", threadId: "started-child" }),
      },
    });
    ownerService.setDispatchSettingsReader(async (thread) => ({
      thread: { backend: thread.backend, model: undefined, reasoningEffort: undefined },
      threadExecutionMode: "default",
    }));

    const ownerRuntime = makeRuntime("owner");
    ownerRuntime.application = { client: () => undefined, publisher: owner.engine.publisher };

    const ownerFeed = new ThreadTodoFeed(
      {
        readOpenCards: (scope) => ownerService.list({ ...scope, status: "open" }),
        loadOwners: async () => [{ id: "mounted-t", source: "codex", title: "Mounted Thread" }],
        managedThreadKeys: () => new Set(),
        withDispatchDefaults: (todos) => ownerService.withDispatchDefaults(todos),
        mergeMethods: () => ownerService.mergeMethodPreferences(),
      },
      (delta) => ownerRuntime.publishThreadTodoDelta(delta),
      "owner-epoch",
    );
    ownerService.setOnChanged((event) => {
      ownerRuntime.publishThreadTodosChanged(event, { skipNativeInvalidation: ownerFeed.isLive });
      ownerFeed.cardsChanged(event.backend ? { backend: event.backend, threadId: event.threadId } : undefined);
    });
    if (seedOwnerFeed) await ownerFeed.snapshot();

    // Viewer wired over real PWFv3 (no remote-instance window open; only main window with 1 pinned remote thread).
    const viewerRuntime = makeRuntime("viewer");
    viewerRuntime.application = {
      client: (peer) => peer === "owner" ? client : undefined,
      publisher: { ownerChanged: () => undefined },
    };
    viewerRuntime.router.registerConnection({
      peerId: "owner",
      wireVersion: 3,
      capabilities: FULL_CAPS,
      sendEnvelope: () => undefined,
    });

    const ownerTarget: FederationRemoteTarget = { scope: "remote", instanceId: "owner" };
    const listFromOwner = async (_target: FederationRemoteTarget, request: ListThreadTodosRequest): Promise<ListThreadTodosResponse> => {
      const todos = await ownerService.withDispatchDefaults(ownerService.list(request));
      return { todos, mergeMethods: ownerService.mergeMethodPreferences() };
    };

    const viewerHub = new ThreadTodoViewHub({
      local: { snapshot: async () => ({ epoch: "viewer-local", revision: 0, todos: [] }) },
      remote: {
        supportsFeed: (target) => viewerRuntime.remotePeerSupportsTodoFeed(target),
        watchFeeds: (targets) => viewerRuntime.setTodoFeedWatches(targets.map((t) => t.instanceId)),
        snapshot: async () => ownerFeed.snapshot(),
        list: listFromOwner,
      },
      mountedThreads: async () => [{ target: ownerTarget, backend: "codex", threadId: "mounted-t" }],
      hasViewers: (target) => target === undefined,
      send: () => undefined,
    });
    const unsubscribeViewer = viewerRuntime.onRemoteBackendEvent((event) => viewerHub.handleRemoteEvent(event));

    // Also wire a legacy PWFv2 viewer as differential oracle alongside local ownerService.
    const v2Viewer = makeRuntime("v2_viewer");
    ownerRuntime.router.registerConnection({
      peerId: "v2_viewer",
      wireVersion: 1,
      capabilities: FULL_CAPS,
      sendEnvelope: (envelope) => v2Viewer.publishRemoteBackendEvent(envelope, "owner"),
    });
    v2Viewer.router.registerConnection({
      peerId: "owner",
      wireVersion: 1,
      capabilities: FULL_CAPS,
      sendEnvelope: (envelope) => ownerRuntime.applyEventSubscription(envelope, "v2_viewer"),
    });
    const v2Hub = new ThreadTodoViewHub({
      local: { snapshot: async () => ({ epoch: "v2-local", revision: 0, todos: [] }) },
      remote: {
        supportsFeed: (target) => v2Viewer.remotePeerSupportsTodoFeed(target),
        watchFeeds: (targets) => v2Viewer.setTodoFeedWatches(targets.map((t) => t.instanceId)),
        snapshot: async () => ownerFeed.snapshot(),
        list: listFromOwner,
      },
      mountedThreads: async () => [{ target: ownerTarget, backend: "codex", threadId: "mounted-t" }],
      hasViewers: (target) => target === undefined,
      send: () => undefined,
    });
    const unsubscribeV2 = v2Viewer.onRemoteBackendEvent((event) => v2Hub.handleRemoteEvent(event));
    v2Viewer.setRendererEventSubscriptions(1, "thread-view", [{
      sourceInstanceId: "owner",
      eventClasses: ["navigation"],
      threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "mounted-t" }] },
    }]);

    try {
      await viewerHub.snapshot(undefined);
      await v2Hub.snapshot(undefined);
      await flush();

      const assertParity = async (step: string) => {
        const expected = ownerService
          .list({ status: "open", backend: "codex", threadId: "mounted-t" })
          .map((todo) => ({
            id: `remote-todo:owner:${todo.id}`,
            title: todo.title,
            checked: (todo.items ?? []).map((item) => item.checked),
          }));
        await vi.waitFor(async () => {
          const [pwf3Snap, v2Snap] = await Promise.all([
            viewerHub.snapshot(undefined),
            v2Hub.snapshot(undefined),
          ]);
          const normalize = (snap: ThreadTodoFeedSnapshot) => snap.todos.map((todo) => ({
            id: todo.id,
            title: todo.title,
            checked: (todo.items ?? []).map((item) => item.checked),
          }));
          expect({ step, pwf3: normalize(pwf3Snap), v2: normalize(v2Snap) })
            .toEqual({ step, pwf3: expected, v2: expected });
        });
      };

      // 1. Add a start_thread card with checklist steps on owner.
      const created = ownerService.add({
        backend: "codex",
        threadId: "mounted-t",
        input: {
          title: "Initial card",
          items: ["Step 1", "Step 2"],
          action: { type: "start_thread", prompt: "Run follow-up" },
        },
      }).todo;
      await ownerFeed.idle();
      await assertParity("after add");

      // 2. Edit the card on owner.
      ownerService.update({ id: created.id, title: "Updated card" });
      await ownerFeed.idle();
      await assertParity("after update");

      // 3. Check a step on owner.
      ownerService.setItemsChecked({ id: created.id, check: [created.items![0]!.id], uncheck: [] });
      await ownerFeed.idle();
      await assertParity("after check");

      // 4. Resolve the card on owner.
      ownerService.resolve({ id: created.id, status: "done", allowOpenItems: true });
      await ownerFeed.idle();
      await assertParity("after resolve");

      // 5. Add and dispatch a start_thread card on owner.
      const toDispatch = ownerService.add({
        backend: "codex",
        threadId: "mounted-t",
        input: {
          title: "Dispatch card",
          action: { type: "start_thread", prompt: "Launch child" },
        },
      }).todo;
      await ownerFeed.idle();
      await assertParity("after add dispatch card");

      await ownerService.runAction(toDispatch.id, { seenExecutionMode: "inherit" });
      await ownerFeed.idle();
      await assertParity("after dispatch");
    } finally {
      unsubscribeViewer();
      unsubscribeV2();
      viewerHub.close();
      v2Hub.close();
    }
  });

  it.each<[string, "thread-view" | "action-inbox", Omit<FederationEventSubscription, "sourceInstanceId">]>([
    // Renderer selects an unpinned remote thread in a project mount (no pins, no remote window).
    ["a selected unpinned remote thread in a project mount", "thread-view", {
      eventClasses: ["navigation", "transcript"],
      threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "unpinned-t" }] },
    }],
    // The desktop inbox reads no transcript, so it has to name the feed itself.
    ["the desktop inbox, which selects no thread", "action-inbox", {
      eventClasses: ["navigation", "todo_feed"], threadSelection: { kind: "all" },
    }],
  ])("delivers live to-do updates over PWFv3 for %s", async (_name, consumer, asked) => {
    const { owner, client } = await network(false);
    owner.caps.push("thread_todo_feed", "thread_todos", "event_subscriptions");

    const ownerRuntime = makeRuntime("owner");
    ownerRuntime.application = { client: () => undefined, publisher: owner.engine.publisher };

    const viewerRuntime = makeRuntime("viewer");
    viewerRuntime.application = {
      client: (peer) => peer === "owner" ? client : undefined,
      publisher: { ownerChanged: () => undefined },
    };
    viewerRuntime.router.registerConnection({
      peerId: "owner",
      wireVersion: 3,
      capabilities: FULL_CAPS,
      sendEnvelope: () => undefined,
    });

    const received: AgentEvent[] = [];
    const off = viewerRuntime.onRemoteBackendEvent((event) => { received.push(event); });
    try {
      viewerRuntime.setRendererEventSubscriptions(1, consumer, [{ sourceInstanceId: "owner", ...asked }]);
      await flush();

      received.length = 0;
      ownerRuntime.publishThreadTodosChanged({ backend: "codex", threadId: "unpinned-t", at: 100 });
      await vi.waitFor(() => {
        expect(received.some((event) =>
          event.notification.method === "thread/todos/delta"
          && event.federationTarget?.scope === "remote"
          && event.federationTarget.instanceId === "owner"
          && (event.notification.params as ThreadTodoFeedDelta).backend === "codex"
          && (event.notification.params as ThreadTodoFeedDelta).threadId === "unpinned-t")).toBe(true);
      });
    } finally {
      off();
      viewerRuntime.clearRendererEventSubscriptions(1);
    }
  });

  it("recovers a transiently failed PWFv3 watchOwner subscription with bounded backoff while stopping on permanent denials", async () => {
    vi.useFakeTimers();
    const viewerRuntime = makeRuntime("viewer");
    const sessionAbort = new AbortController();
    const received: AgentEvent[] = [];
    const off = viewerRuntime.onRemoteBackendEvent((event) => { received.push(event); });

    let attempts = 0;
    const activeHandlers: Array<{
      receive: (event: OwnerEvent) => void;
      failed: (error: unknown) => void;
      ack?: () => void;
      suspend: ReturnType<typeof vi.fn>;
    }> = [];

    const fakeClient = {
      threadsVersion: 5,
      sessionSignal: sessionAbort.signal,
      watchOwner: vi.fn((
        _topic: OwnerEvent["interest"],
        receive: (event: OwnerEvent) => void,
        failed: (error: unknown) => void,
        ack?: () => void,
      ) => {
        attempts += 1;
        const entry = { receive, failed, ack, suspend: vi.fn() };
        activeHandlers.push(entry);
        return {
          suspend: entry.suspend,
          resume: vi.fn(async () => {
            if (attempts === 1) {
              throw new CommandError(E.ERR_CURSOR_EXPIRED);
            }
            ack?.();
          }),
        };
      }),
    };

    try {
      viewerRuntime.syncNativeWatches("owner", new Set(["todo_feed"]), false, fakeClient);
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(1);

      // Transient failure schedules a retry while the session remains connected.
      await vi.advanceTimersByTimeAsync(500);
      expect(attempts).toBe(2);
      expect(received.some((event) => event.notification.method === "federation/eventStream/changed")).toBe(true);

      // Live deltas flow again after recovery.
      received.length = 0;
      activeHandlers[1]!.receive({
        interest: "todo_feed",
        delta: { epoch: "ep", revision: 1, backend: "codex", threadId: "t", removedIds: ["c1"] },
      });
      expect(received.some((event) => event.notification.method === "thread/todos/delta")).toBe(true);

      // A permanent denial stops retrying cleanly and caches the rejection for the session.
      activeHandlers[1]!.failed(new CommandError(E.ERR_SCOPE_DENIED));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(attempts).toBe(2);
      viewerRuntime.syncNativeWatches("owner", new Set(["todo_feed"]), false, fakeClient);
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(2);

      // Reconnecting with a fresh sessionSignal allows retrying; non-retryable wire errors
      // from wireRetryable (such as ERR_UPGRADE_REQUIRED or ERR_AUTH_FAILED) also stop retrying.
      const nextSession = (code: E, expectedAttempts: number) => {
        const nextAbort = new AbortController();
        const nextClient = { ...fakeClient, sessionSignal: nextAbort.signal };
        viewerRuntime.syncNativeWatches("owner", new Set(["todo_feed"]), false, nextClient);
        return { nextAbort, code, expectedAttempts };
      };
      const s3 = nextSession(E.ERR_UPGRADE_REQUIRED, 3);
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(s3.expectedAttempts);
      activeHandlers[2]!.failed(new CommandError(s3.code));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(attempts).toBe(s3.expectedAttempts);
      s3.nextAbort.abort();

      const s4 = nextSession(E.ERR_AUTH_FAILED, 4);
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(s4.expectedAttempts);
      activeHandlers[3]!.failed(new CommandError(s4.code));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(attempts).toBe(s4.expectedAttempts);
      s4.nextAbort.abort();
    } finally {
      off();
      sessionAbort.abort();
    }
  });

  it("upgrades a gateway-relayed PWFv3 remote window to feed mode even when transcript selection opened todo_feed first", async () => {
    const { db, owner, client } = await network(true);
    owner.caps.push("thread_todo_feed", "thread_todos", "event_subscriptions");

    const ownerStore = new ThreadTodoStore(db);
    const ownerService = new ThreadTodoService({ store: ownerStore });
    const ownerRuntime = makeRuntime("owner");
    ownerRuntime.application = { client: () => undefined, publisher: owner.engine.publisher };

    const ownerFeed = new ThreadTodoFeed(
      {
        readOpenCards: (scope) => ownerService.list({ ...scope, status: "open" }),
        loadOwners: async () => [{ id: "relayed-t", source: "codex", title: "Relayed Thread" }],
        managedThreadKeys: () => new Set(),
        withDispatchDefaults: (todos) => ownerService.withDispatchDefaults(todos),
        mergeMethods: () => ownerService.mergeMethodPreferences(),
      },
      (delta) => ownerRuntime.publishThreadTodoDelta(delta),
      "relayed-epoch",
    );
    ownerService.setOnChanged((event) => {
      ownerRuntime.publishThreadTodosChanged(event, { skipNativeInvalidation: ownerFeed.isLive });
      ownerFeed.cardsChanged(event.backend ? { backend: event.backend, threadId: event.threadId } : undefined);
    });
    await ownerFeed.snapshot();

    // Viewer reaches `owner` ONLY via `gateway` (no direct router connection to `owner`).
    const viewerRuntime = makeRuntime("viewer");
    viewerRuntime.gatewayInstanceId = "gateway";
    viewerRuntime.visiblePeers = () => [
      { id: "owner", label: "Owner", role: "client", status: "connected", capabilities: FULL_CAPS },
    ];
    viewerRuntime.application = {
      client: (peer) => peer === "owner" ? client : undefined,
      publisher: { ownerChanged: () => undefined },
    };
    viewerRuntime.router.registerConnection({
      peerId: "gateway",
      wireVersion: 3,
      capabilities: FULL_CAPS,
      sendEnvelope: () => undefined,
    });

    const ownerTarget: FederationRemoteTarget = { scope: "remote", instanceId: "owner" };
    let remoteWindowOpen = false;
    const pushedToRemoteWindow: ThreadTodoFeedDelta[] = [];
    const snapshots = vi.fn(async () => ownerFeed.snapshot());
    const lists = vi.fn(async (_target: FederationRemoteTarget, request: ListThreadTodosRequest): Promise<ListThreadTodosResponse> => ({
      todos: await ownerService.withDispatchDefaults(ownerService.list(request)),
      mergeMethods: ownerService.mergeMethodPreferences(),
    }));
    const viewerHub = new ThreadTodoViewHub({
      local: { snapshot: async () => ({ epoch: "viewer-local", revision: 0, todos: [] }) },
      remote: {
        supportsFeed: (target) => viewerRuntime.remotePeerSupportsTodoFeed(target),
        watchFeeds: (targets) => viewerRuntime.setTodoFeedWatches(targets.map((t) => t.instanceId)),
        snapshot: snapshots,
        list: lists,
      },
      mountedThreads: async () => [],
      hasViewers: (target) => target === undefined || (remoteWindowOpen && target.instanceId === "owner"),
      send: (target, delta) => {
        if (target?.instanceId === "owner") pushedToRemoteWindow.push(delta);
      },
    });
    const off = viewerRuntime.onRemoteBackendEvent((event) => viewerHub.handleRemoteEvent(event));

    try {
      // 1. User selects an unpinned remote thread first -> opens and acks `todo_feed` before `todoFeedWatches` exists.
      viewerRuntime.setRendererEventSubscriptions(1, "thread-view", [{
        sourceInstanceId: "owner",
        eventClasses: ["navigation", "transcript"],
        threadSelection: { kind: "threads", threads: [{ backend: "codex", threadId: "relayed-t" }] },
      }]);
      await flush();

      // 2. User opens a full remote-instance window for `owner`.
      remoteWindowOpen = true;
      await viewerHub.snapshot(ownerTarget);
      await vi.waitFor(() => {
        expect(viewerRuntime.remotePeerSupportsTodoFeed(ownerTarget)).toBe(true);
        expect(snapshots).toHaveBeenCalledTimes(1);
      });
      expect(lists).not.toHaveBeenCalled();

      // 3. Live mutation on owner must arrive in the remote window via live delta push (feed mode, no resync).
      pushedToRemoteWindow.length = 0;
      ownerService.add({
        backend: "codex",
        threadId: "relayed-t",
        input: { title: "After remote window opened" },
      });
      await ownerFeed.idle();
      await vi.waitFor(() => {
        expect(pushedToRemoteWindow.flatMap((d) => (d.upserts ?? []).map((t) => t.title)))
          .toEqual(["After remote window opened"]);
      });
      expect(snapshots).toHaveBeenCalledTimes(1);
      expect(lists).not.toHaveBeenCalled();

      // 4. Close and reopen the remote window while transcript selection remains active.
      remoteWindowOpen = false;
      viewerHub.peerStatusChanged();
      await flush();

      remoteWindowOpen = true;
      await viewerHub.snapshot(ownerTarget);
      await vi.waitFor(() => {
        expect(viewerRuntime.remotePeerSupportsTodoFeed(ownerTarget)).toBe(true);
        expect(snapshots).toHaveBeenCalledTimes(2);
      });
      expect(lists).not.toHaveBeenCalled();

      pushedToRemoteWindow.length = 0;
      ownerService.add({
        backend: "codex",
        threadId: "relayed-t",
        input: { title: "After remote window reopened" },
      });
      await ownerFeed.idle();
      await vi.waitFor(() => {
        expect(pushedToRemoteWindow.flatMap((d) => (d.upserts ?? []).map((t) => t.title)))
          .toEqual(["After remote window reopened"]);
      });
      expect(snapshots).toHaveBeenCalledTimes(2);
      expect(lists).not.toHaveBeenCalled();
    } finally {
      off();
      viewerHub.close();
      viewerRuntime.clearRendererEventSubscriptions(1);
    }
  });

  it("emits a native-only PWFv3 invalidation with live feed epoch/revision on no-open-card-diff mutations without duplicating local or PWFv2 events", async () => {
    const { db, owner, client } = await network(false);
    owner.caps.push("thread_todo_feed", "thread_todos", "event_subscriptions");

    const ownerStore = new ThreadTodoStore(db);
    const ownerService = new ThreadTodoService({ store: ownerStore });
    const ownerRuntime = makeRuntime("owner");
    ownerRuntime.application = { client: () => undefined, publisher: owner.engine.publisher };

    // Wire legacy PWFv2 peer and local event counter alongside the PWFv3 viewer,
    // matching `startOwnerQueues` + `installThreadTodoRuntime` wiring.
    const v2Events: FederationProtocolEnvelope[] = [];
    ownerRuntime.router.registerConnection({
      peerId: "v2_viewer",
      wireVersion: 1,
      capabilities: FULL_CAPS,
      sendEnvelope: (envelope) => { v2Events.push(envelope); },
    });
    ownerRuntime.applyEventSubscription({
      protocolVersion: 1,
      sourceInstanceId: "v2_viewer",
      targetInstanceId: "owner",
      createdAt: 1,
      id: "sub-1",
      kind: "notification",
      method: "federation.eventSubscription",
      params: {
        eventClasses: ["navigation"],
        threadSelection: { kind: "all" },
      },
    }, "v2_viewer");

    const localBroadcasts: Array<{ backend?: string; threadId?: string }> = [];
    let ownerFeed!: ThreadTodoFeed;
    const broadcastWithFeed = (
      event: ThreadTodosChangedEvent,
      options?: { skipNativeInvalidation?: boolean; nativeOnly?: boolean },
    ) => {
      ownerRuntime.publishThreadTodosChanged(event, {
        ...options,
        feedEpoch: ownerFeed.epoch,
        feedRevision: ownerFeed.currentRevision,
      });
      if (!options?.nativeOnly) localBroadcasts.push({ backend: event.backend, threadId: event.threadId });
    };
    ownerFeed = new ThreadTodoFeed(
      {
        readOpenCards: (scope) => ownerService.list({ ...scope, status: "open" }),
        loadOwners: async () => [{ id: "done-t", source: "codex", title: "Done Card Thread" }],
        managedThreadKeys: () => new Set(),
        withDispatchDefaults: (todos) => ownerService.withDispatchDefaults(todos),
        mergeMethods: () => ownerService.mergeMethodPreferences(),
        onNoOpenCardDiff: (scope) => {
          broadcastWithFeed(scope ? { ...scope, at: Date.now() } : { at: Date.now() }, {
            nativeOnly: true,
          });
        },
      },
      (delta) => ownerRuntime.publishThreadTodoDelta(delta),
      "live-no-diff-epoch",
    );
    ownerService.setOnChanged((event) => {
      broadcastWithFeed(event, {
        skipNativeInvalidation: ownerFeed.isLive,
      });
      ownerFeed.cardsChanged(event.backend ? { backend: event.backend, threadId: event.threadId } : undefined);
    });

    // Seed an open card and resolve it so the live feed starts with 0 open cards and 1 done card.
    const created = ownerService.add({
      backend: "codex",
      threadId: "done-t",
      input: { title: "Completed task" },
    }).todo;
    ownerService.resolve({ id: created.id, status: "done" });
    await ownerFeed.snapshot();
    expect(ownerFeed.isLive).toBe(true);
    const revBefore = ownerFeed.currentRevision;

    // Subscribe over PWFv3.
    const pwf3Events: OwnerEvent[] = [];
    const watch = client.watchOwner("todo_feed", (event) => { pwf3Events.push(event); }, () => undefined);
    await watch.resume();

    // Reset counters before the no-open-card-diff mutation (transitioning the done card to dismissed).
    pwf3Events.length = 0;
    v2Events.length = 0;
    localBroadcasts.length = 0;

    ownerService.resolve({ id: created.id, status: "dismissed" });
    await ownerFeed.idle();

    // Local and legacy PWFv2 should each receive exactly ONE change event (not duplicated by nativeOnly).
    expect(localBroadcasts).toHaveLength(1);
    expect(v2Events.filter((env) => env.kind === "notification" && env.method === "backend.event")).toHaveLength(1);

    // PWFv3 should receive a lightweight invalidation carrying the live feed's exact epoch & revision (no revision bump),
    // which triggers mounted/selected refreshes without causing a live ThreadTodoFeedFollower to resync.
    await vi.waitFor(() => {
      expect(pwf3Events).toEqual([{
        interest: "todo_feed",
        delta: {
          epoch: "live-no-diff-epoch",
          revision: revBefore,
          backend: "codex",
          threadId: "done-t",
        },
      }]);
    });
    expect(ownerFeed.currentRevision).toBe(revBefore);
    watch.suspend();
  });
});
