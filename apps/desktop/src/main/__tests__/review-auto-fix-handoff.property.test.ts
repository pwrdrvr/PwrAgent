import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stackAutomationGates, stackDispatchBlock } from "@pwragent/shared/stacks/stack-automation";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { buildTurnUserMessageOriginId } from "../app-server/thread-transcript-helpers";
import { setProviderAutomationPoliciesResolver } from "../settings/provider-automation-policy-service";
import { StateDb } from "../state/state-db";
import { getReviewAutoFixRuns, readReviewAutoFixStatus, resetReviewAutoFixArmingForTests } from "../thread-reviews/review-auto-fix";
import { installThreadTodoRuntime, resetThreadTodoServiceForTests } from "../thread-todos/thread-todo-runtime";
import { createDeferred, createOverlayStoreMock, MockBackendClient } from "./helpers/backend-registry-fixture";
import { messagingAccessHarness } from "./fixtures/messaging-access-harness";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

let db: StateDb;
vi.mock("../state/app-state", async (importOriginal) => ({
  ...await importOriginal<typeof import("../state/app-state")>(),
  getAppStateDb: () => db,
}));

const thread = { backend: "codex" as const, threadId: "review-owner" };
const reviewTurnId = "turn-review-1";
const completed = (turnId: string, threadId = thread.threadId) => ({
  method: "turn/completed" as const,
  params: { threadId, turnId, turn: { id: turnId, status: "completed" as const, output: [] } },
});

// A remembered command orders the terminal behind cleanup even without images.
function installCommandCleanup(registry: ReturnType<typeof createDesktopBackendRegistry>, turnId: string) {
  const endTurn = vi.fn(async () => {});
  Object.assign(registry, { automaticCommandTokenMiser: {
    hasTurnWork: (_backend: string, _threadId: string, id: string) => id === turnId,
    endTurn,
    close: async () => {},
  } });
  return endTurn;
}

const findings = {
  method: "item/completed" as const,
  params: { threadId: thread.threadId, turnId: reviewTurnId, item: {
    id: "review-result", type: "exitedReviewMode", review: "",
    reviewOutput: {
      overall_correctness: "patch is incorrect",
      overall_explanation: "Closing the editor can lose a draft.",
      findings: [{
        title: "Preserve the draft", body: "Closing the editor drops an unsaved draft.",
        code_location: { absolute_file_path: "/repo/editor.ts", line_range: { start: 1, end: 1 } },
        priority: 2,
      }],
    },
  } },
};

