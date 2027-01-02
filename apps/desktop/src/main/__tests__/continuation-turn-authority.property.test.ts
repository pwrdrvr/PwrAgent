import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openResourceCheckoutStore } from "@pwragent/sqlite-storage/resource-checkout-store";
import type {
  AppServerPendingRequestNotification, AppServerThreadEntry, AppServerThreadMessageOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadGoalView } from "@pwragent/shared/contracts/thread-goal";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { StartReviewRequest } from "@pwragent/shared/contracts/agent";
import { createResourceCheckoutToolHandler } from "../agent-tools/pwragent-resource-checkout-agent-tools";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import * as registryModule from "../app-server/backend-registry";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { initializeDesktopAppServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { createRegistryAutoCompactionMonitor } from "../app-server/thread-auto-compaction-monitor";
import { createRegistryTurnRecoveryController } from "../app-server/thread-turn-recovery-controller";
import { ReviewAutoFixArming, ReviewAutoFixDispatcher } from "../thread-reviews/review-auto-fix";
import * as federationMessagingTools from "../federation/federation-messaging-tools";
import * as ownerAccess from "../federation/owner-access";
import { createContinuationHandoffBackend } from "../federation/thread-continuation-handoff-backend";
import { DesktopMessagingRuntime } from "../messaging/messaging-runtime";
import { DesktopResourceCheckoutService } from "../resource-checkouts/resource-checkout-service";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { RestartContinuationStore } from "../state/restart-continuation-store";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { messagingAccessHarness } from "./fixtures/messaging-access-harness";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { MockBackendClient } from "./helpers/backend-registry-fixture";

/**
 * Rule: a turn PwrAgent starts to carry on an earlier turn's work acts for
 * whoever that turn acted for. A contact keeps their limits, an ambiguous turn
 * stays refused, and the local operator's work stays unrestricted. Only a
 * fresh request changes who the thread acts for. Work an agent registers for
 * later, and turns a provider starts by itself, follow the same rule from the
 * turn that registered or scheduled them.
 */
const text = (value: string) => [{ type: "text" as const, text: value }];
const log = { info: () => {}, warn: () => {} };

let root: string;
let messaging: Awaited<ReturnType<typeof messagingAccessHarness>>;
let overlay: SqliteOverlayStore;
let codexClient: MockBackendClient;
let registry: DesktopBackendRegistry;
let checkouts: DesktopResourceCheckoutService;
let sequence = 0;
const databases: StateDb[] = [];
/** The goal Codex keeps across launches. */
let savedGoal: ThreadGoalView | null = null;
/** What a read of each thread returns: one entry per turn, oldest first. */
const transcripts = new Map<string, AppServerThreadEntry[]>();

/** Summaries still waiting for their turn when a test moves on. */
const handoffs: { abort: AbortController; summary: Promise<unknown> }[] = [];

/** A registry on the same profile database, as one app launch creates it. */
function launch() {
  codexClient = Object.assign(new MockBackendClient({ initializeResult: { methods: ["turn/start", "turn/steer"] } }), {
    readThreadGoal: async () => savedGoal,
    setThreadGoal: async ({ threadId, status, objective }: { threadId: string; status?: ThreadGoalView["status"] | null; objective?: string | null }) => (
      savedGoal = {
        ...(savedGoal ?? { threadId, tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: ++sequence, objective: "Ship it" }),
        ...(objective ? { objective, createdAt: ++sequence } : {}), status: status ?? "active", updatedAt: ++sequence,
      }),
    clearThreadGoal: async () => { savedGoal = null; return true; },
  });
  vi.spyOn(codexClient, "startTurn").mockImplementation(async ({ threadId }) => ({ threadId, turnId: `turn-${++sequence}` }));
  vi.spyOn(codexClient, "compactThread").mockImplementation(async ({ threadId }) => (
    { threadId, turnId: `compact-${++sequence}`, itemId: "compact-item" }
  ));
  registry = createDesktopBackendRegistry({
    codexClient, overlayStore: overlay,
    restartContinuationStore: new RestartContinuationStore(messaging.db.raw, { processId: 4_242, processAlive: () => false }),
    restartDispatchPlan: { firstDelayMs: 0, intervalMs: 0, jitterMs: 0, releaseGraceMs: 60_000 },
    runtimeInstanceId: `instance-${++sequence}`,
    resolveLiveProfileRuntimeInstanceIds: () => [],
  });
  vi.spyOn(registry, "readThread").mockImplementation(async ({ backend, threadId }) => ({
    backend, threadId,
    replay: {
      entries: [...transcripts.get(threadId) ?? []], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false },
    },
  }) as unknown as Awaited<ReturnType<DesktopBackendRegistry["readThread"]>>);
  const runtime = new DesktopMessagingRuntime({ config: {}, backendBridge: messaging.backend, adapterFactory: () => [] });
  runtime["controllers"].push(messaging.controller);
  registry.setMessagingAgentToolService(runtime);
  registry.setResourceCheckoutHandler(createResourceCheckoutToolHandler(checkouts), undefined, () => true);
}

