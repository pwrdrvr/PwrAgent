import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import {
  buildGuardianOverrideApprovedNotification,
  normalizeAutoReviewNotification,
} from "@pwragent/owner-core/codex-app-server/auto-review";
import {
  FEDERATION_BACKEND_CONTAINED_DECISIONS,
  FEDERATION_BACKEND_METHODS,
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
} from "@pwragent/federation/federation-backend-methods";
import type {
  ApproveGuardianDeniedActionRequest,
  ApproveGuardianDeniedActionResponse,
} from "@pwragent/shared/contracts/agent";
import type { MessagingPermissionId } from "@pwragent/shared/contracts/rbac";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type {
  MessagingBindingRecord,
  MessagingInboundCallbackEvent,
  MessagingSurfaceIntent,
  MessagingSurfaceRef,
} from "@pwragent/messaging-interface";
import { PERMISSIVE_CAPABILITY_PROFILE } from "@pwragent/messaging-interface/testing";
import {
  FederationRemoteBackendClient,
  registerFederationBackendHandlers,
  type FederationBackendOperations,
} from "../federation/federation-backend-bridge";
import { FederationRouter } from "../federation/federation-router";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { eventMatchesThreadSelection } from "../federation/federation-runtime";
import { buildApprovalIntent } from "../messaging/core/messaging-approval-renderer";
import type { MessagingBackendBridge } from "../messaging/core/messaging-adapter";
import { MessagingController } from "../messaging/core/messaging-controller";
import { SqliteMessagingStore } from "../state/messaging-store-sqlite";
import { openInMemoryStateDb } from "./sqlite-test-utils";

async function createGuardianMessagingFixture(options: {
  remoteInstanceId?: string;
  approveResult?: ApproveGuardianDeniedActionResponse;
  approveError?: Error;
} = {}) {
  const db = openInMemoryStateDb();
  const store = new SqliteMessagingStore(db);
  const remoteTarget = options.remoteInstanceId
    ? { scope: "remote" as const, instanceId: options.remoteInstanceId }
    : undefined;
  const binding: MessagingBindingRecord = {
    id: "binding-telegram",
    backend: "codex",
    threadId: "thread-guardian",
    channel: {
      channel: "telegram",
      conversation: { id: "chat-1", kind: "dm", isDirectMessage: true },
    },
    ...(remoteTarget
      ? {
          federatedThread: {
            backend: "codex" as const,
            threadId: "thread-guardian",
            target: remoteTarget,
          },
        }
      : {}),
    authorizedActorIds: ["actor-1"],
    createdAt: 1000,
    updatedAt: 1000,
  };
  await store.upsertBinding(binding);

  const thread: NavigationThreadSummary = {
    id: binding.threadId,
    source: "codex",
    title: "Guardian Thread",
    titleSource: "explicit",
    executionMode: "auto",
    linkedDirectories: [],
    inbox: { inInbox: false },
  };
  let now = 1000;
  let seq = 0;
  let idle = true;
  const deliveries: { intent: MessagingSurfaceIntent; surface: MessagingSurfaceRef }[] = [];
  const guardianApprovals: ApproveGuardianDeniedActionRequest[] = [];
  const permissions = new Set<MessagingPermissionId>([
    "thread.status.view",
    "approval.respond.escalation",
    ...(remoteTarget ? (["federation.remote_control"] as const) : []),
  ]);

  const backend = {
    getNavigationSnapshot: async () => {
      throw new Error("Unexpected broad navigation read");
    },
    getNavigationSelectedDetail: async (request) => ({
      protocol: 2,
      revision: "fixture",
      ref: request.ref,
      identity: "present",
      readiness: "ready",
      thread,
    }),
    getThreadAdmissionState: async () => ({ thread, threadStatus: idle ? "idle" : "active" }),
    startTurn: async (request) => ({
      backend: request.backend,
      threadId: request.threadId,
      turnId: "turn-1",
    }),
    readThreadStatus: async () => (idle ? "idle" : "active"),
    approveGuardianDeniedAction: async (request) => {
      await setImmediate();
      if (options.approveError) {
        throw options.approveError;
      }
      guardianApprovals.push(request);
      return options.approveResult ?? {
        approved: true,
      };
    },
  } satisfies MessagingBackendBridge;

  const controller = new MessagingController({
    store,
    backend,
    channel: "telegram",
    now: () => now,
    authorizedActorIds: ["actor-1"],
    logger: {},
    rbacPolicy: {
      isEnforcing: () => true,
      resolve: () => ({ permissions, roleIds: ["fixture"], matchedSubjects: [], rejected: false }),
    },
    adapter: {
      capabilityProfile: PERMISSIVE_CAPABILITY_PROFILE,
      deliver: async (intent) => {
        await setImmediate();
        const surface = intent.targetSurface ?? { channel: "telegram", id: `card-${++seq}` };
        deliveries.push({ intent, surface });
        return { outcome: "presented", channel: "telegram", deliveredAt: now, surface };
      },
    },
  });

  return {
    controller,
    store,
    binding,
    remoteTarget,
    deliveries,
    guardianApprovals,
    permissions,
    setIdle: (value: boolean) => {
      idle = value;
    },
    emitGuardianDenied: async (reviewId: string, command = "npm publish --tag latest") => {
      const notification = normalizeAutoReviewNotification("item/autoApprovalReview/completed", {
        threadId: binding.threadId,
        turnId: "turn-1",
        reviewId,
        targetItemId: `cmd-${reviewId}`,
        startedAtMs: 1000,
        completedAtMs: 1200,
        decisionSource: "agent",
        action: { type: "command", command, source: "shell" },
        review: {
          status: "denied",
          riskLevel: "high",
          userAuthorization: "low",
          rationale: "Publishes externally and requires explicit approval.",
        },
      });
      if (!notification) throw new Error("Expected normalized guardian review notification");
      await controller.handleBackendEvent({
        backend: "codex",
        ...(remoteTarget ? { federationTarget: remoteTarget } : {}),
        notification,
      });
      return deliveries.findLast(
        (entry) =>
          entry.intent.kind === "approval"
          && entry.intent.guardianOverride?.reviewId === reviewId,
      );
    },
    emitGuardianApprovedBus: async (reviewId: string, event: Record<string, unknown>) => {
      const notification = buildGuardianOverrideApprovedNotification({
        threadId: binding.threadId,
        event,
      });
      if (!notification) throw new Error("Expected approved override notification");
      await controller.handleBackendEvent({
        backend: "codex",
        ...(remoteTarget ? { federationTarget: remoteTarget } : {}),
        notification,
      });
    },
    click: async (
      card: { surface: MessagingSurfaceRef },
      actionId: string,
      overrides: Partial<MessagingInboundCallbackEvent> = {},
    ) => {
      await controller.handleInboundEvent({
        id: `click-${++seq}`,
        kind: "callback",
        receivedAt: now,
        channel: binding.channel,
        actor: { platformUserId: "actor-1" },
        actionId,
        sourceSurface: card.surface,
        interaction: { channel: "telegram", id: `interaction-${seq}` },
        ...overrides,
      });
    },
    sendText: async (text: string) => {
      await controller.handleInboundEvent({
        id: `msg-${++seq}`,
        kind: "text",
        receivedAt: now,
        channel: binding.channel,
        actor: { platformUserId: "actor-1" },
        text,
      });
    },
    close: async () => {
      controller.dispose();
      await controller.whenToolUpdatesSettled();
      db.close();
    },
  };
}