describe("review Auto-fix handoff", () => {
  afterEach(() => vi.restoreAllMocks());

  // The next step runs once, last, whoever asked for the review and whether
  // it started at once or waited for a running turn.
  it.each(["agent", "operator", "operator queued"].flatMap((requester) =>
    ["clean", "findings", "restricted after fix"].map((scenario) => ({ requester, scenario })),
  ))("handles the final review turn ($requester, $scenario)", async ({ requester, scenario }) => {
    const hasFindings = scenario !== "clean";
    const temp = createTempStateDb("pwragent-review-continuation-");
    db = StateDb.open(temp.dbPath);
    const client = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "review/start"] },
      startTurnResults: (hasFindings ? ["repair", "resume"] : ["resume"]).map((turnId) => ({
        threadId: thread.threadId, turnId,
      })),
    });
    const registry = createDesktopBackendRegistry({
      codexClient: client, overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
    });
    try {
      installThreadTodoRuntime({
        registry, broadcast: () => {}, listProjects: async () => [], readDefaultMergeMethod: () => "squash",
        feed: { loadOwners: async () => [], managedThreadKeys: () => new Set(), onDelta: () => {} },
        readReviewStackHold: async () => undefined,
      });
      const review = { target: { type: "uncommittedChanges" as const }, runMode: "codex-sub-agent" as const,
        afterReview: "auto-fix" as const, continuation: "Make a PR" };
      if (requester !== "operator") {
        await client.emit({ method: "turn/started",
          params: { threadId: thread.threadId, turnId: "request", turn: { id: "request" } } });
      }
      if (requester === "agent") {
        const result = await registry["performServerRequest"]("codex", {
          method: "item/tool/call",
          params: { threadId: thread.threadId, turnId: "request", callId: "review", requestId: "review",
            namespace: "pwragent", tool: "start_review", arguments: review },
        });
        expect(result).toMatchObject({ success: true });
      } else {
        await expect(registry.submitReview({ ...thread, ...review }))
          .resolves.toMatchObject({ status: requester === "operator" ? "started" : "scheduled" });
      }
      if (requester !== "operator") await client.emit(completed("request"));
      await vi.waitFor(() => expect(readReviewAutoFixStatus(thread).armedTurnIds).toEqual([reviewTurnId]));
      const warnings: string[] = [];
      registry.onEvent(({ notification }) => {
        if (notification.method === "warning"
          && notification.params.threadId === thread.threadId
          && typeof notification.params.message === "string") {
          warnings.push(notification.params.message);
        }
      });
      const artifact = structuredClone(findings);
      if (!hasFindings) artifact.params.item.reviewOutput.findings = [];
      await client.emit(artifact);
      expect(client.startTurnCalls).toHaveLength(0);
      await client.emit(completed(reviewTurnId));
      if (hasFindings) {
        await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(1));
        expect(client.startTurnCalls[0]?.input[0]).toMatchObject({ text: expect.stringContaining("Preserve the draft") });
        if (scenario === "restricted after fix") {
          setProviderAutomationPoliciesResolver(() => ({
            codex: { provider: "codex", mode: "require_human_dispatch" },
          }));
        }
        await client.emit(completed("repair"));
      }
      if (scenario === "restricted after fix") {
        await vi.waitFor(() => expect(warnings).toContainEqual(expect.stringContaining("Make a PR")));
        expect(client.startTurnCalls).toHaveLength(1);
        return;
      }
      await vi.waitFor(() => expect(client.startTurnCalls).toHaveLength(hasFindings ? 2 : 1));
      expect(client.startTurnCalls.at(-1)?.input[0]).toMatchObject({ text: "Make a PR" });
      await client.emit(completed("resume"));
    } finally {
      setProviderAutomationPoliciesResolver(undefined);
      resetThreadTodoServiceForTests();
      resetReviewAutoFixArmingForTests();
      await registry.close();
      db.close();
      removeTempStateDbDir(temp.tempDir);
    }
  });

  it("checks concurrent requests and retries against the actor but currently runs the one repair as owner automation", async () => {
    const f = await messagingAccessHarness();
    db = f.db;
    const client = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "review/start"] },
      startTurnResults: [{ threadId: thread.threadId, turnId: "repair" }],
    });
    const overlay = createOverlayStoreMock();
    const registry = createDesktopBackendRegistry({
      codexClient: client, overlayStore: overlay, threadTitleGenerationService: null,
    });
    const startReview = vi.spyOn(client, "startReview");
    const start = (callId: string, afterReview = "auto-fix") => registry["performServerRequest"]("codex", {
      method: "item/tool/call",
      params: { threadId: thread.threadId, turnId: "request", callId, requestId: callId,
        namespace: "pwragent", tool: "start_review",
        arguments: { target: { type: "uncommittedChanges" }, runMode: "codex-sub-agent", afterReview } },
    });
    try {
      installThreadTodoRuntime({
        registry, broadcast: () => {}, listProjects: async () => [], readDefaultMergeMethod: () => "squash",
        feed: { loadOwners: async () => [], managedThreadKeys: () => new Set(), onDelta: () => {} },
        readReviewStackHold: async () => undefined,
      });
      f.controllerOptions.adapter.retainedSourceConnectionId = () => "fixture-connection";
      f.controllerOptions.adapter.authorizeRetainedSource = async () => true;
      f.policy.named.add("tools.thread_orchestration");
      registry.setMessagingAgentToolService({
        handlePwrAgentMessagingRequest: vi.fn(), checkDynamicToolPermission: vi.fn(),
        authorizeRetainedTool: (context, check) => f.controller.authorizeRetainedTool(context, check),
      });
      await client.emit({ method: "turn/started",
        params: { threadId: thread.threadId, turnId: "request", turn: { id: "request" } } });
      await overlay.upsertThreadMessageOrigin!({ ...thread, messageId: buildTurnUserMessageOriginId("request"),
        origin: { kind: "agent", causalMessagingSource: f.source.ref } });
      const [first, second] = await Promise.all([start("first"), start("second")]);
      expect(first).toMatchObject({ success: true });
      expect(second).toEqual(first);
      expect(await start("changed", "wait")).toMatchObject({ success: false });
      f.policy.named.clear();
      expect(await start("revoked")).toMatchObject({
        success: false, contentItems: [{ type: "inputText", text: expect.stringContaining("tools.thread_orchestration") }],
      });
      await client.emit(completed("request"));
      await vi.waitFor(() => expect(readReviewAutoFixStatus(thread).armedTurnIds).toEqual([reviewTurnId]));
      expect(startReview).toHaveBeenCalledTimes(1);
      await client.emit(findings);
      await client.emit(completed(reviewTurnId));
      const messageId = buildTurnUserMessageOriginId("repair");
      await vi.waitFor(async () => {
        const origins = await overlay.readThreadMessageOrigins!({ ...thread, messageIds: [messageId] });
        expect(origins[messageId]).toMatchObject({ kind: "pwragent", reviewAutoFix: { findingCount: 1 } });
        expect(origins[messageId]?.operatorApproved).toBeUndefined();
      });
      expect(client.startTurnCalls).toHaveLength(1);
      expect(client.startTurnCalls[0]).toMatchObject({ approvalPolicy: "on-request", sandbox: "workspace-write" });
      expect(await registry.readCausalMessagingContext({ ...thread, turnId: "repair" })).toEqual({});
      await client.emit(completed("repair"));
    } finally {
      resetThreadTodoServiceForTests();
      resetReviewAutoFixArmingForTests();
      await registry.close();
      await f.close();
    }
  });

  it("marks a lower review fix as repair work as soon as the queue claims it", async () => {
    const client = new MockBackendClient({ startTurnResults: [{ threadId: thread.threadId, turnId: "review-fix" }] });
    const registry = createDesktopBackendRegistry({
      codexClient: client, overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
    });
    const preparing = createDeferred<void>();
    const resume = createDeferred<void>();
    vi.spyOn(registry, "assertThreadCodexInferenceAvailable").mockImplementationOnce(async () => {
      preparing.resolve();
      await resume.promise;
    });
    const start = registry.submitTurnIfIdle({
      ...thread, origin: "automation", input: [{ type: "text", text: "Fix the review" }],
      messageOrigin: { kind: "pwragent", reviewAutoFix: { reviewId: "review", findingCount: 1 } },
    });
    try {
      await Promise.race([preparing.promise, start]);
      expect(client.startTurnCalls).toHaveLength(0);
      expect(registry.getQueuedTurnsForThread(thread)).toEqual([]);
      expect(await registry.stackRepairActive(thread)).toBe(true);
      resume.resolve();
      await expect(start).resolves.toMatchObject({ status: "started" });
      await client.emit(completed("review-fix"));
      expect(await registry.stackRepairActive(thread)).toBe(false);
    } finally {
      resume.resolve();
      await Promise.allSettled([start]);
      await registry.close();
    }
  });

  it.each([
    { provenance: "with captured PRs", capturedTargets: true },
    { provenance: "without captured PRs", capturedTargets: false },
  ])("keeps a waiting review $provenance from becoming its own prerequisite", async ({ capturedTargets }) => {
    const registry = createDesktopBackendRegistry({
      codexClient: new MockBackendClient({}), overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
    });
    try {
      const prs = [1, 2].map((number) => ({
        provider: "github.com", org: "fixture", repo: "stack", number,
        url: `https://github.com/fixture/stack/pull/${number}`,
      }));
      // The dispatcher publishes the queued card before testing the gate.
      // Nothing has been admitted to the turn queue yet.
      const review = { ...thread, ...(capturedTargets ? {
        context: { workspacePath: "/repo", pullRequest: prs[0], pullRequests: prs },
      } : {}) };
      getReviewAutoFixRuns().record(review, "review-of-stack", { kind: "queue", status: "held", at: 1 });
      const repair = await registry.stackRepairActive(thread);
      const layers = prs.map((pr) => ({
        branch: `layer-${pr.number}`, pullRequest: pr, number: pr.number,
        health: "in_sync" as const, checks: "passing" as const, conflict: false, repair,
      }));
      const gates = stackAutomationGates(layers);
      expect(layers.map((layer, index) => stackDispatchBlock({ ...layer, ...gates[index] })))
        .toEqual([undefined, undefined]);
    } finally {
      resetReviewAutoFixArmingForTests();
      await registry.close();
    }
  });

  // Model: an armed review and its fix occupy consecutive turns. Other
  // messages wait in their admission order, including guidance that can steer.
  async function checkHandoff(
    deliveries: readonly ("message" | "guidance")[],
    pause: "admission" | "result delivery" | "refusal",
    steerDuringFix = false,
  ): Promise<void> {
    const temp = createTempStateDb("pwragent-review-handoff-");
    db = StateDb.open(temp.dbPath);
    const client = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "turn/steer", "review/start"] },
      startTurnResults: Array.from({ length: deliveries.length + 1 }, (_, index) => ({
        threadId: thread.threadId, turnId: `next-${index}`,
      })),
    });
    const registry = createDesktopBackendRegistry({
      codexClient: client, overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
    });
    const entered = createDeferred<void>();
    const resume = createDeferred<void>();
    const firstStarted = createDeferred<void>();
    const secondStarted = createDeferred<void>();
    let result: Promise<void> | undefined;
    let terminal: Promise<void> | undefined;
    let autoFixSubmission: Promise<unknown> | undefined;
    try {
      if (pause === "result delivery") {
        registry.onEvent(async ({ notification }) => {
          if (notification.method !== "item/completed") return;
          entered.resolve();
          await resume.promise;
        });
      }
      installThreadTodoRuntime({
        registry, broadcast: () => {}, listProjects: async () => [], readDefaultMergeMethod: () => "squash",
        feed: { loadOwners: async () => [], managedThreadKeys: () => new Set(), onDelta: () => {} },
      });
      registry.onEvent(({ notification }) => {
        if (notification.method !== "thread/turnQueue/updated" || notification.params.status !== "started") return;
        if (notification.params.turnId === "next-0") firstStarted.resolve();
        if (notification.params.turnId === "next-1") secondStarted.resolve();
      });
      await registry.startReview({ ...thread, target: { type: "uncommittedChanges" }, afterReview: "auto-fix" });
      for (const [index, delivery] of deliveries.entries()) {
        const input = [{ type: "text" as const, text: `Follow-up ${index}` }];
        if (delivery === "guidance") await registry.submitThreadReply({ ...thread, input });
        else await registry.submitTurn({ ...thread, input });
      }
      const submit = registry.submitTurn.bind(registry);
      vi.spyOn(registry, "submitTurn").mockImplementation((...args) => {
        const pending = submit(...args);
        if (args[0].messageOrigin?.reviewAutoFix) autoFixSubmission = pending;
        return pending;
      });
      if (pause !== "result delivery") {
        const assertInference = registry.assertThreadCodexInferenceAvailable.bind(registry);
        vi.spyOn(registry, "assertThreadCodexInferenceAvailable").mockImplementationOnce(async (params) => {
          entered.resolve();
          await resume.promise;
          if (pause === "refusal") throw new Error("Fix admission refused");
          await assertInference(params);
        });
      }
      result = client.emit(findings);
      await entered.promise;
      terminal = client.emit(completed(reviewTurnId));
      if (pause !== "result delivery") await terminal;
      else await new Promise<void>((resolve) => setImmediate(resolve));
      resume.resolve();
      await Promise.all([result, terminal]);
      expect(autoFixSubmission).toBeDefined();
      if (pause === "refusal") {
        await expect(autoFixSubmission).rejects.toThrow("Fix admission refused");
        await firstStarted.promise;
        expect(client.startTurnCalls[0]?.input[0]).toMatchObject({ text: "Follow-up 0" });
        expect(Object.values(readReviewAutoFixStatus(thread).runs)[0]).toMatchObject({
          phase: "failed", reason: "Fix admission refused",
        });
        return;
      }
      await autoFixSubmission;

      await firstStarted.promise;
      expect(client.startTurnCalls).toHaveLength(1);
      expect(client.startTurnCalls[0]?.input[0]).toMatchObject({ text: expect.stringContaining("Preserve the draft") });
      expect(client.lastSteerTurnParams).toBeUndefined();
      expect(Object.values(readReviewAutoFixStatus(thread).runs)[0]?.phase).toBe("running");
      if (steerDuringFix) {
        // The provider's stale-target rejection must reach the held fallback.
        vi.spyOn(client, "steerTurn").mockRejectedValueOnce(new Error("expected active turn id turn-review-1, found next-0"));
        await expect(registry.steerTurn({
          ...thread, expectedTurnId: reviewTurnId, requestId: "stale-steer",
          input: [{ type: "text", text: "Guidance for the finished review" }],
        })).rejects.toThrow("expected active turn id turn-review-1, found next-0");
        const steered = await registry.steerTurn({
          ...thread, expectedTurnId: "next-0", requestId: "operator-steer",
          input: [{ type: "text", text: "New guidance" }],
        });
        expect(steered).toMatchObject({ disposition: "queued" });
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(client.lastSteerTurnParams).toBeUndefined();
      expect(registry.getQueuedTurnsForThread(thread).map((entry) => entry.displayText)).toEqual([
        ...deliveries.map((_, index) => `Follow-up ${index}`),
        ...(steerDuringFix ? ["New guidance"] : []),
      ]);

      await client.emit(completed("next-0"));
      await secondStarted.promise;
      expect(client.startTurnCalls[1]?.input[0]).toMatchObject({ text: "Follow-up 0" });
    } finally {
      resume.resolve();
      await Promise.allSettled([result, terminal, autoFixSubmission]);
      resetThreadTodoServiceForTests();
      resetReviewAutoFixArmingForTests();
      await registry.close();
      db.close();
      removeTempStateDbDir(temp.tempDir);
    }
  }

  it("runs Auto-fix before an already queued message while fix admission is pending", async () => {
    await checkHandoff(["message"], "admission");
  });

  it("preserves the arm when terminal delivery overlaps the earlier result", async () => {
    await checkHandoff(["message"], "result delivery");
  });

  it("queues a steer targeted at the running fix", async () => {
    await checkHandoff(["guidance"], "admission", true);
  });

  it("releases the queue after a refused fix admission", async () => {
    await checkHandoff(["message"], "refusal");
  });

  it("preserves Auto-fix handoff precedence and does not strand when readReviewStackHold and Codex idle-before-completed run", async () => {
    const temp = createTempStateDb("pwragent-review-handoff-stack-");
    db = StateDb.open(temp.dbPath);
    const client = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "turn/steer", "review/start"] },
      startTurnResults: [
        { threadId: thread.threadId, turnId: "fix-0" },
        { threadId: thread.threadId, turnId: "followup-1" },
      ],
    });
    const registry = createDesktopBackendRegistry({
      codexClient: client, overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
    });
    const firstStarted = createDeferred<void>();
    const secondStarted = createDeferred<void>();
    let holdCalls = 0;
    const holdGate = createDeferred<void>();
    try {
      installThreadTodoRuntime({
        registry,
        broadcast: () => {},
        listProjects: async () => [],
        readDefaultMergeMethod: () => "squash",
        readReviewStackHold: async () => {
          holdCalls++;
          // Keep the initial check in flight across thread/status/changed(idle) and turn/completed.
          if (holdCalls === 1) await holdGate.promise;
          return undefined;
        },
        feed: { loadOwners: async () => [], managedThreadKeys: () => new Set(), onDelta: () => {} },
      });
      registry.onEvent(({ notification }) => {
        if (notification.method !== "thread/turnQueue/updated" || notification.params.status !== "started") return;
        if (notification.params.turnId === "fix-0") firstStarted.resolve();
        if (notification.params.turnId === "followup-1") secondStarted.resolve();
      });

      await registry.startReview({ ...thread, target: { type: "uncommittedChanges" }, afterReview: "auto-fix" });
      await registry.submitTurn({ ...thread, input: [{ type: "text", text: "Follow-up 0" }] });

      await client.emit(findings);
      // Real Codex sequence: status=idle right before turn/completed while stack check is still running.
      await client.emit({
        method: "thread/status/changed",
        params: { threadId: thread.threadId, status: { type: "idle" } },
      });
      await client.emit(completed(reviewTurnId));
      holdGate.resolve();

      await firstStarted.promise;
      expect(client.startTurnCalls).toHaveLength(1);
      expect(client.startTurnCalls[0]?.input[0]).toMatchObject({ text: expect.stringContaining("Preserve the draft") });
      expect(Object.values(readReviewAutoFixStatus(thread).runs)[0]?.phase).toBe("running");
      expect(await registry.stackRepairActive(thread)).toBe(true);

      await client.emit(completed("fix-0"));
      await secondStarted.promise;
      expect(client.startTurnCalls[1]?.input[0]).toMatchObject({ text: "Follow-up 0" });
      expect(await registry.stackRepairActive(thread)).toBe(false);
    } finally {
      holdGate.resolve();
      resetThreadTodoServiceForTests();
      resetReviewAutoFixArmingForTests();
      await registry.close();
      db.close();
      removeTempStateDbDir(temp.tempDir);
    }
  });

  it("matches an armed Codex review when exitedReviewMode carries Codex's mismatched inner turn id", async () => {
    const temp = createTempStateDb("pwragent-review-handoff-inner-");
    db = StateDb.open(temp.dbPath);
    const client = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "turn/steer", "review/start"] },
      startTurnResults: [{ threadId: thread.threadId, turnId: "fix-inner-0" }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient: client, overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
    });
    const fixStarted = createDeferred<void>();
    try {
      installThreadTodoRuntime({
        registry,
        broadcast: () => {},
        listProjects: async () => [],
        readDefaultMergeMethod: () => "squash",
        readReviewStackHold: async () => undefined,
        feed: { loadOwners: async () => [], managedThreadKeys: () => new Set(), onDelta: () => {} },
      });
      const observedReviewItems: Array<{ type: string; relatedReviewTurnId?: string; reviewer?: unknown }> = [];
      let terminalRelatedReviewTurnId: string | undefined;
      registry.onEvent((event) => {
        const { notification } = event;
        if (notification.method === "item/completed") {
          const item = notification.params.item as { type?: string; data?: { reviewer?: unknown } } | undefined;
          if (item?.type === "enteredReviewMode" || item?.type === "exitedReviewMode") {
            observedReviewItems.push({
              type: item.type,
              relatedReviewTurnId: event.relatedReviewTurnId,
              reviewer: item.data?.reviewer,
            });
          }
        }
        if (notification.method === "turn/completed" && notification.params.turnId === "turn-inner-mismatched") {
          terminalRelatedReviewTurnId = event.relatedReviewTurnId;
        }
        if (notification.method === "thread/turnQueue/updated"
          && notification.params.status === "started"
          && notification.params.turnId === "fix-inner-0") {
          fixStarted.resolve();
        }
      });

      const reviewStart = client.startReview.bind(client);
      vi.spyOn(client, "startReview").mockImplementationOnce(async (params) => {
        await client.emit({
          method: "turn/started",
          params: { threadId: thread.threadId, turn: { id: "turn-inner-mismatched", status: "inProgress" } },
        });
        return await reviewStart(params);
      });

      await registry.startReview({ ...thread, target: { type: "uncommittedChanges" }, afterReview: "auto-fix" });
      await client.emit({
        method: "item/completed",
        params: {
          threadId: thread.threadId,
          turnId: "turn-inner-mismatched",
          item: {
            id: "review-enter-inner",
            type: "enteredReviewMode",
            review: "Reviewing uncommitted changes",
          },
        },
      });
      await client.emit({
        ...findings,
        params: { ...findings.params, turnId: "turn-inner-mismatched" },
      });
      await client.emit(completed("turn-inner-mismatched"));

      await fixStarted.promise;
      // relatedReviewTurnId is terminal-only: review item/completed events must
      // never carry it (which would prematurely retire live renderer entries),
      // while still receiving runtime metadata and terminal correlation.
      expect(observedReviewItems).toHaveLength(2);
      for (const item of observedReviewItems) {
        expect(item.relatedReviewTurnId).toBeUndefined();
        expect(item.reviewer).toBeDefined();
      }
      expect(terminalRelatedReviewTurnId).toBe(reviewTurnId);
      expect(client.startTurnCalls).toHaveLength(1);
      expect(client.startTurnCalls[0]?.input[0]).toMatchObject({ text: expect.stringContaining("Preserve the draft") });
      expect(readReviewAutoFixStatus(thread).armedTurnIds).toEqual([]);
    } finally {
      resetThreadTodoServiceForTests();
      resetReviewAutoFixArmingForTests();
      await registry.close();
      db.close();
      removeTempStateDbDir(temp.tempDir);
    }
  });

  it.each(["ordinary", "ordered"] as const)(
    "preserves review FIFO when a second request arrives during %s terminal delivery",
    async (delivery) => {
      const client = new MockBackendClient({
        initializeResult: { methods: ["turn/start", "review/start"] },
        startTurnResults: [{ threadId: thread.threadId, turnId: "author" }],
      });
      const registry = createDesktopBackendRegistry({
        codexClient: client, overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
      });
      const targets = ["a", "b"].map(char => ({ type: "commit" as const, sha: char.repeat(40), title: null }));
      const submit = (index: number) => registry.submitReview({
        ...thread, target: targets[index]!, idempotencyKey: `review-${index}`,
      });
      const starts = vi.spyOn(client, "startReview")
        .mockResolvedValueOnce({ threadId: thread.threadId, reviewThreadId: thread.threadId, turnId: "first" })
        .mockResolvedValueOnce({ threadId: thread.threadId, reviewThreadId: thread.threadId, turnId: "second" });
      const first = createDeferred<void>();
      const second = createDeferred<void>();
      let later: Awaited<ReturnType<typeof submit>> | undefined;
      registry.onEvent(async ({ notification }) => {
        if (notification.method === "turn/completed" && notification.params.turnId === "author") {
          // Hold delivery until the new request is admitted, before afterDelivery can run.
          later = await submit(1);
        }
        if (notification.method === "thread/reviewStart/updated" && notification.params.status === "started") {
          if (notification.params.reviewTurnId === "first") first.resolve();
          if (notification.params.reviewTurnId === "second") second.resolve();
        }
      });
      try {
        await registry.submitTurn({ ...thread, input: [{ type: "text", text: "Author" }] });
        expect(await submit(0)).toMatchObject({ status: "scheduled", invokingTurnId: "author" });
        if (delivery === "ordered") installCommandCleanup(registry, "author");
        await client.emit({ method: "thread/status/changed", params: { threadId: thread.threadId, status: { type: "idle" } } });
        await client.emit(completed("author"));
        expect(later).toMatchObject({ status: "scheduled" });
        await first.promise;
        expect(starts.mock.calls.map(([request]) => request.target)).toEqual(targets.slice(0, 1));
        await client.emit(completed("first"));
        await second.promise;
        expect(starts.mock.calls.map(([request]) => request.target)).toEqual(targets);
        await client.emit(completed("second"));
        expect(registry.isThreadTurnOccupied(thread)).toBe(false);
      } finally {
        resetReviewAutoFixArmingForTests();
        await registry.close();
      }
    },
  );

  it.each(["completed", "cancelled"] as const)("settles the next review when its predecessor is %s before start acknowledgement", async (outcome) => {
    const client = new MockBackendClient({
      initializeResult: { methods: ["turn/start", "review/start"] },
      startTurnResults: [{ threadId: thread.threadId, turnId: "author" }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient: client, overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
    });
    const notices: unknown[] = [];
    registry.onEvent(({ notification }) => {
      if (notification.method === "thread/reviewStart/updated") notices.push(notification.params.status);
    });
    const starts = vi.spyOn(client, "startReview").mockImplementationOnce(async () => {
      await client.emit(outcome === "completed" ? completed("first") : {
        method: "turn/cancelled",
        params: { threadId: thread.threadId, turnId: "first", turn: { id: "first", status: "cancelled" } },
      });
      return { threadId: thread.threadId, reviewThreadId: thread.threadId, turnId: "first" };
    }).mockResolvedValueOnce({ threadId: thread.threadId, reviewThreadId: thread.threadId, turnId: "second" });
    try {
      await registry.submitTurn({ ...thread, input: [{ type: "text", text: "Author" }] });
      for (const key of ["first", "second"]) {
        expect(await registry.submitReview({
          ...thread, idempotencyKey: key, target: { type: "uncommittedChanges" },
        })).toMatchObject({ status: "scheduled" });
      }
      await client.emit(completed("author"));
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(notices).toEqual(["started", outcome === "completed" ? "started" : "cancelled"]);
      expect(starts).toHaveBeenCalledTimes(outcome === "completed" ? 2 : 1);
      if (outcome === "completed") await client.emit(completed("second"));
      expect(registry.isThreadTurnOccupied(thread)).toBe(false);
    } finally {
      resetReviewAutoFixArmingForTests();
      await registry.close();
    }
  });

  it("releases a scheduled managed review, Auto-fix and the FIFO after ordered command cleanup", async () => {
    const temp = createTempStateDb("pwragent-review-cleanup-");
    db = StateDb.open(temp.dbPath);
    const child = "review-child";
    const client = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start"] },
      startThreadResult: { threadId: child },
      models: [{ id: "gpt-6.1-terra", label: "Terra", current: true, supportsReasoning: true }],
      startTurnResults: [
        { threadId: thread.threadId, turnId: "author" },
        { threadId: child, turnId: reviewTurnId },
        { threadId: thread.threadId, turnId: "fix" },
        { threadId: thread.threadId, turnId: "follow-up" },
      ],
    });
    const registry = createDesktopBackendRegistry({
      codexClient: client, overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
    });
    const events: string[] = [];
    const reviewStarted = createDeferred<void>();
    const fixStarted = createDeferred<void>();
    const followUpStarted = createDeferred<void>();
    try {
      installThreadTodoRuntime({
        registry, broadcast: () => {}, listProjects: async () => [], readDefaultMergeMethod: () => "squash",
        readReviewStackHold: async () => undefined,
        feed: { loadOwners: async () => [], managedThreadKeys: () => new Set(), onDelta: () => {} },
      });
      registry.onEvent(({ notification }) => {
        if (notification.method === "turn/completed" && notification.params.turnId === "author") events.push("author");
        if (notification.method === "turn/started" && notification.params.threadId === thread.threadId
          && notification.params.turnId === reviewTurnId) {
          events.push("review");
          reviewStarted.resolve();
        }
        if (notification.method !== "thread/turnQueue/updated" || notification.params.status !== "started") return;
        if (notification.params.turnId === "fix") fixStarted.resolve();
        if (notification.params.turnId === "follow-up") followUpStarted.resolve();
      });
      await registry.submitTurn({ ...thread, input: [{ type: "text", text: "Author" }] });
      expect(await registry.submitReview({
        ...thread, model: "gpt-6.1-terra", runMode: "pwragent-sub-agent",
        target: { type: "uncommittedChanges" }, afterReview: "auto-fix",
      })).toMatchObject({ status: "scheduled", invokingTurnId: "author" });
      const cleanup = installCommandCleanup(registry, "author");
      await client.emit({ method: "thread/status/changed", params: { threadId: thread.threadId, status: { type: "idle" } } });
      await client.emit(completed("author"));
      expect(cleanup).toHaveBeenCalledOnce();
      // A message admitted between the terminal and the deferred start must wait.
      await registry.submitTurn({ ...thread, input: [{ type: "text", text: "Follow-up" }] });
      await reviewStarted.promise;
      expect(events).toEqual(["author", "review"]);
      expect(registry.getActiveTurnForThread(thread)?.turnId).toBe(reviewTurnId);
      await client.emit({
        method: "item/completed",
        params: { threadId: child, turnId: reviewTurnId, item: {
          id: "report", type: "agentMessage", text: JSON.stringify(findings.params.item.reviewOutput),
        } },
      });
      await client.emit(completed(reviewTurnId, child));
      await fixStarted.promise;
      expect(client.startTurnCalls[2]?.input[0]).toMatchObject({ text: expect.stringContaining("Preserve the draft") });
      await client.emit(completed("fix"));
      await followUpStarted.promise;
      expect(client.startTurnCalls[3]?.input[0]).toMatchObject({ text: "Follow-up" });
      await client.emit(completed("follow-up"));
      expect(registry.isThreadTurnOccupied(thread)).toBe(false);
      expect(registry.getQueuedTurnsForThread(thread)).toEqual([]);
    } finally {
      resetThreadTodoServiceForTests();
      resetReviewAutoFixArmingForTests();
      await registry.close();
      db.close();
      removeTempStateDbDir(temp.tempDir);
    }
  });

  // A terminal may start another review, whose synthetic turn/started event
  // is itself delivered on the parent thread. The terminal and start must
  // both settle even when delivery of the first review's result overlaps.
  async function checkScheduledReview(overlap: boolean, cleanup = false): Promise<void> {
    const client = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start", "review/start"] },
      startThreadResult: { threadId: "review-child" },
    });
    const registry = createDesktopBackendRegistry({
      codexClient: client, overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
    });
    const resultEntered = createDeferred<void>();
    const releaseResult = createDeferred<void>();
    const scheduledStarted = createDeferred<void>();
    const delivered: string[] = [];
    registry.onEvent(async ({ notification }) => {
      if (notification.method === "item/completed" && notification.params.turnId === reviewTurnId) {
        resultEntered.resolve();
        await releaseResult.promise;
        delivered.push("result");
      }
      if (notification.method === "turn/completed" && notification.params.turnId === reviewTurnId) {
        delivered.push("terminal");
      }
      if (notification.method === "thread/reviewStart/updated" && notification.params.status === "started") {
        scheduledStarted.resolve();
      }
    });
    try {
      const request = { ...thread, target: { type: "uncommittedChanges" as const } };
      await registry.startReview(request);
      expect(await registry.submitReview({ ...request, runMode: "pwragent-sub-agent" }))
        .toMatchObject({ status: "scheduled", invokingTurnId: reviewTurnId });
      const result = client.emit(findings);
      await resultEntered.promise;
      if (!overlap) {
        releaseResult.resolve();
        await result;
      }
      if (cleanup) installCommandCleanup(registry, reviewTurnId);
      const terminal = client.emit(completed(reviewTurnId));
      if (overlap) await new Promise<void>((resolve) => setImmediate(resolve));
      releaseResult.resolve();
      await Promise.all([result, terminal, scheduledStarted.promise]);
      expect(delivered).toEqual(["result", "terminal"]);
      expect(client.startTurnCalls).toHaveLength(1);
    } finally {
      releaseResult.resolve();
      resetReviewAutoFixArmingForTests();
      await registry.close();
    }
  }

  it("starts a scheduled managed review after an overlapping result and terminal", async () => {
    await checkScheduledReview(true);
  });

  it("settles both reviews across overlapping and consecutive deliveries", async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.boolean(), checkScheduledReview), { numRuns: 8 });
  });

  it("gives the review and fix consecutive turns across queued messages and guidance", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.constantFrom("message", "guidance"), { minLength: 1, maxLength: 4 }),
      fc.constantFrom("admission", "result delivery"),
      (deliveries, pause) => checkHandoff(deliveries, pause),
    ), { numRuns: 15 });
  }, 15_000);
});