beforeEach(async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  root = mkdtempSync(path.join(os.tmpdir(), "pwragent-continuation-authority-"));
  messaging = await messagingAccessHarness("telegram", true);
  // The contact may reply and nothing else: no tools.thread_orchestration.
  messaging.policy.named = new Set(["message.reply"]);
  messaging.controllerOptions.adapter.retainedSourceConnectionId = () => "fixture-connection";
  messaging.controllerOptions.adapter.authorizeRetainedSource = async () => true;
  overlay = new SqliteOverlayStore(messaging.db);
  vi.spyOn(federationMessagingTools, "setFederationMessagingDestinationHandler").mockImplementation(() => {});
  checkouts = new DesktopResourceCheckoutService({
    viewer: { instanceId: "owner", instanceLabel: "Owner", profile: "default", machineId: "host" },
    machineStore: openResourceCheckoutStore(path.join(root, "machine.db"), "host"),
    machineCpuCount: 4, bindings: [],
    requestPeer: async () => { throw new Error("No peers"); },
    warn: () => {},
  });
  transcripts.clear();
  savedGoal = null;
  launch();
});

afterEach(async () => {
  for (const { abort } of handoffs) abort.abort();
  await Promise.all(handoffs.splice(0).map(({ summary }) => summary));
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await registry.close();
  await checkouts.close();
  await messaging.close();
  for (const db of databases.splice(0)) db.close();
  rmSync(root, { recursive: true, force: true });
});

type Turn = { backend: "codex"; threadId: string; turnId: string };
type Actor = "contact" | "unretained" | "operator";
type Authority = "contact" | "ambiguous" | "operator";

const origins: Record<Actor, () => AppServerThreadMessageOrigin | undefined> = {
  contact: () => ({ kind: "messaging", causalMessagingSource: messaging.source.ref }),
  // A provider that authorizes only while the request is live keeps no source.
  unretained: () => ({ kind: "messaging" }),
  operator: () => undefined,
};
const otherContact = (): AppServerThreadMessageOrigin => ({
  kind: "messaging",
  causalMessagingSource: { ...messaging.source.ref, requestId: "other-request", surfaceSelector: "other-topic" },
});

const record = (turn: Turn, id = `message-${turn.turnId}`) => {
  const entries = transcripts.get(turn.threadId) ?? [];
  entries.push({
    type: "message", id, role: "assistant", text: "Done.",
    turn: { id: turn.turnId, status: "completed", completedAt: Date.now() },
  } as AppServerThreadEntry);
  transcripts.set(turn.threadId, entries);
};

async function started(threadId: string, turnId: string): Promise<Turn> {
  await codexClient.emit({
    method: "turn/started", params: { threadId, turnId, turn: { id: turnId, status: "in_progress", startedAt: Date.now() } },
  });
  return { backend: "codex", threadId, turnId };
}

async function request(actor: Actor, threadId = `thread-${++sequence}`, announced = true): Promise<Turn> {
  const messageOrigin = origins[actor]();
  const result = await registry.submitTurn({
    backend: "codex", threadId, input: text("Do the work"), ...(messageOrigin ? { messageOrigin } : {}),
  });
  if (result.status !== "started") throw new Error(`Expected a started turn, got ${result.status}`);
  return announced ? await started(threadId, result.turnId) : { backend: "codex", threadId, turnId: result.turnId };
}

/** Runs `start`, then returns the turn PwrAgent started because of it. */
async function nextTurn(after: Turn, start: () => unknown): Promise<Turn> {
  const starts = vi.mocked(codexClient.startTurn).mock;
  const onThread = () => starts.calls.flatMap(([params], index) => params.threadId === after.threadId ? [index] : []);
  const before = onThread().length;
  await start();
  await vi.waitFor(() => expect(onThread()).toHaveLength(before + 1));
  const { turnId } = await starts.results[onThread()[before]!]!.value as { turnId: string };
  // The registry has bound the turn once it reports it as running.
  await vi.waitFor(() => expect(registry.getActiveTurnForThread(after)?.turnId).toBe(turnId));
  return await started(after.threadId, turnId);
}

/** A tool that needs tools.thread_orchestration and changes nothing. */
async function tool(turn: Turn) {
  const callId = `call-${++sequence}`;
  const response = await codexClient.emitRequest({
    method: "item/tool/call",
    params: {
      threadId: turn.threadId, turnId: turn.turnId, callId, requestId: callId, namespace: "pwragent",
      tool: "resource_checkout_discover", arguments: {},
    },
  } as AppServerPendingRequestNotification) as { success: boolean; contentItems: { text: string }[] };
  return { success: response.success, text: response.contentItems.map((item) => item.text).join("\n") };
}

async function expectAuthority(turn: Turn, authority: Authority) {
  expect(await registry.readCausalMessagingContext(turn)).toEqual({
    contact: { causalMessagingSource: messaging.source.ref }, ambiguous: { causalMessagingAmbiguous: true }, operator: {},
  }[authority]);
  const result = await tool(turn);
  expect(result.success).toBe(authority === "operator");
  if (authority === "contact") expect(result.text).toContain("tools.thread_orchestration");
  if (authority === "ambiguous") expect(result.text).toContain("cannot resolve a single authorization source");
}

async function end(turn: Turn, method: "turn/completed" | "turn/failed" = "turn/completed", entryId?: string) {
  record(turn, entryId);
  const error = { message: "503 Service Unavailable", httpStatusCode: 503 };
  await codexClient.emit({
    method,
    params: {
      threadId: turn.threadId, turnId: turn.turnId,
      turn: { id: turn.turnId, ...(method === "turn/failed" ? { status: "failed", error } : { status: "completed" }) },
    },
  } as never);
}

