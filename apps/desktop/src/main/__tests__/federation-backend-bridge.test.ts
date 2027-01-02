import { materializeFederationThreadRead, type FederationThreadReadResponse } from "../federation/federation-thread-read";
import { describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import type {
  AppServerReadThreadRequest,
  AppServerReadThreadResponse,
  AppServerTurnInputItem,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { FederationCapability, FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import type {
  NavigationSelectedDetailRequest,
  NavigationSelectedDetailResponse,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import type { StartReviewRequest, TrustCodexProjectRequest } from "@pwragent/shared/contracts/agent";
import {
  HANDOFF_TO_NEW_WORKTREE_UNSUPPORTED_MESSAGE,
} from "@pwragent/shared/contracts/normalized-app-server";
import { buildFederatedThreadRef } from "@pwragent/shared/contracts/federation";
import {
  MESSAGING_BINDING_REVOKE_FORBIDDEN_MESSAGE,
  MESSAGING_BINDING_REVOKE_UNSUPPORTED_MESSAGE,
} from "@pwragent/shared/contracts/messaging-binding-revoke";
import { rankThreadJumpMatches } from "@pwragent/shared/thread-jump-match";
import {
  FEDERATION_BACKEND_METHODS,
  FEDERATION_BACKEND_METHOD_CAPABILITIES,
  FEDERATION_LOAD_STATUS_TIMEOUT_MS,
  FEDERATION_RESPONSE_BYTE_BUDGET,
  FederationRemoteBackendClient,
  QUEUED_TURN_PAUSE_UNSUPPORTED_MESSAGE,
  PROJECT_FORGE_AUTOMATION_UNSUPPORTED_MESSAGE,
  QUEUED_TURN_REORDER_UNSUPPORTED_MESSAGE,
  REMOVE_LOCKED_WORKTREES_UNSUPPORTED_MESSAGE,
  registerFederationBackendHandlers,
  additionalFederationBackendCapabilities,
  authenticateMessageOrigin,
  type FederationBackendOperations,
} from "../federation/federation-backend-bridge";
import { FederationRouter } from "../federation/federation-router";
import { registerNavigationBackendHandlers } from "../federation/federation-navigation-handlers";
import { FederationRpcEndpoint } from "../federation/federation-rpc";
import { CLAUDE_MCP_STARTUP_TIMEOUT_MS } from "../claude/claude-backend";
import { START_TURN_TIMEOUT_MS } from "../federation/start-turn-timeout";
import { THREAD_PR_WATCHES_UNSUPPORTED_MESSAGE } from "../pr-status/thread-pr-watches-federation";
import { FEDERATION_MAX_FRAME_BYTES } from "../federation/federation-transport";
import { pageNormalizedReplay } from "../app-server/thread-replay-pagination";

describe("federation backend bridge", () => {
  it("never sends guarded Archive Undo through a peer's legacy restore", async () => {
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    router.registerConnection({ peerId: "viewer", capabilities: ["turn_control"],
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    const restoreThread = vi.fn(async () => ({ backend: "codex", threadId: "a", restoredAt: 20 }));
    router.registerHandler(FEDERATION_BACKEND_METHODS.restoreThread, restoreThread);
    const client = new FederationRemoteBackendClient(rpc);
    const ref = { backend: "codex" as const, threadId: "a" };
    await expect(client.restoreThread({ ...ref, expectedArchivedAt: 10 })).rejects.toThrow();
    expect(restoreThread).not.toHaveBeenCalled();

    const guarded = vi.fn(restoreThread);
    const upgradedRouter = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    const upgradedRpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void upgradedRouter.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    upgradedRouter.registerConnection({ peerId: "viewer", capabilities: ["turn_control"],
      sendEnvelope: (envelope) => { upgradedRpc.receiveEnvelope(envelope); } });
    registerFederationBackendHandlers({ router: upgradedRouter, backend: { restoreThread: guarded } as unknown as FederationBackendOperations });
    await expect(new FederationRemoteBackendClient(upgradedRpc).restoreThread({ ...ref, expectedArchivedAt: 10 }))
      .resolves.toMatchObject({ restoredAt: 20 });
    expect(guarded).toHaveBeenCalledExactlyOnceWith({ ...ref, expectedArchivedAt: 10 });
  });

  it("validates and forwards one batch of placement Undo tokens to its owner", async () => {
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    router.registerConnection({ peerId: "viewer", capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    const receipt = "00000000-0000-4000-8000-000000000001";
    const undoThreadPlacementV1 = vi.fn(async () => ({ restored: [{ backend: "codex", threadId: "a" }], skipped: 0 }));
    registerFederationBackendHandlers({ router, backend: { undoThreadPlacementV1 } as unknown as FederationBackendOperations });
    const client = new FederationRemoteBackendClient(rpc);
    await expect(client.undoThreadPlacementV1(["invalid"])).rejects.toThrow();
    await expect(client.undoThreadPlacementV1([receipt, receipt])).resolves.toEqual({
      restored: [{ backend: "codex", threadId: "a" }], skipped: 0,
    });
    expect(undoThreadPlacementV1).toHaveBeenCalledExactlyOnceWith([receipt]);
  });

  it("passes the viewer's PR merge deadline from the envelope to the owner", async () => {
    const now = Date.now();
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES, now: () => now });
    const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner", now: () => now,
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    router.registerConnection({ peerId: "viewer", capabilities: ["turn_control"],
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    const mergeThreadPullRequestV1 = vi.fn(async () => ({ ok: true, summary: "Merged #1" }));
    registerFederationBackendHandlers({ router, backend: { mergeThreadPullRequestV1 } as unknown as FederationBackendOperations });
    const request = { backend: "codex", threadId: "thread", url: "https://github.com/fixture/project/pull/1", method: "squash" } as const;

    await expect(new FederationRemoteBackendClient(rpc).mergeThreadPullRequestV1(request)).resolves.toMatchObject({ ok: true });
    expect(mergeThreadPullRequestV1).toHaveBeenCalledExactlyOnceWith(request, { deadlineAt: now + 180_000 });
  });

  describe("a peer's messaging Unbind", () => {
    const request = { bindingId: "binding-1", connectionId: "telegram-1", backend: "codex", threadId: "thread-1" } as const;
    function pair(options: { capabilities: FederationCapability[]; register?: boolean; contained?: boolean }) {
      const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
        ...(options.contained ? { peerRole: () => "contained" as const } : {}) });
      const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
        sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
      router.registerConnection({ peerId: "viewer", capabilities: options.capabilities,
        sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
      const revokeThreadMessagingBindingV1 = vi.fn(async () => ({ outcome: "revoked" as const, notifiedPlatform: true }));
      if (options.register !== false) {
        registerFederationBackendHandlers({ router, backend: { revokeThreadMessagingBindingV1 } as unknown as FederationBackendOperations });
      }
      return { rpc, client: new FederationRemoteBackendClient(rpc), revokeThreadMessagingBindingV1 };
    }

    it("reaches the owner with only the policy's fields and the authenticated requester", async () => {
      const { rpc, client, revokeThreadMessagingBindingV1 } = pair({ capabilities: ["turn_control"] });
      const spoofed = { ...request, federationTarget: { scope: "remote", instanceId: "third-party" }, origin: "ui" };
      await expect(client.revokeThreadMessagingBindingV1(spoofed as never))
        .resolves.toEqual({ outcome: "revoked", notifiedPlatform: true });
      expect(revokeThreadMessagingBindingV1).toHaveBeenCalledExactlyOnceWith(request, { requesterInstanceId: "viewer" });
      for (const invalid of [{ ...request, bindingId: "" }, { ...request, backend: "nope" }, { bindingId: "binding-1" }, "binding-1"]) {
        await expect(rpc.request({ method: FEDERATION_BACKEND_METHODS.revokeThreadMessagingBindingV1, params: invalid }))
          .rejects.toThrow("Invalid messaging unbind request.");
      }
      expect(revokeThreadMessagingBindingV1).toHaveBeenCalledOnce();
    });

    it.each([
      ["an owner without turn control", { capabilities: ["thread_navigation"] as FederationCapability[] },
        MESSAGING_BINDING_REVOKE_FORBIDDEN_MESSAGE],
      ["an owner that predates Unbind", { capabilities: ["turn_control"] as FederationCapability[], register: false },
        MESSAGING_BINDING_REVOKE_UNSUPPORTED_MESSAGE],
    ])("explains %s", async (_name, options, message) => {
      const { client, revokeThreadMessagingBindingV1 } = pair(options);
      await expect(client.revokeThreadMessagingBindingV1(request)).rejects.toThrow(message);
      expect(revokeThreadMessagingBindingV1).not.toHaveBeenCalled();
    });

    it("denies a contained peer even with turn control", async () => {
      const { client, revokeThreadMessagingBindingV1 } = pair({ capabilities: ["turn_control"], contained: true });
      await expect(client.revokeThreadMessagingBindingV1(request)).rejects.toThrow(MESSAGING_BINDING_REVOKE_FORBIDDEN_MESSAGE);
      expect(revokeThreadMessagingBindingV1).not.toHaveBeenCalled();
    });
  });

  it.each(["acp:antigravity", "acp:grok"] as const)("requires file-pull capability for %s skill discovery on the owner", async (backend) => {
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      additionalRequiredCapabilities: additionalFederationBackendCapabilities });
    const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    const connect = (capabilities: FederationCapability[]) => router.registerConnection({ peerId: "viewer", capabilities,
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    const listSkills = vi.fn(async () => ({ backend, fetchedAt: 1, data: [] }));
    registerFederationBackendHandlers({ router, backend: { listSkills } as unknown as FederationBackendOperations });
    const client = new FederationRemoteBackendClient(rpc);
    const request = { backend, catalog: "skills" } as const;

    connect(["thread_detail"]);
    await expect(client.listSkills(request)).rejects.toMatchObject({ code: "capability_denied" });
    expect(listSkills).not.toHaveBeenCalled();

    connect(["thread_detail", "file_pull"]);
    await expect(client.listSkills(request)).resolves.toMatchObject({ data: [] });
    expect(listSkills).toHaveBeenCalledExactlyOnceWith(request);
  });

  it("requires a separate turn-control grant for an app call on the owning peer", async () => {
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      additionalRequiredCapabilities: additionalFederationBackendCapabilities });
    const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: envelope => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    const connect = (capabilities: FederationCapability[]) => router.registerConnection({ peerId: "viewer", capabilities,
      sendEnvelope: envelope => { rpc.receiveEnvelope(envelope); } });
    const readMcpApp = vi.fn(async () => ({ html: "<p>Forecast</p>" }));
    const callMcpAppTool = vi.fn(async () => ({ content: [] }));
    registerFederationBackendHandlers({ router, backend: { readMcpApp, callMcpAppTool } as unknown as FederationBackendOperations });
    const requests = vi.spyOn(rpc, "request");
    const client = new FederationRemoteBackendClient(rpc);
    const ref = { backend: "codex", threadId: "thread", turnId: "turn", itemId: "plot" } as const;
    const call = { ...ref, binding: "weather-binding", tool: "forecast", arguments: {} };
    connect([]);
    await expect(client.readMcpApp(ref)).rejects.toMatchObject({ code: "capability_denied" });
    connect(["thread_detail"]);
    await expect(client.readMcpApp(ref)).resolves.toEqual({ html: "<p>Forecast</p>" });
    await expect(client.callMcpAppTool(call)).rejects.toMatchObject({ code: "capability_denied" });
    connect(["turn_control"]);
    await expect(client.callMcpAppTool(call)).rejects.toMatchObject({ code: "capability_denied" });
    expect(callMcpAppTool).not.toHaveBeenCalled();
    connect(["thread_detail", "turn_control"]);
    await expect(client.callMcpAppTool(call)).resolves.toEqual({ content: [] });
    expect(readMcpApp).toHaveBeenCalledExactlyOnceWith(ref);
    expect(callMcpAppTool).toHaveBeenCalledExactlyOnceWith(call);
    // The owner budgets discovery and execution, including a cold resume.
    expect(requests.mock.calls.every(([params]) => params.timeoutMs === null)).toBe(true);
  });

  it("keeps a hover lookup off the legacy selected-detail route", async () => {
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    router.registerConnection({ peerId: "viewer", capabilities: ["thread_detail"],
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    const client = new FederationRemoteBackendClient(rpc);
    const request = { protocol: 2, lookup: "thread-link", ref: { backend: "codex", threadId: "archive" } } as const;
    const legacyRead = vi.fn();
    router.registerHandler(FEDERATION_BACKEND_METHODS.getNavigationSelectedDetail, legacyRead);
    await expect(client.getNavigationSelectedDetail(request)).rejects.toMatchObject({ code: "method_not_found" });
    expect(legacyRead).not.toHaveBeenCalled();

    const getNavigationSelectedDetail = vi.fn(async (input: NavigationSelectedDetailRequest): Promise<NavigationSelectedDetailResponse> => ({
      protocol: 2, ref: input.ref, lookup: input.lookup, identity: "unresolved", readiness: "failed", revision: "unknown",
    }));
    registerNavigationBackendHandlers({ router, backend: { getNavigationSelectedDetail } });
    await expect(client.getNavigationSelectedDetail(request)).resolves.toMatchObject({ lookup: "thread-link", readiness: "failed" });
    expect(getNavigationSelectedDetail).toHaveBeenCalledExactlyOnceWith(request, expect.any(Object));
    const selected = { protocol: 2 as const, ref: request.ref };
    await client.getNavigationSelectedDetail(selected);
    expect(getNavigationSelectedDetail).toHaveBeenLastCalledWith({ ...selected, supportsPagedEnvironmentActionRuns: true }, expect.any(Object));
  });

  it("assigns a Federation viewer send at the authenticated owner boundary", async () => {
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    router.registerConnection({ peerId: "viewer", capabilities: ["turn_control"], sendEnvelope: () => {} });
    const startTurn = vi.fn(async () => ({ backend: "codex" as const, threadId: "thread", turnId: "turn" }));
    const onTurnInputAccepted = vi.fn();
    registerFederationBackendHandlers({ router, backend: { startTurn } as unknown as FederationBackendOperations, onTurnInputAccepted });
    const request = { backend: "codex", threadId: "thread", input: [{ type: "text", text: "desktop" }] };
    await router.routeEnvelope({ sourcePeerId: "viewer", envelope: {
      id: "request", kind: "request", protocolVersion: 1, sourceInstanceId: "viewer", targetInstanceId: "owner", createdAt: 1_000,
      method: FEDERATION_BACKEND_METHODS.startTurn, params: { ...request, turnInputSource: "desktop" },
    } });
    expect(startTurn).toHaveBeenCalledExactlyOnceWith(request, "federation");
    expect(startTurn).toHaveBeenCalledBefore(onTurnInputAccepted);
  });

  it("requires sender or route evidence for non-viewer turn source labels", async () => {
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      additionalRequiredCapabilities: additionalFederationBackendCapabilities });
    const startTurn = vi.fn(async () => ({ backend: "codex" as const, threadId: "thread", turnId: "turn" }));
    registerFederationBackendHandlers({ router, backend: { startTurn } as unknown as FederationBackendOperations });
    const request = { backend: "codex", threadId: "thread", input: [{ type: "text", text: "Invented prompt" }] };
    const sourceThread = { backend: "codex", threadId: "sender", instanceId: "claimed-peer" };
    await fc.assert(fc.asyncProperty(
      fc.constantFrom("agent", "sub-agent", "automation", "pwragent", "messaging"),
      fc.constantFrom(undefined, sourceThread, { ...sourceThread, threadId: "" }, { ...sourceThread, backend: "unregistered" }),
      fc.boolean(),
      async (kind, sender, messagingRoute) => {
        router.registerConnection({ peerId: "viewer", capabilities: messagingRoute ? ["turn_control", "messaging_route"] : ["turn_control"], sendEnvelope: () => {} });
        startTurn.mockClear();
        const result = await router.routeEnvelope({ sourcePeerId: "viewer", envelope: {
          id: "request", kind: "request", protocolVersion: 1, sourceInstanceId: "viewer", targetInstanceId: "owner", createdAt: 1_000,
          method: FEDERATION_BACKEND_METHODS.startTurn, params: { ...request, messageOrigin: { kind, sourceThread: sender } },
        } });
        if (kind === "messaging" && !messagingRoute) {
          expect(result).toMatchObject({ status: "rejected", code: "capability_denied" });
          expect(startTurn).not.toHaveBeenCalled();
        } else {
          expect(result.status).toBe("handled");
          const expected = kind === "messaging" ? "messaging" : sender !== sourceThread ? "unknown"
            : kind === "agent" || kind === "sub-agent" ? "agent" : "automation";
          expect(startTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(request), expected);
        }
      },
    ));
  });

  it("requires grouping and versioned promotion capabilities on the receiving owner", async () => {
    const request = { backend: "codex" as const, parentThreadId: "root", archivePromotion: {
      archived: { backend: "codex" as const, threadId: "middle", instanceId: "viewer" },
      anchor: { backend: "codex" as const, threadId: "middle", instanceId: "viewer" },
      expectedParent: { backend: "codex" as const, threadId: "root", instanceId: "owner" },
      expectedChildOrder: [],
      parent: { backend: "codex" as const, threadId: "root", instanceId: "owner" }, children: [], dryRun: true,
    } };
    const updateSubthreadOrder = vi.fn(async () => ({ backend: "codex", parentThreadId: "root", threadIds: [] }));
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      additionalRequiredCapabilities: additionalFederationBackendCapabilities });
    let rpc: FederationRpcEndpoint;
    const connect = (capabilities: FederationCapability[]) => router.registerConnection({ peerId: "viewer", capabilities,
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    registerFederationBackendHandlers({ router, backend: { updateSubthreadOrder } as unknown as FederationBackendOperations });
    rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    const client = new FederationRemoteBackendClient(rpc);
    for (const capabilities of [["thread_grouping"], ["archive_subthread_promotion_v1"]] as FederationCapability[][]) {
      connect(capabilities);
      await expect(client.updateSubthreadOrder(request)).rejects.toThrow();
    }
    expect(updateSubthreadOrder).not.toHaveBeenCalled();
    connect(["thread_grouping", "archive_subthread_promotion_v1"]);
    await client.updateSubthreadOrder(request);
    expect(updateSubthreadOrder).toHaveBeenCalledExactlyOnceWith(request);
  });

  it("continues environment startup on its owner and enforces turn control", async () => {
    const request = { backend: "codex" as const, threadId: "failed-setup" };
    const response = { ...request, turnId: "continued-turn" };
    const backend = {
      continueThreadEnvironmentStartup: vi.fn(async () => response),
      acknowledgeThreadEnvironmentFailure: vi.fn(async () => ({ ...request, acknowledged: true })),
    };
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    let rpc: FederationRpcEndpoint;
    const connect = (capabilities: FederationCapability[]): void => {
      router.registerConnection({ peerId: "viewer", capabilities,
        sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    };
    registerFederationBackendHandlers({ router, backend: backend as unknown as FederationBackendOperations });
    rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    const client = new FederationRemoteBackendClient(rpc);
    connect(["turn_control"]);
    expect(await client.continueThreadEnvironmentStartup(request)).toEqual(response);
    expect(backend.continueThreadEnvironmentStartup).toHaveBeenCalledExactlyOnceWith({ ...request, fallbackTurn: undefined });
    connect(["thread_navigation"]);
    await expect(client.continueThreadEnvironmentStartup(request)).rejects.toThrow();
    expect(backend.continueThreadEnvironmentStartup).toHaveBeenCalledOnce();
    expect(await client.acknowledgeThreadEnvironmentFailure(request)).toEqual({ ...request, acknowledged: true });
    expect(backend.acknowledgeThreadEnvironmentFailure).toHaveBeenCalledExactlyOnceWith(request);
  });

  it.each([true, false])("authenticates continuation fallback provenance (known sender: %s)", async (knownSender) => {
    const continueThreadEnvironmentStartup = vi.fn(async () => ({ backend: "codex", threadId: "failed-setup", turnId: "turn-1" }));
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    router.registerConnection({ peerId: "viewer", capabilities: ["turn_control"], sendEnvelope: () => undefined });
    registerFederationBackendHandlers({
      router,
      backend: { continueThreadEnvironmentStartup } as unknown as FederationBackendOperations,
      resolveSourceInstance: () => knownSender ? { label: "Viewer Mac", celestialIcon: "moon" } : undefined,
    });
    await router.routeEnvelope({
      sourcePeerId: "viewer",
      envelope: {
        id: "continue-1", kind: "request", protocolVersion: 1,
        method: FEDERATION_BACKEND_METHODS.continueThreadEnvironmentStartup,
        sourceInstanceId: "viewer", targetInstanceId: "owner", createdAt: 1_000,
        params: {
          backend: "codex", threadId: "failed-setup",
          fallbackTurn: {
            input: [{ type: "text", text: "Resume this work" }],
            messageOrigin: { kind: "agent", sourceThread: {
              backend: "codex", threadId: "source-thread", turnId: "source-turn", rootTurnId: "root-turn",
              instanceId: "spoofed-instance", instanceLabel: "Spoofed Mac", celestialIcon: "black-hole",
            } },
          },
        },
      },
    });
    expect(continueThreadEnvironmentStartup).toHaveBeenCalledExactlyOnceWith({
      backend: "codex", threadId: "failed-setup",
      fallbackTurn: {
        input: [{ type: "text", text: "Resume this work" }],
        messageOrigin: { kind: "agent", sourceThread: {
          backend: "codex", threadId: "source-thread", turnId: "source-turn", rootTurnId: "root-turn",
          instanceId: "viewer",
          ...(knownSender ? { instanceLabel: "Viewer Mac", celestialIcon: "moon" } : {}),
        } },
      },
    }, "agent");
  });

  it("round-trips versioned owner parent validation and requires thread_grouping", async () => {
    const request = { backend: "codex" as const, threadId: "child", parentThreadId: "parent", parentBackend: "claude" as const, dryRun: true };
    const response = { ok: false as const, error: { code: "invalid_arguments" as const, message: "Parent is archived." } };
    const backend = { mutateThreadParentV1: vi.fn(async () => response), setThreadParent: vi.fn() };
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    let rpc: FederationRpcEndpoint;
    const connect = (capabilities: FederationCapability[]): void => {
      router.registerConnection({ peerId: "viewer", capabilities,
        sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    };
    registerFederationBackendHandlers({ router, backend: backend as unknown as FederationBackendOperations });
    rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    const client = new FederationRemoteBackendClient(rpc);
    connect(["thread_grouping"]);
    expect(await client.mutateThreadParentV1(request)).toEqual(response);
    expect(backend.mutateThreadParentV1).toHaveBeenCalledExactlyOnceWith(request);
    connect(["thread_navigation", "turn_control", "thread_parent_mutation_v1"]);
    await expect(client.mutateThreadParentV1(request)).rejects.toThrow();
    expect(backend.mutateThreadParentV1).toHaveBeenCalledOnce();
    expect(backend.setThreadParent).not.toHaveBeenCalled();
  });

  it("routes startup status and cancellation to the authenticated owner without a thread ID", async () => {
    const manageLaunchpadCreation = vi.fn(async () => ({ cancellationAccepted: true }));
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    let rpc: FederationRpcEndpoint;
    router.registerConnection({ peerId: "viewer", capabilities: ["environment_actions"],
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    registerFederationBackendHandlers({ router, backend: { manageLaunchpadCreation } as unknown as FederationBackendOperations });
    rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    const client = new FederationRemoteBackendClient(rpc);
    await expect(client.manageLaunchpadCreation({ operationId: "op-1", action: "cancel" })).resolves.toEqual({ cancellationAccepted: true });
    expect(manageLaunchpadCreation).toHaveBeenCalledWith({ operationId: "op-1", action: "cancel" }, "viewer");
    router.registerConnection({ peerId: "viewer", capabilities: ["thread_detail"],
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    await expect(client.manageLaunchpadCreation({ operationId: "op-1", action: "cancel" })).rejects.toThrow();
    expect(manageLaunchpadCreation).toHaveBeenCalledOnce();
  });

  it("delivers launchpad setup progress with owner timing and operation identity", async () => {
    const progress = { directoryKey: "starting:op-1", operationId: "op-1", startedAt: 100, at: 200,
      environmentId: "env", environmentName: "Env", command: "install", phase: "started" as const };
    const onEnvironmentSetupProgress = vi.fn();
    const materializeDirectoryLaunchpad = vi.fn<FederationBackendOperations["materializeDirectoryLaunchpad"]>(async (_request, options) => {
      options?.onCodexEnvironmentSetupProgress?.(progress);
      return { backend: "codex", threadId: "new-thread", executionMode: "default", workMode: "local" };
    });
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    let rpc: FederationRpcEndpoint;
    router.registerConnection({ peerId: "viewer", capabilities: ["environment_actions"],
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    registerFederationBackendHandlers({ router, backend: { materializeDirectoryLaunchpad } as unknown as FederationBackendOperations, onEnvironmentSetupProgress });
    rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    await new FederationRemoteBackendClient(rpc).materializeDirectoryLaunchpad({ directoryKey: "repo", operationId: "op-1" });
    expect(onEnvironmentSetupProgress).toHaveBeenCalledWith(progress, "viewer");
  });
  it("round-trips owner-collated family pricing and requires thread_detail", async () => {
    const request = { backend: "codex" as const, threadId: "parent" };
    const family = { readAt: 42, members: [
      { backend: "codex", threadId: "parent", title: "Parent", self: true, active: false,
        totalCostMicros: 1_000_000, usageLineCount: 4, unpricedUsageLineCount: 0 },
      { backend: "claude", threadId: "child", title: "Child", self: false, active: true,
        totalCostMicros: 2_000_000, usageLineCount: 5, unpricedUsageLineCount: 1 },
    ] };
    const backend = { readThreadFamilyPricing: vi.fn(async () => family) };
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    let rpc: FederationRpcEndpoint;
    const connect = (capabilities: FederationCapability[]): void => {
      router.registerConnection({ peerId: "viewer", capabilities,
        sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    };
    registerFederationBackendHandlers({ router, backend: backend as unknown as FederationBackendOperations });
    rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    const client = new FederationRemoteBackendClient(rpc);
    connect(["thread_detail"]);
    expect(await client.readThreadFamilyPricing(request)).toEqual(family);
    expect(backend.readThreadFamilyPricing).toHaveBeenCalledExactlyOnceWith(request);
    connect(["thread_navigation"]);
    await expect(client.readThreadFamilyPricing(request)).rejects.toThrow();
    expect(backend.readThreadFamilyPricing).toHaveBeenCalledOnce();
  });

  it("names the sending instance on bare thread links in start and steer input", async () => {
    const sender = "pwr_c9a3be06-b652-48df-9ea0-0a165344f86b";
    const request = vi.fn(async (_call: { method: string; params: unknown }) => ({}));
    const prepareTurnInput = vi.fn(async (input: readonly AppServerTurnInputItem[]) => [...input]);
    const client = new FederationRemoteBackendClient(
      { request } as unknown as FederationRpcEndpoint,
      undefined,
      prepareTurnInput,
      () => sender,
    );
    const local = "[Claude exit on early steer](pwragent://thread/2eb5e094?backend=claude)";
    const peer = "[M4](pwragent://thread/01a0e504?backend=codex&instanceId=pwr_3d822fab)";
    const input: AppServerTurnInputItem[] = [{ type: "text", text: `${local} vs ${peer}` }];
    const expected = `[Claude exit on early steer](pwragent://thread/2eb5e094?backend=claude&instanceId=${sender}) vs ${peer}`;

    await client.startTurn({ backend: "codex", threadId: "owner-thread", input });
    await client.steerTurn({ backend: "codex", threadId: "owner-thread", input,
      expectedTurnId: "turn-1", requestId: "steer-1" });

    const sentText = request.mock.calls.map(([call]) =>
      ((call.params as { input: AppServerTurnInputItem[] }).input[0] as { text: string }).text);
    expect(sentText).toEqual([expected, expected]);
    // Attachment preparation sees the qualified text; steer never runs it.
    expect(prepareTurnInput).toHaveBeenCalledOnce();
    expect(prepareTurnInput.mock.calls[0]![0]).toEqual([{ type: "text", text: expected }]);
    expect(input[0]).toEqual({ type: "text", text: `${local} vs ${peer}` });
  });

  // The owner answers startTurn only once the agent has launched, but shows the
  // message before that. A viewer that gives up first reports a send that
  // landed as failed: the composer restores it and a to-do card stays open.
  it.each<[string, (client: FederationRemoteBackendClient) => Promise<unknown>]>([
    ["turn", (client) => client.startTurn({ backend: "claude", threadId: "owner-thread", input: [{ type: "text", text: "Go" }] })],
    // The owner runs a Claude review as a turn, so it launches the agent too.
    ["review", (client) => client.startReview({ backend: "claude", threadId: "owner-thread", target: { type: "uncommittedChanges" } })],
  ])("waits for an owner's slowest agent launch before calling a %s start failed", async (_kind, start) => {
    vi.useFakeTimers();
    try {
      await fc.assert(fc.asyncProperty(
        // Launch, owned MCP registration, then its fallback, each at its limit.
        fc.array(fc.integer({ min: 0, max: CLAUDE_MCP_STARTUP_TIMEOUT_MS }), { minLength: 1, maxLength: 3 }),
        async (phases) => {
          let rpc: FederationRpcEndpoint;
          const response = { backend: "claude" as const, threadId: "owner-thread", turnId: "turn-1" };
          rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
            sendEnvelope: (envelope) => {
              setTimeout(() => rpc.receiveEnvelope({ id: "response", kind: "response", requestId: envelope.id,
                protocolVersion: envelope.protocolVersion, sourceInstanceId: "owner", targetInstanceId: "viewer",
                createdAt: Date.now(), result: response }), phases.reduce((total, ms) => total + ms, 0));
            } });
          const client = new FederationRemoteBackendClient(rpc);
          const settled = start(client).then((value) => ({ value }), (error: Error) => ({ error: error.message }));
          await vi.advanceTimersByTimeAsync(3 * CLAUDE_MCP_STARTUP_TIMEOUT_MS);
          expect(await settled).toEqual({ value: response });
        },
      ), { examples: [[[CLAUDE_MCP_STARTUP_TIMEOUT_MS, 1]], [[30_000, 30_000, 30_000]]] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("round-trips directory detachment and requires environment_actions", async () => {
    const request = { backend: "codex" as const, threadId: "source-thread",
      directory: { id: "/owner/PwrGit", kind: "local" as const, label: "PwrGit", path: "/owner/PwrGit" } };
    const response = { ok: true as const, backend: "codex" as const, threadId: "source-thread", directories: [] };
    const backend = { detachDirectoryFromThread: vi.fn(async () => response) };
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    let rpc: FederationRpcEndpoint;
    const connect = (capabilities: FederationCapability[]): void => {
      router.registerConnection({ peerId: "viewer", capabilities,
        sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    };
    registerFederationBackendHandlers({ router, backend: backend as unknown as FederationBackendOperations });
    rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    const client = new FederationRemoteBackendClient(rpc);
    connect(["environment_actions"]);
    expect(await client.detachDirectoryFromThread(request)).toEqual(response);
    expect(backend.detachDirectoryFromThread).toHaveBeenCalledWith(request);
    connect(["thread_navigation"]);
    await expect(client.detachDirectoryFromThread(request)).rejects.toThrow();
    expect(backend.detachDirectoryFromThread).toHaveBeenCalledOnce();
  });

  it("round-trips content search and authenticates cancellation with transcript-read permission", async () => {
    const response = { backend: "all", fetchedAt: 1, query: "DKIM", filters: {}, contentMode: "available",
      semanticMode: "disabled", results: [], searchedScopes: ["provider_content"], unavailableScopes: [] };
    const backend = { searchThreadContent: vi.fn(async () => response), cancelThreadContentSearch: vi.fn(async () => {}) };
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    let rpc: FederationRpcEndpoint;
    const connect = (capabilities: FederationCapability[]): void => {
      router.registerConnection({ peerId: "viewer", capabilities,
        sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
    };
    registerFederationBackendHandlers({ router, backend: backend as unknown as FederationBackendOperations });
    rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    const client = new FederationRemoteBackendClient(rpc);
    const request = { searchId: "search", request: { query: "DKIM", contentMode: "available" as const,
      filters: { backend: "acp:grok" as const, includeArchived: true } } };
    connect(["thread_detail"]);
    expect(await client.searchThreadContent(request)).toEqual(response);
    expect(backend.searchThreadContent).toHaveBeenCalledWith(request,
      { requesterInstanceId: "viewer", deadlineAt: expect.any(Number) });
    await client.cancelThreadContentSearch({ searchId: "search" });
    expect(backend.cancelThreadContentSearch).toHaveBeenCalledWith({ searchId: "search" }, { requesterInstanceId: "viewer" });
    connect(["federated_search"]);
    await expect(client.searchThreadContent(request)).rejects.toThrow();
    expect(backend.searchThreadContent).toHaveBeenCalledOnce();
  });

  it("round-trips gateway connections and thread MCP selection through the owner", async () => {
    const request = { backend: "codex" as const, threadId: "thread-1" };
    const selection = { connectionIds: ["rovo"], providerServersEnabled: false };
    const backend = {
      listMcpConnections: vi.fn(async () => ({ connections: [{ id: "rovo" }] })),
      readThreadMcpConnections: vi.fn(async () => selection),
      setThreadMcpConnections: vi.fn(async () => selection),
      describeThreadMcpConnections: vi.fn(async () => ({ connections: [{ connectionId: "rovo", toolCount: 12 }] })),
    };
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    let rpc: FederationRpcEndpoint;
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_detail", "turn_control"],
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); },
    });
    registerFederationBackendHandlers({ router, backend: backend as unknown as FederationBackendOperations });
    rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer_one" }); },
    });
    const client = new FederationRemoteBackendClient(rpc);

    expect(await client.listMcpConnections()).toEqual({ connections: [{ id: "rovo" }] });
    expect(await client.readThreadMcpConnections(request)).toEqual(selection);
    expect(await client.setThreadMcpConnections({ ...request, ...selection })).toEqual(selection);
    expect(await client.describeThreadMcpConnections(request)).toEqual({ connections: [{ connectionId: "rovo", toolCount: 12 }] });
    expect(backend.listMcpConnections).toHaveBeenCalledOnce();
    expect(backend.readThreadMcpConnections).toHaveBeenCalledWith(request);
    expect(backend.setThreadMcpConnections).toHaveBeenCalledWith({ ...request, ...selection });
    expect(backend.describeThreadMcpConnections).toHaveBeenCalledWith(request);

    // A viewer with read permission can inspect connections without changing access.
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_detail"],
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); },
    });
    await expect(client.setThreadMcpConnections({ ...request, ...selection })).rejects.toThrow();
    expect(backend.setThreadMcpConnections).toHaveBeenCalledOnce();
    expect(await client.readThreadMcpConnections(request)).toEqual(selection);
  });

  it("keeps remote environment selection unbounded and forwards setup progress", async () => {
    const sent: FederationProtocolEnvelope[] = [];
    const onEnvironmentSetupProgress = vi.fn();
    const setCodexThreadEnvironment = vi.fn(async (
      request: { backend: "codex"; threadId: string },
      onProgress?: (event: { directoryKey: string; phase: "started"; at: number }) => void,
    ) => {
      onProgress?.({ directoryKey: "thread:codex:thread-1", phase: "started", at: 1 });
      return { backend: request.backend, threadId: request.threadId };
    });
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    let rpc: FederationRpcEndpoint;
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["environment_actions"],
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); },
    });
    registerFederationBackendHandlers({
      router,
      backend: { setCodexThreadEnvironment } as unknown as FederationBackendOperations,
      onEnvironmentSetupProgress,
    });
    rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => {
        sent.push(envelope);
        void router.routeEnvelope({ envelope, sourcePeerId: "viewer_one" });
      },
    });

    await new FederationRemoteBackendClient(rpc).setCodexThreadEnvironment({
      backend: "codex",
      threadId: "thread-1",
      environmentId: "node",
    });

    expect(sent[0]).not.toHaveProperty("deadlineAt");
    expect(onEnvironmentSetupProgress).toHaveBeenCalledWith(
      { directoryKey: "thread:codex:thread-1", phase: "started", at: 1 },
      "viewer_one",
    );
  });

  it("completes environment selection when progress delivery loses its viewer", async () => {
    const replies: FederationProtocolEnvelope[] = [];
    const backend = {
      setCodexThreadEnvironment: vi.fn(async (
        request: { backend: "codex"; threadId: string },
        onProgress?: (event: { directoryKey: string; phase: "started" | "stdout"; at: number }) => void,
      ) => {
        onProgress?.({ directoryKey: "thread:codex:thread-1", phase: "started", at: 1 });
        onProgress?.({ directoryKey: "thread:codex:thread-1", phase: "stdout", at: 2 });
        return { backend: request.backend, threadId: request.threadId };
      }),
    } as unknown as FederationBackendOperations;
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["environment_actions"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    const onEnvironmentSetupProgress = vi.fn(() => {
      throw new Error("Viewer disconnected");
    });
    registerFederationBackendHandlers({ router, backend, onEnvironmentSetupProgress });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "select-environment",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.setCodexThreadEnvironment,
        params: { backend: "codex", threadId: "thread-1", environmentId: "node" },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1,
      },
    });

    expect(onEnvironmentSetupProgress).toHaveBeenCalledTimes(2);
    expect(replies.at(-1)).toMatchObject({
      kind: "response",
      requestId: "select-environment",
      result: { backend: "codex", threadId: "thread-1" },
    });
  });

  it("keeps remote fork and launchpad setup requests unbounded", async () => {
    const request = vi.fn(async () => ({}));
    const client = new FederationRemoteBackendClient(
      { request } as unknown as FederationRpcEndpoint,
    );

    await client.forkThread({} as Parameters<typeof client.forkThread>[0]);
    await client.materializeDirectoryLaunchpad(
      {} as Parameters<typeof client.materializeDirectoryLaunchpad>[0],
    );

    expect(request).toHaveBeenNthCalledWith(1, expect.objectContaining({
      method: FEDERATION_BACKEND_METHODS.forkThread,
      timeoutMs: null,
    }));
    expect(request).toHaveBeenNthCalledWith(2, expect.objectContaining({
      method: FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad,
      timeoutMs: null,
    }));
  });

  it.each([true, false])("requires turn control for paid usage analysis while allowing ledger reads (%s)", async (allowed) => {
    const readUsageActivity = vi.fn(async () => ({ rows: [], truncated: false, readAt: 1, rateLimits: [] }));
    const analyzeUsageActivity = vi.fn(async () => ({ analysis: "Result" }));
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); },
    });
    router.registerConnection({
      peerId: "viewer", capabilities: allowed ? ["thread_detail", "turn_control"] : ["thread_detail"],
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); },
    });
    registerFederationBackendHandlers({ router, backend: { readUsageActivity, analyzeUsageActivity } as unknown as FederationBackendOperations });
    const client = new FederationRemoteBackendClient(rpc);
    await expect(client.readUsageActivity({ from: 1, to: 2 })).resolves.toMatchObject({ rows: [] });
    expect(readUsageActivity).toHaveBeenCalledOnce();
    const request = { backend: "codex" as const, threadId: "thread", model: "gpt-6-luna", entryLimit: 40, characterLimit: 20000 };
    if (allowed) {
      await expect(client.analyzeUsageActivity(request)).resolves.toMatchObject({ analysis: "Result" });
      expect(analyzeUsageActivity).toHaveBeenCalledExactlyOnceWith(request);
    } else {
      await expect(client.analyzeUsageActivity(request)).rejects.toThrow();
      expect(analyzeUsageActivity).not.toHaveBeenCalled();
    }
  });

  it.each([FEDERATION_BACKEND_METHODS.removeNavigationDirectory, FEDERATION_BACKEND_METHODS.archiveNavigationDirectory])(
    "prevents navigation-only peers archiving projects through %s", async (method) => {
      const removeNavigationDirectory = vi.fn();
      const replies: FederationProtocolEnvelope[] = [];
      const router = new FederationRouter({ localInstanceId: "owner_one", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
      router.registerConnection({ peerId: "viewer_one", capabilities: ["thread_navigation"],
        sendEnvelope: (envelope) => replies.push(envelope) });
      registerFederationBackendHandlers({ router, backend: { removeNavigationDirectory } as unknown as FederationBackendOperations });
      await router.routeEnvelope({ sourcePeerId: "viewer_one", envelope: {
        id: "archive-project", kind: "request", method, params: { directoryKey: "directory:/repo", archiveThreads: true },
        protocolVersion: 1, sourceInstanceId: "viewer_one", targetInstanceId: "owner_one", createdAt: 1_000,
      } });
      expect(replies[0]).toMatchObject({ kind: "error" });
      expect(removeNavigationDirectory).not.toHaveBeenCalled();
    },
  );

  it("routes project archiving through the thread-control method", async () => {
    const request = vi.fn(async () => ({ directoryKey: "directory:/repo" }));
    const client = new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint);
    await client.removeNavigationDirectory({ directoryKey: "directory:/repo", archiveThreads: true });
    expect(request).toHaveBeenCalledWith({ method: FEDERATION_BACKEND_METHODS.archiveNavigationDirectory,
      params: { directoryKey: "directory:/repo", archiveThreads: true } });
    expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.archiveNavigationDirectory]).toBe("turn_control");
  });

  it.each([true, false])("routes Agent and Token Miser changes only with turn-control permission (%s)", async (allowed) => {
    const setThreadAgent = vi.fn(async (request) => ({ ...request, agent: request.agent ?? undefined }));
    const setThreadTokenMiser = vi.fn(async (request) => ({ backend: request.backend, threadId: request.threadId, tokenMiserEnabled: request.enabled ?? undefined }));
    const router = new FederationRouter({
      localInstanceId: "owner",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer",
      remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); },
    });
    router.registerConnection({
      peerId: "viewer",
      capabilities: allowed ? ["turn_control"] : ["thread_navigation"],
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); },
    });
    registerFederationBackendHandlers({ router, backend: { setThreadAgent, setThreadTokenMiser } as unknown as FederationBackendOperations });
    const client = new FederationRemoteBackendClient(rpc);
    for (const agent of [{ name: "Manager" }, null]) {
      const request = { backend: "codex" as const, threadId: "collision", agent };
      if (allowed) {
        await expect(client.setThreadAgent(request)).resolves.toMatchObject({ agent: agent ?? undefined });
        expect(setThreadAgent).toHaveBeenLastCalledWith(request);
      } else {
        await expect(client.setThreadAgent(request)).rejects.toThrow();
        expect(setThreadAgent).not.toHaveBeenCalled();
      }
    }
    for (const enabled of [true, false, null]) {
      const request = { backend: "codex" as const, threadId: "collision", enabled };
      if (allowed) {
        await expect(client.setThreadTokenMiser(request)).resolves.toMatchObject({ tokenMiserEnabled: enabled ?? undefined });
        expect(setThreadTokenMiser).toHaveBeenLastCalledWith(request);
      } else {
        await expect(client.setThreadTokenMiser(request)).rejects.toThrow();
        expect(setThreadTokenMiser).not.toHaveBeenCalled();
      }
    }
    if (allowed) {
      setThreadAgent.mockRejectedValueOnce(new Error("Wait for the current turn to finish."));
      await expect(client.setThreadAgent({ threadId: "collision", agent: null })).rejects.toThrow("Wait for the current turn");
    }
  });

  it("changes Job Monitors only on the authorized owner of a live Codex thread", async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({
        owner: fc.integer({ min: 0, max: 1 }),
        enabled: fc.boolean(),
        request: fc.constantFrom("current", "missing", "archived", "other-provider", "no-grant", "redirect", "expired"),
      }), { minLength: 1, maxLength: 16 }),
      async (steps) => {
        const threadId = "same-thread-id";
        let now = 1_000;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
        try {
          const model = [true, true];
          const owners = model.map((initial, index) => {
            let enabled = initial;
            const instanceId = `owner-${index}`;
            const router = new FederationRouter({ localInstanceId: instanceId,
              methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
              additionalRequiredCapabilities: additionalFederationBackendCapabilities });
            const routes = ["viewer", "older-viewer"].map((peerId) => {
              const rpc = new FederationRpcEndpoint({ localInstanceId: peerId, remoteInstanceId: instanceId,
                sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: peerId }); } });
              router.registerConnection({ peerId,
                capabilities: peerId === "viewer" ? ["thread_job_monitor_control", "turn_control"] : ["turn_control"],
                sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); } });
              return { rpc, client: new FederationRemoteBackendClient(rpc) };
            });
            const resolveThread = vi.fn(async ({ threadId: id }) => {
              if (id === "missing") return {};
              return { thread: { id, source: id === "other-provider" ? "claude" : "codex",
                title: "Fixture", titleSource: "explicit", linkedDirectories: [] } };
            });
            const isCodexThreadActive = vi.fn(async (id: string) => {
              if (id === "expired") now += 60_000;
              return id === threadId || id === "expired";
            });
            const setThreadJobMonitorCreation = vi.fn(async (request) => { enabled = request.enabled; return request; });
            registerFederationBackendHandlers({ router, backend: {
              resolveThread, isCodexThreadActive, setThreadJobMonitorCreation,
            } as unknown as FederationBackendOperations });
            return { routes, value: () => enabled, setThreadJobMonitorCreation };
          });
          for (const step of steps) {
            const owner = owners[step.owner];
            const route = owner.routes[step.request === "no-grant" ? 1 : 0];
            const request = { threadId: ["missing", "archived", "other-provider", "expired"].includes(step.request)
              ? step.request : threadId, enabled: step.enabled };
            if (step.request === "current") {
              await expect(route.client.setThreadJobMonitorCreation(request)).resolves.toEqual(request);
              model[step.owner] = step.enabled;
            } else if (step.request === "redirect") {
              await expect(route.rpc.request({ method: FEDERATION_BACKEND_METHODS.setThreadJobMonitorCreation,
                params: { ...request, federationTarget: { scope: "remote", instanceId: `owner-${1 - step.owner}` } },
              })).rejects.toThrow("owner-local Codex thread");
            } else {
              await expect(route.client.setThreadJobMonitorCreation(request)).rejects.toThrow();
              expect(owner.setThreadJobMonitorCreation).not.toHaveBeenCalled();
            }
            expect(owners.map((candidate) => candidate.value())).toEqual(model);
            for (const candidate of owners) candidate.setThreadJobMonitorCreation.mockClear();
          }
        } finally {
          clock.mockRestore();
        }
      },
    ), { numRuns: 30, examples: [[[
      { owner: 0, enabled: false, request: "current" },
      { owner: 1, enabled: false, request: "no-grant" },
      { owner: 0, enabled: true, request: "archived" },
      { owner: 0, enabled: true, request: "expired" },
    ]]] });
  });

  it.each([true, false])("keeps Agent memory read and write grants separate (%s)", async (canWrite) => {
    const accessAgentMemory = vi.fn(async () => ({ content: "fixture", revision: "revision", exists: true }));
    const router = new FederationRouter({
      localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); },
    });
    router.registerConnection({
      peerId: "viewer", capabilities: canWrite ? ["thread_detail", "turn_control"] : ["thread_detail"],
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); },
    });
    registerFederationBackendHandlers({ router, backend: { accessAgentMemory } as unknown as FederationBackendOperations });
    const client = new FederationRemoteBackendClient(rpc);
    const identity = { backend: "codex", threadId: "agent" } as const;
    const read = { ...identity, operation: { action: "read_index" } } as const;
    const write = { ...identity, operation: { action: "write_index", content: "update", revision: "revision" } } as const;
    await expect(client.accessAgentMemory(read)).resolves.toMatchObject({ content: "fixture" });
    await expect(rpc.request({ method: FEDERATION_BACKEND_METHODS.readAgentMemory, params: write })).rejects.toThrow();
    if (canWrite) {
      await expect(client.accessAgentMemory(write)).resolves.toMatchObject({ content: "fixture" });
    } else {
      await expect(client.accessAgentMemory(write)).rejects.toThrow();
    }
    expect(accessAgentMemory.mock.calls).toEqual(canWrite ? [[read], [write]] : [[read]]);
  });

  it("fails closed with an actionable explanation on older owners", async () => {
    const request = vi.fn(async () => { throw Object.assign(new Error("No handler"), { code: "method_not_found" }); });
    const client = new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint);
    await expect(client.setThreadAgent({ threadId: "collision", agent: { name: "Manager" } })).rejects.toThrow("Update PwrAgent on the owning instance");
    await expect(client.setThreadTokenMiser({ threadId: "collision", enabled: false })).rejects.toThrow("Update PwrAgent on the owning instance");
    expect(request.mock.calls).toHaveLength(2);
  });

  it("lists no agent commands on older owners and explains a Stop", async () => {
    const request = vi.fn(async () => { throw Object.assign(new Error("No handler"), { code: "method_not_found" }); });
    const client = new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint);
    await expect(client.listBackgroundTerminals({ backend: "codex", threadId: "thread" }))
      .resolves.toEqual({ supported: false, terminals: [] });
    await expect(client.terminateBackgroundTerminal({ backend: "codex", threadId: "thread", processId: "session-1" }))
      .rejects.toThrow("Update PwrAgent on the owning instance");
    expect(request.mock.calls).toHaveLength(2);
  });

  it("returns completed Antigravity quota through the original owner RPC", async () => {
    const reply = Promise.withResolvers<{ backends: unknown[]; fetchedAt: number }>();
    const request = vi.fn(() => reply.promise);
    const client = new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint);
    const response = client.listBackends({ refreshAntigravityQuota: true });
    expect(request).toHaveBeenCalledExactlyOnceWith({
      method: FEDERATION_BACKEND_METHODS.listBackends,
      params: { refreshAntigravityQuota: true },
      singleFlightKey: JSON.stringify([FEDERATION_BACKEND_METHODS.listBackends, { refreshAntigravityQuota: true }]),
      timeoutMs: 45_000,
    });
    const snapshot = { backends: [{ kind: "acp:antigravity", rateLimits: [{ usedPercent: 31 }] }], fetchedAt: 2 };
    reply.resolve(snapshot);
    await expect(response).resolves.toEqual(snapshot);
    expect(request).toHaveBeenCalledOnce();
  });

  it("gates explicit review modes before sending them to an old Federation owner", async () => {
    const request = vi.fn(async (_args: { method: string }) => ({ backends: [{ kind: "codex", capabilities: {} }] }));
    const client = new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint);
    const review = { backend: "codex" as const, threadId: "parent", target: { type: "uncommittedChanges" as const }, runMode: "pwragent-sub-agent" as const };
    await expect(client.startReview(review)).rejects.toThrow("does not support explicit review modes");
    await expect(client.createScheduledThreadAction({ ...review, kind: "review", review, scheduledFor: 100, displayText: "Review" })).rejects.toThrow("does not support explicit review modes");
    await expect(client.updateScheduledThreadAction({ id: "queued-review", review })).rejects.toThrow("does not support explicit review modes");
    expect(request.mock.calls.every(([args]) => (args as { method: string }).method === FEDERATION_BACKEND_METHODS.listBackends)).toBe(true);
  });

  it("forwards the exact explicit review mode to a capable Federation owner", async () => {
    const request = vi.fn(async ({ method }: { method: string }) => method === FEDERATION_BACKEND_METHODS.listBackends
      ? { backends: [{ kind: "codex", capabilities: { reviewRunMode: true } }] }
      : { backend: "codex", threadId: "parent", turnId: "review", reviewThreadId: "parent" });
    const client = new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint);
    const review = { backend: "codex" as const, threadId: "parent", target: { type: "uncommittedChanges" as const }, runMode: "codex-sub-agent" as const };
    await client.startReview(review);
    expect(request).toHaveBeenLastCalledWith({ method: FEDERATION_BACKEND_METHODS.startReview, params: review,
      timeoutMs: START_TURN_TIMEOUT_MS });
  });

  it("requires both Federation grants and binds retained Claude review provenance to the authenticated sender", async () => {
    const review = { backend: "claude" as const, threadId: "parent", target: { type: "uncommittedChanges" as const },
      runMode: "claude-code-review" as const, messagingSource: { ownerId: "contact-owner", requestId: "request" } };
    const startReview = vi.fn(async () => ({ backend: "claude", threadId: "parent", turnId: "review", reviewThreadId: "parent" }));
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      additionalRequiredCapabilities: additionalFederationBackendCapabilities });
    const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: envelope => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    const connect = (capabilities: FederationCapability[]) => router.registerConnection({ peerId: "viewer", capabilities,
      sendEnvelope: envelope => { rpc.receiveEnvelope(envelope); } });
    registerFederationBackendHandlers({ router, backend: { startReview } as unknown as FederationBackendOperations });
    const request = (params = review, method = FEDERATION_BACKEND_METHODS.startMessagingClaudeReview as string) => rpc.request({ method, params });
    for (const grants of [["turn_control"], ["messaging_route"]] as FederationCapability[][]) {
      connect(grants);
      await expect(request()).rejects.toThrow();
    }
    connect(["turn_control", "messaging_route"]);
    await expect(request(review, FEDERATION_BACKEND_METHODS.startExtendedReview)).rejects.toThrow("messaging Claude review route");
    await expect(request({ ...review, messagingSource: { ...review.messagingSource, instanceId: "third-party" } } as typeof review))
      .rejects.toThrow("permissions could not be preserved");
    expect(startReview).not.toHaveBeenCalled();
    await request();
    expect(startReview).toHaveBeenCalledExactlyOnceWith({ ...review, messagingSource: { ...review.messagingSource, instanceId: "viewer" } });
    // Only this owner says who its reviews act for.
    const { messagingSource: _source, ...plain } = review;
    for (const [params, method] of [[review, FEDERATION_BACKEND_METHODS.startMessagingClaudeReview], [plain, FEDERATION_BACKEND_METHODS.startReview]] as const) {
      await request({ ...params, requestedBy: { causalMessagingAmbiguous: true } } as unknown as typeof review, method);
      expect((startReview.mock.lastCall as unknown as [StartReviewRequest])[0].requestedBy).toBeUndefined();
    }
  });

  it("refuses an older owner without falling back to a Claude review that drops the contact", async () => {
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === FEDERATION_BACKEND_METHODS.listBackends) return { backends: [{ kind: "claude", capabilities: { reviewRunMode: true } }] };
      throw Object.assign(new Error("No handler"), { code: "method_not_found" });
    });
    const client = new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint);
    await expect(client.startReview({ backend: "claude", threadId: "parent", target: { type: "uncommittedChanges" },
      runMode: "claude-code-review", messagingSource: { ownerId: "contact-owner", requestId: "request" } }))
      .rejects.toThrow("Update PwrAgent on the owning instance to preserve");
    expect(request.mock.calls.map(([call]) => call.method)).toEqual([
      FEDERATION_BACKEND_METHODS.listBackends, FEDERATION_BACKEND_METHODS.startMessagingClaudeReview,
    ]);
  });

  it("fails closed on an older owner which accepts generic scheduler requests", async () => {
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === FEDERATION_BACKEND_METHODS.listBackends) return { backends: [{ kind: "claude", capabilities: { reviewRunMode: true } }] };
      if (method === FEDERATION_BACKEND_METHODS.createScheduledThreadAction
        || method === FEDERATION_BACKEND_METHODS.createScheduledExtendedReview) return { action: { status: "started" } };
      throw Object.assign(new Error("No handler"), { code: "method_not_found" });
    });
    const client = new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint);
    await expect(client.createScheduledThreadAction({
      backend: "claude", threadId: "parent", kind: "review", origin: "messaging", scheduledFor: 0, displayText: "Review",
      review: { target: { type: "uncommittedChanges" }, todo: { id: "todo" },
        runMode: "claude-code-review", messagingSource: { ownerId: "contact-owner", requestId: "request" } },
    })).rejects.toThrow("Update PwrAgent on the owning instance");
    expect(request.mock.calls.map(([call]) => call.method)).toEqual([
      FEDERATION_BACKEND_METHODS.listBackends, "backend.createMessagingReviewTodo",
    ]);
  });

  it("authenticates queued Claude review to-dos and requires all three Federation grants", async () => {
    const request = {
      backend: "claude", threadId: "parent", kind: "review", origin: "messaging", scheduledFor: 0, displayText: "Review",
      review: { target: { type: "uncommittedChanges" }, todo: { id: "todo" },
        runMode: "claude-code-review", messagingSource: { ownerId: "contact-owner", requestId: "request" } },
    };
    const create = vi.fn(async () => ({ action: { status: "queued" } }));
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      additionalRequiredCapabilities: additionalFederationBackendCapabilities });
    const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner",
      sendEnvelope: envelope => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); } });
    registerFederationBackendHandlers({ router, backend: { createScheduledThreadAction: create } as unknown as FederationBackendOperations });
    const grants = ["scheduled_actions", "turn_control", "messaging_route"] as const;
    const send = (params: unknown = request, method: string = FEDERATION_BACKEND_METHODS.createMessagingReviewTodo) => rpc.request({ method, params });
    for (let mask = 0; mask < 1 << grants.length; mask++) {
      router.registerConnection({ peerId: "viewer", capabilities: grants.filter((_, index) => mask & (1 << index)),
        sendEnvelope: envelope => { rpc.receiveEnvelope(envelope); } });
      if (mask !== (1 << grants.length) - 1) await expect(send()).rejects.toThrow();
    }
    await expect(send(request, FEDERATION_BACKEND_METHODS.createScheduledThreadAction)).rejects.toThrow("messaging review to-do route");
    for (const invalid of [
      { ...request, backend: "codex" },
      { ...request, review: { ...request.review, runMode: "pwragent-sub-agent" } },
      { ...request, review: { ...request.review, messagingSource: undefined } },
      { ...request, review: { ...request.review, messagingSource: { ownerId: "", requestId: "request" } } },
      { ...request, review: { ...request.review, messagingSource: { ownerId: "contact-owner", requestId: "" } } },
      { ...request, review: { ...request.review, messagingSource: { ownerId: "contact-owner", requestId: 42 } } },
    ]) {
      await expect(send(invalid)).rejects.toThrow("permissions could not be preserved");
    }
    await expect(send({ ...request, review: { ...request.review, messagingSource: { ...request.review.messagingSource, instanceId: "third-party" } } }))
      .rejects.toThrow("permissions could not be preserved");
    expect(create).not.toHaveBeenCalled();
    const authenticated = {
      ...request, review: { ...request.review, messagingSource: { ...request.review.messagingSource, instanceId: "viewer" } },
    };
    await send();
    await send(authenticated);
    expect(create.mock.calls).toEqual([[authenticated], [authenticated]]);
  });

  it.each(["codex", "acp:legacy", undefined])("checks the scheduled review target backend %s rather than unrelated backend capabilities", async (backend) => {
    const request = vi.fn(async ({ method, params }: { method: string; params?: { cursor?: string } }) => {
      if (method === FEDERATION_BACKEND_METHODS.listBackends) return { backends: [
        { kind: "codex", capabilities: { reviewRunMode: true } },
        { kind: "acp:legacy", capabilities: {} },
      ] };
      if (method === FEDERATION_BACKEND_METHODS.listScheduledThreadActions) return {
        actions: params?.cursor ? (backend ? [{ id: "queued-review", backend }] : []) : [],
        nextCursor: params?.cursor ? undefined : "page-2",
      };
      return {};
    });
    const client = new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint);
    const update = { id: "queued-review", review: {
      target: { type: "uncommittedChanges" as const }, runMode: "pwragent-sub-agent" as const,
    } };
    if (backend === "codex") {
      await client.updateScheduledThreadAction(update);
      expect(request).toHaveBeenLastCalledWith({ method: FEDERATION_BACKEND_METHODS.updateScheduledThreadAction, params: update });
    } else {
      await expect(client.updateScheduledThreadAction(update)).rejects.toThrow(
        backend ? "does not support explicit review modes" : "Scheduled review action was not found",
      );
      expect(request.mock.calls.some(([args]) => args.method === FEDERATION_BACKEND_METHODS.updateScheduledThreadAction)).toBe(false);
    }
  });

  it("uses explicit PR routes on the owner and fails closed on older owners", async () => {
    const request = vi.fn(async () => { throw new Error("method_not_found"); });
    const client = new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint);
    const target = { type: "pullRequest" as const, url: "https://github.com/fixture/project/pull/1" };
    await expect(client.startReview({ backend: "codex", threadId: "thread", target })).rejects.toThrow("method_not_found");
    expect(request).toHaveBeenLastCalledWith({
      method: FEDERATION_BACKEND_METHODS.startPullRequestReview,
      params: { backend: "codex", threadId: "thread", target },
      timeoutMs: START_TURN_TIMEOUT_MS,
    });
    await expect(client.createScheduledThreadAction({
      backend: "codex", threadId: "thread", kind: "review", scheduledFor: 1,
      displayText: "Review PR", review: { target },
    })).rejects.toThrow("method_not_found");
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ method: FEDERATION_BACKEND_METHODS.createScheduledPullRequestReview }));
    expect(request).toHaveBeenCalledTimes(2);
    await expect(client.startReview({ backend: "codex", threadId: "thread", target: { type: "baseBranch", branch: "main" } })).rejects.toThrow();
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ method: FEDERATION_BACKEND_METHODS.startReview }));
  });

  it("coalesces concurrent identical transcript reads and releases settled results", async () => {
    let finish!: (response: AppServerReadThreadResponse) => void;
    const request = vi.fn(() => new Promise<AppServerReadThreadResponse>((resolve) => { finish = resolve; }));
    const client = new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint);
    const params = { backend: "codex" as const, threadId: "card", limit: 10, readReason: "star-map-card" as const };
    const response: AppServerReadThreadResponse = { backend: "codex", threadId: "card", fetchedAt: 1,
      replay: { entries: [], messages: [], pagination: { supportsPagination: true, hasPreviousPage: false } } };
    const first = client.readThread(params);
    const second = client.readThread(params);
    expect(request).toHaveBeenCalledTimes(1);
    finish(response);
    expect(await Promise.all([first, second])).toEqual([response, response]);
    const fresh = client.readThread(params);
    expect(request).toHaveBeenCalledTimes(2);
    finish({ ...response, fetchedAt: 2 });
    await expect(fresh).resolves.toMatchObject({ fetchedAt: 2 });
  });

  it("does not coalesce concurrent transcript reads differing in countsAsActivity, includeAccounting, or readReason", async () => {
    const pending: Array<(response: AppServerReadThreadResponse) => void> = [];
    const request = vi.fn(
      () => new Promise<AppServerReadThreadResponse>((resolve) => { pending.push(resolve); }),
    );
    const client = new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint);
    const base = {
      backend: "codex" as const,
      threadId: "card",
      limit: 10,
      countsAsActivity: false,
      includeAccounting: false,
      readReason: "star-map-card" as const,
    };
    const response: AppServerReadThreadResponse = {
      backend: "codex",
      threadId: "card",
      fetchedAt: 1,
      replay: { entries: [], messages: [], pagination: { supportsPagination: true, hasPreviousPage: false } },
    };

    const background = client.readThread(base);
    const interactive = client.readThread({ ...base, countsAsActivity: true });
    const withAccounting = client.readThread({ ...base, includeAccounting: true });
    const threadView = client.readThread({ ...base, readReason: "thread-view" });
    // Viewer routing (`federationTarget`) is stripped from dedup keys and still coalesces.
    const sameWithTarget = client.readThread({
      ...base,
      federationTarget: { scope: "remote", instanceId: "peer-1" },
    });

    expect(request).toHaveBeenCalledTimes(4);
    for (const [index, resolve] of pending.entries()) {
      resolve({ ...response, fetchedAt: index + 1 });
    }
    const results = await Promise.all([
      background,
      interactive,
      withAccounting,
      threadView,
      sameWithTarget,
    ]);
    expect(results[0]).toEqual(results[4]);
    expect(results.slice(0, 4).map((item) => item.fetchedAt)).toEqual([1, 2, 3, 4]);
  });

  it("prepares start, steer, handoff, and Star Map attachments before remote RPC", async () => {
    const request = vi.fn(async ({ method }: { method: string }) => {
      if (method === FEDERATION_BACKEND_METHODS.startTurn) {
        return { backend: "codex", threadId: "thread-1", turnId: "turn-1" };
      }
      if (method === FEDERATION_BACKEND_METHODS.controlActiveTurn) {
        return {
          ok: true,
          backend: "codex",
          threadId: "thread-1",
          turnId: "turn-live",
          requestId: "steer-1",
          disposition: "steered",
        };
      }
      return { accepted: true, threadId: "manager-1" };
    });
    const prepare = vi.fn(async (input: readonly AppServerTurnInputItem[]) =>
      input.map((item, index) => item.type === "text"
        ? item
        : { type: "federationBlob" as const, transferId: `blob-${index}` }),
    );
    const client = new FederationRemoteBackendClient(
      { request } as unknown as FederationRpcEndpoint,
      (response) => response,
      prepare,
    );
    const image = {
      type: "localImage" as const,
      name: "screen.png",
      path: "/sender/staged/screen.png",
    };

    await client.startTurn({
      backend: "codex",
      threadId: "thread-1",
      input: [{ type: "text", text: "Inspect" }, image],
    });
    await client.controlActiveTurn({
      operation: "steer",
      backend: "codex",
      threadId: "thread-1",
      requestId: "steer-1",
      input: [{ type: "text", text: "Also inspect" }, image],
    });
    await client.materializeDirectoryLaunchpad({
      directoryKey: "dir:/repo",
      input: [{ type: "text", text: "Delegate" }, image],
    });
    await client.starMapIntake({
      requestId: "intake-1",
      request: "Create a manager",
      attachments: [image],
    });

    expect(request).toHaveBeenNthCalledWith(1, expect.objectContaining({
      method: FEDERATION_BACKEND_METHODS.startTurn,
      params: expect.objectContaining({
        input: [
          { type: "text", text: "Inspect" },
          { type: "federationBlob", transferId: "blob-1" },
        ],
      }),
    }));
    expect(request).toHaveBeenNthCalledWith(2, expect.objectContaining({
      method: FEDERATION_BACKEND_METHODS.controlActiveTurn,
      params: expect.objectContaining({
        input: [
          { type: "text", text: "Also inspect" },
          { type: "federationBlob", transferId: "blob-1" },
        ],
      }),
    }));
    expect(request).toHaveBeenNthCalledWith(3, expect.objectContaining({
      method: FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad,
      params: expect.objectContaining({
        directoryKey: "dir:/repo",
        input: [
          { type: "text", text: "Delegate" },
          { type: "federationBlob", transferId: "blob-1" },
        ],
      }),
    }));
    expect(request).toHaveBeenNthCalledWith(4, expect.objectContaining({
      method: FEDERATION_BACKEND_METHODS.starMapIntake,
      params: {
        requestId: "intake-1",
        request: "Create a manager",
        attachments: [{ type: "federationBlob", transferId: "blob-0" }],
      },
    }));
    expect(JSON.stringify(request.mock.calls)).not.toContain(image.path);
  });

  it("resolves verified steer refs and rejects raw peer Star Map paths", async () => {
    const controlActiveTurn = vi.fn(async (request) => ({
      ok: true as const,
      backend: request.backend,
      threadId: request.threadId,
      requestId: request.requestId,
      turnId: "turn-live",
      disposition: "steered" as const,
    }));
    const starMapIntake = vi.fn(async () => ({
      accepted: true,
      threadId: "manager-1",
    }));
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["turn_control", "environment_actions"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({
      router,
      backend: {
        controlActiveTurn,
        starMapIntake,
      } as unknown as FederationBackendOperations,
      resolveTurnInput: async (input) => {
        if (input.some((item) => item.type !== "federationBlob")) {
          throw new Error("Peer paths are forbidden.");
        }
        return [{
          type: "localImage",
          name: "screen.png",
          path: "/receiver/staged/screen.png",
        }];
      },
    });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "steer-with-blob",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.controlActiveTurn,
        params: {
          operation: "steer",
          backend: "codex",
          threadId: "thread-1",
          requestId: "steer-1",
          input: [{ type: "federationBlob", transferId: "blob-1" }],
        },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "star-map-with-path",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.starMapIntake,
        params: {
          requestId: "intake-1",
          request: "Create a manager",
          attachments: [{
            type: "localImage",
            path: "/peer/controlled/screen.png",
          }],
        },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_001,
      },
    });

    expect(controlActiveTurn).toHaveBeenCalledWith(expect.objectContaining({
      input: [{
        type: "localImage",
        name: "screen.png",
        path: "/receiver/staged/screen.png",
      }],
    }));
    expect(starMapIntake).not.toHaveBeenCalled();
    expect(replies).toContainEqual(expect.objectContaining({
      kind: "error",
      requestId: "star-map-with-path",
    }));
    const intake = { requestId: "intake-2", request: "Make a thread", directoryKey: "project" };
    await router.routeEnvelope({ sourcePeerId: "viewer_one", envelope: {
      id: "star-map-direct", kind: "request", protocolVersion: 1, sourceInstanceId: "viewer_one", targetInstanceId: "owner_one", createdAt: 1_002,
      method: FEDERATION_BACKEND_METHODS.starMapIntake, params: intake,
    } });
    expect(starMapIntake).toHaveBeenCalledExactlyOnceWith(intake, "federation");
  });

  it("sends answer screenshots as blobs and resolves them only through the owner's resolver", async () => {
    const request = vi.fn(async () => ({
      backend: "claude",
      threadId: "thread-1",
      requestId: "input-1",
    }));
    const prepare = vi.fn(async (input: readonly AppServerTurnInputItem[]) =>
      input.map((_item, index) => ({ type: "federationBlob" as const, transferId: `blob-${index}` })),
    );
    const client = new FederationRemoteBackendClient(
      { request } as unknown as FederationRpcEndpoint,
      (response) => response,
      prepare,
    );
    const image = {
      type: "localImage" as const,
      name: "screen.png",
      path: "/sender/staged/screen.png",
    };
    const answer = {
      backend: "claude" as const,
      threadId: "thread-1",
      requestId: "input-1",
      response: { answers: { scope: { answers: ["Look at this"] } } },
    };

    await client.submitServerRequest({ ...answer, answerImages: [{ questionId: "scope", image }] });
    await client.submitServerRequest(answer);

    expect(request).toHaveBeenNthCalledWith(1, {
      method: FEDERATION_BACKEND_METHODS.submitServerRequest,
      params: {
        ...answer,
        answerImages: [{ questionId: "scope", image: { type: "federationBlob", transferId: "blob-0" } }],
      },
    });
    // An answer without screenshots keeps the shape older owners already take.
    expect(request).toHaveBeenNthCalledWith(2, {
      method: FEDERATION_BACKEND_METHODS.submitServerRequest,
      params: answer,
    });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(request.mock.calls)).not.toContain(image.path);

    const resolved: number[] = [];
    const submitServerRequest = vi.fn(async (params: { requestId: string }) => ({
      backend: "claude",
      threadId: "thread-1",
      requestId: params.requestId,
    }));
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["pending_request_control"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({
      router,
      backend: { submitServerRequest } as unknown as FederationBackendOperations,
      resolveTurnInput: async (input) => {
        resolved.push(input.length);
        if (input.some((item) => item.type !== "federationBlob")) {
          throw new Error("Peer paths are forbidden.");
        }
        return input.map(() => ({
          type: "localImage" as const,
          name: "screen.png",
          path: "/receiver/staged/screen.png",
        }));
      },
    });
    const envelope = (id: string, params: unknown) => ({
      id,
      kind: "request" as const,
      method: FEDERATION_BACKEND_METHODS.submitServerRequest,
      params,
      protocolVersion: 1,
      sourceInstanceId: "viewer_one",
      targetInstanceId: "owner_one",
      createdAt: 1_000,
    });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: envelope("answer-with-blob", {
        ...answer,
        answerImages: [{ questionId: "scope", image: { type: "federationBlob", transferId: "blob-0" } }],
      }),
    });
    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: envelope("answer-with-path", {
        ...answer,
        requestId: "input-2",
        answerImages: [{ questionId: "scope", image: { type: "localImage", path: "/peer/controlled/secret.png" } }],
      }),
    });

    expect(submitServerRequest).toHaveBeenCalledExactlyOnceWith({
      ...answer,
      answerImages: [{
        questionId: "scope",
        image: { type: "localImage", name: "screen.png", path: "/receiver/staged/screen.png" },
      }],
    });
    expect(replies).toContainEqual(expect.objectContaining({
      kind: "error",
      requestId: "answer-with-path",
    }));

    // More screenshots than an answer takes are refused before any blob is
    // fetched.
    const submitCalls = submitServerRequest.mock.calls.length;
    const resolveCalls = resolved.length;
    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: envelope("answer-over-limit", {
        ...answer,
        requestId: "input-3",
        answerImages: Array.from({ length: 11 }, (_, index) => ({
          questionId: "scope",
          image: { type: "federationBlob", transferId: `blob-${index}` },
        })),
      }),
    });
    expect(replies).toContainEqual(expect.objectContaining({
      kind: "error",
      requestId: "answer-over-limit",
    }));
    expect(resolved).toHaveLength(resolveCalls);
    expect(submitServerRequest.mock.calls).toHaveLength(submitCalls);
  });

  it("negotiates launchpad metadata separately from environment actions", () => {
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.ensureDirectoryLaunchpad
      ],
    ).toBe("launchpad_metadata");
  });

  it("routes targeted admission state through messaging_route", async () => {
    const resolveThreadAdmissionState = vi.fn(async () => ({
      threadStatus: "active" as const,
      activeTurn: {
        backend: "codex" as const,
        threadId: "thread-1",
        turnId: "turn-1",
      },
    }));
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["messaging_route"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({
      router,
      backend: {
        resolveThreadAdmissionState,
      } as unknown as FederationBackendOperations,
    });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "admission-state",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.resolveThreadAdmissionState,
        params: { backend: "codex", threadId: "thread-1" },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });

    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.resolveThreadAdmissionState
      ],
    ).toBe("messaging_route");
    expect(resolveThreadAdmissionState).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(replies).toContainEqual(
      expect.objectContaining({
        kind: "response",
        requestId: "admission-state",
        result: expect.objectContaining({ threadStatus: "active" }),
      }),
    );
  });

  it("does not expose profile-local thread model migrations over federation", () => {
    expect(FEDERATION_BACKEND_METHODS).not.toHaveProperty(
      "applyThreadModelMigration",
    );
    expect(FederationRemoteBackendClient.prototype).not.toHaveProperty(
      "applyThreadModelMigration",
    );
  });

  it("carries and authenticates Agent provenance for remote thread creation", async () => {
    const materializeDirectoryLaunchpad = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "created-thread",
      executionMode: "default" as const,
      workMode: "local" as const,
      turnId: "created-turn",
    }));
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["environment_actions"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({
      router,
      backend: {
        materializeDirectoryLaunchpad,
      } as unknown as FederationBackendOperations,
      resolveSourceInstance: () => ({
        label: "Viewer Mac",
        celestialIcon: "moon",
      }),
    });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "materialize-thread",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad,
        params: {
          directoryKey: "dir:/repo",
          input: [{ type: "text", text: "Deploy the runner" }],
          messageOrigin: {
            kind: "agent",
            sourceThread: {
              backend: "codex",
              instanceId: "spoofed_instance",
              instanceLabel: "Spoofed Mac",
              threadId: "source-thread",
              turnId: "source-turn", rootTurnId: "original-root",
              title: "Runner rollout",
            },
          },
        },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });

    expect(materializeDirectoryLaunchpad).toHaveBeenCalledWith(
      {
        directoryKey: "dir:/repo",
        input: [{ type: "text", text: "Deploy the runner" }],
      },
      expect.objectContaining({
        sourceInstanceId: "viewer_one",
        turnInputSource: "agent",
        messageOrigin: {
          kind: "agent",
          sourceThread: {
            backend: "codex",
            instanceId: "viewer_one",
            instanceLabel: "Viewer Mac",
            celestialIcon: "moon",
            threadId: "source-thread",
            turnId: "source-turn", rootTurnId: "original-root",
            title: "Runner rollout",
          },
        },
      }),
    );
    expect(replies).toMatchObject([
      { kind: "response", requestId: "materialize-thread" },
    ]);
  });

  it("sends thread-creation provenance from the remote backend client", async () => {
    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => sent.push(envelope),
    });
    const client = new FederationRemoteBackendClient(rpc);
    const pending = client.materializeDirectoryLaunchpad(
      {
        directoryKey: "dir:/repo",
        input: [{ type: "text", text: "Deploy the runner" }],
      },
      {
        messageOrigin: {
          kind: "agent",
          sourceThread: {
            backend: "codex",
            threadId: "source-thread",
          },
        },
      },
    );
    const request = sent.at(-1)!;
    expect(request).toMatchObject({
      method: FEDERATION_BACKEND_METHODS.materializeDirectoryLaunchpad,
      params: {
        directoryKey: "dir:/repo",
        input: [{ type: "text", text: "Deploy the runner" }],
        messageOrigin: {
          kind: "agent",
          sourceThread: {
            backend: "codex",
            threadId: "source-thread",
          },
        },
      },
    });

    rpc.receiveEnvelope({
      id: "materialize-response",
      kind: "response",
      requestId: request.id,
      protocolVersion: 1,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 1_100,
      result: {
        backend: "codex",
        threadId: "created-thread",
        executionMode: "default",
        workMode: "local",
        turnId: "created-turn",
      },
    });
    await expect(pending).resolves.toMatchObject({
      threadId: "created-thread",
      turnId: "created-turn",
    });
  });

  it("rejects grouping RPCs from a legacy thread-navigation peer", async () => {
    const backend = {
      setThreadParent: vi.fn(),
      updateSubthreadOrder: vi.fn(),
      setSubthreadsCollapsed: vi.fn(),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "legacy_viewer",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });

    for (const [id, method, params] of [
      [
        "unlink",
        FEDERATION_BACKEND_METHODS.setThreadParent,
        { backend: "codex", threadId: "thread-child", expectedParent: { backend: "codex", threadId: "thread-parent" } },
      ],
      [
        "order",
        FEDERATION_BACKEND_METHODS.updateSubthreadOrder,
        {
          backend: "codex",
          parentThreadId: "thread-parent",
          threadIds: ["thread-child"],
        },
      ],
      [
        "collapse",
        FEDERATION_BACKEND_METHODS.setSubthreadsCollapsed,
        {
          backend: "codex",
          parentThreadId: "thread-parent",
          collapsed: true,
        },
      ],
    ] as const) {
      await router.routeEnvelope({
        sourcePeerId: "legacy_viewer",
        envelope: {
          id,
          kind: "request",
          method,
          params,
          protocolVersion: 1,
          sourceInstanceId: "legacy_viewer",
          targetInstanceId: "owner_one",
          createdAt: 1_000,
        },
      });
    }

    expect(backend.setThreadParent).not.toHaveBeenCalled();
    expect(backend.updateSubthreadOrder).not.toHaveBeenCalled();
    expect(backend.setSubthreadsCollapsed).not.toHaveBeenCalled();
    expect(replies).toMatchObject([
      {
        kind: "error",
        requestId: "unlink",
        error: { code: "capability_denied", message: expect.stringContaining("thread_grouping") },
      },
      {
        kind: "error",
        requestId: "order",
        error: {
          code: "capability_denied",
          message: expect.stringContaining("thread_grouping"),
        },
      },
      {
        kind: "error",
        requestId: "collapse",
        error: {
          code: "capability_denied",
          message: expect.stringContaining("thread_grouping"),
        },
      },
    ]);
  });

  it.each([
    ["snapshot", FEDERATION_BACKEND_METHODS.getNavigationSnapshot, {}],
    ["full transport", FEDERATION_BACKEND_METHODS.getNavigationSnapshot, { transport: { protocol: 1 } }],
    ["delta transport", FEDERATION_BACKEND_METHODS.getNavigationSnapshot, { transport: { protocol: 1, baseRevision: "old" } }],
    ["sparse transport", FEDERATION_BACKEND_METHODS.getNavigationSnapshot,
      { transport: { protocol: 1, selection: { kind: "threads", threadKeys: ["acp%3Agrok:thread-1"] } } }],
    ["descendant snapshot", FEDERATION_BACKEND_METHODS.getNavigationDescendantPage, { threadKeys: ["codex:parent"] }],
  ])("rejects alpha %s requests with an upgrade instruction before loading any collection", async (_label, method, request) => {
    const backend = { getNavigationSnapshot: vi.fn(), listThreads: vi.fn() } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "owner_one", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES });
    router.registerConnection({ peerId: "viewer_one", capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => replies.push(envelope) });
    registerFederationBackendHandlers({ router, backend });
    await router.routeEnvelope({ sourcePeerId: "viewer_one", envelope: {
      id: "alpha-request", kind: "request", method: method as string, params: request,
      protocolVersion: 1, sourceInstanceId: "viewer_one", targetInstanceId: "owner_one", createdAt: 1_000,
    } });
    expect(replies[0]).toMatchObject({ kind: "error", error: {
      code: "handler_failed", message: expect.stringContaining("Upgrade the requesting PwrAgent instance"),
    } });
    expect(backend.getNavigationSnapshot).not.toHaveBeenCalled();
    expect(backend.listThreads).not.toHaveBeenCalled();
  });

  it("filters and bounds jump-search navigation rows before crossing the wire", async () => {
    const threads = Array.from({ length: 1_200 }, (_, index) => ({
      id: `thread-${index}`,
      title: `Unrelated ${index}`,
      titleSource: "explicit" as const,
      linkedDirectories: [],
      source: "codex" as const,
      inbox: { inInbox: false },
      createdAt: index,
      updatedAt: index,
      ...(index === 553
        ? {
            prs: [{
              provider: "github.com",
              number: 553,
              org: "pwrdrvr",
              repo: "PwrAgent",
              state: "pending" as const,
              url: "https://github.com/pwrdrvr/PwrAgent/pull/553",
            }],
          }
        : {}),
    } satisfies NavigationThreadSummary));
    const backend = {
      getNavigationSnapshot: vi.fn(async () => ({
        backend: "all" as const,
        fetchedAt: 1_000,
        unchanged: false,
        threads,
        inboxThreadKeys: [],
        directories: [],
        launchpadDefaults: {
          backend: "codex" as const,
          executionMode: "default" as const,
        },
      })),
      searchNavigationThreads: vi.fn(async (request) => ({
        results: rankThreadJumpMatches(threads, request.query).slice(
          0,
          request.limit ?? 8,
        ),
      })),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "jump-search",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.searchNavigationThreads,
        params: { query: "553", limit: 8 },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });

    expect(replies[0]).toMatchObject({
      kind: "response",
      result: {
        results: [{ id: "thread-553" }],
      },
    });
    expect(JSON.stringify(replies[0]).length).toBeLessThan(
      JSON.stringify(threads).length / 100,
    );
    expect(backend.searchNavigationThreads).toHaveBeenCalledWith({
      query: "553",
      limit: 8,
    });
    expect(backend.getNavigationSnapshot).not.toHaveBeenCalled();
  });

  it("reports bounded search as unsupported without building a full snapshot", async () => {
    const backend = {
      getNavigationSnapshot: vi.fn(),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "jump-search-unsupported",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.searchNavigationThreads,
        params: { query: "553", limit: 8 },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });

    expect(replies[0]).toMatchObject({
      kind: "error",
      error: { code: "method_not_found" },
    });
    expect(backend.getNavigationSnapshot).not.toHaveBeenCalled();
  });

  it("routes generic search filters to a bounded owner response", async () => {
    const match = {
      id: "thread-553",
      title: "Collector result",
      titleSource: "explicit" as const,
      linkedDirectories: [],
      source: "codex" as const,
      projectKey: "PwrSuiteLab",
      updatedAt: 5_000,
    };
    const listThreads = vi.fn();
    const searchFederatedThreads = vi.fn(async () => ({
      threads: [match],
      totalCount: 1_200,
      truncated: true,
    }));
    const backend = {
      getNavigationSnapshot: vi.fn(),
      listThreads,
      searchFederatedThreads,
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["federated_search"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });
    const request = {
      query: "collector",
      backend: "codex" as const,
      includeArchived: true,
      projectKeys: ["PwrSuiteLab"],
      updatedAfter: 4_000,
      updatedBefore: 6_000,
      limit: 10,
    };

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "generic-search",
        deadlineAt: Date.now() + 10_000,
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.searchFederatedThreads,
        params: request,
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });

    expect(replies[0]).toMatchObject({
      kind: "response",
      result: {
        threads: [{ id: "thread-553" }],
        totalCount: 1_200,
        truncated: true,
      },
    });
    expect(searchFederatedThreads).toHaveBeenCalledWith(request, {
      deadlineAt: expect.any(Number),
    });
    expect(listThreads).not.toHaveBeenCalled();
  });

  it("routes thread reactions through the thread-navigation capability", async () => {
    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => sent.push(envelope),
      now: () => 1_000,
    });
    const client = new FederationRemoteBackendClient(rpc);

    const pending = client.setThreadReaction({
      backend: "codex",
      threadId: "thread-remote",
      emoji: "👀",
      present: true,
    });
    const request = sent.at(-1)!;
    expect(request).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.setThreadReaction,
      params: {
        backend: "codex",
        threadId: "thread-remote",
        emoji: "👀",
        present: true,
      },
    });
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.setThreadReaction
      ],
    ).toBe("thread_navigation");

    rpc.receiveEnvelope({
      id: "response-reaction",
      kind: "response",
      requestId: request.id,
      protocolVersion: 1,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 1_100,
      result: {
        backend: "codex",
        threadId: "thread-remote",
        reactions: ["✋", "👀"],
      },
    });
    await expect(pending).resolves.toEqual({
      backend: "codex",
      threadId: "thread-remote",
      reactions: ["✋", "👀"],
    });
  });

  it("reads remote PwrSnap status through its dedicated capability", async () => {
    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => sent.push(envelope),
      now: () => 1_000,
    });
    const client = new FederationRemoteBackendClient(rpc);

    const pending = client.readPwrSnapConnectionStatus();
    const request = sent.at(-1)!;
    expect(request).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.readPwrSnapConnectionStatus,
      params: {},
    });
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.readPwrSnapConnectionStatus
      ],
    ).toBe("pwrsnap_connection");

    rpc.receiveEnvelope({
      id: "response-pwrsnap",
      kind: "response",
      requestId: request.id,
      protocolVersion: 1,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 1_100,
      result: {
        connectionId: "pwrsnap",
        displayName: "PwrSnap",
        availability: "running",
        configured: true,
      },
    });
    await expect(pending).resolves.toMatchObject({
      availability: "running",
      configured: true,
    });
  });

  it("queries on-demand load through thread_navigation with a tight deadline", async () => {
    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => sent.push(envelope),
      now: () => 1_000,
    });
    const client = new FederationRemoteBackendClient(rpc);

    const pending = client.getLoadStatus();
    const request = sent.at(-1)!;
    expect(request).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.getLoadStatus,
      params: {},
    });
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.getLoadStatus
      ],
    ).toBe("thread_navigation");
    // Load queries carry the short leash, not the default 30s one —
    // fleet fan-outs degrade on a slow peer instead of stalling.
    expect(request.deadlineAt).toBe(1_000 + FEDERATION_LOAD_STATUS_TIMEOUT_MS);

    rpc.receiveEnvelope({
      id: "response-load",
      kind: "response",
      requestId: request.id,
      protocolVersion: 1,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 1_100,
      result: {
        loadAvg1: 2.5,
        loadAvg5: 1.75,
        loadAvg15: 1.5,
        availableMemoryBytes: 8_000_000_000,
        diskFreeBytes: 250_000_000_000,
        sampledAt: 1_050,
      },
    });
    await expect(pending).resolves.toMatchObject({
      loadAvg1: 2.5,
      availableMemoryBytes: 8_000_000_000,
      sampledAt: 1_050,
    });
  });

  it("routes unpublished commit summaries and diffs through thread-detail RPC", async () => {
    const listWorktreeUnpublishedCommits = vi.fn(async () => ({
      commits: [],
      totalCommits: 0,
      truncated: false,
      maxCommits: 20,
      maxFilesPerCommit: 50,
    }));
    const getWorktreeUnpublishedCommitDiff = vi.fn(async () => ({
      detail: undefined,
    }));
    const backend = {
      listWorktreeUnpublishedCommits,
      getWorktreeUnpublishedCommitDiff,
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      now: () => 2_000,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_detail"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });
    const baseRequest = {
      backend: "codex" as const,
      threadId: "thread-1",
      worktreePath: "/remote/repo",
    };

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "list-unpublished",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.listWorktreeUnpublishedCommits,
        params: baseRequest,
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "read-unpublished-diff",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.getWorktreeUnpublishedCommitDiff,
        params: {
          ...baseRequest,
          commitSha: "a".repeat(40),
          path: "/remote/repo/file.ts",
        },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_100,
      },
    });

    expect(listWorktreeUnpublishedCommits).toHaveBeenCalledWith(baseRequest);
    expect(getWorktreeUnpublishedCommitDiff).toHaveBeenCalledWith({
      ...baseRequest,
      commitSha: "a".repeat(40),
      path: "/remote/repo/file.ts",
    });
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.listWorktreeUnpublishedCommits
      ],
    ).toBe("thread_detail");
    expect(replies).toMatchObject([
      { kind: "response", requestId: "list-unpublished" },
      { kind: "response", requestId: "read-unpublished-diff" },
    ]);
  });

  it.each([true, false])("routes retained output inspection with thread-detail authorization (%s)", async (allowed) => {
    const result = { available: true, text: "owner output", offset: 0, totalCharacters: 12 };
    const inspectTokenMiserOutput = vi.fn(async () => result);
    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one", remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => sent.push(envelope),
    });
    const router = new FederationRouter({
      localInstanceId: "owner_one", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one", capabilities: allowed ? ["thread_detail"] : ["thread_navigation"],
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); },
    });
    registerFederationBackendHandlers({ router, backend: { inspectTokenMiserOutput } as unknown as FederationBackendOperations });
    const client = new FederationRemoteBackendClient(rpc);
    const request = { backend: "codex" as const, threadId: "thread-1", objectId: "object-1", source: "original" as const, offset: 16_000 };
    const pending = client.inspectTokenMiserOutput(request);
    const check = allowed ? expect(pending).resolves.toEqual(result) : expect(pending).rejects.toThrow();
    await router.routeEnvelope({ sourcePeerId: "viewer_one", envelope: sent[0]! });
    await check;
    if (allowed) expect(inspectTokenMiserOutput).toHaveBeenCalledWith(request);
    else expect(inspectTokenMiserOutput).not.toHaveBeenCalled();
  });

  it("sends unpublished commit reads from the remote backend client", async () => {
    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => sent.push(envelope),
    });
    const client = new FederationRemoteBackendClient(rpc);
    const request = {
      backend: "codex" as const,
      threadId: "thread-1",
      worktreePath: "/remote/repo",
    };

    const pending = client.listWorktreeUnpublishedCommits(request);
    const envelope = sent.at(-1)!;
    expect(envelope).toMatchObject({
      method: FEDERATION_BACKEND_METHODS.listWorktreeUnpublishedCommits,
      params: request,
    });
    rpc.receiveEnvelope({
      id: "list-response",
      kind: "response",
      requestId: envelope.id,
      protocolVersion: 1,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 1_000,
      result: {
        commits: [],
        totalCommits: 0,
        truncated: false,
        maxCommits: 20,
        maxFilesPerCommit: 50,
      },
    });

    await expect(pending).resolves.toMatchObject({ totalCommits: 0 });
  });

  it("maps federation backend methods to local app-server operations", async () => {
    const backend: FederationBackendOperations = {
      listThreads: vi.fn(async () => ({
        backend: "codex",
        fetchedAt: 1_000,
        threads: [],
      })),
      readThread: vi.fn(),
      analyzeThreadToolHistory: vi.fn(),
      inspectTokenMiserOutput: vi.fn(),
      readUsageActivity: vi.fn(),
      readThreadFamilyPricing: vi.fn(),
      analyzeUsageActivity: vi.fn(),
      listSkills: vi.fn(),
      listBackends: vi.fn(),
      archiveThread: vi.fn(async () => ({
        backend: "codex",
        threadId: "thread-1",
        archivedAt: 2_000,
        cleanup: [],
      })),
      restoreThread: vi.fn(async () => ({
        backend: "codex",
        threadId: "thread-1",
        restoredAt: 2_500,
      })),
      createScheduledThreadAction: vi.fn(async (request) => ({
        action: {
          ...request,
          id: "scheduled-1",
          origin: request.origin ?? "desktop",
          status: "scheduled" as const,
          createdAt: 2_000,
          updatedAt: 2_000,
        },
      })),
      startTurn: vi.fn(),
      readQueuedTurn: vi.fn(),
      cancelQueuedTurn: vi.fn(async ({ queueEntryId }) => ({
        queueEntryId,
        cancelled: true,
      })),
      releaseQueuedTurn: vi.fn(async ({ queueEntryId }) => ({
        queueEntryId,
        disposition: "started" as const,
        turnId: "turn-released-1",
      })),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "gateway_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      now: () => 2_000,
    });
    router.registerConnection({
      peerId: "client_one",
      capabilities: [
        "thread_navigation",
        "turn_control",
        "scheduled_actions",
      ],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({
      router,
      backend,
      resolveSourceInstance: () => ({
        label: "Client Mac",
        celestialIcon: "moon",
      }),
    });

    await router.routeEnvelope({
      sourcePeerId: "client_one",
      envelope: {
        id: "request-1",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.listThreads,
        params: { backend: "codex" },
        protocolVersion: 1,
        sourceInstanceId: "client_one",
        targetInstanceId: "gateway_one",
        createdAt: 1_000,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "client_one",
      envelope: {
        id: "request-3",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.createScheduledThreadAction,
        params: {
          backend: "codex",
          threadId: "thread-1",
          kind: "turn",
          scheduledFor: 3_000,
          displayText: "Follow up",
          turn: {
            input: [{ type: "text", text: "Follow up" }],
            messageOrigin: {
              kind: "agent",
              sourceThread: {
                backend: "codex",
                instanceId: "spoofed_instance",
                instanceLabel: "Spoofed Mac",
                celestialIcon: "black-hole",
                threadId: "source-thread",
                title: "Source thread",
              },
            },
          },
        },
        protocolVersion: 1,
        sourceInstanceId: "client_one",
        targetInstanceId: "gateway_one",
        createdAt: 1_200,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "client_one",
      envelope: {
        id: "request-4",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.releaseQueuedTurn,
        params: { queueEntryId: "held-queue-1" },
        protocolVersion: 1,
        sourceInstanceId: "client_one",
        targetInstanceId: "gateway_one",
        createdAt: 1_300,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "client_one",
      envelope: {
        id: "request-2",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.archiveThread,
        params: { backend: "codex", threadId: "thread-1" },
        protocolVersion: 1,
        sourceInstanceId: "client_one",
        targetInstanceId: "gateway_one",
        createdAt: 1_100,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "client_one",
      envelope: {
        id: "request-2-restore",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.restoreThread,
        params: { backend: "codex", threadId: "thread-1" },
        protocolVersion: 1,
        sourceInstanceId: "client_one",
        targetInstanceId: "gateway_one",
        createdAt: 1_150,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "client_one",
      envelope: {
        id: "request-3",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.cancelQueuedTurn,
        params: { queueEntryId: "queue-1" },
        protocolVersion: 1,
        sourceInstanceId: "client_one",
        targetInstanceId: "gateway_one",
        createdAt: 1_200,
      },
    });

    expect(backend.listThreads).not.toHaveBeenCalled();
    expect(backend.archiveThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(backend.restoreThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(backend.cancelQueuedTurn).toHaveBeenCalledWith({
      queueEntryId: "queue-1",
    });
    expect(backend.releaseQueuedTurn).toHaveBeenCalledWith({
      queueEntryId: "held-queue-1",
    });
    expect(backend.createScheduledThreadAction).toHaveBeenCalledWith(
      expect.objectContaining({
        backend: "codex",
        threadId: "thread-1",
        turn: {
          input: [{ type: "text", text: "Follow up" }],
          messageOrigin: {
            kind: "agent",
            sourceThread: {
              backend: "codex",
              instanceId: "client_one",
              instanceLabel: "Client Mac",
              celestialIcon: "moon",
              threadId: "source-thread",
              title: "Source thread",
            },
          },
        },
      }),
    );
    expect(replies).toMatchObject([
      {
        kind: "error",
        requestId: "request-1",
        error: { message: expect.stringContaining("full federation thread lists are retired") },
      },
      {
        kind: "response",
        requestId: "request-3",
        result: {
          action: {
            id: "scheduled-1",
            status: "scheduled",
          },
        },
      },
      {
        kind: "response",
        requestId: "request-4",
        result: {
          queueEntryId: "held-queue-1",
          disposition: "started",
          turnId: "turn-released-1",
        },
      },
      {
        kind: "response",
        requestId: "request-2",
        result: {
          backend: "codex",
          threadId: "thread-1",
        },
      },
      {
        kind: "response",
        requestId: "request-2-restore",
        result: {
          backend: "codex",
          threadId: "thread-1",
          restoredAt: 2_500,
        },
      },
      {
        kind: "response",
        requestId: "request-3",
        result: {
          queueEntryId: "queue-1",
          cancelled: true,
        },
      },
    ]);
  });

  it("reads complete thread history before minting federation cursors", async () => {
    const response: AppServerReadThreadResponse = {
      backend: "codex",
      fetchedAt: 1_000,
      threadId: "thread-1",
      replay: {
        entries: [
          {
            type: "message",
            id: "entry-1",
            role: "user",
            text: "First",
          },
          {
            type: "activity",
            id: "entry-2",
            summary: "Worked",
            status: "completed",
            details: [],
          },
          {
            type: "message",
            id: "entry-3",
            role: "assistant",
            text: "Third",
          },
          {
            type: "message",
            id: "entry-4",
            role: "user",
            text: "Fourth",
          },
        ],
        messages: [
          { id: "entry-1", role: "user", text: "First" },
          { id: "entry-3", role: "assistant", text: "Third" },
          { id: "entry-4", role: "user", text: "Fourth" },
        ],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    };
    const backend = {
      readThread: vi.fn(async () => response),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_detail"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend, historyPaging: "entry" });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "latest-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.readThread,
        params: { backend: "codex", threadId: "thread-1", limit: 2 },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "older-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.readThread,
        params: {
          backend: "codex",
          threadId: "thread-1",
          before: "entry-3",
          limit: 2,
        },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_100,
      },
    });

    expect(replies.map((reply) => reply.kind === "response"
      ? { ...reply, result: materializeFederationThreadRead(reply.result as FederationThreadReadResponse) }
      : reply)).toMatchObject([
      {
        kind: "response",
        requestId: "latest-request",
        result: {
          replay: {
            entries: [{ id: "entry-3" }, { id: "entry-4" }],
            messages: [{ id: "entry-3" }, { id: "entry-4" }],
            pagination: {
              supportsPagination: true,
              hasPreviousPage: true,
              previousCursor: "entry-3",
            },
          },
        },
      },
      {
        kind: "response",
        requestId: "older-request",
        result: {
          replay: {
            entries: [{ id: "entry-1" }, { id: "entry-2" }],
            messages: [{ id: "entry-1" }],
            pagination: {
              supportsPagination: true,
              hasPreviousPage: false,
            },
          },
        },
      },
    ]);
    expect(vi.mocked(backend.readThread).mock.calls).toEqual([
      [{ backend: "codex", threadId: "thread-1" }],
      [{ backend: "codex", threadId: "thread-1" }],
    ]);
  });

  it("does not retry a remote messaging status probe as an unbounded transcript read", async () => {
    const request = { backend: "claude" as const, threadId: "thread-1", includeTurns: false, limit: 0 };
    const readThread = vi.fn(async () => ({
      backend: "claude" as const, threadId: request.threadId, fetchedAt: 1_000, threadStatus: "idle" as const,
      replay: { entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false } },
    }));
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({ peerId: "viewer_one", capabilities: ["thread_detail"], sendEnvelope: (reply) => replies.push(reply) });
    registerFederationBackendHandlers({ router, backend: { readThread } as unknown as FederationBackendOperations });
    await router.routeEnvelope({ sourcePeerId: "viewer_one", envelope: {
      id: "status-request", kind: "request", method: FEDERATION_BACKEND_METHODS.readThread,
      params: request, protocolVersion: 1, sourceInstanceId: "viewer_one", targetInstanceId: "owner_one", createdAt: 1_000,
    } });
    expect(readThread).toHaveBeenCalledExactlyOnceWith(request);
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ kind: "response", result: { threadStatus: "idle", replay: { entries: [] } } });
  });

  it("does not lose older history when an unpaginated backend honors limit", async () => {
    const allEntries: AppServerReadThreadResponse["replay"]["entries"] = [
      {
        type: "message",
        id: "older-user",
        role: "user",
        text: "Older question",
      },
      {
        type: "message",
        id: "older-assistant",
        role: "assistant",
        text: "Older answer",
      },
      {
        type: "message",
        id: "latest-user",
        role: "user",
        text: "Latest question",
      },
      {
        type: "message",
        id: "latest-assistant",
        role: "assistant",
        text: "Latest answer",
      },
    ];
    const backend = {
      readThread: vi.fn(async (request: AppServerReadThreadRequest) => {
        const entries = request.limit === undefined
          ? allEntries
          : allEntries.slice(-request.limit);
        return {
          backend: "codex" as const,
          fetchedAt: 1_000,
          readDurationMs: request.limit === undefined ? 3 : 17,
          threadId: "thread-1",
          replay: {
            entries,
            messages: entries.flatMap((entry) =>
              entry.type === "message"
                ? [{ id: entry.id, role: entry.role, text: entry.text }]
                : []
            ),
            pagination: {
              supportsPagination: false,
              hasPreviousPage: false,
            },
          },
        };
      }),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_detail"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend, historyPaging: "entry" });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "latest-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.readThread,
        params: { backend: "codex", threadId: "thread-1", limit: 2 },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });

    expect(backend.readThread).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "thread-1" });
    expect(replies[0]).toMatchObject({
      kind: "response",
      requestId: "latest-request",
      result: {
        readDurationMs: 3,
        replay: {
          entries: [{ id: "latest-user" }, { id: "latest-assistant" }],
          pagination: {
            supportsPagination: true,
            hasPreviousPage: true,
            previousCursor: "latest-user",
          },
        },
      },
    });
  });

  it("delegates bounded reads to backends with native pagination", async () => {
    const response: AppServerReadThreadResponse = {
      backend: "codex",
      fetchedAt: 1_000,
      threadId: "thread-1",
      replay: {
        entries: [],
        messages: [],
        pagination: {
          supportsPagination: true,
          hasPreviousPage: false,
        },
      },
    };
    const backend = {
      readThread: vi.fn(async () => response),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_detail"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "native-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.readThread,
        params: {
          backend: "codex",
          threadId: "thread-1",
          before: "cursor-1",
          limit: 2,
        },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });

    expect(backend.readThread).toHaveBeenNthCalledWith(1, {
      backend: "codex",
      threadId: "thread-1",
      before: "cursor-1",
      limit: 2,
    });
    expect(backend.readThread).toHaveBeenCalledTimes(1);
    expect(replies).toHaveLength(1);
  });

  it("hands back a provider cursor when the trim leaves an overlay row leading", async () => {
    // Two entries that together overflow the frame budget while the newer one
    // fits inside it on its own, so the trim has to stop between them. A
    // message's text is measured three times over — in `entries`, in
    // `messages`, and again as `lastUserMessage` / `lastAssistantMessage`.
    const olderLargeText = "o".repeat(
      Math.floor(FEDERATION_RESPONSE_BYTE_BUDGET * 0.28),
    );
    const newestLargeText = "n".repeat(
      Math.floor(FEDERATION_RESPONSE_BYTE_BUDGET * 0.25),
    );
    // What the ACP provider itself holds. `before` is resolved against this,
    // so an id that is not in this list is an id no read can answer.
    const providerEntries: AppServerReadThreadResponse["replay"]["entries"] = [
      { type: "message", id: "entry-1", role: "user", text: "First" },
      { type: "message", id: "entry-2", role: "assistant", text: "Second" },
      { type: "message", id: "entry-3", role: "assistant", text: olderLargeText },
      { type: "message", id: "entry-4", role: "user", text: newestLargeText },
    ];
    // The persisted turn total, spliced in after the provider entry that
    // closes its turn — the same shape `mergeImmutableUsageActivities` builds.
    const usageActivity: AppServerReadThreadResponse["replay"]["entries"][number] = {
      type: "activity",
      id: "live-turn-usage-turn-1",
      summary: "Turn usage: 100 uncached in · 20 out",
      status: "completed",
      details: [],
    };
    const backend = {
      readThread: vi.fn(async (request: AppServerReadThreadRequest) => {
        // Mirrors readAcpThread: page the provider's own replay, then merge
        // the overlay rows in — but only for a live read. readAcpThread gates
        // that merge on `!request.before`, so an older page never carries them.
        const page = pageNormalizedReplay(
          {
            entries: providerEntries,
            messages: providerEntries.flatMap((entry) =>
              entry.type === "message"
                ? [{ id: entry.id, role: entry.role, text: entry.text }]
                : [],
            ),
            pagination: { supportsPagination: false, hasPreviousPage: false },
          },
          request,
        );
        const anchorIndex = request.before === undefined
          ? page.entries.findIndex((entry) => entry.id === "entry-3")
          : -1;
        const entries = anchorIndex === -1
          ? page.entries
          : [
              ...page.entries.slice(0, anchorIndex + 1),
              usageActivity,
              ...page.entries.slice(anchorIndex + 1),
            ];
        return {
          backend: "acp:claude-code" as const,
          fetchedAt: 1_000,
          threadId: "thread-1",
          replay: { ...page, entries },
        };
      }),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_detail"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "latest-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.readThread,
        params: { backend: "acp:claude-code", threadId: "thread-1" },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });

    const latestReplay = (replies[0] as { result: AppServerReadThreadResponse })
      .result.replay;
    // The trim stopped on the overlay row, which is exactly where naming the
    // page's first entry would mint a cursor the provider has never seen.
    expect(latestReplay.entries.map((entry) => entry.id)).toEqual([
      "live-turn-usage-turn-1",
      "entry-4",
    ]);
    expect(latestReplay.pagination).toEqual({
      supportsPagination: true,
      hasPreviousPage: true,
      previousCursor: "entry-4",
    });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "older-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.readThread,
        params: {
          backend: "acp:claude-code",
          threadId: "thread-1",
          before: latestReplay.pagination.previousCursor,
        },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_100,
      },
    });

    const olderReplay = (replies[1] as { result: AppServerReadThreadResponse })
      .result.replay;
    // Older history, not the newest page handed back a second time. No overlay
    // row here: readAcpThread merges those only into a live read.
    expect(olderReplay.entries.map((entry) => entry.id)).toEqual([
      "entry-1",
      "entry-2",
      "entry-3",
    ]);
    expect(olderReplay.pagination).toEqual({
      supportsPagination: true,
      hasPreviousPage: false,
    });
  });

  it("compacts an oversized retained entry below the frame ceiling", async () => {
    const oversizedOutput = "x".repeat(FEDERATION_MAX_FRAME_BYTES);
    const response: AppServerReadThreadResponse = {
      backend: "codex",
      fetchedAt: 1_000,
      threadId: "thread-1",
      replay: {
        entries: [
          {
            type: "message",
            id: "older-message",
            role: "user",
            text: "Older history remains available through the cursor.",
          },
          {
            type: "activity",
            id: "oversized-activity",
            summary: "Ran a command",
            status: "completed",
            details: [
              {
                id: "oversized-command",
                kind: "command",
                label: "Generated verbose output",
                command: {
                  displayCommand: "verbose-command",
                  output: oversizedOutput,
                },
              },
            ],
          },
        ],
        messages: [
          {
            id: "older-message",
            role: "user",
            text: "Older history remains available through the cursor.",
          },
        ],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    };
    const backend = {
      readThread: vi.fn(async () => response),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_detail"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "oversized-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.readThread,
        params: { backend: "codex", threadId: "thread-1", limit: 5 },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });

    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({
      kind: "response",
      requestId: "oversized-request",
      result: {
        replay: {
          entries: [
            {
              id: "oversized-activity",
              summary: expect.stringContaining("exceeded the federation frame limit"),
              details: [],
            },
          ],
          pagination: {
            supportsPagination: true,
            hasPreviousPage: true,
            previousCursor: "oversized-activity",
          },
        },
      },
    });
    const encryptedFrameBytes =
      Buffer.byteLength(
        JSON.stringify({ kind: "envelope", envelope: replies[0] }),
        "utf8",
      ) + 16;
    expect(encryptedFrameBytes).toBeLessThan(FEDERATION_MAX_FRAME_BYTES);
  });

  it("routes branch drift reads and mutations to the owning peer", async () => {
    const backend = {
      checkThreadBranchDrift: vi.fn(async (request) => ({
        ...request,
        checkedAt: 1_100,
        drifted: true,
        observedBranch: "main",
      })),
      updateThreadExpectedBranch: vi.fn(async (request) => ({
        ...request,
        updatedAt: 1_200,
      })),
      retainThreadBranchDrift: vi.fn(async (request) => ({
        ...request,
        retainedAt: 1_300,
      })),
    } as unknown as FederationBackendOperations;
    const ownerRouter = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    ownerRouter.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_navigation", "turn_control"],
      sendEnvelope: (envelope) => {
        rpc.receiveEnvelope(envelope);
      },
    });
    registerFederationBackendHandlers({ router: ownerRouter, backend });
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => {
        void ownerRouter.routeEnvelope({
          envelope,
          sourcePeerId: "viewer_one",
        });
      },
    });
    const client = new FederationRemoteBackendClient(rpc);

    await expect(client.checkThreadBranchDrift({
      backend: "codex",
      expectedBranch: "feature/expected",
      threadId: "thread-1",
    })).resolves.toMatchObject({
      checkedAt: 1_100,
      drifted: true,
      observedBranch: "main",
    });
    await expect(client.updateThreadExpectedBranch({
      backend: "codex",
      branch: "main",
      threadId: "thread-1",
    })).resolves.toMatchObject({
      branch: "main",
      updatedAt: 1_200,
    });
    await expect(client.retainThreadBranchDrift({
      backend: "codex",
      expectedBranch: "feature/expected",
      observedBranch: "main",
      threadId: "thread-1",
    })).resolves.toMatchObject({
      retainedAt: 1_300,
    });

    expect(backend.checkThreadBranchDrift).toHaveBeenCalledExactlyOnceWith({
      backend: "codex",
      expectedBranch: "feature/expected",
      threadId: "thread-1",
    });
    expect(backend.updateThreadExpectedBranch).toHaveBeenCalledExactlyOnceWith({
      backend: "codex",
      branch: "main",
      threadId: "thread-1",
    });
    expect(backend.retainThreadBranchDrift).toHaveBeenCalledExactlyOnceWith({
      backend: "codex",
      expectedBranch: "feature/expected",
      observedBranch: "main",
      threadId: "thread-1",
    });
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.checkThreadBranchDrift
      ],
    ).toBe("thread_navigation");
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.updateThreadExpectedBranch
      ],
    ).toBe("turn_control");
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.retainThreadBranchDrift
      ],
    ).toBe("turn_control");
  });

  it("routes sub-agent stops to the owning peer with turn-control authorization", async () => {
    const backend = {
      stopSubAgent: vi.fn(async (request) => ({
        ...request,
        stoppedAt: 1_100,
      })),
    } as unknown as FederationBackendOperations;
    const ownerRouter = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    ownerRouter.registerConnection({
      peerId: "viewer_one",
      capabilities: ["turn_control"],
      sendEnvelope: (envelope) => {
        rpc.receiveEnvelope(envelope);
      },
    });
    registerFederationBackendHandlers({ router: ownerRouter, backend });
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => {
        void ownerRouter.routeEnvelope({
          envelope,
          sourcePeerId: "viewer_one",
        });
      },
    });
    const client = new FederationRemoteBackendClient(rpc);

    await expect(client.stopSubAgent({
      backend: "codex",
      threadId: "thread-1",
      monitorId: "monitor-1",
    })).resolves.toEqual({
      backend: "codex",
      threadId: "thread-1",
      monitorId: "monitor-1",
      stoppedAt: 1_100,
    });

    expect(backend.stopSubAgent).toHaveBeenCalledExactlyOnceWith({
      backend: "codex",
      threadId: "thread-1",
      monitorId: "monitor-1",
    });
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.stopSubAgent
      ],
    ).toBe("turn_control");
  });

  it("routes pin reorder over RPC with thread_navigation authorization", async () => {
    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => sent.push(envelope),
      now: () => 1_000,
    });
    const client = new FederationRemoteBackendClient(rpc);

    const pending = client.reorderThreadPins({
      threadKeys: ["codex:thread-2", "codex:thread-1"],
    });
    const request = sent.at(-1)!;
    expect(request).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.reorderThreadPins,
      params: { threadKeys: ["codex:thread-2", "codex:thread-1"] },
    });
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.reorderThreadPins
      ],
    ).toBe("thread_navigation");

    rpc.receiveEnvelope({
      id: "response-reorder",
      kind: "response",
      requestId: request.id,
      protocolVersion: 1,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 1_100,
      result: {
        pinnedRanks: {
          "codex:thread-2": "a0",
          "codex:thread-1": "a1",
        },
      },
    });
    await expect(pending).resolves.toMatchObject({
      pinnedRanks: {
        "codex:thread-2": "a0",
        "codex:thread-1": "a1",
      },
    });
  });

  it("routes child mounts and parent changes to the owning instance", async () => {
    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => sent.push(envelope),
      now: () => 1_000,
    });
    const client = new FederationRemoteBackendClient(rpc);
    const ref = buildFederatedThreadRef({
      backend: "codex",
      instanceId: "child_one",
      threadId: "thread-child",
    });
    const summary = {
      source: "codex" as const,
      id: "thread-child",
      title: "Child",
      titleSource: "fallback" as const,
      linkedDirectories: [],
      inbox: { inInbox: false },
      parentThreadId: "thread-root",
      parentThreadBackend: "codex" as const,
      parentThreadInstanceId: "owner_one",
    };

    const mountPending = client.mountRemoteChild({
      ref,
      summary,
      instanceLabel: "Child Mac",
    });
    const mountRequest = sent.at(-1)!;
    expect(mountRequest).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.mountRemoteChild,
      params: { ref, summary, instanceLabel: "Child Mac" },
    });
    rpc.receiveEnvelope({
      id: "response-mount-child",
      kind: "response",
      requestId: mountRequest.id,
      protocolVersion: 1,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 1_100,
      result: { mounted: true },
    });
    await expect(mountPending).resolves.toEqual({ mounted: true });

    const parentPending = client.setThreadParent({
      backend: "codex",
      threadId: "thread-child",
      parentThreadId: null,
    });
    const parentRequest = sent.at(-1)!;
    expect(parentRequest).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.setThreadParent,
      params: {
        backend: "codex",
        threadId: "thread-child",
        parentThreadId: null,
      },
    });
    rpc.receiveEnvelope({
      id: "response-clear-parent",
      kind: "response",
      requestId: parentRequest.id,
      protocolVersion: 1,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 1_200,
      result: { backend: "codex", threadId: "thread-child" },
    });
    await expect(parentPending).resolves.toEqual({
      backend: "codex",
      threadId: "thread-child",
    });

    const orderPending = client.updateSubthreadOrder({
      backend: "codex",
      parentThreadId: "thread-root",
      threadIds: ["thread-child", "thread-sibling"],
    });
    const orderRequest = sent.at(-1)!;
    expect(orderRequest).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.updateSubthreadOrder,
      params: {
        backend: "codex",
        parentThreadId: "thread-root",
        threadIds: ["thread-child", "thread-sibling"],
      },
    });
    rpc.receiveEnvelope({
      id: "response-order-children",
      kind: "response",
      requestId: orderRequest.id,
      protocolVersion: 1,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 1_300,
      result: {
        backend: "codex",
        parentThreadId: "thread-root",
        threadIds: ["thread-child", "thread-sibling"],
      },
    });
    await expect(orderPending).resolves.toMatchObject({
      threadIds: ["thread-child", "thread-sibling"],
    });

    const collapsedPending = client.setSubthreadsCollapsed({
      backend: "codex",
      parentThreadId: "thread-root",
      collapsed: false,
    });
    const collapsedRequest = sent.at(-1)!;
    expect(collapsedRequest).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.setSubthreadsCollapsed,
      params: {
        backend: "codex",
        parentThreadId: "thread-root",
        collapsed: false,
      },
    });
    rpc.receiveEnvelope({
      id: "response-expand-children",
      kind: "response",
      requestId: collapsedRequest.id,
      protocolVersion: 1,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 1_400,
      result: {
        backend: "codex",
        parentThreadId: "thread-root",
        collapsed: false,
      },
    });
    await expect(collapsedPending).resolves.toMatchObject({ collapsed: false });
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.mountRemoteChild
      ],
    ).toBe("thread_navigation");
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.setThreadParent
      ],
    ).toBe("thread_grouping");
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.updateSubthreadOrder
      ],
    ).toBe("thread_grouping");
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.setSubthreadsCollapsed
      ],
    ).toBe("thread_grouping");
  });

  it("routes PR detach over RPC with turn_control authorization", async () => {
    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => sent.push(envelope),
      now: () => 1_000,
    });
    const client = new FederationRemoteBackendClient(rpc);

    const pending = client.detachThreadPullRequest({
      backend: "codex",
      threadId: "thread-1",
      pr: { provider: "github.com", org: "pwrdrvr", repo: "PwrAgnt", number: 42 },
    });
    const request = sent.at(-1)!;
    expect(request).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.detachThreadPullRequest,
      params: {
        backend: "codex",
        threadId: "thread-1",
        pr: { provider: "github.com", org: "pwrdrvr", repo: "PwrAgnt", number: 42 },
      },
    });
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.detachThreadPullRequest
      ],
    ).toBe("turn_control");

    rpc.receiveEnvelope({
      id: "response-detach",
      kind: "response",
      requestId: request.id,
      protocolVersion: 1,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 1_100,
      result: {
        backend: "codex",
        threadId: "thread-1",
        detachedPrKeys: ["github.com:pwrdrvr/PwrAgnt#42"],
        prs: [],
      },
    });
    await expect(pending).resolves.toMatchObject({
      backend: "codex",
      threadId: "thread-1",
      detachedPrKeys: ["github.com:pwrdrvr/PwrAgnt#42"],
      prs: [],
    });
  });

  it("routes PR auto-dispatch over RPC with turn_control authorization", async () => {
    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => sent.push(envelope),
      now: () => 1_000,
    });
    const client = new FederationRemoteBackendClient(rpc);

    const pending = client.setThreadPrAutoDispatch({
      backend: "codex",
      threadId: "thread-1",
      enabled: true,
    });
    const request = sent.at(-1)!;
    expect(request).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.setThreadPrAutoDispatch,
      params: {
        backend: "codex",
        threadId: "thread-1",
        enabled: true,
      },
    });
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.setThreadPrAutoDispatch
      ],
    ).toBe("turn_control");

    rpc.receiveEnvelope({
      id: "response-auto-dispatch",
      kind: "response",
      requestId: request.id,
      protocolVersion: 1,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 1_100,
      result: {
        backend: "codex",
        threadId: "thread-1",
        enabled: true,
      },
    });
    await expect(pending).resolves.toMatchObject({
      backend: "codex",
      threadId: "thread-1",
      enabled: true,
    });
  });

  it("routes pending PR auto-dispatch cancel over RPC with turn_control authorization", async () => {
    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => sent.push(envelope),
      now: () => 1_000,
    });
    const client = new FederationRemoteBackendClient(rpc);

    const pending = client.cancelThreadPrAutoDispatch({
      backend: "codex",
      threadId: "thread-1",
      fingerprint: "fingerprint-1",
    });
    const request = sent.at(-1)!;
    expect(request).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.cancelThreadPrAutoDispatch,
      params: {
        backend: "codex",
        threadId: "thread-1",
        fingerprint: "fingerprint-1",
      },
    });
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.cancelThreadPrAutoDispatch
      ],
    ).toBe("turn_control");

    rpc.receiveEnvelope({
      id: "response-auto-dispatch-cancel",
      kind: "response",
      requestId: request.id,
      protocolVersion: 1,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 1_100,
      result: {
        backend: "codex",
        threadId: "thread-1",
        fingerprint: "fingerprint-1",
        cancelled: true,
      },
    });
    await expect(pending).resolves.toMatchObject({
      backend: "codex",
      threadId: "thread-1",
      fingerprint: "fingerprint-1",
      cancelled: true,
    });
  });

  it("routes pending PR auto-dispatch send-now over RPC with turn_control authorization", async () => {
    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => sent.push(envelope),
      now: () => 1_000,
    });
    const client = new FederationRemoteBackendClient(rpc);

    const pending = client.sendThreadPrAutoDispatchNow({
      backend: "codex",
      threadId: "thread-1",
      fingerprint: "fingerprint-1",
    });
    const request = sent.at(-1)!;
    expect(request).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.sendThreadPrAutoDispatchNow,
      params: {
        backend: "codex",
        threadId: "thread-1",
        fingerprint: "fingerprint-1",
      },
    });
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.sendThreadPrAutoDispatchNow
      ],
    ).toBe("turn_control");

    rpc.receiveEnvelope({
      id: "response-auto-dispatch-send-now",
      kind: "response",
      requestId: request.id,
      protocolVersion: 1,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 1_100,
      result: {
        backend: "codex",
        threadId: "thread-1",
        fingerprint: "fingerprint-1",
        accepted: true,
      },
    });
    await expect(pending).resolves.toMatchObject({
      backend: "codex",
      threadId: "thread-1",
      fingerprint: "fingerprint-1",
      accepted: true,
    });
  });

  it("serializes remote backend requests over RPC envelopes", async () => {
    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "gateway_one",
      remoteInstanceId: "client_one",
      sendEnvelope: (envelope) => sent.push(envelope),
      now: () => 1_000,
    });
    const client = new FederationRemoteBackendClient(rpc);
    await expect(client.listThreads({ backend: "codex" })).rejects.toThrow("full federation thread lists are retired");
    expect(sent).toEqual([]);
    const pending = client.resolveThread({ backend: "codex", threadId: "thread-1" });

    expect(sent).toMatchObject([
      {
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.resolveThread,
        params: { backend: "codex", threadId: "thread-1" },
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
      },
    ]);

    rpc.receiveEnvelope({
      id: "response-1",
      kind: "response",
      requestId: sent[0]!.id,
      protocolVersion: 1,
      sourceInstanceId: "client_one",
      targetInstanceId: "gateway_one",
      createdAt: 1_100,
      result: {
        thread: { source: "codex", id: "thread-1", linkedDirectories: [] },
      },
    });

    await expect(pending).resolves.toMatchObject({
      thread: { source: "codex", id: "thread-1" },
    });

    const archivePending = client.archiveThread({
      backend: "codex",
      threadId: "thread-1",
    });
    const archiveRequest = sent.at(-1)!;
    expect(archiveRequest).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.archiveThread,
      params: { backend: "codex", threadId: "thread-1" },
      deadlineAt: 121_000,
    });
    rpc.receiveEnvelope({
      id: "response-2",
      kind: "response",
      requestId: archiveRequest.id,
      protocolVersion: 1,
      sourceInstanceId: "client_one",
      targetInstanceId: "gateway_one",
      createdAt: 1_200,
      result: {
        backend: "codex",
        threadId: "thread-1",
        archivedAt: 1_200,
        cleanup: [],
      },
    });
    await expect(archivePending).resolves.toMatchObject({
      threadId: "thread-1",
      cleanup: [],
    });

    const refreshPending = client.refreshDirectoryGitStatuses({
      directoryKeys: ["directory:/remote/repo"],
      force: true,
    });
    const refreshRequest = sent.at(-1)!;
    expect(refreshRequest).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.refreshDirectoryGitStatuses,
      params: {
        directoryKeys: ["directory:/remote/repo"],
        force: true,
      },
    });
    rpc.receiveEnvelope({
      id: "response-3",
      kind: "response",
      requestId: refreshRequest.id,
      protocolVersion: 1,
      sourceInstanceId: "client_one",
      targetInstanceId: "gateway_one",
      createdAt: 1_300,
      result: { scheduledCount: 1 },
    });
    await expect(refreshPending).resolves.toEqual({ scheduledCount: 1 });

    const refreshPrPending = client.refreshThreadPullRequests({
      backend: "codex",
      threadId: "thread-1",
      trigger: "user",
    });
    const refreshPrRequest = sent.at(-1)!;
    expect(refreshPrRequest).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.refreshThreadPullRequests,
      params: {
        backend: "codex",
        threadId: "thread-1",
        trigger: "user",
      },
    });
    rpc.receiveEnvelope({
      id: "response-pr-refresh",
      kind: "response",
      requestId: refreshPrRequest.id,
      protocolVersion: 1,
      sourceInstanceId: "client_one",
      targetInstanceId: "gateway_one",
      createdAt: 1_350,
      result: {
        backend: "codex",
        threadId: "thread-1",
        provider: "github.com",
        ghAvailable: true,
        prs: [],
      },
    });
    await expect(refreshPrPending).resolves.toMatchObject({
      backend: "codex",
      threadId: "thread-1",
      prs: [],
    });

    const refreshWorkingStatePending = client.refreshThreadGitWorkingState({
      backend: "codex",
      threadId: "thread-1",
      trigger: "user",
    });
    const refreshWorkingStateRequest = sent.at(-1)!;
    expect(refreshWorkingStateRequest).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.refreshThreadGitWorkingState,
      params: {
        backend: "codex",
        threadId: "thread-1",
        trigger: "user",
      },
    });
    rpc.receiveEnvelope({
      id: "response-working-state-refresh",
      kind: "response",
      requestId: refreshWorkingStateRequest.id,
      protocolVersion: 1,
      sourceInstanceId: "client_one",
      targetInstanceId: "gateway_one",
      createdAt: 1_360,
      result: { scheduled: true },
    });
    await expect(refreshWorkingStatePending).resolves.toEqual({ scheduled: true });

    const cancelPending = client.cancelQueuedTurn({ queueEntryId: "queue-1" });
    const cancelRequest = sent.at(-1)!;
    expect(cancelRequest).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.cancelQueuedTurn,
      params: { queueEntryId: "queue-1" },
    });
    rpc.receiveEnvelope({
      id: "response-4",
      kind: "response",
      requestId: cancelRequest.id,
      protocolVersion: 1,
      sourceInstanceId: "client_one",
      targetInstanceId: "gateway_one",
      createdAt: 1_400,
      result: {
        queueEntryId: "queue-1",
        cancelled: false,
        disposition: "already_admitted",
        turnId: "turn-1",
      },
    });
    await expect(cancelPending).resolves.toEqual({
      queueEntryId: "queue-1",
      cancelled: false,
      disposition: "already_admitted",
      turnId: "turn-1",
    });

    const releasePending = client.releaseQueuedTurn({
      queueEntryId: "held-queue-1",
    });
    const releaseRequest = sent.at(-1)!;
    expect(releaseRequest).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.releaseQueuedTurn,
      params: { queueEntryId: "held-queue-1" },
    });
    rpc.receiveEnvelope({
      id: "response-release",
      kind: "response",
      requestId: releaseRequest.id,
      protocolVersion: 1,
      sourceInstanceId: "client_one",
      targetInstanceId: "gateway_one",
      createdAt: 1_500,
      result: {
        queueEntryId: "held-queue-1",
        disposition: "started",
        turnId: "turn-released-1",
      },
    });
    await expect(releasePending).resolves.toEqual({
      queueEntryId: "held-queue-1",
      disposition: "started",
      turnId: "turn-released-1",
    });
  });

  it("routes transcript images back to their owning instance", async () => {
    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => sent.push(envelope),
      now: () => 1_000,
    });
    const ownerUrl =
      `pwragent-image://file/${encodeURIComponent("file:///Users/owner/.pwragent/profiles/default/state/image-inputs/image.png")}`;
    const transformedUrl =
      `pwragent-image://federation/owner_one/${encodeURIComponent(ownerUrl)}`;
    const transformReadThreadResponse = vi.fn((
      response: AppServerReadThreadResponse,
    ): AppServerReadThreadResponse => ({
      ...response,
      replay: {
        ...response.replay,
        messages: response.replay.messages.map((message) => ({
          ...message,
          parts: message.parts?.map((part) =>
            part.type === "image" ? { ...part, url: transformedUrl } : part,
          ),
        })),
      },
    }));
    const client = new FederationRemoteBackendClient(
      rpc,
      transformReadThreadResponse,
    );
    const readPending = client.readThread({
      backend: "codex",
      threadId: "thread-1",
    });
    const readRequest = sent.at(-1)!;
    rpc.receiveEnvelope({
      id: "response-read-thread",
      kind: "response",
      requestId: readRequest.id,
      protocolVersion: 1,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 1_100,
      result: {
        backend: "codex",
        fetchedAt: 1_100,
        threadId: "thread-1",
        replay: {
          entries: [],
          messages: [{
            id: "message-1",
            role: "user",
            text: "image",
            parts: [{ type: "image", url: ownerUrl }],
          }],
          pagination: {
            supportsPagination: false,
            hasPreviousPage: false,
          },
        },
      },
    });

    await expect(readPending).resolves.toMatchObject({
      replay: {
        messages: [{
          parts: [{
            type: "image",
            url: transformedUrl,
          }],
        }],
      },
    });
    expect(transformReadThreadResponse).toHaveBeenCalledTimes(1);

    const imagePending = client.readTranscriptImage({ url: ownerUrl });
    const imageRequest = sent.at(-1)!;
    expect(imageRequest).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.readTranscriptImage,
      params: { url: ownerUrl },
    });
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.readTranscriptImage
      ],
    ).toBe("thread_detail");
    rpc.receiveEnvelope({
      id: "response-image",
      kind: "response",
      requestId: imageRequest.id,
      protocolVersion: 1,
      sourceInstanceId: "owner_one",
      targetInstanceId: "viewer_one",
      createdAt: 1_200,
      result: {
        dataBase64: "AQID",
        mimeType: "image/png",
      },
    });
    await expect(imagePending).resolves.toEqual({
      dataBase64: "AQID",
      mimeType: "image/png",
    });
  });

  it("executes directory Git status refreshes on the target instance", async () => {
    const backend = {
      refreshDirectoryGitStatuses: vi.fn(async () => ({ scheduledCount: 1 })),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "client_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "gateway_one",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });

    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "refresh-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.refreshDirectoryGitStatuses,
        params: {
          directoryKeys: ["directory:/remote/repo"],
          force: true,
        },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_000,
      },
    });

    expect(backend.refreshDirectoryGitStatuses).toHaveBeenCalledExactlyOnceWith({
      directoryKeys: ["directory:/remote/repo"],
      force: true,
    });
    expect(replies).toMatchObject([
      {
        kind: "response",
        requestId: "refresh-request",
        result: { scheduledCount: 1 },
      },
    ]);
  });

  it("executes pull-request refreshes on the target instance", async () => {
    const refreshThreadPullRequests = vi.fn(async () => ({
      backend: "codex" as const,
      threadId: "thread-1",
      provider: "github.com" as const,
      ghAvailable: true,
      prs: [],
    }));
    const backend = {
      refreshThreadPullRequests,
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "refresh-pr-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.refreshThreadPullRequests,
        params: {
          backend: "codex",
          threadId: "thread-1",
          trigger: "user",
          branch: "fix/remote-pr-hover",
          directoryPaths: ["/remote/repo"],
          federationTarget: {
            scope: "remote",
            instanceId: "untrusted-relay-target",
          },
        },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });

    expect(refreshThreadPullRequests).toHaveBeenCalledExactlyOnceWith({
      backend: "codex",
      threadId: "thread-1",
      trigger: "user",
    });
    expect(replies).toMatchObject([
      {
        kind: "response",
        requestId: "refresh-pr-request",
        result: {
          backend: "codex",
          threadId: "thread-1",
          provider: "github.com",
          ghAvailable: true,
          prs: [],
        },
      },
    ]);
  });

  it("executes working-state refreshes on the target instance only", async () => {
    const refreshThreadGitWorkingState = vi.fn(async () => ({ scheduled: true }));
    const backend = {
      refreshThreadGitWorkingState,
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "refresh-working-state-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.refreshThreadGitWorkingState,
        params: {
          backend: "claude",
          threadId: "thread-1",
          trigger: "user",
          federationTarget: {
            scope: "remote",
            instanceId: "untrusted-relay-target",
          },
        },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });

    expect(refreshThreadGitWorkingState).toHaveBeenCalledExactlyOnceWith({
      backend: "claude",
      threadId: "thread-1",
      trigger: "user",
    });
    expect(replies).toMatchObject([
      {
        kind: "response",
        requestId: "refresh-working-state-request",
        result: { scheduled: true },
      },
    ]);
  });

  it("rejects a working-state refresh without a valid thread reference", async () => {
    const refreshThreadGitWorkingState = vi.fn(async () => ({ scheduled: true }));
    const backend = {
      refreshThreadGitWorkingState,
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });

    for (const [index, params] of [
      { backend: "not-a-backend", threadId: "thread-1", trigger: "user" },
      { backend: "codex", threadId: 7, trigger: "user" },
      { backend: "codex", threadId: "  ", trigger: "user" },
    ].entries()) {
      await router.routeEnvelope({
        sourcePeerId: "viewer_one",
        envelope: {
          id: `invalid-working-state-request-${index}`,
          kind: "request",
          method: FEDERATION_BACKEND_METHODS.refreshThreadGitWorkingState,
          params,
          protocolVersion: 1,
          sourceInstanceId: "viewer_one",
          targetInstanceId: "owner_one",
          createdAt: 1_000,
        },
      });
    }

    expect(refreshThreadGitWorkingState).not.toHaveBeenCalled();
    expect(replies).toHaveLength(3);
    expect(replies.every((reply) => reply.kind === "error")).toBe(true);
  });

  it("routes mark-seen requests through the remote overlay owner", async () => {
    const backend = {
      markThreadSeen: vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "thread-1",
        seenAt: 2_000,
        seenUpdatedAt: 1_999,
      })),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "client_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      now: () => 2_000,
    });
    router.registerConnection({
      peerId: "gateway_one",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });

    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "mark-seen-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.markThreadSeen,
        params: {
          backend: "codex",
          threadId: "thread-1",
          seenUpdatedAt: 1_999,
        },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_000,
      },
    });

    expect(backend.markThreadSeen).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      seenUpdatedAt: 1_999,
    });
    expect(replies).toMatchObject([{
      kind: "response",
      requestId: "mark-seen-request",
      result: {
        backend: "codex",
        threadId: "thread-1",
        seenUpdatedAt: 1_999,
      },
    }]);

    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "gateway_one",
      remoteInstanceId: "client_one",
      sendEnvelope: (envelope) => sent.push(envelope),
      now: () => 3_000,
    });
    const client = new FederationRemoteBackendClient(rpc);
    const pending = client.markThreadSeen({
      backend: "codex",
      threadId: "thread-1",
      seenUpdatedAt: 1_999,
    });
    const request = sent[0]!;
    expect(request).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.markThreadSeen,
      params: {
        backend: "codex",
        threadId: "thread-1",
        seenUpdatedAt: 1_999,
      },
    });
    rpc.receiveEnvelope({
      id: "mark-seen-response",
      kind: "response",
      requestId: request.id,
      protocolVersion: 1,
      sourceInstanceId: "client_one",
      targetInstanceId: "gateway_one",
      createdAt: 3_100,
      result: {
        backend: "codex",
        threadId: "thread-1",
        seenAt: 3_100,
        seenUpdatedAt: 1_999,
      },
    });
    await expect(pending).resolves.toMatchObject({
      threadId: "thread-1",
      seenUpdatedAt: 1_999,
    });
  });

  it("serializes scheduled action admission over the federation RPC", async () => {
    const sent: FederationProtocolEnvelope[] = [];
    const rpc = new FederationRpcEndpoint({
      localInstanceId: "gateway_one",
      remoteInstanceId: "client_one",
      sendEnvelope: (envelope) => sent.push(envelope),
      now: () => 1_000,
    });
    const client = new FederationRemoteBackendClient(rpc);
    const request = {
      backend: "codex" as const,
      threadId: "thread-1",
      kind: "turn" as const,
      scheduledFor: 2_000,
      displayText: "Follow up",
      turn: { input: [{ type: "text" as const, text: "Follow up" }] },
    };

    const pending = client.createScheduledThreadAction(request);
    const envelope = sent.at(-1)!;
    expect(envelope).toMatchObject({
      kind: "request",
      method: FEDERATION_BACKEND_METHODS.createScheduledThreadAction,
      params: request,
      sourceInstanceId: "gateway_one",
      targetInstanceId: "client_one",
    });

    rpc.receiveEnvelope({
      id: "response-scheduled-1",
      kind: "response",
      requestId: envelope.id,
      protocolVersion: 1,
      sourceInstanceId: "client_one",
      targetInstanceId: "gateway_one",
      createdAt: 1_100,
      result: {
        action: {
          ...request,
          id: "scheduled-1",
          origin: "desktop",
          status: "scheduled",
          createdAt: 1_000,
          updatedAt: 1_000,
        },
      },
    });

    await expect(pending).resolves.toMatchObject({
      action: { id: "scheduled-1", status: "scheduled" },
    });
  });

  it("requires scheduled_actions independently from turn_control", async () => {
    const backend = {
      createScheduledThreadAction: vi.fn(),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "gateway_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "client_one",
      capabilities: ["turn_control"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });

    await router.routeEnvelope({
      sourcePeerId: "client_one",
      envelope: {
        id: "request-scheduled-denied",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.createScheduledThreadAction,
        params: {
          backend: "codex",
          threadId: "thread-1",
          kind: "turn",
          scheduledFor: 3_000,
          displayText: "Follow up",
          turn: { input: [{ type: "text", text: "Follow up" }] },
        },
        protocolVersion: 1,
        sourceInstanceId: "client_one",
        targetInstanceId: "gateway_one",
        createdAt: 1_000,
      },
    });

    expect(backend.createScheduledThreadAction).not.toHaveBeenCalled();
    expect(replies).toMatchObject([
      {
        kind: "error",
        requestId: "request-scheduled-denied",
        error: { code: "capability_denied" },
      },
    ]);
  });

  it("requires thread-detail capability for remote thread reads", async () => {
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "gateway_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "client_one",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({
      router,
      backend: {
        listThreads: vi.fn(),
        readThread: vi.fn(),
        analyzeThreadToolHistory: vi.fn(),
      inspectTokenMiserOutput: vi.fn(),
      readUsageActivity: vi.fn(),
      readThreadFamilyPricing: vi.fn(),
      analyzeUsageActivity: vi.fn(),
        listSkills: vi.fn(),
        listBackends: vi.fn(),
        startTurn: vi.fn(),
      } as unknown as FederationBackendOperations,
    });

    await expect(
      router.routeEnvelope({
        sourcePeerId: "client_one",
        envelope: {
          id: "request-1",
          kind: "request",
          method: FEDERATION_BACKEND_METHODS.readThread,
          params: { backend: "codex", threadId: "thread-1" },
          protocolVersion: 1,
          sourceInstanceId: "client_one",
          targetInstanceId: "gateway_one",
          createdAt: 1_000,
        },
      }),
    ).resolves.toMatchObject({
      status: "rejected",
      code: "capability_denied",
    });
  });

  it("serves transcript image bytes through a thread-detail handler", async () => {
    const backend = {
      readTranscriptImage: vi.fn(async () => ({
        dataBase64: "AQID",
        mimeType: "image/png",
      })),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      now: () => 2_000,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_detail"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });
    const url =
      "pwragent-image://file/file%3A%2F%2F%2FUsers%2Fowner%2Fimage.png";

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: {
        id: "request-image",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.readTranscriptImage,
        params: { url },
        protocolVersion: 1,
        sourceInstanceId: "viewer_one",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });

    expect(backend.readTranscriptImage).toHaveBeenCalledWith({ url });
    expect(replies).toMatchObject([{
      kind: "response",
      requestId: "request-image",
      result: {
        dataBase64: "AQID",
        mimeType: "image/png",
      },
    }]);
  });

  it("renders a peer's PDF cover on the owner, from the path alone, behind thread-detail", async () => {
    const cover = { dataUrl: "data:image/png;base64,AQID", width: 371, height: 480, pageCount: 2 };
    const backend = {
      renderTranscriptPdfCover: vi.fn(async () => cover),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      now: () => 2_000,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_detail"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    router.registerConnection({
      peerId: "viewer_two",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });
    const path = "/owner/state/thread-assets/claude/t1/abc/Resume.pdf";
    const request = (id: string, sourcePeerId: string) => router.routeEnvelope({
      sourcePeerId,
      envelope: {
        id,
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.renderTranscriptPdfCover,
        params: { path, federationTarget: { kind: "remote", instanceId: "elsewhere" } },
        protocolVersion: 1,
        sourceInstanceId: sourcePeerId,
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });

    await request("request-cover", "viewer_one");
    await expect(request("request-denied", "viewer_two")).resolves.toMatchObject({
      status: "rejected",
      code: "capability_denied",
    });

    expect(backend.renderTranscriptPdfCover).toHaveBeenCalledTimes(1);
    expect(backend.renderTranscriptPdfCover).toHaveBeenCalledWith({ path });
    expect(replies[0]).toMatchObject({ kind: "response", requestId: "request-cover", result: cover });
  });

  it("reads a peer's retained PDF on the owner in bounded chunks behind thread-detail", async () => {
    const pdfBytes = Buffer.from("%PDF-1.7\nfederated-pdf-content");
    const backend = {
      readTranscriptPdf: vi.fn(async (req: { path: string; offset?: number; maxBytes?: number }) => {
        const offset = req.offset ?? 0;
        const maxBytes = Math.min(req.maxBytes ?? 16, 16);
        const slice = pdfBytes.subarray(offset, Math.min(pdfBytes.byteLength, offset + maxBytes));
        return {
          dataBase64: slice.toString("base64"),
          totalBytes: pdfBytes.byteLength,
          offset,
          bytesRead: slice.byteLength,
        };
      }),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      now: () => 2_000,
    });
    let rpc!: FederationRpcEndpoint;
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: ["thread_detail"],
      sendEnvelope: (envelope) => {
        replies.push(envelope);
        rpc.receiveEnvelope(envelope);
      },
    });
    router.registerConnection({
      peerId: "viewer_two",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });
    rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer_one",
      remoteInstanceId: "owner_one",
      sendEnvelope: (envelope) => {
        void router.routeEnvelope({ sourcePeerId: "viewer_one", envelope });
      },
    });
    const path = "/owner/state/thread-assets/claude/t1/abc/Resume.pdf";
    const client = new FederationRemoteBackendClient(rpc);
    const assembled = await client.readTranscriptPdfBytes({ path });

    expect(Buffer.from(assembled.data).equals(pdfBytes)).toBe(true);
    expect(backend.readTranscriptPdf).toHaveBeenCalledTimes(2);
    expect(backend.readTranscriptPdf).toHaveBeenNthCalledWith(1, {
      path,
      offset: 0,
      maxBytes: 2 * 1024 * 1024,
    });
    expect(backend.readTranscriptPdf).toHaveBeenNthCalledWith(2, {
      path,
      offset: 16,
      maxBytes: 2 * 1024 * 1024,
    });

    await expect(router.routeEnvelope({
      sourcePeerId: "viewer_two",
      envelope: {
        id: "request-pdf-denied",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.readTranscriptPdf,
        params: { path },
        protocolVersion: 1,
        sourceInstanceId: "viewer_two",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    })).resolves.toMatchObject({
      status: "rejected",
      code: "capability_denied",
    });
  });

  it("maps remote turn submission to a turn-control guarded handler", async () => {
    const backend: FederationBackendOperations = {
      listThreads: vi.fn(),
      readThread: vi.fn(),
      analyzeThreadToolHistory: vi.fn(),
      inspectTokenMiserOutput: vi.fn(),
      readUsageActivity: vi.fn(),
      readThreadFamilyPricing: vi.fn(),
      analyzeUsageActivity: vi.fn(),
      listSkills: vi.fn(),
      startTurn: vi.fn(async () => ({
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        queueStatus: "started",
      })),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "client_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "gateway_one",
      capabilities: ["turn_control"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({
      router,
      backend,
      resolveSourceInstance: () => ({
        label: "Gateway Mac",
        celestialIcon: "moon",
      }),
    });

    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "request-1",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.startTurn,
        params: {
          backend: "codex",
          threadId: "thread-1",
          input: [{ type: "text", text: "ship it" }],
          messageOrigin: {
            kind: "agent",
            sourceThread: {
              backend: "codex",
              instanceId: "spoofed_instance",
              instanceLabel: "Spoofed Mac",
              celestialIcon: "black-hole",
              threadId: "source-thread",
            },
          },
        },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_000,
      },
    });

    expect(backend.startTurn).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      input: [{ type: "text", text: "ship it" }],
      messageOrigin: {
        kind: "agent",
        sourceThread: {
          backend: "codex",
          instanceId: "gateway_one",
          instanceLabel: "Gateway Mac",
          celestialIcon: "moon",
          threadId: "source-thread",
        },
      },
    }, "agent");
    expect(replies).toMatchObject([
      {
        kind: "response",
        requestId: "request-1",
        result: {
          backend: "codex",
          threadId: "thread-1",
          turnId: "turn-1",
        },
      },
    ]);
  });

  it("authenticates the source instance when replacing queued agent input", async () => {
    const backend: FederationBackendOperations = {
      listThreads: vi.fn(),
      readThread: vi.fn(),
      analyzeThreadToolHistory: vi.fn(),
      inspectTokenMiserOutput: vi.fn(),
      readUsageActivity: vi.fn(),
      readThreadFamilyPricing: vi.fn(),
      analyzeUsageActivity: vi.fn(),
      listSkills: vi.fn(),
      replaceQueuedMessage: vi.fn(async () => ({
        backend: "codex",
        threadId: "thread-1",
        turnId: "turn-1",
        queueStatus: "queued",
      })),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "client_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "gateway_one",
      capabilities: ["turn_control"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({
      router,
      backend,
      resolveSourceInstance: () => ({
        label: "Gateway Mac",
        celestialIcon: "moon",
      }),
    });

    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "request-1",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.replaceQueuedMessage,
        params: {
          backend: "codex",
          threadId: "thread-1",
          queueEntryId: "queue-1",
          input: [{ type: "text", text: "ship it" }],
          messageOrigin: {
            kind: "agent",
            sourceThread: {
              backend: "codex",
              instanceId: "spoofed_instance",
              instanceLabel: "Spoofed Mac",
              celestialIcon: "black-hole",
              threadId: "source-thread",
            },
          },
        },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_000,
      },
    });

    expect(backend.replaceQueuedMessage).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      queueEntryId: "queue-1",
      input: [{ type: "text", text: "ship it" }],
      messageOrigin: {
        kind: "agent",
        sourceThread: {
          backend: "codex",
          instanceId: "gateway_one",
          instanceLabel: "Gateway Mac",
          celestialIcon: "moon",
          threadId: "source-thread",
        },
      },
    });
    expect(replies).toMatchObject([
      {
        kind: "response",
        requestId: "request-1",
        result: {
          backend: "codex",
          threadId: "thread-1",
          turnId: "turn-1",
        },
      },
    ]);
  });

  it("resolves an exact thread id through thread_navigation", async () => {
    const resolveThread = vi.fn(async () => ({
      thread: {
        source: "codex" as const,
        id: "019fd821-1450-7952-85ca-3bb8e5d150da",
        title: "Thread list stays disabled after reconnect",
        linkedDirectories: [],
      },
    }));
    const backend = {
      resolveThread,
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "gateway_one",
      capabilities: ["thread_navigation"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });

    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "request-resolve",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.resolveThread,
        params: {
          backend: "codex",
          threadId: "019fd821-1450-7952-85ca-3bb8e5d150da",
        },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "owner_one",
        createdAt: 1_000,
      },
    });

    expect(resolveThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "019fd821-1450-7952-85ca-3bb8e5d150da",
    });
    expect(replies).toMatchObject([
      {
        kind: "response",
        requestId: "request-resolve",
        result: {
          thread: {
            id: "019fd821-1450-7952-85ca-3bb8e5d150da",
            title: "Thread list stays disabled after reconnect",
          },
        },
      },
    ]);
  });

  it("routes Continue After requests to the owner with authenticated peer provenance", async () => {
    const manageThreadDependencies = vi.fn(async () => ({ dependencies: [] }));
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "waiting-owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES, now: () => 2_000 });
    router.registerConnection({ peerId: "windows", capabilities: ["turn_control"], sendEnvelope: (envelope) => replies.push(envelope) });
    registerFederationBackendHandlers({ router, backend: { manageThreadDependencies } as unknown as FederationBackendOperations });
    const request = { action: "mark_done", backend: "codex", threadId: "waiting", dependencyId: "dep-17", note: "Windows findings reconciled" };
    await router.routeEnvelope({ sourcePeerId: "windows", envelope: {
      id: "mark-done", kind: "request", method: FEDERATION_BACKEND_METHODS.manageThreadDependencies, params: request,
      protocolVersion: 1, sourceInstanceId: "windows", targetInstanceId: "waiting-owner", createdAt: 1_000,
    } });
    expect(manageThreadDependencies).toHaveBeenCalledWith(request, { requesterInstanceId: "windows" });
    expect(replies.at(-1)).toMatchObject({ kind: "response", result: { dependencies: [] } });
    expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.manageThreadDependencies]).toBe("turn_control");
  });

  it("still answers the retired Wait Until Done method for older peers", async () => {
    const legacyManageThreadMergeHolds = vi.fn(async () => ({ holds: [], dependents: [] }));
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({ localInstanceId: "waiting-owner", methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES, now: () => 2_000 });
    router.registerConnection({ peerId: "windows", capabilities: ["turn_control"], sendEnvelope: (envelope) => replies.push(envelope) });
    registerFederationBackendHandlers({ router, backend: { legacyManageThreadMergeHolds } as unknown as FederationBackendOperations });
    await router.routeEnvelope({ sourcePeerId: "windows", envelope: {
      id: "list-holds", kind: "request", method: FEDERATION_BACKEND_METHODS.manageThreadMergeHolds, params: { action: "active" },
      protocolVersion: 1, sourceInstanceId: "windows", targetInstanceId: "waiting-owner", createdAt: 1_000,
    } });
    expect(replies.at(-1)).toMatchObject({ kind: "response", result: { holds: [], dependents: [] } });
  });

  it("maps expanded remote control operations to capability-guarded handlers", async () => {
    const backend: FederationBackendOperations = {
      getNavigationSnapshot: vi.fn(),
      listThreads: vi.fn(),
      resolveThread: vi.fn(),
      readThread: vi.fn(),
      analyzeThreadToolHistory: vi.fn(),
      inspectTokenMiserOutput: vi.fn(),
      readUsageActivity: vi.fn(),
      readThreadFamilyPricing: vi.fn(),
      analyzeUsageActivity: vi.fn(),
      readTranscriptImage: vi.fn(),
      listSkills: vi.fn(),
      listBackends: vi.fn(),
      markThreadSeen: vi.fn(),
      setThreadReaction: vi.fn(),
      setThreadLock: vi.fn(),
      legacyManageThreadMergeHolds: vi.fn(),
      setThreadPin: vi.fn(),
      reorderThreadPins: vi.fn(),
      mountRemoteChild: vi.fn(),
      setThreadParent: vi.fn(),
      mutateThreadParentV1: vi.fn(),
      updateSubthreadOrder: vi.fn(),
      setSubthreadsCollapsed: vi.fn(),
      readForge: vi.fn(),
      detachThreadPullRequest: vi.fn(),
      setThreadPrAutoDispatch: vi.fn(),
      cancelThreadPrAutoDispatch: vi.fn(),
      sendThreadPrAutoDispatchNow: vi.fn(),
      archiveThread: vi.fn(),
      restoreThread: vi.fn(),
      startThread: vi.fn(),
      forkThread: vi.fn(),
      startTurn: vi.fn(),
      readQueuedTurn: vi.fn(async () => ({ queueEntryId: "queue-full", contentHash: "hash", input: [{ type: "text" as const, text: "# Full Ω\n\n" + "rich content ".repeat(100) }] })),
      cancelQueuedTurn: vi.fn(),
      releaseQueuedTurn: vi.fn(),
      startReview: vi.fn(),
      listScheduledThreadActions: vi.fn(),
      createScheduledThreadAction: vi.fn(),
      updateScheduledThreadAction: vi.fn(),
      cancelScheduledThreadAction: vi.fn(),
      sendScheduledThreadActionNow: vi.fn(),
      compactThread: vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "thread-1",
        turnId: "compact-1",
      })),
      rewindThread: vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "thread-1",
        target: { messageId: "user-2", turnId: "turn-2" },
        mode: "conversation" as const,
        updatedAt: 1_500,
      })),
      previewThreadRewind: vi.fn(async () => ({
        backend: "claude" as const,
        threadId: "claude-1",
        target: { messageId: "user:turn-2", turnId: "turn-2" },
        files: { paths: ["src/a.ts"], insertions: 3, deletions: 1 },
      })),
      undoThreadRewind: vi.fn(async () => ({
        backend: "claude" as const,
        threadId: "claude-1",
        rewindId: "rewind-1",
        updatedAt: 1_600,
      })),
      listMcpConnections: vi.fn(),
      readThreadMcpConnections: vi.fn(),
      setThreadMcpConnections: vi.fn(),
      describeThreadMcpConnections: vi.fn(),
      readMcpApp: vi.fn(),
      callMcpAppTool: vi.fn(),
      listThreadMcpServers: vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "thread-1",
        detail: "full" as const,
        servers: [
          {
            name: "atlassian-rovo",
            authStatus: "oAuth" as const,
            tools: ["search"],
            resources: [],
            resourceTemplates: [],
          },
        ],
      })),
      reloadCodexMcpConfig: vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "thread-1",
        queued: true as const,
      })),
      controlActiveTurn: vi.fn(async (request) => ({
        ok: true as const,
        backend: request.backend,
        threadId: request.threadId,
        requestId: request.requestId,
        turnId: "turn-live",
        disposition: "interrupted" as const,
      })),
      resolveActiveTurn: vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "thread-1",
        turnId: "turn-live",
      })),
      interruptTurn: vi.fn(),
      stopSubAgent: vi.fn(),
      dismissFailedSubAgents: vi.fn(),
      steerTurn: vi.fn(),
      setThreadExecutionMode: vi.fn(),
      queueThreadExecutionMode: vi.fn(),
      cancelThreadExecutionModeQueue: vi.fn(),
      setAcpSessionRuntimeOption: vi.fn(),
      setThreadAgent: vi.fn(),
      accessAgentMemory: vi.fn(),
      setThreadTokenMiser: vi.fn(),
      setThreadJobMonitorCreation: vi.fn(),
      setThreadModelSettings: vi.fn(),
      checkThreadBranchDrift: vi.fn(),
      updateThreadExpectedBranch: vi.fn(),
      retainThreadBranchDrift: vi.fn(),
      submitServerRequest: vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "thread-1",
        requestId: "approval-1",
      })),
      approveGuardianDeniedAction: vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "thread-1",
        approved: true,
      })),
      runCodexEnvironmentAction: vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "thread-1",
        codexEnvironmentRuntime: {
          environmentId: "node",
          environmentName: "Node",
          executionTarget: "local" as const,
        },
      })),
      listBackgroundTerminals: vi.fn(async () => ({ supported: true, terminals: [] })),
      terminateBackgroundTerminal: vi.fn(async () => ({ terminated: true })),
      stopCodexEnvironmentAction: vi.fn(),
      setCodexThreadEnvironment: vi.fn(),
      refreshThreadPullRequests: vi.fn(),
      materializeDirectoryLaunchpad: vi.fn(),
      refreshDirectoryGitStatuses: vi.fn(),
      refreshThreadGitWorkingState: vi.fn(),
      ensureDirectoryLaunchpad: vi.fn(),
      listRecentFileReferences: vi.fn(),
      recordRecentFileReferences: vi.fn(),
      listModelSettingsRecents: vi.fn(),
      recordModelSettingsRecent: vi.fn(),
      attachDirectoryToThread: vi.fn(),
      detachDirectoryFromThread: vi.fn(),
      listWorktreeUnpublishedCommits: vi.fn(),
      getWorktreeUnpublishedCommitDiff: vi.fn(),
      handoffThreadWorkspace: vi.fn(),
      renameThread: vi.fn(),
      applicationWorkspaceExists: vi.fn(),
      readApplications: vi.fn(),
      openApplication: vi.fn(),
      readMessagingPlatformStatuses: vi.fn(),
      readPwrSnapConnectionStatus: vi.fn(),
      trustCodexProject: vi.fn(),
      setCelestialIcon: vi.fn(),
      starMapIntake: vi.fn(),
      getLoadStatus: vi.fn(),
    };
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "client_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      now: () => 2_000,
    });
    router.registerConnection({
      peerId: "gateway_one",
      capabilities: [
        "thread_detail",
        "turn_control",
        "pending_request_control",
        "environment_actions",
      ],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({
      router,
      backend,
      resolveSourceInstance: () => ({
        label: "Gateway Mac",
        celestialIcon: "moon",
      }),
    });

    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "read-queued-request", kind: "request", method: FEDERATION_BACKEND_METHODS.readQueuedTurn,
        params: { backend: "codex", threadId: "thread-1", queueEntryId: "queue-full", forEdit: true },
        protocolVersion: 1, sourceInstanceId: "gateway_one", targetInstanceId: "client_one", createdAt: 1_000,
      },
    });
    expect(backend.readQueuedTurn).toHaveBeenCalledWith({ backend: "codex", threadId: "thread-1", queueEntryId: "queue-full", forEdit: true });
    const queuedReply = replies.pop();
    expect(JSON.stringify(queuedReply)).toContain("rich content ".repeat(100));

    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "compact-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.compactThread,
        params: { backend: "codex", threadId: "thread-1" },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_000,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "rewind-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.rewindThread,
        params: {
          backend: "codex",
          threadId: "thread-1",
          target: { messageId: "user-2", turnId: "turn-2" },
          mode: "conversation",
        },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_005,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "rewind-preview-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.previewThreadRewind,
        params: {
          backend: "claude",
          threadId: "claude-1",
          target: { messageId: "user:turn-2", turnId: "turn-2" },
        },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_006,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "rewind-undo-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.undoThreadRewind,
        params: { backend: "claude", threadId: "claude-1", rewindId: "rewind-1" },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_007,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "mcp-inventory-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.listThreadMcpServers,
        params: {
          backend: "codex",
          threadId: "thread-1",
          detail: "full",
        },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_010,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "mcp-reload-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.reloadCodexMcpConfig,
        params: { backend: "codex", threadId: "thread-1" },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_020,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "control-active-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.controlActiveTurn,
        params: {
          operation: "steer",
          backend: "codex",
          threadId: "thread-1",
          requestId: "steer-1",
          expectedTurnId: "turn-live",
          input: [{ type: "text", text: "Report progress." }],
          messageOrigin: {
            kind: "agent",
            sourceThread: {
              backend: "codex",
              instanceId: "spoofed_instance",
              instanceLabel: "Spoofed Mac",
              celestialIcon: "black-hole",
              threadId: "source-thread",
              title: "Source thread",
            },
          },
        },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_025,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "resolve-active-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.resolveActiveTurn,
        params: { backend: "codex", threadId: "thread-1" },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_050,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "approval-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.submitServerRequest,
        params: {
          backend: "codex",
          threadId: "thread-1",
          requestId: "approval-1",
          response: { decision: "approve" },
        },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_100,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "env-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.runCodexEnvironmentAction,
        params: {
          actionId: "start",
          backend: "codex",
          threadId: "thread-1",
        },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_200,
      },
    });

    expect(backend.compactThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(backend.rewindThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      target: { messageId: "user-2", turnId: "turn-2" },
      mode: "conversation",
    });
    expect(backend.undoThreadRewind).toHaveBeenCalledWith({
      backend: "claude",
      threadId: "claude-1",
      rewindId: "rewind-1",
    });
    expect(backend.listThreadMcpServers).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      detail: "full",
    });
    expect(backend.reloadCodexMcpConfig).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(backend.resolveActiveTurn).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
    });
    expect(backend.controlActiveTurn).toHaveBeenCalledWith({
      operation: "steer",
      backend: "codex",
      threadId: "thread-1",
      requestId: "steer-1",
      expectedTurnId: "turn-live",
      input: [{ type: "text", text: "Report progress." }],
      messageOrigin: {
        kind: "agent",
        sourceThread: {
          backend: "codex",
          instanceId: "gateway_one",
          instanceLabel: "Gateway Mac",
          celestialIcon: "moon",
          threadId: "source-thread",
          title: "Source thread",
        },
      },
    });
    expect(
      FEDERATION_BACKEND_METHOD_CAPABILITIES[
        FEDERATION_BACKEND_METHODS.controlActiveTurn
      ],
    ).toBe("turn_control");
    expect(backend.submitServerRequest).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      requestId: "approval-1",
      response: { decision: "approve" },
    });
    expect(backend.runCodexEnvironmentAction).toHaveBeenCalledWith({
      actionId: "start",
      backend: "codex",
      threadId: "thread-1",
    });
    expect(replies).toMatchObject([
      {
        kind: "response",
        requestId: "compact-request",
        result: { turnId: "compact-1" },
      },
      {
        kind: "response",
        requestId: "rewind-request",
        result: { mode: "conversation", updatedAt: 1_500 },
      },
      {
        kind: "response",
        requestId: "rewind-preview-request",
        result: { files: { paths: ["src/a.ts"], insertions: 3, deletions: 1 } },
      },
      {
        kind: "response",
        requestId: "rewind-undo-request",
        result: { rewindId: "rewind-1", updatedAt: 1_600 },
      },
      {
        kind: "response",
        requestId: "mcp-inventory-request",
        result: {
          detail: "full",
          servers: [
            {
              name: "atlassian-rovo",
              authStatus: "oAuth",
              tools: ["search"],
            },
          ],
        },
      },
      {
        kind: "response",
        requestId: "mcp-reload-request",
        result: { queued: true },
      },
      {
        kind: "response",
        requestId: "control-active-request",
        result: {
          disposition: "interrupted",
          requestId: "steer-1",
          turnId: "turn-live",
        },
      },
      {
        kind: "response",
        requestId: "resolve-active-request",
        result: { turnId: "turn-live" },
      },
      {
        kind: "response",
        requestId: "approval-request",
        result: { requestId: "approval-1" },
      },
      {
        kind: "response",
        requestId: "env-request",
        result: {
          codexEnvironmentRuntime: {
            environmentId: "node",
          },
        },
      },
    ]);
    for (const [method, params] of [
      [FEDERATION_BACKEND_METHODS.listBackgroundTerminals, { backend: "codex", threadId: "thread-1" }],
      [FEDERATION_BACKEND_METHODS.terminateBackgroundTerminal, { backend: "codex", threadId: "thread-1", processId: "session-27" }],
    ] as const) {
      await router.routeEnvelope({ sourcePeerId: "gateway_one", envelope: {
        id: method, kind: "request", method, params, protocolVersion: 1,
        sourceInstanceId: "gateway_one", targetInstanceId: "client_one", createdAt: 1_300,
      } });
    }
    expect(backend.listBackgroundTerminals).toHaveBeenCalledWith({ backend: "codex", threadId: "thread-1" });
    expect(backend.terminateBackgroundTerminal).toHaveBeenCalledWith({ backend: "codex", threadId: "thread-1", processId: "session-27" });
    expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.listBackgroundTerminals]).toBe("thread_detail");
    expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.terminateBackgroundTerminal]).toBe("turn_control");

  });

  it("requires environment_actions for remote environment mutations", async () => {
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "client_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "gateway_one",
      capabilities: ["turn_control"],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({
      router,
      backend: {
        getNavigationSnapshot: vi.fn(),
        listThreads: vi.fn(),
        resolveThread: vi.fn(),
        readThread: vi.fn(),
        analyzeThreadToolHistory: vi.fn(),
      inspectTokenMiserOutput: vi.fn(),
      readUsageActivity: vi.fn(),
      readThreadFamilyPricing: vi.fn(),
      analyzeUsageActivity: vi.fn(),
        readTranscriptImage: vi.fn(),
        listSkills: vi.fn(),
        listBackends: vi.fn(),
        markThreadSeen: vi.fn(),
        setThreadReaction: vi.fn(),
        setThreadLock: vi.fn(),
      legacyManageThreadMergeHolds: vi.fn(),
      setThreadPin: vi.fn(),
      reorderThreadPins: vi.fn(),
        mountRemoteChild: vi.fn(),
        setThreadParent: vi.fn(),
        mutateThreadParentV1: vi.fn(),
        updateSubthreadOrder: vi.fn(),
        setSubthreadsCollapsed: vi.fn(),
        readForge: vi.fn(),
        detachThreadPullRequest: vi.fn(),
        setThreadPrAutoDispatch: vi.fn(),
        cancelThreadPrAutoDispatch: vi.fn(),
        sendThreadPrAutoDispatchNow: vi.fn(),
        archiveThread: vi.fn(),
        restoreThread: vi.fn(),
        startThread: vi.fn(),
        forkThread: vi.fn(),
        startTurn: vi.fn(),
        readQueuedTurn: vi.fn(),
        cancelQueuedTurn: vi.fn(),
        releaseQueuedTurn: vi.fn(),
        startReview: vi.fn(),
        listScheduledThreadActions: vi.fn(),
        createScheduledThreadAction: vi.fn(),
        updateScheduledThreadAction: vi.fn(),
        cancelScheduledThreadAction: vi.fn(),
        sendScheduledThreadActionNow: vi.fn(),
        compactThread: vi.fn(),
        rewindThread: vi.fn(),
        previewThreadRewind: vi.fn(),
        undoThreadRewind: vi.fn(),
        listMcpConnections: vi.fn(),
      readThreadMcpConnections: vi.fn(),
      setThreadMcpConnections: vi.fn(),
      describeThreadMcpConnections: vi.fn(),
      readMcpApp: vi.fn(),
      callMcpAppTool: vi.fn(),
      listThreadMcpServers: vi.fn(),
        reloadCodexMcpConfig: vi.fn(),
        resolveActiveTurn: vi.fn(),
        interruptTurn: vi.fn(),
        stopSubAgent: vi.fn(),
        dismissFailedSubAgents: vi.fn(),
        steerTurn: vi.fn(),
        setThreadExecutionMode: vi.fn(),
        queueThreadExecutionMode: vi.fn(),
        cancelThreadExecutionModeQueue: vi.fn(),
        setAcpSessionRuntimeOption: vi.fn(),
        setThreadAgent: vi.fn(),
        accessAgentMemory: vi.fn(),
      setThreadTokenMiser: vi.fn(),
        setThreadJobMonitorCreation: vi.fn(),
      setThreadModelSettings: vi.fn(),
        checkThreadBranchDrift: vi.fn(),
        updateThreadExpectedBranch: vi.fn(),
        retainThreadBranchDrift: vi.fn(),
        submitServerRequest: vi.fn(),
        approveGuardianDeniedAction: vi.fn(async () => ({
          backend: "codex" as const,
          threadId: "thread-1",
          approved: true,
        })),
        runCodexEnvironmentAction: vi.fn(),
        listBackgroundTerminals: vi.fn(async () => ({ supported: true, terminals: [] })),
        terminateBackgroundTerminal: vi.fn(async () => ({ terminated: true })),
        stopCodexEnvironmentAction: vi.fn(),
        setCodexThreadEnvironment: vi.fn(),
        refreshThreadPullRequests: vi.fn(),
        refreshDirectoryGitStatuses: vi.fn(),
        refreshThreadGitWorkingState: vi.fn(),
        ensureDirectoryLaunchpad: vi.fn(),
        listRecentFileReferences: vi.fn(),
        recordRecentFileReferences: vi.fn(),
        listModelSettingsRecents: vi.fn(),
        recordModelSettingsRecent: vi.fn(),
        attachDirectoryToThread: vi.fn(),
        detachDirectoryFromThread: vi.fn(),
        listWorktreeUnpublishedCommits: vi.fn(),
        getWorktreeUnpublishedCommitDiff: vi.fn(),
        materializeDirectoryLaunchpad: vi.fn(),
        handoffThreadWorkspace: vi.fn(),
        renameThread: vi.fn(),
        applicationWorkspaceExists: vi.fn(),
        readApplications: vi.fn(),
        openApplication: vi.fn(),
        readMessagingPlatformStatuses: vi.fn(),
        readPwrSnapConnectionStatus: vi.fn(),
        trustCodexProject: vi.fn(),
        setCelestialIcon: vi.fn(),
        starMapIntake: vi.fn(),
        getLoadStatus: vi.fn(),
      } as FederationBackendOperations,
    });

    await expect(
      router.routeEnvelope({
        sourcePeerId: "gateway_one",
        envelope: {
          id: "env-request",
          kind: "request",
          method: FEDERATION_BACKEND_METHODS.setCodexThreadEnvironment,
          params: {
            backend: "codex",
            environmentId: "node",
            threadId: "thread-1",
          },
          protocolVersion: 1,
          sourceInstanceId: "gateway_one",
          targetInstanceId: "client_one",
          createdAt: 1_000,
        },
      }),
    ).resolves.toMatchObject({
      status: "rejected",
      code: "capability_denied",
    });
    expect(replies).toMatchObject([
      {
        kind: "error",
        requestId: "env-request",
        error: { code: "capability_denied" },
      },
    ]);
  });

  it("routes remote thread renames and application operations to the target instance", async () => {
    const backend = {
      renameThread: vi.fn(async () => ({
        backend: "codex" as const,
        threadId: "thread-1",
        renamedAt: 2_000,
      })),
      applicationWorkspaceExists: vi.fn(async () => true),
      readApplications: vi.fn(async () => ({
        editors: [],
        terminals: [{
          id: "terminal",
          kind: "terminal" as const,
          name: "Terminal",
          source: "application" as const,
          canOpenWorkspace: true,
        }],
        preferredEditorId: { value: "", source: "default" as const },
        preferredTerminalId: { value: "", source: "default" as const },
        gh: {
          enabled: { value: false, source: "default" },
          path: { value: "", source: "default" as const },
          discovery: { candidates: [] },
        },
        git: {
          path: { value: "", source: "default" as const },
          discovery: { candidates: [] },
        },
      })),
      openApplication: vi.fn(async () => ({ opened: true as const })),
      trustCodexProject: vi.fn(async (request: TrustCodexProjectRequest) => ({
        ...request,
        trusted: true,
      })),
    } as unknown as FederationBackendOperations;
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "client_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "gateway_one",
      capabilities: [
        "turn_control",
        "remote_window",
        "environment_actions",
      ],
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({ router, backend });

    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "rename-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.renameThread,
        params: {
          backend: "codex",
          threadId: "thread-1",
          name: "Remote title",
        },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_000,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "applications-read-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.readApplications,
        params: {},
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_050,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "workspace-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.applicationWorkspaceExists,
        params: { targetPath: "/remote/repo" },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_075,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "application-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.openApplication,
        params: {
          applicationId: "terminal",
          kind: "terminal",
          targetPath: "/remote/repo",
        },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_100,
      },
    });
    await router.routeEnvelope({
      sourcePeerId: "gateway_one",
      envelope: {
        id: "trust-request",
        kind: "request",
        method: FEDERATION_BACKEND_METHODS.trustCodexProject,
        params: {
          projectPath: "/remote/repo",
          configPath: "/remote/.codex/config.toml",
        },
        protocolVersion: 1,
        sourceInstanceId: "gateway_one",
        targetInstanceId: "client_one",
        createdAt: 1_200,
      },
    });

    expect(backend.renameThread).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-1",
      name: "Remote title",
    });
    expect(backend.applicationWorkspaceExists).toHaveBeenCalledExactlyOnceWith("/remote/repo");
    expect(backend.readApplications).toHaveBeenCalledTimes(1);
    expect(backend.openApplication).toHaveBeenCalledWith({
      applicationId: "terminal",
      kind: "terminal",
      targetPath: "/remote/repo",
    });
    expect(backend.trustCodexProject).toHaveBeenCalledWith({
      projectPath: "/remote/repo",
      configPath: "/remote/.codex/config.toml",
    });
    expect(replies).toMatchObject([
      {
        kind: "response",
        requestId: "rename-request",
        result: { renamedAt: 2_000 },
      },
      {
        kind: "response",
        requestId: "applications-read-request",
        result: {
          terminals: [{ id: "terminal" }],
        },
      },
      { kind: "response", requestId: "workspace-request", result: true },
      {
        kind: "response",
        requestId: "application-request",
        result: { opened: true },
      },
      {
        kind: "response",
        requestId: "trust-request",
        result: { trusted: true },
      },
    ]);
  });
});

