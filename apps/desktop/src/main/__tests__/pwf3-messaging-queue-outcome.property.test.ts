import { writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import {
  transitionQueueNotice,
  type QueueNoticeEvent,
  type QueueNoticeOutcome,
  type QueueNoticeState,
} from "@pwragent/owner-core/queue-notice-lifecycle";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { buildFederatedThreadRef, federatedThreadIdentityKey } from "@pwragent/shared/contracts/federation";
import type { AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import { CONTACT_FULL_ACCESS_REFUSAL } from "@pwragent/shared/messaging-causal-context";
import { MessagingBackendEventRouter } from "../messaging/core/messaging-backend-event-router";
import type { MessagingBackendEventHost } from "../messaging/core/messaging-backend-event-context";
import { contactQueueOutcomeFromReceipt } from "../federation/pwf3-contact-queue-outcomes";
import { network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "t" } as const;
const input = [{ type: "text" as const, text: "Continue" }];
const messaging = {
  platform: "telegram" as const,
  surface: { id: "chat", kind: "dm" as const, title: "Release" },
  actor: { platformUserId: "42", displayName: "Alice", username: "alice" },
};
const source = { ownerId: "profile", requestId: "request", connectionId: "bot", surfaceSelector: "surface" };
const received: AppServerThreadMessageOrigin = {
  kind: "messaging", messaging, causalMessagingSource: { ...source, instanceId: "viewer" },
};

type Network = Awaited<ReturnType<typeof network>>;

function remoteThreadKey() {
  return federatedThreadIdentityKey(buildFederatedThreadRef({
    backend: thread.backend, instanceId: "owner", threadId: thread.threadId,
  }));
}

function emitOwnerQueueUpdate(graph: Network, params: Record<string, unknown>) {
  const event: AgentEvent = {
    backend: thread.backend,
    notification: {
      method: "thread/turnQueue/updated",
      params: { threadId: thread.threadId, origin: "messaging", ...params },
    } as AgentEvent["notification"],
  };
  for (const listener of graph.owner.listeners) listener(event);
}

function noticeBodyFor(outcome: QueueNoticeOutcome) {
  return outcome.status === "started"
    ? "Queued message sent as the next turn."
    : outcome.status === "cancelled"
      ? outcome.reason ?? "Queued message cancelled."
      : "Queued message could not start. Check the thread queue.";
}

function createNoticeHarness() {
  const states = new Map<string, QueueNoticeState<string>>();
  const retirements: Array<{ key: string; entry: string; body: string; outcome: QueueNoticeOutcome }> = [];
  const boundTurns: Array<{ key: string; entry: string; turnId: string }> = [];
  async function applySharedQueueNoticeEvent(key: string, event: QueueNoticeEvent<string>) {
    const transition = transitionQueueNotice(states.get(key), event);
    if (!transition.state) return;
    states.set(key, transition.state);
    if (transition.started) {
      boundTurns.push({ key, entry: transition.started.entry, turnId: transition.started.turnId });
    }
    if (transition.retire) {
      retirements.push({
        key,
        entry: transition.retire.entry,
        body: noticeBodyFor(transition.retire.outcome),
        outcome: transition.retire.outcome,
      });
    }
  }
  const host = {
    applySharedQueueNoticeEvent,
    reconcileQueuedAgentMessagingOrigin: vi.fn(async () => undefined),
    bindingsForAgentTurn: vi.fn(async () => []),
    filterBindingsForChannel: () => [],
    retireAnsweredAsyncQuestionnaires: vi.fn(async () => undefined),
    rememberContextUsageSummary: vi.fn(),
    handleBackendRequestResolved: vi.fn(async () => undefined),
    deliver: vi.fn(async () => undefined),
    newIntentId: (prefix: string) => prefix,
    deliveredThreadNoticeKeys: new Set<string>(),
  } as unknown as MessagingBackendEventHost;
  const router = new MessagingBackendEventRouter({
    store: {
      findActiveBindingsForThread: async () => [],
      revokeDefaultAgentAssignmentsForTarget: async () => undefined,
    } as never,
    now: () => 1_000,
    logger: {},
    host: () => host,
  });
  return { states, retirements, boundTurns, applySharedQueueNoticeEvent, router };
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 1500): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise<void>(resolve => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for peer queue outcome.");
}

async function flush() {
  for (let i = 0; i < 6; i++) await new Promise<void>(resolve => setImmediate(resolve));
}

it.each([false, true])("retires a queued contact notice when the peer starts the turn (routed %s)", async routed => {
  const graph = await network(routed, true);
  const harness = createNoticeHarness();
  graph.viewer.onQueueOutcome(event => { void harness.router.handleBackendEvent(event); });

  const started = await graph.backend.startTurn({ ...thread, input, messageOrigin: received });
  expect(started.queueStatus).toBe("queued");
  const queueEntryId = started.queueEntryId!;
  const key = `${remoteThreadKey()}:${queueEntryId}`;
  await harness.applySharedQueueNoticeEvent(key, { type: "accepted", entry: queueEntryId });
  await harness.applySharedQueueNoticeEvent(key, { type: "noticeReady" });
  expect(harness.retirements).toEqual([]);

  emitOwnerQueueUpdate(graph, { queueEntryId, status: "started", turnId: "turn-2" });
  const retired = await waitFor(() => harness.retirements[0]);
  expect(retired).toEqual({
    key,
    entry: queueEntryId,
    body: "Queued message sent as the next turn.",
    outcome: { status: "started", turnId: "turn-2" },
  });
  expect(harness.boundTurns).toEqual([{ key, entry: queueEntryId, turnId: "turn-2" }]);
  expect(graph.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("retires a queued contact notice when the operator cancels it on the peer (routed %s)", async routed => {
  const graph = await network(routed, true);
  const harness = createNoticeHarness();
  graph.viewer.onQueueOutcome(event => { void harness.router.handleBackendEvent(event); });

  const started = await graph.backend.startTurn({ ...thread, input, messageOrigin: received });
  expect(started.queueStatus).toBe("queued");
  const queueEntryId = started.queueEntryId!;
  const key = `${remoteThreadKey()}:${queueEntryId}`;
  await harness.applySharedQueueNoticeEvent(key, { type: "accepted", entry: queueEntryId });
  await harness.applySharedQueueNoticeEvent(key, { type: "noticeReady" });

  emitOwnerQueueUpdate(graph, { queueEntryId, status: "cancelled" });
  const retired = await waitFor(() => harness.retirements[0]);
  expect(retired).toEqual({
    key,
    entry: queueEntryId,
    body: "Queued message cancelled.",
    outcome: { status: "cancelled", reason: undefined },
  });
  expect(graph.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("reports the Full Access refusal reason when a queued contact message is refused on the peer (routed %s)", async routed => {
  const graph = await network(routed, true);
  const harness = createNoticeHarness();
  graph.viewer.onQueueOutcome(event => { void harness.router.handleBackendEvent(event); });

  const started = await graph.backend.startTurn({ ...thread, input, messageOrigin: received });
  expect(started.queueStatus).toBe("queued");
  const queueEntryId = started.queueEntryId!;
  const key = `${remoteThreadKey()}:${queueEntryId}`;
  await harness.applySharedQueueNoticeEvent(key, { type: "accepted", entry: queueEntryId });
  await harness.applySharedQueueNoticeEvent(key, { type: "noticeReady" });

  emitOwnerQueueUpdate(graph, { queueEntryId, status: "cancelled", errorMessage: CONTACT_FULL_ACCESS_REFUSAL });
  const retired = await waitFor(() => harness.retirements[0]);
  expect(retired).toEqual({
    key,
    entry: queueEntryId,
    body: CONTACT_FULL_ACCESS_REFUSAL,
    outcome: { status: "cancelled", reason: CONTACT_FULL_ACCESS_REFUSAL },
  });
  expect(graph.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("retires a queued contact notice once under duplicate and reordered outcomes (routed %s)", async routed => {
  const graph = await network(routed, true);
  const harness = createNoticeHarness();
  graph.viewer.onQueueOutcome(event => { void harness.router.handleBackendEvent(event); });

  const started = await graph.backend.startTurn({ ...thread, input, messageOrigin: received });
  const queueEntryId = started.queueEntryId!;
  const key = `${remoteThreadKey()}:${queueEntryId}`;

  // Outcome arrives before accepted and noticeReady, followed by terminal completion.
  emitOwnerQueueUpdate(graph, { queueEntryId, status: "started", turnId: "turn-early" });
  emitOwnerQueueUpdate(graph, { queueEntryId, status: "terminal", turnId: "turn-early", terminalStatus: "completed" });
  const observed = await waitFor(() => graph.viewer.queueOutcomes[0]);

  // Re-deliver the same event and a later conflicting outcome through the router.
  await harness.router.handleBackendEvent(observed);
  await harness.router.handleBackendEvent({
    ...observed,
    notification: {
      method: "thread/turnQueue/updated",
      params: { threadId: thread.threadId, queueEntryId, origin: "messaging", status: "cancelled", errorMessage: CONTACT_FULL_ACCESS_REFUSAL },
    } as AgentEvent["notification"],
  });
  await harness.applySharedQueueNoticeEvent(key, { type: "accepted", entry: queueEntryId });
  await harness.applySharedQueueNoticeEvent(key, { type: "noticeReady" });
  await harness.router.handleBackendEvent(observed);

  expect(graph.viewer.queueOutcomes).toHaveLength(1);
  expect(harness.retirements).toEqual([{
    key,
    entry: queueEntryId,
    body: "Queued message sent as the next turn.",
    outcome: { status: "started", turnId: "turn-early" },
  }]);
  expect(harness.boundTurns).toEqual([{ key, entry: queueEntryId, turnId: "turn-early" }]);
});

it.each([[false, 7], [true, 7], [false, 8], [true, 8], [false, 9], [true, 9]])("keeps older owners working and preserves the queued notice (routed %s, v%i)", async (routed, version) => {
  const graph = await network(routed, true, undefined, undefined, version);
  const harness = createNoticeHarness();
  graph.viewer.onQueueOutcome(event => { void harness.router.handleBackendEvent(event); });

  const started = await graph.backend.startTurn({ ...thread, input, messageOrigin: received });
  expect(started.queueStatus).toBe("queued");
  const queueEntryId = started.queueEntryId!;
  const key = `${remoteThreadKey()}:${queueEntryId}`;
  await harness.applySharedQueueNoticeEvent(key, { type: "accepted", entry: queueEntryId });
  await harness.applySharedQueueNoticeEvent(key, { type: "noticeReady" });

  emitOwnerQueueUpdate(graph, { queueEntryId, status: "cancelled", errorMessage: CONTACT_FULL_ACCESS_REFUSAL });
  await flush();

  expect(graph.methods).not.toContain("command.receipt");
  expect(graph.viewer.queueOutcomes).toEqual([]);
  expect(harness.retirements).toEqual([]);
  expect(harness.states.get(key)).toEqual({ phase: "queued", entry: queueEntryId });
  expect(graph.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("does no receipt or subscription work when a thread has no outstanding contact message (routed %s)", async routed => {
  // 1. Non-contact queued turn on a busy thread.
  const busy = await network(routed, true);
  const operatorQueued = await busy.backend.startTurn({ ...thread, input });
  expect(operatorQueued.queueStatus).toBe("queued");
  emitOwnerQueueUpdate(busy, { queueEntryId: operatorQueued.queueEntryId, status: "cancelled" });
  await flush();
  expect(busy.methods).not.toContain("command.receipt");
  expect(busy.methods.filter(m => m.endsWith(":2"))).toEqual([]);
  expect(busy.viewer.queueOutcomes).toEqual([]);

  // 2. Contact message that starts immediately without queueing.
  const idle = await network(routed, false);
  const immediate = await idle.backend.startTurn({ ...thread, input, messageOrigin: received });
  expect(immediate.queueStatus).toBe("started");
  await flush();
  expect(idle.methods).not.toContain("command.receipt");
  expect(idle.methods.filter(m => m.endsWith(":2"))).toEqual([]);
  expect(idle.viewer.queueOutcomes).toEqual([]);
});

it.each([false, true])("omits refusalReason on receipts for older viewers that did not opt in (routed %s)", async routed => {
  const graph = await network(routed, true);
  const requestId = crypto.randomUUID();
  const initial = await graph.client.command({
    tag: "turn.start", owner: "owner", requestId, payloadHash: new Uint8Array(32),
    createdAtMs: BigInt(Date.now()), target: thread,
    typedInput: { input: "Continue", queuePolicy: "queue", messagingOrigin: { source } },
  });
  expect(initial.state).toBe("accepted");
  emitOwnerQueueUpdate(graph, {
    queueEntryId: initial.queueEntryId, status: "cancelled", errorMessage: CONTACT_FULL_ACCESS_REFUSAL,
  });
  const receipt = await graph.client.receipt({ tag: "turn.start", owner: "owner", requestId, target: thread });
  expect(receipt.state).toBe("completed");
  expect(receipt.outcome).toBe("cancelled");
  expect(receipt.result).toBeUndefined();
});

it.each([false, true])("recovers the queued contact outcome once after disconnect and reconnect without polling (routed %s)", async routed => {
  const graph = await network(routed, true);
  const harness = createNoticeHarness();
  graph.viewer.onQueueOutcome(event => { void harness.router.handleBackendEvent(event); });

  const started = await graph.backend.startTurn({ ...thread, input, messageOrigin: received });
  const queueEntryId = started.queueEntryId!;
  const key = `${remoteThreadKey()}:${queueEntryId}`;
  await harness.applySharedQueueNoticeEvent(key, { type: "accepted", entry: queueEntryId });
  await harness.applySharedQueueNoticeEvent(key, { type: "noticeReady" });
  await flush();

  graph.first.disconnect();
  await flush();
  emitOwnerQueueUpdate(graph, { queueEntryId, status: "cancelled", errorMessage: CONTACT_FULL_ACCESS_REFUSAL });
  await flush();
  expect(harness.retirements).toEqual([]);

  await graph.reconnect();
  const retired = await waitFor(() => harness.retirements[0]);
  expect(retired).toEqual({
    key,
    entry: queueEntryId,
    body: CONTACT_FULL_ACCESS_REFUSAL,
    outcome: { status: "cancelled", reason: CONTACT_FULL_ACCESS_REFUSAL },
  });
  expect(graph.viewer.queueOutcomes).toHaveLength(1);
});

it("maps every turn.start receipt state to the exact queue outcome without polling", () => {
  const base = {
    tag: "turn.start" as const,
    requestId: "r",
    owner: "owner",
    payloadHash: new Uint8Array(32),
    acceptedAtMs: 1n,
    updatedAtMs: 2n,
    expiresAtMs: 100n,
    queueEntryId: "q1",
    target: { ...thread, refusalReason: true as const },
    snapshot: { epoch: 1n, seq: 1n },
  };
  const turnIdArb = fc.stringMatching(/^t-[a-z0-9]{1,8}$/);
  const reasonArb = fc.constantFrom(CONTACT_FULL_ACCESS_REFUSAL, "Cancelled by policy.");
  const receiptArb = fc.oneof(
    fc.constant({ ...base, state: "accepted" as const }),
    fc.constant({ ...base, state: "dispatching" as const }),
    turnIdArb.map(turnId => ({ ...base, state: "dispatched" as const, result: { turnId } })),
    fc.constant({ ...base, state: "uncertain" as const }),
    fc.tuple(fc.constantFrom("completed" as const, "failed" as const, "cancelled" as const), turnIdArb)
      .map(([outcome, turnId]) => ({ ...base, state: "completed" as const, outcome, result: { turnId } })),
    fc.option(reasonArb, { nil: undefined }).map(refusalReason => ({
      ...base, state: "completed" as const, outcome: "cancelled" as const,
      ...(refusalReason ? { result: { refusalReason } } : {}),
    })),
    fc.constant({ ...base, state: "completed" as const, outcome: "failed" as const }),
  );
  fc.assert(fc.property(receiptArb, receipt => {
    const outcome = contactQueueOutcomeFromReceipt(receipt);
    const result = "result" in receipt ? receipt.result : undefined;
    if (receipt.state === "accepted" || receipt.state === "dispatching") {
      expect(outcome).toBeUndefined();
    } else if (result && "turnId" in result) {
      expect(outcome).toEqual({ status: "started", turnId: result.turnId });
    } else if (receipt.state === "completed" && receipt.outcome === "cancelled") {
      expect(outcome).toEqual({
        status: "cancelled",
        ...(result && "refusalReason" in result ? { errorMessage: result.refusalReason } : {}),
      });
    } else {
      expect(outcome).toEqual({ status: "failed" });
    }
  }), { numRuns: 100 });
});

it("retires once across any permutation and duplication of router outcomes and notice lifecycle", async () => {
  const statusArb = fc.constantFrom("started" as const, "cancelled" as const, "failed" as const);
  const outcomeArb = fc.record({
    status: statusArb,
    turnId: fc.option(fc.stringMatching(/^t-[a-z0-9]{1,8}$/), { nil: undefined }),
    reason: fc.option(fc.constantFrom(CONTACT_FULL_ACCESS_REFUSAL, "Cancelled by operator."), { nil: undefined }),
  });
  await fc.assert(fc.asyncProperty(
    fc.array(outcomeArb, { minLength: 1, maxLength: 6 }),
    fc.nat(6),
    fc.nat(6),
    async (outcomes, acceptedAt, readyAfter) => {
      const harness = createNoticeHarness();
      const queueEntryId = "q-1";
      const key = `${remoteThreadKey()}:${queueEntryId}`;
      type Step =
        | { kind: "accepted" }
        | { kind: "noticeReady" }
        | { kind: "event"; outcome: QueueNoticeOutcome };
      const steps: Step[] = outcomes.map(outcome => ({ kind: "event", outcome }));
      const acceptIdx = acceptedAt % (steps.length + 1);
      steps.splice(acceptIdx, 0, { kind: "accepted" });
      steps.splice(acceptIdx + 1 + (readyAfter % (steps.length - acceptIdx)), 0, { kind: "noticeReady" });

      let first: QueueNoticeOutcome | undefined;
      for (const step of steps.flatMap(s => [s, s])) {
        if (step.kind === "accepted") {
          await harness.applySharedQueueNoticeEvent(key, { type: "accepted", entry: queueEntryId });
        } else if (step.kind === "noticeReady") {
          await harness.applySharedQueueNoticeEvent(key, { type: "noticeReady" });
        } else {
          const normalized: QueueNoticeOutcome = {
            status: step.outcome.status,
            turnId: step.outcome.turnId,
            ...(step.outcome.status === "cancelled" ? { reason: step.outcome.reason } : {}),
          };
          first ??= normalized;
          await harness.router.handleBackendEvent({
            backend: thread.backend,
            federationTarget: { scope: "remote", instanceId: "owner" },
            notification: {
              method: "thread/turnQueue/updated",
              params: {
                threadId: thread.threadId,
                queueEntryId,
                origin: "messaging",
                status: step.outcome.status,
                ...(step.outcome.turnId ? { turnId: step.outcome.turnId } : {}),
                ...(step.outcome.reason ? { errorMessage: step.outcome.reason } : {}),
              },
            } as AgentEvent["notification"],
          });
        }
      }

      expect(harness.retirements).toHaveLength(1);
      expect(harness.retirements[0]!.body).toBe(noticeBodyFor(first!));
    },
  ), { numRuns: 50 });
});

it("recovers the stored receipt when retrying a contact turn with an attachment and explicit queueEntryId", async () => {
  const graph = await network(false, true);
  const bytes = Buffer.from("release checklist");
  const file = join(graph.root, "checklist.txt");
  writeFileSync(file, bytes);
  const request = {
    ...thread,
    queueEntryId: "contact-attach-retry-1",
    input: [
      { type: "text" as const, text: "Check this attachment" },
      { type: "localFile" as const, name: "checklist.txt", path: file, mimeType: "text/plain", sizeBytes: bytes.length },
    ],
    messageOrigin: received,
  };
  const first = await graph.backend.startTurn(request);
  expect(first.queueStatus).toBe("queued");

  // Retry with the same queueEntryId and attachment payload: must match the
  // stored receipt (preserving target.refusalReason) instead of throwing ERR_CONFLICT.
  const retry = await graph.backend.startTurn(request);
  expect(retry).toEqual(first);
  expect(graph.submitTurn).toHaveBeenCalledTimes(1);
});