/** The recovery controller, with its retry timer under the test's control. */
async function withRecovery(run: (controls: {
  controller: ReturnType<typeof createRegistryTurnRecoveryController>; fire: () => Promise<void>;
}) => Promise<Turn>): Promise<Turn> {
  const timers: (() => void)[] = [];
  const controller = createRegistryTurnRecoveryController({
    registry, log, random: () => 0,
    resolveSettings: () => ({ transientErrorAutoRetry: true, rateLimitAutoContinue: false }),
    setTimer: (callback) => { timers.push(callback); return callback; },
    clearTimer: () => {},
    now: () => Date.now() + timers.length * 3_600_000,
  });
  controller.start();
  try {
    return await run({ controller, fire: async () => {
      await vi.waitFor(() => expect(timers.length).toBeGreaterThan(0));
      timers.at(-1)!();
    } });
  } finally {
    controller.dispose();
  }
}

const recovery = (turn: Turn) => withRecovery(async ({ fire }) => await nextTurn(turn, async () => {
  await end(turn, "turn/failed");
  await fire();
}));

const operatorRetry = (turn: Turn) => withRecovery(async ({ controller }) => {
  await end(turn, "turn/failed");
  await vi.waitFor(() => expect(controller.readStatus("codex", turn.threadId)).toBeTruthy());
  return await nextTurn(turn, () => controller.control({ backend: "codex", threadId: turn.threadId, action: "retry-now" }));
});

/** Codex compacts between turns in a turn of its own. That turn fails, and a recovery follows. */
const failingCompaction = (announced: boolean) => (turn: Turn) => withRecovery(async ({ fire }) => {
  await end(turn);
  await registry.compactThread({ backend: "codex", threadId: turn.threadId });
  const compaction: Turn = { ...turn, turnId: `compact-${sequence}` };
  if (announced) await started(compaction.threadId, compaction.turnId);
  return await nextTurn(turn, async () => {
    await end(compaction, "turn/failed", "context-compaction-item");
    await fire();
  });
});

const failedCompaction = failingCompaction(true);
/** Its failure is the first event that names the compaction. */
const unannouncedCompaction = failingCompaction(false);

async function compaction(turn: Turn): Promise<Turn> {
  // No Codex turn takes a steered /compact. Everything but that answer is the real registry.
  const steerable = new Proxy(registry, {
    get: (target, key) => {
      if (key === "autoCompactionSupport") return async () => ({ canSteer: true, canStart: "yes" });
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? value.bind(registry) : value;
    },
  });
  const monitor = createRegistryAutoCompactionMonitor({
    registry: steerable, log,
    resolveSavedRules: () => [{ provider: "codex", model: "*", enabled: true, contextWindowTokens: 1_000, compactAtPercent: 50 }],
  });
  monitor.start();
  const steer = vi.spyOn(registry, "steerAutoCompaction");
  try {
    await codexClient.emit({ method: "thread/tokenUsage/updated", params: {
      threadId: turn.threadId, turnId: turn.turnId,
      tokenUsage: { last: { totalTokens: 900 }, total: { totalTokens: 900 }, modelContextWindow: 1_000 },
    } } as never);
    await vi.waitFor(() => expect(steer).toHaveBeenCalled());
    await steer.mock.results[0]!.value;
    return await nextTurn(turn, async () => {
      await codexClient.emit({ method: "thread/compacted", params: { threadId: turn.threadId, turnId: turn.turnId } } as never);
      await end(turn);
    });
  } finally {
    steer.mockRestore();
    monitor.dispose();
  }
}

async function restart(turn: Turn): Promise<Turn> {
  registry.saveRestartContinuations(registry.beginQuietRestart(), Date.now(), true);
  await registry.close();
  record(turn);
  launch();
  return await nextTurn(turn, () => registry.beginRestartContinuationDispatch());
}

async function dependencyNotice(turn: Turn): Promise<Turn> {
  resetAppServerServiceForTests();
  const service = initializeDesktopAppServerService();
  service["ownerNavigationActive"] = true;
  const current = vi.spyOn(registryModule, "getDesktopBackendRegistry").mockImplementation(() => registry);
  const owner = vi.spyOn(ownerAccess, "getThreadOwner").mockReturnValue({ knownLocalInstanceId: () => undefined } as never);
  try {
    await end(turn);
    return await nextTurn(turn, () => service["notifyDependencyPrerequisite"](
      { backend: "codex", threadId: turn.threadId },
      [{ dependencyId: "wait", backend: "codex", threadId: "consumer", conditionIndexes: [0] }],
      { justEnded: true, lookupPeers: false },
    ));
  } finally {
    current.mockRestore();
    owner.mockRestore();
    resetAppServerServiceForTests();
  }
}

async function handoffSummary(turn: Turn): Promise<Turn> {
  await end(turn);
  const abort = new AbortController();
  const backend = createContinuationHandoffBackend({
    registry: () => registry, settle: async () => { throw new Error("The move never completes here."); }, historyDigest: () => "digest",
  });
  const summary = backend.summarize({
    backend: "codex", threadId: turn.threadId, handoffId: `handoff-${++sequence}`, mode: "agent", runningPolicy: "wait",
    signal: abort.signal, onState: () => {},
  }).catch(() => undefined);
  handoffs.push({ abort, summary });
  return await nextTurn(turn, () => {});
}

async function workspaceMove(turn: Turn): Promise<Turn> {
  await end(turn);
  const service = registry["threadWorkspaceService"];
  const now = Date.now();
  const moveId = `move-${++sequence}`;
  service["startPendingThreadWorkspaceMove"]({
    workspaceMoveId: moveId, status: "running", phase: "updating_metadata", direction: "local-to-worktree",
    backend: "codex", threadId: turn.threadId, createdAt: now, updatedAt: now,
    sourceBackend: "codex", sourceThreadId: turn.threadId, sourceTurnId: turn.turnId,
  });
  return await nextTurn(turn, () => service["startWorkspaceMoveContinuation"]({ kind: "failure", moveId, error: new Error("fixture") }));
}