describe("backend.moveQueuedTurn", () => {
  const moveEnvelope = (id: string, params: unknown): FederationProtocolEnvelope => ({
    id,
    kind: "request",
    method: FEDERATION_BACKEND_METHODS.moveQueuedTurn,
    params,
    protocolVersion: 1,
    sourceInstanceId: "viewer_one",
    targetInstanceId: "owner_one",
    createdAt: 1_000,
  });
  const ownerRouter = (params: {
    backend: Partial<FederationBackendOperations>;
    viewerCapabilities: FederationCapability[];
  }) => {
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: params.viewerCapabilities,
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({
      router,
      backend: params.backend as FederationBackendOperations,
    });
    return { router, replies };
  };

  it("moves the owner's entry for a viewer granted turn control", async () => {
    const moveQueuedTurn = vi.fn(async () => ({
      queueEntryId: "c",
      disposition: "moved" as const,
      queueEntryIds: ["c", "a", "b"],
    }));
    const { router, replies } = ownerRouter({
      backend: { moveQueuedTurn },
      viewerCapabilities: ["turn_control"],
    });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: moveEnvelope("move-1", { queueEntryId: "c", beforeQueueEntryId: "a" }),
    });

    expect(moveQueuedTurn).toHaveBeenCalledWith({ queueEntryId: "c", beforeQueueEntryId: "a" });
    expect(replies[0]).toMatchObject({
      kind: "response",
      result: { queueEntryId: "c", disposition: "moved", queueEntryIds: ["c", "a", "b"] },
    });
  });

  it("refuses a viewer without turn control, without touching the queue", async () => {
    const moveQueuedTurn = vi.fn();
    const { router, replies } = ownerRouter({
      backend: { moveQueuedTurn },
      viewerCapabilities: ["thread_navigation", "thread_detail"],
    });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: moveEnvelope("move-2", { queueEntryId: "c" }),
    });

    expect(replies[0]).toMatchObject({ kind: "error" });
    expect(moveQueuedTurn).not.toHaveBeenCalled();
  });

  it("answers method_not_found from an owner that cannot move entries", async () => {
    const { router, replies } = ownerRouter({ backend: {}, viewerCapabilities: ["turn_control"] });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: moveEnvelope("move-3", { queueEntryId: "c" }),
    });

    expect(replies[0]).toMatchObject({ kind: "error", error: { code: "method_not_found" } });
  });

  it("tells the viewer to update an older owner, and passes other failures through", async () => {
    const olderOwner = vi.fn(async () => {
      throw Object.assign(new Error("No handler"), { code: "method_not_found" });
    });
    await expect(
      new FederationRemoteBackendClient({ request: olderOwner } as unknown as FederationRpcEndpoint)
        .moveQueuedTurn({ queueEntryId: "c" }),
    ).rejects.toThrow(QUEUED_TURN_REORDER_UNSUPPORTED_MESSAGE);

    const offline = vi.fn(async () => { throw new Error("Peer disconnected."); });
    await expect(
      new FederationRemoteBackendClient({ request: offline } as unknown as FederationRpcEndpoint)
        .moveQueuedTurn({ queueEntryId: "c" }),
    ).rejects.toThrow("Peer disconnected.");

    const request = vi.fn(async () => ({ queueEntryId: "c", disposition: "anchor_not_found", queueEntryIds: ["b", "c"] }));
    await expect(
      new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint)
        .moveQueuedTurn({ queueEntryId: "c", beforeQueueEntryId: "a" }),
    ).resolves.toEqual({ queueEntryId: "c", disposition: "anchor_not_found", queueEntryIds: ["b", "c"] });
    expect(request).toHaveBeenCalledWith({
      method: FEDERATION_BACKEND_METHODS.moveQueuedTurn,
      params: { queueEntryId: "c", beforeQueueEntryId: "a" },
    });
  });
});

