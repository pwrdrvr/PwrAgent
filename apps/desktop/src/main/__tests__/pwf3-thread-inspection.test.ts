import { createOverlayStoreMock } from "./helpers/backend-registry-fixture";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { expect, it, onTestFinished, vi } from "vitest";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import { buildThreadIdentityKey, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import * as registries from "../app-server/backend-registry";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { createFederatedThreadInspectionHandler } from "../federation/federated-thread-inspection-service";
import { createFactoryRemoteDispatch } from "../factory/factory-peer-dispatch";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";
import { ArchiveCleanupTransport } from "./fixtures/archive-cleanup-transport";
import { network } from "./helpers/pwf3-desktop-network";
import { toolsFor } from "./helpers/thread-status-tool";

const index = vi.hoisted(() => vi.fn());
vi.mock(import("../app-server/navigation-query-source"), async original => ({
  ...await original(), loadLocalNavigationQueryIndex: index,
}));

const ref = { backend: "codex", threadId: "t", instanceId: "owner" } as const;
function viewer(graph: Awaited<ReturnType<typeof network>>) {
  const runtime = new DesktopFederationRuntime();
  const target = { scope: "remote", instanceId: "owner" } as const;
  const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope: graph.legacy });
  Object.assign(runtime, {
    application: graph.viewer.engine, rpcFor: () => rpc,
    connectedPeerTargets: () => [{ target, label: "Owner", capabilities: ["thread_navigation", "thread_detail"] }],
  });
  return { runtime, target };
}

it.each([false, true])("refuses an older owner without history or Factory fallback (gateway %s)", async routed => {
  const graph = await network(routed, false, undefined, undefined, 15, false, false, undefined, undefined, undefined, 3n, 0x7ffn);
  const { runtime, target } = viewer(graph);
  const backend = runtime.remoteBackend(target);
  const start = vi.spyOn(backend, "startTurn").mockRejectedValue(new Error("Unexpected reuse"));
  const create = vi.spyOn(backend, "startThread").mockRejectedValue(new Error("Unexpected replacement"));
  const dispatch = createFactoryRemoteDispatch({
    remote: () => backend, requireLease: vi.fn(), resolveNewBackend: async () => "codex", directoryFromKey: () => undefined,
  });
  index.mockReset();
  expect(await toolsFor(runtime)("owner")).toMatchObject({ ok: false, error: { code: "unsupported_operation" } });
  await expect(dispatch({ instanceId: "owner", existingThreadId: "t", issue: {}, workMode: "worktree",
    prompt: "Continue", keyed: false } as Parameters<typeof dispatch>[0])).rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
  expect(index).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(graph.methods.filter(m => m === "thread.describe")).toHaveLength(routed ? 2 : 0);
  expect(graph.methods).not.toContain("thread.history");
  expect(graph.legacy).not.toHaveBeenCalled();
});