/** Codex reports a goal's progress with the turn that made it. */
const goalReport = (threadId: string, turnId?: string, changes: Partial<ThreadGoalView> = {}) => codexClient.emit({
  method: "thread/goal/updated",
  params: { threadId, ...(turnId ? { turnId } : {}), goal: {
    threadId, objective: "Ship it", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0,
    createdAt: 1, updatedAt: ++sequence, ...changes,
  } },
});

/** The agent sets a goal, and Codex starts the next turn for it without being asked. */
async function goalTurn(turn: Turn): Promise<Turn> {
  await goalReport(turn.threadId, turn.turnId, { createdAt: ++sequence });
  await end(turn);
  const next = await started(turn.threadId, `goal-turn-${++sequence}`);
  // The model finishes the goal, so the next carrier starts from an idle thread.
  await codexClient.emit({ method: "thread/goal/cleared", params: { threadId: turn.threadId } });
  return next;
}

async function decisionBatch(turn: Turn): Promise<Turn> {
  await end(turn);
  return await nextTurn(turn, () => registry.deliverDecisionBatchWakeup({ ...turn, batchId: `batch-${++sequence}`, text: "Batch finished" }));
}

/** A landed review whose repair and next step the real dispatcher sends. */
const reviewed = (findings: boolean, step: string | undefined) => async (turn: Turn): Promise<Turn> => {
  const review = {
    id: `review-${++sequence}`, backend: "codex", threadId: turn.threadId, status: "open", prs: [],
    items: findings ? [{ id: "finding", status: "open", title: "A bug", priority: 1 }] : [],
  } as unknown as ThreadReview;
  const arming = new ReviewAutoFixArming();
  const dispatcher = new ReviewAutoFixDispatcher({
    getReview: () => review, isThreadArchived: () => false, recordRun: () => {},
    submitTurn: (request) => registry.submitTurn(request), submitTurnIfIdle: (request) => registry.submitTurnIfIdle(request),
  });
  try {
    arming.starting(turn, findings ? "auto-fix" : "wait", step, await registry.registeredWorkContext(turn)).accepted("review-turn");
    await end(turn);
    return await nextTurn(turn, () => {
      arming.takeOnCompletion(turn, "review-turn", undefined,
        (text, fix, requestedBy) => dispatcher.onSuccessfulReview(review, "review-turn", text, fix, requestedBy),
        (requestedBy) => dispatcher.onReviewLanded(review.id, turn, "review-turn", requestedBy));
      arming.turnEnded(turn, "review-turn", true);
    });
  } finally {
    dispatcher.dispose();
  }
};
const reviewRepair = reviewed(true, undefined);
const reviewRepairWithStep = reviewed(true, "Then open the PR");
const reviewNextStep = reviewed(false, "Open the PR");

async function reviewStartFailure(turn: Turn): Promise<Turn> {
  const requestedBy = await registry.registeredWorkContext(turn);
  await end(turn);
  return await nextTurn(turn, () => registry["managedReviewService"]["sendReviewStartFailureNotice"]({
    backend: "codex", threadId: turn.threadId, requestedBy,
    failures: [{ error: `No reviewer ${++sequence}`, target: { type: "uncommittedChanges" } }],
  }));
}

const carriers = {
  goalTurn, decisionBatch, reviewRepair, reviewRepairWithStep, reviewNextStep, reviewStartFailure,
  recovery, operatorRetry, failedCompaction, unannouncedCompaction, compaction, restart, dependencyNotice, handoffSummary, workspaceMove,
};
type Carrier = keyof typeof carriers;
const carrierNames = Object.keys(carriers) as Carrier[];

it.each(carrierNames)("acts for whoever the earlier turn acted for: %s", async (carrier) => {
  const limited = await request("contact");
  await expectAuthority(limited, "contact");
  await expectAuthority(await carriers[carrier](limited), "contact");

  const mixed = await request("contact");
  await registry.steerTurn({
    backend: "codex", threadId: mixed.threadId, expectedTurnId: mixed.turnId, requestId: "other", input: text("Also this"),
  }, otherContact());
  await expectAuthority(mixed, "ambiguous");
  await expectAuthority(await carriers[carrier](mixed), "ambiguous");

  // The contact is known to the messaging owner only while that request runs.
  await expectAuthority(await carriers[carrier](await request("unretained")), "ambiguous");

  const local = await request("operator");
  await expectAuthority(local, "operator");
  await expectAuthority(await carriers[carrier](local), "operator");
});

it("lets a contact who has the permission use it in the continuation", async () => {
  messaging.policy.named = new Set(["tools.thread_orchestration"]);
  const turn = await recovery(await request("contact"));
  expect(await tool(turn)).toMatchObject({ success: true });
  // A revoked grant applies to the work already carried on.
  messaging.policy.named = new Set();
  expect(await tool(turn)).toMatchObject({ success: false, text: expect.stringContaining("tools.thread_orchestration") });
});

it("keeps the contact of a turn first named by its end, through a failed compaction", async () => {
  for (const carry of [failedCompaction, unannouncedCompaction]) {
    const local = await request("operator");
    await end(local);
    await expectAuthority(await carry(await request("contact", local.threadId, false)), "contact");
  }
});