describe("backend.setQueuedTurnPaused", () => {
  const pauseEnvelope = (id: string, params: unknown): FederationProtocolEnvelope => ({
    id,
    kind: "request",
    method: FEDERATION_BACKEND_METHODS.setQueuedTurnPaused,
    params,
    protocolVersion: 1,
    sourceInstanceId: "viewer_one",
    targetInstanceId: "owner_one",
    createdAt: 1_000,
  });
  const ownerRouter = (params: {
    backend: Partial<FederationBackendOperations>;
    viewerCapabilities: FederationCapability[];
  }) => {
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: params.viewerCapabilities,
      sendEnvelope: (envelope) => replies.push(envelope),
    });
    registerFederationBackendHandlers({
      router,
      backend: params.backend as FederationBackendOperations,
    });
    return { router, replies };
  };

  it("pauses the owner's entry for a viewer granted turn control", async () => {
    const setQueuedTurnPaused = vi.fn(async () => ({
      queueEntryId: "a",
      disposition: "updated" as const,
      paused: true,
    }));
    const { router, replies } = ownerRouter({
      backend: { setQueuedTurnPaused },
      viewerCapabilities: ["turn_control"],
    });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: pauseEnvelope("pause-1", { queueEntryId: "a", paused: true }),
    });

    expect(setQueuedTurnPaused).toHaveBeenCalledWith({ queueEntryId: "a", paused: true });
    expect(replies[0]).toMatchObject({
      kind: "response",
      result: { queueEntryId: "a", disposition: "updated", paused: true },
    });
  });

  it("refuses a viewer without turn control, without touching the queue", async () => {
    const setQueuedTurnPaused = vi.fn();
    const { router, replies } = ownerRouter({
      backend: { setQueuedTurnPaused },
      viewerCapabilities: ["thread_navigation", "thread_detail"],
    });

    await router.routeEnvelope({
      sourcePeerId: "viewer_one",
      envelope: pauseEnvelope("pause-2", { queueEntryId: "a", paused: true }),
    });

    expect(replies[0]).toMatchObject({ kind: "error" });
    expect(setQueuedTurnPaused).not.toHaveBeenCalled();
  });

  it("tells the viewer to update an older owner, and passes other failures through", async () => {
    const olderOwner = vi.fn(async () => {
      throw Object.assign(new Error("No handler"), { code: "method_not_found" });
    });
    await expect(
      new FederationRemoteBackendClient({ request: olderOwner } as unknown as FederationRpcEndpoint)
        .setQueuedTurnPaused({ queueEntryId: "a", paused: true }),
    ).rejects.toThrow(QUEUED_TURN_PAUSE_UNSUPPORTED_MESSAGE);

    const offline = vi.fn(async () => { throw new Error("Peer disconnected."); });
    await expect(
      new FederationRemoteBackendClient({ request: offline } as unknown as FederationRpcEndpoint)
        .setQueuedTurnPaused({ queueEntryId: "a", paused: true }),
    ).rejects.toThrow("Peer disconnected.");
  });
});

