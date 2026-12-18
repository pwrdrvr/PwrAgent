import { describe, expect, it, vi } from "vitest";
import type { FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import { FederatedThreadTodoService, FEDERATION_THREAD_TODO_CAPABILITIES, FEDERATION_THREAD_TODO_METHODS,
  registerFederationThreadTodoHandlers, type ThreadTodoRemoteRequest } from "../federation/federation-thread-todos";
import { FederationRouter } from "../federation/federation-router";

const target: FederationRemoteTarget = { scope: "remote", instanceId: "peer" };
const card: ThreadTodo = { id: "same-card", backend: "codex", threadId: "same-thread", kind: "reminder",
  title: "Owner card", status: "open", createdAt: 1, updatedAt: 1 };
const review: ThreadReview = { id: "same-review", backend: "codex", threadId: "same-thread", sourceKey: "artifact",
  title: "Review", items: [], status: "open", createdAt: 1, updatedAt: 1 };

function operations() {
  return {
    listTodos: vi.fn(async (_request?: unknown) => ({ todos: [card], mergeMethods: { defaultMethod: "rebase" as const, byProject: {} } })),
    listReviews: vi.fn((_request?: unknown) => ({ reviews: [review] })),
    updateReview: vi.fn((_request?: unknown) => ({ review })),
    readReviewAutoFix: vi.fn((_request?: unknown) => ({ status: { armedTurnIds: ["review-turn"], runs: {} } })),
    disarmReviewAutoFix: vi.fn((_request?: unknown) => ({ disarmed: true, status: { armedTurnIds: [], runs: {} } })),
    resolveTodo: vi.fn((_request?: unknown) => ({ todo: card })),
    resolveTodosBatch: vi.fn((_request?: unknown) => ({ todos: [card] })),
    viewerStart: vi.fn(async (_request?: unknown) => ({ todo: card })),
    runAction: vi.fn(async (_request?: unknown) => ({ todo: card })),
    listProjects: vi.fn(async (_request?: unknown) => ({ projects: [] })),
    setItemChecked: vi.fn((_request?: unknown) => ({ todo: card })),
    setProject: vi.fn(async (_request?: unknown) => ({ todo: card })),
    setAccess: vi.fn((_request?: unknown) => ({ todo: card })),
    raisePlan: vi.fn(async (_request?: unknown) => ({ todo: card })),
    reviewCiDeployment: vi.fn(async (_request?: unknown) => ({ todo: card })),
    snapshotFeed: vi.fn(async (_request?: unknown) => ({ epoch: "owner", revision: 0, todos: [card] })),
    listDispatchEnvironments: vi.fn(async (_request?: unknown) => ({
      projectFound: true, environments: [], defaultSource: "none" as const,
    })),
  };
}

function setup(mounts = true) {
  const local = operations();
  const remoteOperations = operations();
  const remote = vi.fn(async (_target, operation, request) => remoteOperations[operation as keyof typeof remoteOperations](request as never)) as unknown as ThreadTodoRemoteRequest;
  const service = new FederatedThreadTodoService({ local, remote,
    mountedThreads: async () => mounts ? [{ target, backend: card.backend, threadId: card.threadId }] : [] });
  return { local, remoteOperations, remote, service };
}

describe("federated To-do ownership", () => {
  it("merges only mounted thread cards and keeps colliding local ids and merge preferences distinct", async () => {
    const { service, remote, local } = setup();
    const listed = await service.request("listTodos", { status: "open" });
    expect(listed.todos).toHaveLength(2);
    expect(listed.todos[0]).toEqual(card);
    expect(listed.todos[1]).toMatchObject({ federationTarget: target, mergeMethod: "rebase" });
    expect(listed.todos[1]!.id).not.toBe(card.id);
    expect(remote).toHaveBeenCalledWith(target, "listTodos", { status: "open", backend: "codex", threadId: "same-thread" });
    await service.request("resolveTodo", { id: listed.todos[1]!.id, status: "dismissed" });
    expect(remote).toHaveBeenLastCalledWith(target, "resolveTodo", { id: card.id, status: "dismissed" });
    expect(local.resolveTodo).not.toHaveBeenCalled();
  });

  it("routes the remote window's lists, projects, reviews and every operator mutation to the owner", async () => {
    const { service, remote, local, remoteOperations } = setup();
    const listed = await service.request("listTodos", { status: "open" }, target);
    expect(local.listTodos).not.toHaveBeenCalled();
    const id = listed.todos[0]!.id;
    await service.request("setItemChecked", { id, itemId: "step", checked: true });
    await service.request("setProject", { id, projectKey: "directory:/owner" });
    await service.request("runAction", { id, mergeMethod: "squash", rememberMergeMethod: true, allowOpenItems: true });
    await service.request("resolveTodo", { id, status: "open" });
    expect(remoteOperations.setItemChecked).toHaveBeenCalledWith({ id: card.id, itemId: "step", checked: true });
    expect(remoteOperations.setProject).toHaveBeenCalledWith({ id: card.id, projectKey: "directory:/owner" });
    expect(remoteOperations.runAction).toHaveBeenCalledWith({ id: card.id, mergeMethod: "squash", rememberMergeMethod: true, allowOpenItems: true });
    const reviews = await service.request("listReviews", { backend: "codex", threadId: "same-thread" }, target);
    expect(reviews.reviews[0]).toMatchObject({ federationTarget: target });
    await service.request("updateReview", { id: review.id, itemId: "finding", status: "addressed", federationTarget: target });
    expect(remoteOperations.updateReview).toHaveBeenCalledWith({ id: review.id, itemId: "finding", status: "addressed" });
    await service.request("listProjects", {}, target);
    expect(remote).toHaveBeenLastCalledWith(target, "listProjects", {});
    expect(local.runAction).not.toHaveBeenCalled();
    expect(local.updateReview).not.toHaveBeenCalled();
  });

  it("forwards dispatch picks to the card's owner without changing the viewer's local state", async () => {
    const { service, local, remoteOperations } = setup();
    const modelSettings = { backend: "claude" as const, model: "opus", reasoningEffort: "high" };
    await service.request("runAction", { id: "remote-todo:peer:same-card", modelSettings });
    expect(remoteOperations.runAction).toHaveBeenCalledWith({ id: "same-card", modelSettings });
    expect(local.runAction).not.toHaveBeenCalled();
  });

  it("sends a deployment review only to the card's owner, under the owner's id, never to a colliding local card", async () => {
    const { service, local, remote, remoteOperations } = setup();
    const listed = await service.request("listTodos", { status: "open" });
    const viewerCard = listed.todos.find((todo) => todo.federationTarget)!;
    const reviewed = { url: "https://github.com/example/app/actions/runs/88", repository: "example/app", runId: 88,
      attempt: 2, headSha: "a".repeat(40), environments: ["windows-signing"], environmentIds: [301] };
    const response = await service.request("reviewCiDeployment", { id: viewerCard.id, ...reviewed,
      federationTarget: viewerCard.federationTarget });
    expect(remote).toHaveBeenLastCalledWith(target, "reviewCiDeployment", { id: card.id, ...reviewed });
    expect(remoteOperations.reviewCiDeployment).toHaveBeenCalledExactlyOnceWith({ id: card.id, ...reviewed });
    expect(local.reviewCiDeployment).not.toHaveBeenCalled();
    // The owner's answer comes back as the viewer's card.
    expect(response.todo).toMatchObject({ id: viewerCard.id, federationTarget: target });
    await expect(service.request("reviewCiDeployment", { id: viewerCard.id, ...reviewed,
      federationTarget: { scope: "remote", instanceId: "other" } })).rejects.toThrow("owner does not match");
    expect(remoteOperations.reviewCiDeployment).toHaveBeenCalledOnce();
  });

  it("reads gateway environments explicitly without changing the remote viewer's card owner", async () => {
    const { service, local, remote } = setup();
    const project = { key: "directory:/atlas", label: "Atlas", path: "/atlas" };
    await service.request("listDispatchEnvironments", { project }, target);
    expect(remote).toHaveBeenLastCalledWith(target, "listDispatchEnvironments", { project });
    await service.request("listDispatchEnvironments", { project, federationTarget: { scope: "local" } }, target);
    expect(local.listDispatchEnvironments).toHaveBeenCalledExactlyOnceWith({ project });
    await service.request("runAction", { id: "remote-todo:peer:same-card" }, target);
    expect(remote).toHaveBeenLastCalledWith(target, "runAction", { id: card.id });
    await service.request("runAction", { id: "remote-todo:peer:same-card", startOnInstanceId: "gateway" }, target);
    expect(remote).toHaveBeenLastCalledWith(target, "runAction", { id: card.id, startOnInstanceId: "gateway" });
    expect(local.runAction).not.toHaveBeenCalled();
  });

  it.each(["addressed", "dismissed", "open", "handled"] as const)("routes review status %s and its evidence to the original owner", async (status) => {
    const { service, local, remoteOperations } = setup();
    const request = { id: review.id, ...(status !== "handled" ? { itemId: "finding" } : {}), status,
      note: "Verified the owner-side fix", url: "https://example.com/commit/123" };
    await service.request("updateReview", { ...request, federationTarget: target });
    expect(remoteOperations.updateReview).toHaveBeenCalledExactlyOnceWith(request);
    expect(local.updateReview).not.toHaveBeenCalled();
  });

  it("sends a finding decline under the name every owner accepts, and renames an older owner's findings", async () => {
    const { service, remoteOperations } = setup();
    await service.request("updateReview", { id: review.id, itemId: "finding", status: "declined", note: "Intended.",
      federationTarget: target });
    expect(remoteOperations.updateReview).toHaveBeenLastCalledWith({ id: review.id, itemId: "finding", status: "dismissed", note: "Intended." });
    // A whole review's own dismissal is not a finding's.
    await service.request("updateReview", { id: review.id, status: "dismissed", note: "Superseded.", federationTarget: target });
    expect(remoteOperations.updateReview).toHaveBeenLastCalledWith({ id: review.id, status: "dismissed", note: "Superseded." });

    const older = { ...review, items: [
      { id: "a", title: "Declined", status: "dismissed", createdAt: 1, updatedAt: 1 },
      { id: "b", title: "Open", status: "open", createdAt: 1, updatedAt: 1 },
    ] } as unknown as ThreadReview;
    remoteOperations.listReviews.mockReturnValueOnce({ reviews: [older] });
    remoteOperations.updateReview.mockReturnValueOnce({ review: older });
    const listed = await service.request("listReviews", { backend: "codex", threadId: "same-thread" }, target);
    expect(listed.reviews[0]!.items.map((item) => item.status)).toEqual(["declined", "open"]);
    const updated = await service.request("updateReview", { id: review.id, itemId: "b", status: "open", federationTarget: target });
    expect(updated.review.items.map((item) => item.status)).toEqual(["declined", "open"]);
    expect(updated.review.federationTarget).toEqual(target);
  });

  it("never falls back to a colliding local record when the owner is unavailable", async () => {
    const local = operations();
    const unavailable = vi.fn(async () => { throw new Error("Peer offline"); });
    const service = new FederatedThreadTodoService({ local, remote: unavailable, mountedThreads: async () => [] });
    await expect(service.request("resolveTodo", { id: "remote-todo:peer:same-card", status: "done" })).rejects.toThrow("Peer offline");
    expect(local.resolveTodo).not.toHaveBeenCalled();
    await expect(service.request("resolveTodo", { id: "remote-todo:peer:same-card", status: "done",
      federationTarget: { scope: "remote", instanceId: "other" } })).rejects.toThrow("owner does not match");
  });

  it("keeps local cards available when a mounted owner is offline", async () => {
    const local = operations();
    const onUnavailable = vi.fn();
    const service = new FederatedThreadTodoService({ local, onUnavailable, peerLabel: () => "Mini",
      remote: async () => { throw new Error("Peer offline"); },
      mountedThreads: async () => [{ target, backend: card.backend, threadId: card.threadId }] });
    const response = await service.request("listTodos", {});
    expect(response.todos).toEqual([card]);
    expect(response.errors).toEqual(["Mini: Peer offline"]);
    expect(onUnavailable).toHaveBeenCalledOnce();
  });

  // A busy owner is expected contention, not a failure. The listing names the
  // thread so the panel can keep its last cards, and local cards stay fresh.
  it("marks a busy mounted owner's thread instead of reporting raw text, and still reports real failures", async () => {
    const busyTarget: FederationRemoteTarget = { scope: "remote", instanceId: "busy" };
    const onUnavailable = vi.fn();
    const service = new FederatedThreadTodoService({ local: operations(), onUnavailable,
      remote: vi.fn(async (owner) => {
        if (owner.instanceId === "busy") {
          throw Object.assign(new Error("handler_failed: [navigation_busy] Navigation read deadline expired."), {
            code: "handler_failed",
          });
        }
        throw new Error("Owner store failed");
      }) as ThreadTodoRemoteRequest,
      mountedThreads: async () => [
        { target: busyTarget, backend: "codex", threadId: "busy-thread" },
        { target, backend: "codex", threadId: "broken-thread" },
      ],
    });
    const response = await service.request("listTodos", { status: "open" });
    expect(response.todos).toEqual([card]);
    expect(response.errors).toEqual(["Unknown peer: Owner store failed"]);
    expect(response.busyThreads).toEqual([{ federationTarget: busyTarget, backend: "codex", threadId: "busy-thread" }]);
    expect(onUnavailable).toHaveBeenCalledOnce();
  });

  it("reports an unavailable instance once across multiple mounted threads without hiding available cards", async () => {
    const unavailable = { instanceId: "older", label: "Build Mini", reason: "unsupported" as const };
    const service = new FederatedThreadTodoService({ local: operations(),
      remote: vi.fn(async (target) => target.instanceId === "older"
        ? { todos: [], unavailableInstances: [unavailable] } : { todos: [card] }) as ThreadTodoRemoteRequest,
      mountedThreads: async () => [
        { target: { scope: "remote", instanceId: "older" }, backend: "codex", threadId: "one" },
        { target: { scope: "remote", instanceId: "older" }, backend: "codex", threadId: "two" },
        { target, backend: "codex", threadId: "available" },
      ],
    });
    const response = await service.request("listTodos", {});
    expect(response.todos).toHaveLength(2);
    expect(response.unavailableInstances).toEqual([unavailable]);
    expect(response.errors).toBeUndefined();
  });

  it("collects open to-dos across all connected peers once when includeConnectedPeers is set, and reports disconnected peers", async () => {
    const local = operations();
    const peerACard: ThreadTodo = {
      id: "peer-a-card",
      backend: "codex",
      threadId: "t-peer-a",
      kind: "handoff",
      status: "open",
      title: "Deferred follow-up on Mac Studio",
      sourceProject: { key: "directory:/workspace/Aster", label: "Aster", path: "/workspace/Aster", repositoryKey: "github.com/northwind/aster" },
      action: { type: "start_thread", prompt: "Ship follow-up" },
      createdAt: 10,
      updatedAt: 10,
    };
    const remote = vi.fn(async (peerTarget: FederationRemoteTarget, operation: string, req: unknown) => {
      expect(operation).toBe("listTodos");
      // Must strip includeConnectedPeers before forwarding so peers never fan out recursively.
      expect((req as { includeConnectedPeers?: boolean }).includeConnectedPeers).toBeUndefined();
      if (peerTarget.instanceId === "peer-a") return { todos: [peerACard] };
      return { todos: [] };
    }) as unknown as ThreadTodoRemoteRequest;

    const service = new FederatedThreadTodoService({
      local,
      remote,
      mountedThreads: async () => [
        // Mounted thread on peer-a must NOT trigger a redundant second RPC to peer-a.
        { target: { scope: "remote", instanceId: "peer-a" }, backend: "codex", threadId: "t-peer-a" },
      ],
      federationPeers: () => [
        { instanceId: "peer-a", label: "Mac Studio", status: "connected", capabilities: ["thread_detail"] },
        { instanceId: "peer-offline", label: "Linux Outpost", status: "disconnected", capabilities: ["thread_detail"] },
      ],
    });

    const response = await service.request("listTodos", { status: "open", includeConnectedPeers: true });
    expect(remote).toHaveBeenCalledTimes(1);
    expect(remote).toHaveBeenCalledWith({ scope: "remote", instanceId: "peer-a" }, "listTodos", { status: "open" });
    expect(response.todos).toHaveLength(2);
    expect(response.todos.find((item) => item.federationTarget?.instanceId === "peer-a")).toMatchObject({
      title: "Deferred follow-up on Mac Studio",
      sourceProject: expect.objectContaining({ repositoryKey: "github.com/northwind/aster" }),
    });
    expect(response.unavailableInstances).toEqual([
      { instanceId: "peer-offline", label: "Linux Outpost", reason: "disconnected" },
    ]);
  });
});

describe("To-do federation protocol", () => {
  // One pending launch per owner with the same owner-local card id. A
  // reconnect can retry that owner's receipt, never another owner's.
  async function replayReconnects(owners: number, reconnects: number[]) {
    const calls: string[] = [];
    const remote = async (owner: FederationRemoteTarget, _operation: string, request: { phase: string }) => {
      if (request.phase === "claim") return { todo: card, token: owner.instanceId };
      calls.push(owner.instanceId);
      throw new Error("offline");
    };
    const launch = vi.fn(async () => ({ backend: "codex" as const, threadId: "new", instanceId: "viewer" }));
    const viewer = new FederatedThreadTodoService({
      local: operations(), remote: remote as unknown as ThreadTodoRemoteRequest, mountedThreads: async () => [],
      startReviewedProposal: launch,
    });
    for (let index = 0; index < owners; index++) {
      await expect(viewer.request("runAction", {
        id: `remote-todo:peer-${index}:same-card`, startThroughViewer: true, startOnInstanceId: "viewer",
      })).rejects.toThrow("offline");
    }
    calls.length = 0;
    const expected: string[] = [];
    for (const index of reconnects) {
      viewer.retryStartCompletions(`peer-${index}`);
      if (index < owners) expected.push(`peer-${index}`);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(launch).toHaveBeenCalledTimes(owners);
    expect(calls).toEqual(expected);
  }

  it("only redelivers the reconnecting owner's pending receipt", () => replayReconnects(2, [1]));

  it("does no receipt work for an unrelated peer", () => replayReconnects(1, [1]));

  it.each(["retry", "reconnect"])("retries only completion after losing the owner connection on %s", async (event) => {
    const launch = vi.fn(async () => ({ backend: "codex" as const, threadId: "new", instanceId: "viewer" }));
    const phases: string[] = [];
    const remote = vi.fn(async (_owner, _operation, request) => {
      phases.push(request.phase);
      if (request.phase === "claim") return { todo: card, token: "reservation" };
      if (phases.length === 2) throw new Error("offline");
      return { todo: { ...card, status: "done", startedThread: request.started } };
    });
    const viewer = new FederatedThreadTodoService({
      local: operations(), remote: remote as unknown as ThreadTodoRemoteRequest, mountedThreads: async () => [],
      startReviewedProposal: launch,
    });
    const run = () => viewer.request("runAction", {
      id: "remote-todo:peer:same-card", startThroughViewer: true, startOnInstanceId: "viewer",
    });
    await expect(run()).rejects.toThrow(/offline/);
    if (event === "reconnect") viewer.retryStartCompletions("peer");
    expect((await run()).todo.startedThread?.threadId).toBe("new");
    expect(phases).toEqual(["claim", "complete", "complete"]);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it("dispatches a contained proposal from the viewer and returns the result to the original owner", async () => {
    const local = operations();
    const proposal: ThreadTodo = { ...card, kind: "handoff", action: { type: "start_thread", prompt: "Inspect" } };
    const launch = vi.fn(async () => ({ backend: "codex" as const, threadId: "launched", instanceId: "viewer" }));
    const remote = vi.fn(async (_owner, _operation, request) => request.phase === "claim"
      ? { todo: proposal, token: "reservation" }
      : { todo: { ...proposal, startedThread: request.started, status: "done" } });
    const viewer = new FederatedThreadTodoService({
      local, remote: remote as unknown as ThreadTodoRemoteRequest, mountedThreads: async () => [],
      startReviewedProposal: launch,
    });
    const modelSettings = { backend: "codex" as const, model: "fixture-model", reasoningEffort: "high" };
    const id = "remote-todo:peer:same-card";
    const request = { startThroughViewer: true as const, startOnInstanceId: "viewer", modelSettings, seenPrompt: "Inspect" };
    const result = await viewer.request("runAction", { ...request, id });
    expect(launch).toHaveBeenCalledExactlyOnceWith({ ...proposal, id, federationTarget: target }, { ...request, id: card.id });
    expect(remote).toHaveBeenLastCalledWith(target, "viewerStart", {
      phase: "complete", id: card.id, token: "reservation",
      started: { backend: "codex", threadId: "launched", instanceId: "viewer" },
    });
    expect(result.todo).toMatchObject({ id, federationTarget: target, status: "done" });
    expect(local.runAction).not.toHaveBeenCalled();
  });

  it("serves owner-local reads and refuses mutations from read-only peers", async () => {
    const local = operations();
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_THREAD_TODO_CAPABILITIES });
    registerFederationThreadTodoHandlers(router, local);
    router.registerConnection({ peerId: "viewer", capabilities: ["thread_detail"], sendEnvelope: () => {} });
    const send = (method: string, params: unknown) => router.routeEnvelope({ sourcePeerId: "viewer", envelope: {
      id: "request", protocolVersion: 1, createdAt: Date.now(), kind: "request", sourceInstanceId: "viewer", targetInstanceId: "owner", method, params,
    } });
    expect((await send(FEDERATION_THREAD_TODO_METHODS.listTodos, { status: "open" })).status).toBe("handled");
    for (const operation of ["updateReview", "resolveTodo", "viewerStart", "runAction", "setItemChecked", "setProject", "raisePlan", "reviewCiDeployment"] as const) {
      expect((await send(FEDERATION_THREAD_TODO_METHODS[operation], { id: card.id, status: "dismissed" })).status).toBe("rejected");
      expect(local[operation]).not.toHaveBeenCalled();
    }
    expect((await send(FEDERATION_THREAD_TODO_METHODS.listTodos, { federationTarget: target })).status).toBe("rejected");
  });

  it("lets a peer the operator granted turn control review a deployment on the owner, and stops a relayed one", async () => {
    const local = operations();
    const router = new FederationRouter({ localInstanceId: "owner", methodCapabilities: FEDERATION_THREAD_TODO_CAPABILITIES });
    registerFederationThreadTodoHandlers(router, local);
    router.registerConnection({ peerId: "viewer", capabilities: ["thread_detail", "turn_control"], sendEnvelope: () => {} });
    const send = (params: unknown) => router.routeEnvelope({ sourcePeerId: "viewer", envelope: {
      id: "request", protocolVersion: 1, createdAt: Date.now(), kind: "request", sourceInstanceId: "viewer", targetInstanceId: "owner",
      method: FEDERATION_THREAD_TODO_METHODS.reviewCiDeployment, params,
    } });
    expect((await send({ id: card.id })).status).toBe("handled");
    expect(local.reviewCiDeployment).toHaveBeenCalledExactlyOnceWith({ id: card.id });
    // A request still naming a target was meant for another owner.
    expect((await send({ id: card.id, federationTarget: target })).status).toBe("rejected");
    expect(local.reviewCiDeployment).toHaveBeenCalledOnce();
  });
});