it("keeps the contact when an earlier end repeats while the compaction starts", async () => {
  const next = await withRecovery(async ({ fire }) => {
    const turn = await request("contact");
    await end(turn);
    let respond = () => {};
    vi.mocked(codexClient.compactThread).mockImplementationOnce(({ threadId }) => new Promise((resolve) => {
      respond = () => resolve({ threadId, turnId: `compact:${threadId}`, itemId: "compact-item" });
    }));
    const compacting = registry.compactThread({ backend: "codex", threadId: turn.threadId });
    await vi.waitFor(() => expect(codexClient.compactThread).toHaveBeenCalled());
    await end(turn);
    const compaction = await started(turn.threadId, `compact-${++sequence}`);
    respond();
    await compacting;
    return await nextTurn(turn, async () => {
      await end(compaction, "turn/failed", "context-compaction-item");
      await fire();
    });
  });
  await expectAuthority(next, "contact");
});

it("waits for a steer that is still merging into the turn it carries on", async () => {
  const turn = await request("contact");
  const persist = registry["persistThreadMessageOrigin"].bind(registry);
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  const merging = vi.spyOn(registry as unknown as { persistThreadMessageOrigin: typeof persist }, "persistThreadMessageOrigin")
    .mockImplementationOnce(async (params) => { await held; await persist(params); });
  const steered = registry.steerTurn({
    backend: "codex", threadId: turn.threadId, expectedTurnId: turn.turnId, requestId: "late", input: text("Also this"),
  }, otherContact());
  await vi.waitFor(() => expect(merging).toHaveBeenCalled());
  const origin = registry.continuationMessageOrigin({ kind: "pwragent" }, turn);
  await new Promise<void>((resolve) => setImmediate(resolve));
  release();
  await steered;
  expect(await origin).toEqual({ kind: "pwragent", causalMessagingAmbiguous: true });
});

it("keeps another contact's steer out of the turn that repairs a review's findings", async () => {
  const repair = await reviewRepair(await request("contact"));
  const steered = await registry.steerTurn({
    backend: "codex", threadId: repair.threadId, expectedTurnId: repair.turnId, requestId: "during-repair", input: text("Also this"),
  }, otherContact());
  expect(steered.disposition).toBe("queued");
  await expectAuthority(repair, "contact");
});

it("refuses a continuation of a turn it cannot name", async () => {
  expect(await registry.continuationMessageOrigin({ kind: "pwragent" }, { backend: "codex", threadId: "thread" }))
    .toEqual({ kind: "pwragent", causalMessagingAmbiguous: true });
});

// Model: continuations keep the authority, another contact's steer makes it ambiguous, and a new request replaces it.
it("keeps one authority through any chain of continuations (generated)", async () => {
  type Step = Carrier | "steer" | Actor;
  const step: fc.Arbitrary<Step> = fc.constantFrom<Step>(...carrierNames, "steer", "contact", "operator");
  await fc.assert(fc.asyncProperty(
    fc.constantFrom<Actor>("contact", "operator"), fc.array(step, { minLength: 2, maxLength: 5 }),
    async (actor, steps) => {
      let turn = await request(actor);
      let authority: Authority = actor === "contact" ? "contact" : "operator";
      let repairing = false;
      for (const next of steps) {
        // Nothing joins a turn that repairs a review's findings. A steer and a steered /compact both wait for it to end.
        if (repairing && (next === "steer" || next === "compaction")) continue;
        repairing = next === "reviewRepair" || next === "reviewRepairWithStep";
        if (next === "steer") {
          await registry.steerTurn({
            backend: "codex", threadId: turn.threadId, expectedTurnId: turn.turnId, requestId: `steer-${++sequence}`, input: text("Also this"),
          }, otherContact());
          authority = "ambiguous";
        } else if (next in carriers) {
          turn = await carriers[next as Carrier](turn);
        } else {
          await end(turn);
          turn = await request(next as Actor, turn.threadId);
          authority = next === "contact" ? "contact" : "operator";
        }
        await expectAuthority(turn, authority);
      }
    },
  ), { numRuns: 5, examples: [
    ["contact", ["compaction", "recovery", "restart"]],
    ["contact", ["failedCompaction", "dependencyNotice", "operatorRetry"]],
    ["operator", ["unannouncedCompaction", "contact", "unannouncedCompaction", "failedCompaction"]],
    ["operator", ["recovery", "steer", "handoffSummary", "operator", "restart"]],
    ["contact", ["reviewRepair", "goalTurn", "steer", "decisionBatch"]],
  ] });
});

/** Two requesters on one thread. The first one registers the work, and the second writes before it runs. */
const interleavings = (["contact", "operator"] as const).flatMap((first) => ([
  ["goal", first], ["batch", first], ["wake", first], ["reply", first],
] as const));

it.each(interleavings)("keeps a %s with the %s whose turn registered it, whoever wrote since", async (kind, first) => {
  const second = first === "contact" ? "operator" : "contact";
  if (kind === "wake" || kind === "reply") {
    const thread = { backend: "claude" as const, threadId: "claude-thread" };
    await claudeTurn(thread, "scheduling", first);
    await claudeTurn(thread, "later", second);
    await registry["bindSelfStartedTurn"]({ ...thread, turnId: "woken" }, kind === "wake" ? ["scheduling"] : undefined);
    // Nothing names what a turn answers, so it gets the narrowest authority of both.
    await expectClaudeAuthority({ ...thread, turnId: "woken" }, kind === "wake" ? first : "ambiguous");
    return;
  }
  const registering = await request(first);
  if (kind === "goal") await goalReport(registering.threadId, registering.turnId);
  await end(registering);
  const later = await request(second, registering.threadId);
  await expectAuthority(later, second);
  if (kind === "goal") await goalReport(later.threadId, later.turnId);
  await end(later);
  const next = kind === "goal" ? await started(registering.threadId, "goal-turn")
    : await nextTurn(later, () => registry.deliverDecisionBatchWakeup({ ...registering, batchId: "batch", text: "Batch finished" }));
  await expectAuthority(next, first);
});