describe("project Forge Automation methods", () => {
  const directoryKey = "directory:/Users/owner/repos/PwrAgent";
  const automation = {
    paused: true,
    pausedAt: 1_000,
    autoFixMergeConflicts: true,
    autoFixCiFailures: true,
    prWatches: true,
    prOffers: true,
    refuseThreadMessages: true,
    wakeupPolicy: "hold" as const,
  };
  const envelope = (
    id: string,
    method: string,
    params: unknown,
  ): FederationProtocolEnvelope => ({
    id,
    kind: "request",
    method,
    params,
    protocolVersion: 1,
    sourceInstanceId: "viewer_one",
    targetInstanceId: "owner_one",
    createdAt: 1_000,
  });
  const ownerRouter = (params: {
    backend: Partial<FederationBackendOperations>;
    viewerCapabilities: FederationCapability[];
  }) => {
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    router.registerConnection({
      peerId: "viewer_one",
      capabilities: params.viewerCapabilities,
      sendEnvelope: (reply) => replies.push(reply),
    });
    registerFederationBackendHandlers({
      router,
      backend: params.backend as FederationBackendOperations,
    });
    return { router, replies };
  };

  it("gates all three on turn control", () => {
    expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.setProjectForgeAutomation])
      .toBe("turn_control");
    expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.listProjectHeldWakeups])
      .toBe("turn_control");
    expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.resolveProjectHeldWakeups])
      .toBe("turn_control");
  });

  it("saves, lists and resolves on the owner for a viewer granted turn control", async () => {
    const setProjectForgeAutomation = vi.fn(async () => ({ directoryKey, automation }));
    const listProjectHeldWakeups = vi.fn(async () => ({ directoryKey, wakeups: [] }));
    const resolveProjectHeldWakeups = vi.fn(async () => ({ results: [{ entryId: "held-1", status: "discarded" as const }] }));
    const { router, replies } = ownerRouter({
      backend: { setProjectForgeAutomation, listProjectHeldWakeups, resolveProjectHeldWakeups },
      viewerCapabilities: ["turn_control"],
    });
    const resolutions = [{ entryId: "held-1", backend: "codex", threadId: "thread-1", action: "discard" }];

    await router.routeEnvelope({ sourcePeerId: "viewer_one",
      envelope: envelope("forge-1", FEDERATION_BACKEND_METHODS.setProjectForgeAutomation, { directoryKey, automation }) });
    await router.routeEnvelope({ sourcePeerId: "viewer_one",
      envelope: envelope("forge-2", FEDERATION_BACKEND_METHODS.listProjectHeldWakeups, { directoryKey }) });
    await router.routeEnvelope({ sourcePeerId: "viewer_one",
      envelope: envelope("forge-3", FEDERATION_BACKEND_METHODS.resolveProjectHeldWakeups, { directoryKey, resolutions }) });

    expect(setProjectForgeAutomation).toHaveBeenCalledWith({ directoryKey, automation });
    expect(listProjectHeldWakeups).toHaveBeenCalledWith({ directoryKey });
    expect(resolveProjectHeldWakeups).toHaveBeenCalledWith({ directoryKey, resolutions });
    expect(replies.map((reply) => reply.kind)).toEqual(["response", "response", "response"]);
    expect(replies[0]).toMatchObject({ result: { directoryKey, automation } });
  });

  it("refuses a viewer without turn control, without touching the owner's project", async () => {
    const setProjectForgeAutomation = vi.fn();
    const resolveProjectHeldWakeups = vi.fn();
    const { router, replies } = ownerRouter({
      backend: { setProjectForgeAutomation, resolveProjectHeldWakeups },
      viewerCapabilities: ["thread_navigation", "thread_detail", "project_forge_automation"],
    });

    await router.routeEnvelope({ sourcePeerId: "viewer_one",
      envelope: envelope("forge-4", FEDERATION_BACKEND_METHODS.setProjectForgeAutomation, { directoryKey, automation }) });
    await router.routeEnvelope({ sourcePeerId: "viewer_one",
      envelope: envelope("forge-5", FEDERATION_BACKEND_METHODS.resolveProjectHeldWakeups, { directoryKey, resolutions: [] }) });

    expect(replies.map((reply) => reply.kind)).toEqual(["error", "error"]);
    expect(setProjectForgeAutomation).not.toHaveBeenCalled();
    expect(resolveProjectHeldWakeups).not.toHaveBeenCalled();
  });

  it("tells the viewer to update an older owner, and passes other failures through", async () => {
    const olderOwner = vi.fn(async () => {
      throw Object.assign(new Error("No handler"), { code: "method_not_found" });
    });
    const older = new FederationRemoteBackendClient({ request: olderOwner } as unknown as FederationRpcEndpoint);
    await expect(older.setProjectForgeAutomation({ directoryKey, automation }))
      .rejects.toThrow(PROJECT_FORGE_AUTOMATION_UNSUPPORTED_MESSAGE);
    await expect(older.listProjectHeldWakeups({ directoryKey }))
      .rejects.toThrow(PROJECT_FORGE_AUTOMATION_UNSUPPORTED_MESSAGE);
    await expect(older.resolveProjectHeldWakeups({ directoryKey, resolutions: [] }))
      .rejects.toThrow(PROJECT_FORGE_AUTOMATION_UNSUPPORTED_MESSAGE);

    const offline = vi.fn(async () => { throw new Error("Peer disconnected."); });
    await expect(
      new FederationRemoteBackendClient({ request: offline } as unknown as FederationRpcEndpoint)
        .setProjectForgeAutomation({ directoryKey, automation }),
    ).rejects.toThrow("Peer disconnected.");
    expect(olderOwner).toHaveBeenCalledWith({
      method: FEDERATION_BACKEND_METHODS.setProjectForgeAutomation,
      params: { directoryKey, automation },
    });
  });
});