describe("Guardian review lifecycle across Federation and Messaging", () => {
  it("enforces pending_request_control capability and contained-peer denial on backend.approveGuardianDeniedAction", async () => {
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.approveGuardianDeniedAction],
    ).toBe("pending_request_control");
    expect(
      FEDERATION_BACKEND_CONTAINED_DECISIONS[FEDERATION_BACKEND_METHODS.approveGuardianDeniedAction],
    ).toBe("deny");

    const approveGuardianDeniedAction = vi.fn(async (_request: ApproveGuardianDeniedActionRequest) => ({
      approved: true,
    }));
    const now = 1000;
    const router = new FederationRouter({
      localInstanceId: "owner-1",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      now: () => now,
    });
    registerFederationBackendHandlers({
      router,
      backend: {
        approveGuardianDeniedAction,
      } as unknown as FederationBackendOperations,
    });

    const clientRpc = new FederationRpcEndpoint({
      localInstanceId: "viewer-1",
      remoteInstanceId: "owner-1",
      now: () => now,
      sendEnvelope: (envelope) => {
        void router.routeEnvelope({ envelope, sourcePeerId: "viewer-1" });
      },
    });
    router.registerConnection({
      peerId: "viewer-1",
      capabilities: ["pending_request_control"],
      sendEnvelope: (envelope) => {
        clientRpc.receiveEnvelope(envelope);
      },
    });
    const remoteClient = new FederationRemoteBackendClient(clientRpc);
    const result = await remoteClient.approveGuardianDeniedAction({
      backend: "codex",
      threadId: "thread-1",
      event: { id: "rev-fed-1", status: "denied", action: { type: "command", command: "npm publish" } },
    });
    expect(result).toEqual({ approved: true });
    expect(approveGuardianDeniedAction).toHaveBeenCalledTimes(1);

    // Without pending_request_control capability, the router rejects fail-closed.
    const unprivilegedRpc = new FederationRpcEndpoint({
      localInstanceId: "viewer-2",
      remoteInstanceId: "owner-1",
      now: () => now,
      sendEnvelope: (envelope) => {
        void router.routeEnvelope({ envelope, sourcePeerId: "viewer-2" });
      },
    });
    router.registerConnection({
      peerId: "viewer-2",
      capabilities: ["thread_detail"],
      sendEnvelope: (envelope) => {
        unprivilegedRpc.receiveEnvelope(envelope);
      },
    });
    await expect(
      new FederationRemoteBackendClient(unprivilegedRpc).approveGuardianDeniedAction({
        backend: "codex",
        threadId: "thread-1",
        event: { id: "rev-fed-2", status: "denied" },
      }),
    ).rejects.toThrow(/capability|denied|pending_request_control/i);
    expect(approveGuardianDeniedAction).toHaveBeenCalledTimes(1);
  });

  it("delivers Guardian denial overrides in Messaging even on idle threads, enforces RBAC and remote scope, and retires on cross-surface approval", async () => {
    const f = await createGuardianMessagingFixture({ remoteInstanceId: "remote-mac-1" });
    try {
      const card = await f.emitGuardianDenied("rev-1");
      expect(card).toBeDefined();
      expect(card!.intent.kind).toBe("approval");
      if (card!.intent.kind !== "approval") return;

      // Casual chat messages like "yes" must NOT override a Guardian denial.
      await f.sendText("yes");
      expect(f.guardianApprovals).toHaveLength(0);

      // Missing escalation permission blocks override.
      f.permissions.delete("approval.respond.escalation");
      await f.click(card!, "approval:guardian-approve");
      expect(f.guardianApprovals).toHaveLength(0);
      f.permissions.add("approval.respond.escalation");

      // Missing federation.remote_control blocks override on remote federated binding.
      f.permissions.delete("federation.remote_control");
      await f.click(card!, "approval:guardian-approve");
      expect(f.guardianApprovals).toHaveLength(0);
      f.permissions.add("federation.remote_control");

      // With both permissions, override succeeds even though the thread is idle.
      await f.click(card!, "approval:guardian-approve");
      expect(f.guardianApprovals).toHaveLength(1);
      expect(f.guardianApprovals[0]).toMatchObject({
        backend: "codex",
        federationTarget: { scope: "remote", instanceId: "remote-mac-1" },
        threadId: "thread-guardian",
      });
      expect(await f.store.getPendingIntent(card!.intent.id, { now: 1000 })).toBeUndefined();

      // Cross-surface approval broadcast (e.g. from desktop or another viewer) retires a pending Messaging card.
      const card2 = await f.emitGuardianDenied("rev-2", "git push --force");
      expect(card2).toBeDefined();
      if (!card2 || card2.intent.kind !== "approval" || !card2.intent.guardianOverride) return;
      await f.emitGuardianApprovedBus("rev-2", card2.intent.guardianOverride.event);
      expect(await f.store.getPendingIntent(card2.intent.id, { now: 1000 })).toBeUndefined();
      const retiredDelivery = f.deliveries.at(-1);
      expect(retiredDelivery?.intent.kind).toBe("approval");
      if (retiredDelivery?.intent.kind === "approval") {
        expect(retiredDelivery.intent.decisions).toEqual([]);
        expect(retiredDelivery.intent.body).toContain("Approved for retry");
      }
    } finally {
      await f.close();
    }
  });

  it("keeps the Messaging Guardian card live when the backend returns approved: false", async () => {
    const f = await createGuardianMessagingFixture({
      approveResult: { approved: false },
    });
    try {
      const card = await f.emitGuardianDenied("rev-unsupported");
      expect(card).toBeDefined();
      await expect(f.click(card!, "approval:guardian-approve")).rejects.toThrow(
        "This Codex runtime does not support Guardian override.",
      );
      expect(await f.store.getPendingIntent(card!.intent.id, { now: 1000 })).toBeDefined();
    } finally {
      await f.close();
    }
  });

  it("maintains Guardian review invariants across generated Messaging event/action sequences", async () => {
    type Step =
      | { kind: "deny"; reviewId: string }
      | { kind: "approveCallback"; reviewId: string; hasEscalation: boolean; hasRemote: boolean }
      | { kind: "dismissCallback"; reviewId: string }
      | { kind: "busApproved"; reviewId: string };

    const reviewIds = ["rev-a", "rev-b"] as const;
    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({ kind: fc.constant("deny" as const), reviewId: fc.constantFrom(...reviewIds) }),
      fc.record({
        kind: fc.constant("approveCallback" as const),
        reviewId: fc.constantFrom(...reviewIds),
        hasEscalation: fc.boolean(),
        hasRemote: fc.boolean(),
      }),
      fc.record({ kind: fc.constant("dismissCallback" as const), reviewId: fc.constantFrom(...reviewIds) }),
      fc.record({ kind: fc.constant("busApproved" as const), reviewId: fc.constantFrom(...reviewIds) }),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.boolean(),
        fc.array(stepArb, { minLength: 1, maxLength: 8, size: "max" }),
        async (isRemote, steps) => {
          const f = await createGuardianMessagingFixture(
            isRemote ? { remoteInstanceId: "remote-mbt" } : {},
          );
          const cards = new Map<string, { intentId: string; surface: MessagingSurfaceRef; event: Record<string, unknown> }>();
          const openIds = new Set<string>();
          let expectedApprovals = 0;

          try {
            for (const step of steps) {
              if (step.kind === "deny") {
                const delivered = await f.emitGuardianDenied(step.reviewId);
                if (!openIds.has(step.reviewId)) {
                  expect(delivered).toBeDefined();
                  if (delivered?.intent.kind === "approval" && delivered.intent.guardianOverride) {
                    cards.set(step.reviewId, {
                      intentId: delivered.intent.id,
                      surface: delivered.surface,
                      event: delivered.intent.guardianOverride.event,
                    });
                    openIds.add(step.reviewId);
                  }
                }
              } else if (step.kind === "busApproved") {
                const card = cards.get(step.reviewId);
                if (!card) continue;
                await f.emitGuardianApprovedBus(step.reviewId, card.event);
                openIds.delete(step.reviewId);
              } else if (step.kind === "dismissCallback") {
                const card = cards.get(step.reviewId);
                if (!card || !openIds.has(step.reviewId)) continue;
                f.permissions.add("approval.respond.escalation");
                if (isRemote) f.permissions.add("federation.remote_control");
                await f.click({ surface: card.surface }, "approval:guardian-dismiss");
                openIds.delete(step.reviewId);
              } else {
                const card = cards.get(step.reviewId);
                if (!card || !openIds.has(step.reviewId)) continue;
                if (step.hasEscalation) f.permissions.add("approval.respond.escalation");
                else f.permissions.delete("approval.respond.escalation");
                if (isRemote) {
                  if (step.hasRemote) f.permissions.add("federation.remote_control");
                  else f.permissions.delete("federation.remote_control");
                }
                await f.click({ surface: card.surface }, "approval:guardian-approve");
                const allowed = step.hasEscalation && (!isRemote || step.hasRemote);
                if (allowed) {
                  expectedApprovals += 1;
                  openIds.delete(step.reviewId);
                }
              }
            }
            expect(f.guardianApprovals).toHaveLength(expectedApprovals);
          } finally {
            await f.close();
          }
        },
      ),
      { numRuns: 5 },
    );
  });

  it("allows Messaging approval for cua_repl computer-use elicitations even when requestedSchema is omitted", () => {
    const intent = buildApprovalIntent({
      id: "cua-1",
      createdAt: 1000,
      capabilityProfile: PERMISSIVE_CAPABILITY_PROFILE,
      request: {
        method: "mcpServer/elicitation/request",
        params: {
          threadId: "thread-1",
          requestId: "req-cua-1",
          serverName: "cua_repl",
          message: "Allow Computer Use to interact with Safari?",
          mode: "openai/form" as "form",
          _meta: {
            connector_id: "computer-use",
            tool_params: { app: "com.apple.Safari" },
          },
        },
      },
    });
    expect(intent.decisions.some((decision) => decision.decision === "accept")).toBe(true);
  });

  it("matches federated thread selections in O(1) per event rather than rescanning subscribed threads", () => {
    const threadCount = 200;
    const eventCount = 400;
    let threadIdReads = 0;
    const threads = Array.from({ length: threadCount }, (_, index) => {
      const value = `thread-${index}`;
      const row = { backend: "codex" as const };
      Object.defineProperty(row, "threadId", {
        enumerable: true,
        get() {
          threadIdReads += 1;
          return value;
        },
      });
      return row as { backend: "codex"; threadId: string };
    });
    const selection = { kind: "threads" as const, threads };

    for (let i = 0; i < eventCount; i += 1) {
      const matched = eventMatchesThreadSelection(
        {
          backend: "codex",
          notification: {
            method: "item/reasoning/summaryTextDelta",
            params: {
              threadId: `thread-${i % threadCount}`,
              turnId: "turn-1",
              itemId: "rsn-1",
              summaryIndex: 0,
              delta: "a",
            },
          },
        },
        "transcript",
        selection,
      );
      expect(matched).toBe(true);
    }
    // Pre-fix `.some(...)` read `threadId` ~40,000 times (O(E * T)); indexed lookup reads each thread once.
    expect(threadIdReads).toBeLessThanOrEqual(threadCount * 2);
  });
});