async function claudeTurn(thread: { backend: "claude"; threadId: string }, turnId: string, actor: Actor) {
  const starting = registry["beginStartingTurnOrigin"]({ ...thread, origin: origins[actor]() });
  registry["bindStartingTurnOrigin"](starting, { threadId: thread.threadId, turnId });
  await registry["persistStartingTurnOrigin"](starting);
}

async function expectClaudeAuthority(turn: { backend: "claude"; threadId: string; turnId: string }, authority: Authority) {
  const denied = await registry["dynamicToolPermissionDenied"]("claude", "thread_orchestration", { ...turn, tool: "resource_checkout_discover" });
  expect(denied).toBe({ contact: "tools.thread_orchestration", ambiguous: "ambiguous_messaging_source", operator: null }[authority]);
}

it("gives a self-started Claude turn to whoever scheduled it", async () => {
  const thread = { backend: "claude" as const, threadId: "claude-thread" };
  const selfStarted = (turnId: string, scheduledBy?: string[]) =>
    registry["claudeBackend"]["options"].onFollowUpTurnStarted!({ threadId: thread.threadId, turnId, ...(scheduledBy ? { scheduledBy } : {}) });
  for (const [actor, authority] of [["operator", "operator"], ["contact", "contact"], ["unretained", "ambiguous"]] as const) {
    await claudeTurn(thread, `turn-of-${actor}`, actor);
    selfStarted(`woken-by-${actor}`, [`turn-of-${actor}`]);
    await expectClaudeAuthority({ ...thread, turnId: `woken-by-${actor}` }, authority);
  }
  // A wake-up that schedules the next one passes its own authority on.
  selfStarted("next", ["woken-by-contact"]);
  await expectClaudeAuthority({ ...thread, turnId: "next" }, "contact");
  // Claude can open the turn first and name what scheduled it before the model runs.
  selfStarted("renamed");
  selfStarted("renamed", ["turn-of-operator"]);
  await expectClaudeAuthority({ ...thread, turnId: "renamed" }, "operator");
  selfStarted("both", ["turn-of-operator", "turn-of-contact"]);
  await expectClaudeAuthority({ ...thread, turnId: "both" }, "ambiguous");
});

it("gives a self-started ACP turn to everyone the thread has worked for", async () => {
  const thread = { backend: "acp:grok" as const, threadId: "grok-thread" };
  const wake = async (turnId: string) => {
    registry["acpBackend"]["options"].onFollowUpTurnStarted!({ ...thread, turnId });
    return await registry.readCausalMessagingContext({ ...thread, turnId });
  };
  for (const [actor, context] of [
    ["operator", {}], ["contact", { causalMessagingAmbiguous: true }], ["operator", { causalMessagingAmbiguous: true }],
  ] as const) {
    registry["dropStartingTurnOrigin"](registry["beginStartingTurnOrigin"]({ ...thread, origin: origins[actor]() }));
    expect(await wake(`woken-${++sequence}`)).toEqual(context);
  }
});

it("holds a self-started turn on a locked thread for whoever scheduled it", async () => {
  const thread = { backend: "claude" as const, threadId: "claude-thread" };
  await claudeTurn(thread, "scheduling", "contact");
  await claudeTurn(thread, "later", "operator");
  await registry.setThreadLock({ ...thread, locked: true }, { source: "operator" });
  await registry["holdBackendSelfStartedTurn"]({ ...thread, prompt: "check", source: "cron", scheduledBy: ["scheduling"] });
  expect([...registry["threadTurnQueue"].iterateQueuedEntries(thread)].map(({ messageOrigin }) => messageOrigin))
    .toEqual([{ kind: "pwragent", causalMessagingSource: messaging.source.ref }]);
});

it("remembers after a restart who set a goal", async () => {
  for (const actor of ["contact", "operator"] as const) {
    const setter = await request(actor);
    const goal = { createdAt: ++sequence };
    await goalReport(setter.threadId, setter.turnId, goal);
    await end(setter);
    const other = await request(actor === "contact" ? "operator" : "contact", setter.threadId);
    await end(other);
    savedGoal = {
      threadId: setter.threadId, objective: "Ship it", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0,
      updatedAt: ++sequence, ...goal,
    };
    await registry.close();
    launch();
    // The first report after the launch names the turn that made progress, not the setter.
    if (actor === "contact") await goalReport(setter.threadId, other.turnId, goal);
    await expectAuthority(await started(setter.threadId, `goal-turn-${++sequence}`), actor);
  }
});