describe("federation workspace recovery methods", () => {
  function route(backend: Partial<FederationBackendOperations>, capabilities: Parameters<FederationRouter["registerConnection"]>[0]["capabilities"]) {
    const replies: FederationProtocolEnvelope[] = [];
    const router = new FederationRouter({
      localInstanceId: "owner_one",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
      now: () => 2_000,
    });
    router.registerConnection({ peerId: "viewer_one", capabilities, sendEnvelope: (envelope) => replies.push(envelope) });
    registerFederationBackendHandlers({
      router,
      backend: backend as FederationBackendOperations,
      resolveSourceInstance: () => ({ label: "Viewer Mac", celestialIcon: "moon" }),
    });
    const request = async (id: string, method: string, params: unknown) => {
      await router.routeEnvelope({
        sourcePeerId: "viewer_one",
        envelope: {
          id, kind: "request", method, params,
          protocolVersion: 1, sourceInstanceId: "viewer_one", targetInstanceId: "owner_one", createdAt: 1_000,
        },
      });
      return replies.find((reply) => reply.kind !== "request" && "requestId" in reply && reply.requestId === id);
    };
    return { request };
  }

  it("runs both on the owner with only the fields they need", async () => {
    const recreateThreadWorktree = vi.fn(async () => ({ status: "recreated" }));
    const moveThreadToMainCheckout = vi.fn(async () => ({ repositoryPath: "/repo" }));
    const { request } = route({ recreateThreadWorktree, moveThreadToMainCheckout } as never, ["turn_control"]);

    await request("recreate", FEDERATION_BACKEND_METHODS.recreateThreadWorktree, {
      backend: "codex", threadId: "t1", worktreePath: "/wt", detached: true, skipCheckpoint: "yes",
      federationTarget: { scope: "remote", instanceId: "elsewhere" },
    });
    await request("move", FEDERATION_BACKEND_METHODS.moveThreadToMainCheckout, {
      backend: "codex", threadId: "t1", worktreePath: "/wt", strategy: "move-branch",
    });

    expect(recreateThreadWorktree).toHaveBeenCalledWith({
      backend: "codex", threadId: "t1", worktreePath: "/wt", detached: true,
    });
    expect(moveThreadToMainCheckout).toHaveBeenCalledWith({ backend: "codex", threadId: "t1", worktreePath: "/wt" });
  });

  it("restores or keeps awake a hibernated checkout on the owner, with only those fields", async () => {
    const setThreadCheckoutHibernation = vi.fn(async () => ({ backend: "codex", threadId: "t1", keepAwake: true, hibernated: false }));
    const { request } = route({ setThreadCheckoutHibernation } as never, ["turn_control"]);
    await request("awake", FEDERATION_BACKEND_METHODS.setThreadCheckoutHibernation, {
      backend: "codex", threadId: "t1", keepAwake: true, restore: "yes", worktreePath: "/elsewhere",
      federationTarget: { scope: "remote", instanceId: "elsewhere" },
    });
    expect(setThreadCheckoutHibernation).toHaveBeenCalledWith({ backend: "codex", threadId: "t1", keepAwake: true });

    const viewer = route({ setThreadCheckoutHibernation } as never, ["thread_detail"]);
    const refused = await viewer.request("restore", FEDERATION_BACKEND_METHODS.setThreadCheckoutHibernation, {
      backend: "codex", threadId: "t1", restore: true,
    });
    expect(refused).toMatchObject({ kind: "error" });
    expect(setThreadCheckoutHibernation).toHaveBeenCalledTimes(1);
  });

  it("refuses a viewer without turn control", async () => {
    const moveThreadToMainCheckout = vi.fn();
    const { request } = route({ moveThreadToMainCheckout } as never, ["thread_detail"]);

    const reply = await request("move", FEDERATION_BACKEND_METHODS.moveThreadToMainCheckout, {
      backend: "codex", threadId: "t1", worktreePath: "/wt",
    });

    expect(moveThreadToMainCheckout).not.toHaveBeenCalled();
    expect(reply).toMatchObject({ kind: "error" });
  });

  // Rule (locked-worktree design D4): a remote Unlock and Remove reaches the
  // owner with exactly the worktrees and lock text the viewer showed, and
  // nothing else. It changes the owner's disk, so it needs turn control.
  it("hands the owner exactly the shown worktrees and lock text for Unlock and Remove", async () => {
    const worktreeArb = fc.record({
      backend: fc.constantFrom("codex", "claude"),
      threadId: fc.string({ minLength: 1, maxLength: 8 }),
      worktreePath: fc.string({ minLength: 1, maxLength: 12 }).map((name) => `/wt/${name}`),
      approvedLockReason: fc.string({ maxLength: 16 }),
      extra: fc.string(),
    });
    await fc.assert(fc.asyncProperty(fc.array(worktreeArb, { maxLength: 4 }), async (worktrees) => {
      const removeLockedThreadWorktrees = vi.fn(async () => ({ results: [] }));
      const { request } = route({ removeLockedThreadWorktrees } as never, ["turn_control"]);
      const reply = await request("remove", FEDERATION_BACKEND_METHODS.removeLockedThreadWorktrees, {
        worktrees, federationTarget: { scope: "remote", instanceId: "elsewhere" },
      });
      expect(reply).toMatchObject({ kind: "response" });
      expect(removeLockedThreadWorktrees).toHaveBeenCalledWith({ worktrees: worktrees.map(({ extra: _extra, ...item }) => item) });
    }), { numRuns: 50 });
  });

  it("refuses Unlock and Remove without turn control or with a malformed approval, but lets a viewer read the lock", async () => {
    const removeLockedThreadWorktrees = vi.fn(async () => ({ results: [] }));
    const readThreadWorktreeLock = vi.fn(async () => ({ worktreePath: "/wt" }));
    const viewer = route({ removeLockedThreadWorktrees, readThreadWorktreeLock } as never, ["thread_detail"]);
    expect(await viewer.request("remove", FEDERATION_BACKEND_METHODS.removeLockedThreadWorktrees, {
      worktrees: [{ backend: "codex", threadId: "t1", worktreePath: "/wt", approvedLockReason: "release prep" }],
    })).toMatchObject({ kind: "error" });
    expect(await viewer.request("read", FEDERATION_BACKEND_METHODS.readThreadWorktreeLock, {
      backend: "codex", threadId: "t1", worktreePath: "/wt", federationTarget: { scope: "remote", instanceId: "x" },
    })).toMatchObject({ kind: "response" });
    expect(readThreadWorktreeLock).toHaveBeenCalledWith({ backend: "codex", threadId: "t1", worktreePath: "/wt" });

    const controller = route({ removeLockedThreadWorktrees } as never, ["turn_control"]);
    for (const [index, worktrees] of [
      undefined,
      [{ backend: "codex", threadId: "t1", worktreePath: "/wt" }],
      [{ backend: "codex", threadId: "t1", worktreePath: "/wt", approvedLockReason: 7 }],
      [{ backend: "not-a-backend", threadId: "t1", worktreePath: "/wt", approvedLockReason: "" }],
    ].entries()) {
      expect(await controller.request(`bad-${index}`, FEDERATION_BACKEND_METHODS.removeLockedThreadWorktrees, { worktrees }))
        .toMatchObject({ kind: "error" });
    }
    expect(removeLockedThreadWorktrees).not.toHaveBeenCalled();
  });

  // An owner that predates these methods keeps its locked worktrees: the
  // viewer reads no lock, so its handoff keeps the worktree, and Unlock and
  // Remove says the owner needs an update.
  it("keeps the worktree on an older owner", async () => {
    const request = vi.fn(async () => { throw Object.assign(new Error("No handler"), { code: "method_not_found" }); });
    const client = new FederationRemoteBackendClient({ request } as unknown as FederationRpcEndpoint);
    await expect(client.readThreadWorktreeLock({ backend: "codex", threadId: "t1", worktreePath: "/wt" }))
      .resolves.toEqual({ worktreePath: "/wt" });
    await expect(client.removeLockedThreadWorktrees({ worktrees: [
      { backend: "codex", threadId: "t1", worktreePath: "/wt", approvedLockReason: "release prep" }] }))
      .rejects.toThrow(REMOVE_LOCKED_WORKTREES_UNSUPPORTED_MESSAGE);
  });

  it("runs a new-worktree handoff on its own method and refuses other directions there", async () => {
    const handoffThreadWorkspace = vi.fn(async () => ({ targetPath: "/wt-2" }));
    const { request } = route({ handoffThreadWorkspace } as never, ["turn_control"]);

    const moved = await request("fresh", FEDERATION_BACKEND_METHODS.handoffThreadWorkspaceToNewWorktree, {
      backend: "claude", threadId: "t1", direction: "worktree-to-worktree", baseRef: "origin/main",
    });
    const refused = await request("local", FEDERATION_BACKEND_METHODS.handoffThreadWorkspaceToNewWorktree, {
      backend: "claude", threadId: "t1", direction: "worktree-to-local",
    });

    expect(moved).toMatchObject({ kind: "response" });
    expect(handoffThreadWorkspace).toHaveBeenCalledTimes(1);
    expect(handoffThreadWorkspace).toHaveBeenCalledWith({
      backend: "claude", threadId: "t1", direction: "worktree-to-worktree", baseRef: "origin/main",
    });
    expect(refused).toMatchObject({ kind: "error" });
  });

  it("sends only the moves an older owner would misread on the new method", async () => {
    const rpcRequest = vi.fn(async (_call: { method: string }) => ({}));
    const client = new FederationRemoteBackendClient({ request: rpcRequest } as unknown as FederationRpcEndpoint);

    await client.handoffThreadWorkspace({ backend: "codex", threadId: "t1", direction: "worktree-to-worktree" });
    await client.handoffThreadWorkspace({ backend: "codex", threadId: "t1", direction: "local-to-worktree", baseRef: "main" });
    await client.handoffThreadWorkspace({ backend: "codex", threadId: "t1", direction: "local-to-worktree" });
    await client.handoffThreadWorkspace({ backend: "codex", threadId: "t1", direction: "worktree-to-local" });

    expect(rpcRequest.mock.calls.map(([call]) => call.method)).toEqual([
      FEDERATION_BACKEND_METHODS.handoffThreadWorkspaceToNewWorktree,
      FEDERATION_BACKEND_METHODS.handoffThreadWorkspaceToNewWorktree,
      FEDERATION_BACKEND_METHODS.handoffThreadWorkspace,
      FEDERATION_BACKEND_METHODS.handoffThreadWorkspace,
    ]);
  });

  it("names an older owner that cannot move a thread into a new worktree", async () => {
    const olderOwner = vi.fn(async () => {
      throw Object.assign(new Error("No handler"), { code: "method_not_found" });
    });
    const client = new FederationRemoteBackendClient({ request: olderOwner } as unknown as FederationRpcEndpoint);

    await expect(client.handoffThreadWorkspace({ backend: "codex", threadId: "t1", direction: "worktree-to-worktree" }))
      .rejects.toThrow(HANDOFF_TO_NEW_WORKTREE_UNSUPPORTED_MESSAGE);
    // The original method keeps the owner's own error.
    await expect(client.handoffThreadWorkspace({ backend: "codex", threadId: "t1", direction: "worktree-to-local" }))
      .rejects.toThrow("No handler");
  });

  it("answers method_not_found where the owner has no implementation", async () => {
    const { request } = route({}, ["turn_control"]);

    const reply = await request("move", FEDERATION_BACKEND_METHODS.moveThreadToMainCheckout, {
      backend: "codex", threadId: "t1", worktreePath: "/wt",
    });

    expect(JSON.stringify(reply)).toContain("method_not_found");
  });
});