it.each([false, true])("uses a single negotiated read for status, card validation and Factory (gateway %s)", async routed => {
  const graph = await network(routed, false, undefined, undefined, 15, false, false, undefined, undefined, undefined, 3n);
  const { runtime, target } = viewer(graph);
  const thread: NavigationThreadSummary = {
    id: "t", title: "Example", titleSource: "explicit", source: "codex", linkedDirectories: [],
    inbox: { inInbox: false }, threadStatus: "idle",
    turnFailureLog: [{ id: "failure", turnId: "turn", error: "Stopped", occurredAt: 10 }],
  };
  const waiting = new Set<string>();
  index.mockReset().mockResolvedValue({ threads: [thread], directories: [], inputRequestThreadKeys: waiting });
  const inspect = toolsFor(runtime);
  expect(graph.client.threadsVersion).toBe(15);
  const before = graph.methods.length;
  expect(await inspect("owner")).toMatchObject({ ok: true, data: { thread: {
    status: "idle", archived: false, lastError: { turnId: "turn", message: "Stopped" },
  } } });
  expect(graph.methods.slice(before).filter(x => x === "thread.describe")).toHaveLength(routed ? 2 : 1);
  expect(index).toHaveBeenCalledOnce();

  const backend = runtime.remoteBackend(target);
  const start = vi.spyOn(backend, "startTurn").mockResolvedValue({} as never);
  const create = vi.spyOn(backend, "startThread").mockRejectedValue(new Error("Unexpected replacement"));
  const lease = vi.fn();
  const dispatch = createFactoryRemoteDispatch({
    remote: () => backend, requireLease: lease, resolveNewBackend: async () => "codex", directoryFromKey: () => undefined,
  });
  const reuse = () => dispatch({ instanceId: "owner", existingThreadId: "t", issue: {}, workMode: "worktree",
    prompt: "Continue", keyed: false } as Parameters<typeof dispatch>[0]);
  waiting.add(buildThreadIdentityKey("codex", "t"));
  await expect(reuse()).rejects.toThrow(/active turn/);
  waiting.clear();
  thread.threadStatus = "active";
  await expect(reuse()).rejects.toThrow(/active turn/);
  expect(lease).not.toHaveBeenCalled();
  thread.threadStatus = "idle";
  await expect(reuse()).resolves.toMatchObject({ reusedOwningThread: true });
  expect(lease).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledOnce();

  thread.archivedAt = 42;
  const receiver = Object.create(DesktopBackendRegistry.prototype) as DesktopBackendRegistry;
  receiver.setFederatedThreadInspectionHandler(createFederatedThreadInspectionHandler({ runtime: () => runtime }));
  Object.assign(receiver, { ownerRelativeTarget: (value: unknown) => value });
  await expect(receiver.locateThreadTodoMessageTarget(ref, { ...ref, title: "Example", instanceLabel: "Owner" }))
    .rejects.toThrow(/archived/i);
  graph.owner.caps.splice(graph.owner.caps.indexOf("thread_detail"), 1);
  await expect(receiver.locateThreadTodoMessageTarget(ref, { ...ref, title: "Example", instanceLabel: "Owner" }))
    .rejects.toMatchObject({ code: "forbidden" });
  await expect(reuse()).rejects.toThrow();
  expect(await inspect("owner")).toMatchObject({ ok: false, error: { code: "forbidden" } });
  expect(create).not.toHaveBeenCalled();
  expect(start).toHaveBeenCalledOnce();
  expect(graph.methods).not.toContain("thread.history");
  expect(graph.legacy).not.toHaveBeenCalled();
});

it("checks exact cold membership without a listing, a transcript or a provider wake", async () => {
  const graph = await network(false, false, undefined, undefined, 15, false, false, undefined, undefined, undefined, 3n);
  let running = true;
  let present = true;
  let archived = true;
  let current = true;
  const summary = vi.fn(async () => {
    if (!present) throw new Error("json-rpc error (-32600): thread not loaded: t");
    return { id: "t", source: "codex", title: "Example", titleSource: "explicit", linkedDirectories: [], threadStatus: "notLoaded" };
  });
  const membership = vi.fn(async () => ({
    threadIds: new Set(archived ? ["t"] : []), coveredThreadIds: new Set(["t"]), isCurrent: () => current,
  }));
  const list = vi.fn(async () => []);
  const setup = new Set([buildThreadIdentityKey("codex", "t")]);
  const registry = createDesktopBackendRegistry({
    codexClient: {
      close: async () => {}, onNotification: () => () => {}, onPendingRequest: () => () => {},
      hasAppServerProcess: () => running, readThreadSummary: summary, readArchivedThreadMembership: membership,
      listThreads: list, readConfiguredMcpServerNames: async () => [],
    } as never,
    overlayStore: createOverlayStoreMock({ overlays: { "codex:t": {
      backend: "codex", threadId: "t", executionMode: "default", extraLinkedDirectories: [],
      turnFailureLog: [{ id: "failure", turnId: "failed", error: "Stopped", occurredAt: 10 }],
    } } }), threadTitleGenerationService: null,
  });
  Object.assign(registry, { setupApprovalKeys: setup });
  const binding = vi.spyOn(registries, "getDesktopBackendRegistry").mockReturnValue(registry);
  index.mockReset().mockImplementation(({ onCacheMiss }) => onCacheMiss());
  const read = () => graph.backend.readThreadMetadata(ref);
  try {
    await expect(read()).resolves.toMatchObject({ archived: true, thread: { threadStatus: "notLoaded" } });
    expect(membership).toHaveBeenCalledWith(new Set(["t"]), expect.anything(), true);
    expect(summary).toHaveBeenCalledWith("t", { ifRunning: true });
    archived = false;
    await expect(read()).resolves.toMatchObject({ archived: false, pending: true });
    const cached = { id: "t", source: "codex", title: "T", titleSource: "explicit", threadStatus: "idle",
      linkedDirectories: [], inbox: { inInbox: false }, lastTurnFailedAt: 10 };
    index.mockResolvedValueOnce({ threads: [cached], directories: [], inputRequestThreadKeys: registry.getNavigationInputRequestThreadKeys() });
    await expect(read()).resolves.toMatchObject({ pending: true, lastError: { turnId: "failed", message: "Stopped" } });
    setup.clear();
    current = false;
    await expect(read()).rejects.toThrow();
    present = false;
    await expect(read()).resolves.toMatchObject({ thread: undefined });
    running = false;
    expect(await toolsFor(viewer(graph).runtime)("owner")).toMatchObject({ ok: false, error: { code: "peer_unavailable" } });
    expect(summary).toHaveBeenCalledTimes(4);
    expect(membership).toHaveBeenCalledTimes(3);
    expect(list).not.toHaveBeenCalled();
    expect(graph.legacy).not.toHaveBeenCalled();
  } finally {
    binding.mockRestore();
    await registry.close();
  }
});