it("keeps a contact's goal theirs when the operator resumes it, and not when the operator sets it", async () => {
  const setter = await request("contact");
  savedGoal = {
    threadId: setter.threadId, objective: "Ship it", status: "paused", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0,
    createdAt: ++sequence, updatedAt: ++sequence,
  };
  await goalReport(setter.threadId, setter.turnId, savedGoal);
  await end(setter);
  const resumed = await nextTurn(setter, () => registry.controlThreadGoal({ threadId: setter.threadId, action: "resume" }));
  await expectAuthority(resumed, "contact");
  await end(resumed);
  const set = await nextTurn(resumed, () => registry.controlThreadGoal({
    threadId: setter.threadId, action: "set", objective: "Ship it", confirmedObjective: "Ship it",
  }));
  await expectAuthority(set, "operator");
  await end(set);
  await end(await request("contact", setter.threadId));
  await expectAuthority(await started(setter.threadId, "goal-turn"), "operator");
});

it("asks Codex for a goal it has not reported since the launch", async () => {
  const setter = await request("contact");
  const goal = { createdAt: ++sequence };
  await goalReport(setter.threadId, setter.turnId, goal);
  await end(setter);
  savedGoal = {
    threadId: setter.threadId, objective: "Ship it", status: "active", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0,
    updatedAt: ++sequence, ...goal,
  };
  await registry.close();
  launch();
  await expectAuthority(await started(setter.threadId, "goal-turn"), "contact");
  // A finished goal starts no turns, so the next turn Codex opens is not the contact's.
  await end({ ...setter, turnId: "goal-turn" });
  savedGoal = { ...savedGoal, status: "complete" };
  await expectAuthority(await started(setter.threadId, "unrelated-turn"), "operator");
});

it("does not take a request that is still starting for the turn a continuation carries on", async () => {
  const turn = await request("operator");
  await end(turn);
  registry["beginStartingTurnOrigin"]({ backend: "codex", threadId: turn.threadId, origin: origins.contact() });
  expect(await registry.continuationMessageOrigin({ kind: "pwragent" }, turn)).toEqual({ kind: "pwragent" });
  // A turn that is calling a tool now is the one starting.
  expect(await registry.readCausalMessagingContext({ ...turn, turnId: "calling" })).toEqual({ causalMessagingSource: origins.contact()!.causalMessagingSource });
});

it("marks work from a live contact ambiguous when the turn has no origin of its own", async () => {
  const thread = { backend: "codex" as const, threadId: `thread-${++sequence}` };
  const starting = registry["beginStartingTurnOrigin"]({ ...thread, turnInputSource: "messaging" });
  registry["bindStartingTurnOrigin"](starting, { threadId: thread.threadId, turnId: "live" });
  expect(await registry.registeredWorkContext({ ...thread, turnId: "live" })).toEqual({ causalMessagingAmbiguous: true });
});

it.each(["contact", "unretained"] as const)("counts a %s who only steered among those an unnamed turn can act for", async (actor) => {
  const thread = { backend: "acp:grok" as const, threadId: "grok-thread" };
  const starting = registry["beginStartingTurnOrigin"]({ ...thread, origin: undefined });
  registry["dropStartingTurnOrigin"](starting);
  await registry["completeSteerTurn"](
    { ...thread, expectedTurnId: "turn", requestId: "steer", input: text("Also this") }, { ...thread, turnId: "turn", disposition: "steered" }, origins[actor](),
  );
  registry["acpBackend"]["options"].onFollowUpTurnStarted!({ ...thread, turnId: "woken" });
  expect(await registry.readCausalMessagingContext({ ...thread, turnId: "woken" })).toEqual({ causalMessagingAmbiguous: true });
});

it("reads who set a goal from the saved record when the operator resumes it after a restart", async () => {
  const setter = await request("contact");
  const goal = { createdAt: ++sequence };
  await goalReport(setter.threadId, setter.turnId, goal);
  await end(setter);
  savedGoal = {
    threadId: setter.threadId, objective: "Ship it", status: "paused", tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0,
    updatedAt: ++sequence, ...goal,
  };
  await registry.close();
  launch();
  // Codex answers the resume before it reports the goal, so only the record names the contact.
  const resumed = await nextTurn(setter, () => registry.controlThreadGoal({ threadId: setter.threadId, action: "resume" }));
  await expectAuthority(resumed, "contact");
});

it.each(["rejected", "answered with its own turn"])("binds a goal turn that opens while another start is %s", async (outcome) => {
  const setter = await request("contact");
  await goalReport(setter.threadId, setter.turnId);
  await end(setter);
  vi.mocked(codexClient.startTurn).mockImplementationOnce(async ({ threadId }) => {
    await started(threadId, "goal-turn");
    if (outcome === "rejected") throw new Error("A turn is already running");
    return { threadId, turnId: "requested-turn" };
  });
  await registry.submitTurn({ backend: "codex", threadId: setter.threadId, input: text("Also this") }).catch(() => undefined);
  await expectAuthority({ ...setter, turnId: "goal-turn" }, "contact");
});

it("does not take a requested turn for the goal's when it opens before its start answers", async () => {
  const setter = await request("contact");
  await goalReport(setter.threadId, setter.turnId);
  await end(setter);
  vi.mocked(codexClient.startTurn).mockImplementationOnce(async ({ threadId }) => {
    await started(threadId, "requested-turn");
    return { threadId, turnId: "requested-turn" };
  });
  await registry.submitTurn({ backend: "codex", threadId: setter.threadId, input: text("Also this") });
  await expectAuthority({ ...setter, turnId: "requested-turn" }, "operator");
});

const steerClaude = (thread: { backend: "claude"; threadId: string }, turnId: string, origin: AppServerThreadMessageOrigin) =>
  registry["completeSteerTurn"](
    { ...thread, expectedTurnId: turnId, requestId: `steer-${++sequence}`, input: text("Also this") },
    { ...thread, turnId, disposition: "steered" }, origin,
  );