describe("federated to-do provenance", () => {
  const sourceThread = {
    backend: "codex" as const,
    threadId: "raising-thread",
    instanceId: "spoofed_instance",
    title: "Raising thread",
  };
  const authenticate = (messageOrigin: Record<string, unknown>) => authenticateMessageOrigin({
    messageOrigin: messageOrigin as never,
    resolveSourceInstance: () => ({ label: "Viewer Mac" }),
    sourceInstanceId: "viewer_one",
  });

  it("keeps a valid card marker and still forces the sender's instance", () => {
    expect(authenticate({
      kind: "agent", sourceThread, threadTodo: { id: "todo-1", title: "Rewrite the CLI" },
    })).toEqual({
      kind: "agent",
      sourceThread: {
        backend: "codex", threadId: "raising-thread", instanceId: "viewer_one",
        instanceLabel: "Viewer Mac", title: "Raising thread",
      },
      threadTodo: { id: "todo-1", title: "Rewrite the CLI" },
    });
  });

  it("drops a malformed card marker and caps a long title", () => {
    for (const threadTodo of [{ id: "" }, { id: 7 }, { id: "x".repeat(201) }, "todo-1", [{ id: "todo-1" }]]) {
      expect(authenticate({ kind: "agent", sourceThread, threadTodo })).not.toHaveProperty("threadTodo");
    }
    expect(authenticate({
      kind: "agent", sourceThread, threadTodo: { id: "todo-1", title: { text: "Not text" } },
    })?.threadTodo).toEqual({ id: "todo-1" });
    expect(authenticate({
      kind: "agent", sourceThread, threadTodo: { id: "todo-1", title: "t".repeat(400) },
    })?.threadTodo?.title).toHaveLength(120);
  });

  it("drops a card marker that names no raising thread or rides another kind", () => {
    expect(authenticate({ kind: "agent", threadTodo: { id: "todo-1" } })).toEqual({ kind: "agent" });
    expect(authenticate({ kind: "pwragent", sourceThread, threadTodo: { id: "todo-1" } }))
      .not.toHaveProperty("threadTodo");
  });

  it("passes an origin without a marker through unchanged", () => {
    const origin = { kind: "pwragent" as const };
    expect(authenticate(origin)).toBe(origin);
  });
});