it("refuses a navigation-only wire grant before reading owner state", async () => {
  const graph = await network(false, false, undefined, undefined, 15, false, false, undefined, undefined, undefined, 1n);
  index.mockReset();
  await expect(graph.backend.readThreadMetadata(ref)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(index).not.toHaveBeenCalled();
  expect(graph.legacy).not.toHaveBeenCalled();
});

it.each([3n, 19n])("preserves authorized remote summary fields under scopes %s", async scopes => {
  const graph = await network(false, false, undefined, undefined, 15, false, false, undefined, undefined, undefined, scopes);
  const thread: NavigationThreadSummary = {
    id: "t", title: "Collector", titleSource: "explicit", source: "codex", inbox: { inInbox: false }, threadStatus: "idle",
    linkedDirectories: [{ id: "d", label: "Lab", path: "/fixture/lab", kind: "worktree" }],
    handoffOrigin: {
      sourceBackend: "codex", sourceThreadId: "source", sourceTitle: "Coordinator", seedMode: "clean",
      groupingMode: "none", createdAt: 900, workspace: {
        mode: "none", git: { kind: "none", worktreeCreationAvailable: false, unavailableReason: "No workspace" },
      },
    },
    prs: [{ provider: "github.com", org: "example", repo: "repo", number: 3, state: "passing",
      url: "https://github.com/example/repo/pull/3" }],
    messagingBindings: [{ bindingId: "b", platform: "telegram", conversationKind: "topic", conversationTitle: "Lab" }],
  };
  index.mockReset().mockResolvedValue({ threads: [thread], directories: [] });
  const result = await toolsFor(viewer(graph).runtime)("owner");
  expect(result).toMatchObject({ ok: true, data: { thread: {
    messagingBindings: [{ bindingId: "b" }],
    ...(scopes === 19n ? {
      handoffOrigin: { sourceThreadId: "source" }, linkedDirectories: [{ id: "d" }], pullRequests: [{ number: 3 }],
    } : { linkedDirectories: [] }),
  } } });
  if (scopes === 3n) {
    expect(result).not.toHaveProperty("data.thread.pullRequests");
    expect(result).not.toHaveProperty("data.thread.handoffOrigin.sourceThreadId");
  }
  expect(index).toHaveBeenCalledOnce();
});

it.each(["fixture/1.0", "codex_cli_rs/0.174.0"])("keeps passive client reads scoped and stopped runtimes asleep (%s)", async userAgent => {
  const agent = vi.spyOn(ArchiveCleanupTransport.prototype, "userAgent", "get").mockReturnValue(userAgent);
  const client = new CodexAppServerClient({ directoryResolver: async () => [] });
  const transport = ArchiveCleanupTransport.latest;
  const connect = vi.spyOn(transport, "connect");
  onTestFinished(async () => { await client.close(); agent.mockRestore(); });
  const membership = () => client.readArchivedThreadMembership(new Set(["t"]), { callerReason: "owned-thread" }, true);
  await expect(client.readThreadSummary("t", { ifRunning: true })).rejects.toThrow(/unavailable/);
  await expect(membership()).resolves.toBeUndefined();
  expect(connect).not.toHaveBeenCalled();
  await client.getInitializeResult();
  const scopes: unknown[] = [];
  transport.listReply = params => {
    scopes.push(params.includedThreadIds);
    return { result: { data: [], nextCursor: "more" } };
  };
  await expect(membership()).resolves.toBeUndefined();
  expect(scopes).toEqual(userAgent === "fixture/1.0" ? [] : [["t"]]);
});