it("keeps a steer that joined a self-started turn before its scheduler was named", async () => {
  const thread = { backend: "claude" as const, threadId: "claude-thread" };
  await claudeTurn(thread, "scheduling", "operator");
  await claudeTurn(thread, "earlier", "contact");
  registry["bindSelfStartedTurn"]({ ...thread, turnId: "woken" });
  await steerClaude(thread, "woken", otherContact());
  registry["bindSelfStartedTurn"]({ ...thread, turnId: "woken" }, ["scheduling"]);
  await expectClaudeAuthority({ ...thread, turnId: "woken" }, "ambiguous");
});

it("does not carry on a turn as the operator's after a contact nobody can verify steered it", async () => {
  const thread = { backend: "claude" as const, threadId: "claude-thread" };
  for (const [actor, context] of [["operator", {}], ["contact", { causalMessagingAmbiguous: true }]] as const) {
    await claudeTurn(thread, `turn-of-${actor}`, actor);
    await steerClaude(thread, `turn-of-${actor}`, { kind: "messaging" });
    const turn = { ...thread, turnId: `turn-of-${actor}` };
    // The live turn keeps its own check of whoever is writing in it.
    expect(await registry.readCausalMessagingContext(turn)).toEqual(context);
    expect(await registry.continuationMessageOrigin({ kind: "pwragent" }, turn)).toEqual({ kind: "pwragent", causalMessagingAmbiguous: true });
  }
});

it("writes one row for a contact's self-started turn or goal, and none for the operator's turn", async () => {
  // Only a database on disk has a WAL to measure.
  const db = StateDb.open(path.join(root, "state.db"));
  databases.push(db);
  await registry.close();
  overlay = new SqliteOverlayStore(db);
  launch();
  const thread = { backend: "claude" as const, threadId: "claude-thread" };
  await claudeTurn(thread, "operator-turn", "operator");
  await claudeTurn(thread, "contact-turn", "contact");
  const wake = async (scheduledBy: string) => (await measureSqliteWrites(async () => {
    registry["bindSelfStartedTurn"]({ ...thread, turnId: `woken-${scheduledBy}` }, [scheduledBy]);
    await registry.readCausalMessagingContext({ ...thread, turnId: `woken-${scheduledBy}` });
  })).writes;
  expect((await wake("operator-turn")).commits).toBe(0);
  expectSqliteWriteBudget({
    budgetFile: "self-started-turn-write-budgets.json", scenario: "contact-self-started-turn",
    note: "One turn a provider starts by itself for a contact's work: one origin row, ~1.2 MB/day at 100 such turns a day. The operator's own write nothing.",
    writes: await wake("contact-turn"),
  });
  expectSqliteWriteBudget({
    budgetFile: "self-started-turn-write-budgets.json", scenario: "unverifiable-contact-steers-operator-turn",
    note: "Two steers from a contact nobody can verify later, into one operator turn: one row for the turn. ~1.2 MB/day at 100 such turns a day.",
    writes: (await measureSqliteWrites(async () => {
      for (let steer = 0; steer < 2; steer += 1) await steerClaude(thread, "operator-turn", { kind: "messaging" });
    })).writes,
  });
  const setter = await request("contact");
  expectSqliteWriteBudget({
    budgetFile: "self-started-turn-write-budgets.json", scenario: "goal-set-and-two-progress-reports",
    note: "One Codex goal: one row naming who set it. Progress reports write nothing.",
    writes: (await measureSqliteWrites(async () => {
      for (let report = 0; report < 3; report += 1) await goalReport(setter.threadId, setter.turnId);
      await registry["selfStartedTurns"].goalContext(setter.threadId);
    })).writes,
  });
});

it("saves who asked with a review the agent schedules", async () => {
  messaging.policy.named = new Set(["tools.thread_orchestration"]);
  const schedule = vi.spyOn(registry["managedReviewService"] as unknown as { scheduleReviewStart: (params: { request: StartReviewRequest }) => unknown }, "scheduleReviewStart");
  for (const [actor, requestedBy] of [
    ["contact", { causalMessagingSource: messaging.source.ref }], ["unretained", { causalMessagingAmbiguous: true }], ["operator", undefined],
  ] as const) {
    const turn = await request(actor);
    const callId = `call-${++sequence}`;
    await codexClient.emitRequest({
      method: "item/tool/call",
      params: {
        threadId: turn.threadId, turnId: turn.turnId, callId, requestId: callId, namespace: "pwragent", tool: "start_review",
        arguments: { target: { type: "baseBranch", branch: "main" }, cwd: root, afterReview: "auto-fix", continuation: "Open the PR" },
      },
    } as AppServerPendingRequestNotification);
    expect(schedule).toHaveBeenCalledOnce();
    const { request: scheduled } = schedule.mock.lastCall![0];
    expect(scheduled).toMatchObject({ afterReview: "auto-fix", continuation: "Open the PR" });
    expect(scheduled.requestedBy).toEqual(requestedBy);
    schedule.mockClear();
  }
});

it("marks a local child ambiguous when its contact cannot be verified outside their turn", async () => {
  for (const [actor, context] of [
    ["unretained", { causalMessagingAmbiguous: true }], ["contact", { causalMessagingSource: messaging.source.ref }], ["operator", {}],
  ] as const) {
    const parent = await request(actor);
    const { kind, sourceThread: _sourceThread, ...rest } = await registry.buildAgentMessageOrigin(parent);
    expect([kind, rest]).toEqual(["agent", context]);
  }
});