describe("backend.manageThreadPrWatchesV1", () => {
  const connectOwner = (params: {
    backend: Partial<FederationBackendOperations>;
    viewerCapabilities: FederationCapability[];
  }) => {
    const router = new FederationRouter({
      localInstanceId: "owner",
      methodCapabilities: FEDERATION_BACKEND_METHOD_CAPABILITIES,
    });
    let rpc: FederationRpcEndpoint;
    router.registerConnection({
      peerId: "viewer",
      capabilities: params.viewerCapabilities,
      sendEnvelope: (envelope) => { rpc.receiveEnvelope(envelope); },
    });
    registerFederationBackendHandlers({
      router,
      backend: params.backend as FederationBackendOperations,
    });
    rpc = new FederationRpcEndpoint({
      localInstanceId: "viewer",
      remoteInstanceId: "owner",
      sendEnvelope: (envelope) => { void router.routeEnvelope({ envelope, sourcePeerId: "viewer" }); },
    });
    return new FederationRemoteBackendClient(rpc);
  };
  const cancel = { action: "cancel" as const, backend: "codex" as const, threadId: "thread-1", watchId: "watch-1" };

  it("stops a watch on its owner for a viewer granted turn control", async () => {
    const manageThreadPrWatchesV1 = vi.fn(async () => ({ ok: true as const, cancelled: true }));
    const client = connectOwner({
      backend: { manageThreadPrWatchesV1 },
      viewerCapabilities: ["turn_control"],
    });

    await expect(client.manageThreadPrWatchesV1(cancel)).resolves.toEqual({ ok: true, cancelled: true });
    expect(manageThreadPrWatchesV1).toHaveBeenCalledExactlyOnceWith(cancel);
    expect(FEDERATION_BACKEND_METHOD_CAPABILITIES[FEDERATION_BACKEND_METHODS.manageThreadPrWatchesV1])
      .toBe("turn_control");
  });

  it("refuses a viewer without turn control, and leaves the watch alone", async () => {
    const manageThreadPrWatchesV1 = vi.fn();
    const client = connectOwner({
      backend: { manageThreadPrWatchesV1 },
      viewerCapabilities: ["thread_navigation", "thread_detail"],
    });

    await expect(client.manageThreadPrWatchesV1(cancel)).resolves.toMatchObject({
      ok: false,
      error: { code: "forbidden" },
    });
    expect(manageThreadPrWatchesV1).not.toHaveBeenCalled();
  });

  it("tells the viewer to update an owner that predates the request", async () => {
    const client = connectOwner({ backend: {}, viewerCapabilities: ["turn_control"] });

    await expect(client.manageThreadPrWatchesV1(cancel)).resolves.toEqual({
      ok: false,
      error: { code: "federation_unsupported", message: THREAD_PR_WATCHES_UNSUPPORTED_MESSAGE },
    });
  });

  it("passes other failures through", async () => {
    const offline = vi.fn(async () => { throw new Error("Peer disconnected."); });
    await expect(
      new FederationRemoteBackendClient({ request: offline } as unknown as FederationRpcEndpoint)
        .manageThreadPrWatchesV1(cancel),
    ).rejects.toThrow("Peer disconnected.");
  });
});
