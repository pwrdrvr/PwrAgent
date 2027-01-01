import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openResourceCheckoutStore } from "@pwragent/sqlite-storage/resource-checkout-store";
import type {
  AppServerPendingRequestNotification, AppServerThreadEntry, AppServerThreadMessageOrigin,
} from "@pwragent/shared/contracts/normalized-app-server";
import { createResourceCheckoutToolHandler } from "../agent-tools/pwragent-resource-checkout-agent-tools";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import * as registryModule from "../app-server/backend-registry";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { initializeDesktopAppServerService, resetAppServerServiceForTests } from "../app-server/desktop-app-server-service";
import { createRegistryAutoCompactionMonitor } from "../app-server/thread-auto-compaction-monitor";
import { createRegistryTurnRecoveryController } from "../app-server/thread-turn-recovery-controller";
import * as federationMessagingTools from "../federation/federation-messaging-tools";
import * as ownerAccess from "../federation/owner-access";
import { createContinuationHandoffBackend } from "../federation/thread-continuation-handoff-backend";
import { DesktopMessagingRuntime } from "../messaging/messaging-runtime";
import { DesktopResourceCheckoutService } from "../resource-checkouts/resource-checkout-service";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { RestartContinuationStore } from "../state/restart-continuation-store";
import { messagingAccessHarness } from "./fixtures/messaging-access-harness";
import { MockBackendClient } from "./helpers/backend-registry-fixture";

/**
 * Rule: a turn PwrAgent starts to carry on an earlier turn's work acts for
 * whoever that turn acted for. A contact keeps their limits, an ambiguous turn
 * stays refused, and the local operator's work stays unrestricted. Only a
 * fresh request changes who the thread acts for.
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
/** What a read of each thread returns: one entry per turn, oldest first. */
const transcripts = new Map<string, AppServerThreadEntry[]>();

/** Summaries still waiting for their turn when a test moves on. */
const handoffs: { abort: AbortController; summary: Promise<unknown> }[] = [];

/** A registry on the same profile database, as one app launch creates it. */
function launch() {
  codexClient = new MockBackendClient({ initializeResult: { methods: ["turn/start", "turn/steer"] } });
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
  launch();
});

afterEach(async () => {
  for (const { abort } of handoffs) abort.abort();
  await Promise.all(handoffs.splice(0).map(({ summary }) => summary));
  vi.restoreAllMocks();
  await registry.close();
  await checkouts.close();
  await messaging.close();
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

const carriers = {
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
      for (const next of steps) {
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
  ] });
});
