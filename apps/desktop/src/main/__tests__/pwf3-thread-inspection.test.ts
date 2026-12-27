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
import { AcpAgentClient } from "../acp/acp-client";
import { AcpSessionReplayNormalizer } from "../acp/acp-session-normalizer";
import type { AcpBackendAdapter } from "../app-server/acp-backend-adapter";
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
    application: graph.viewer.engine, rpcByPeer: new Map([["owner", rpc]]), ensureLocalInstanceId: () => "viewer",
    connectedPeerTargets: () => [{ target, label: "Owner", capabilities: ["thread_navigation", "thread_detail"] }],
  });
  const retire = () => (runtime as unknown as { retireRelayedRoute(id: string): void }).retireRelayedRoute("owner");
  return { runtime, target, retire };
}

function bindRegistry(overlayStore = createOverlayStoreMock()) {
  const registry = createDesktopBackendRegistry({
    codexClient: {
      close: async () => {}, onNotification: () => () => {}, onPendingRequest: () => () => {},
      readConfiguredMcpServerNames: async () => [], hasAppServerProcess: () => false,
    } as never,
    overlayStore, threadTitleGenerationService: null,
  });
  const binding = vi.spyOn(registries, "getDesktopBackendRegistry").mockReturnValue(registry);
  onTestFinished(async () => { binding.mockRestore(); await registry.close(); });
  return registry;
}

const warm = { id: "t", source: "codex", title: "T", titleSource: "explicit", threadStatus: "idle",
  linkedDirectories: [], inbox: { inInbox: false } } as const;

it("uses observed archive membership in both directions even when display timestamps lag", async () => {
  const registry = bindRegistry();
  const graph = await network(false);
  let archived = false;
  vi.spyOn(registry, "getThreadInfo").mockImplementation(identity => ({ identity, archived, lastObservedSequence: 1 }));
  index.mockReset().mockResolvedValueOnce({ threads: [{ ...warm, archivedAt: 42 }], directories: [] })
    .mockResolvedValueOnce({ threads: [warm], directories: [] });
  const restored = await graph.backend.readThreadMetadata(ref);
  archived = true;
  const removed = await graph.backend.readThreadMetadata(ref);
  expect([restored.archived, restored.thread?.archivedAt, removed.archived]).toEqual([false, undefined, true]);
});

it("reports an unsaved first failure without reading a marked overlay or history", async () => {
  const store = createOverlayStoreMock();
  const registry = bindRegistry(store);
  const graph = await network(false);
  const failure = { id: "failure", turnId: "first", error: "Interrupted", occurredAt: 18 };
  Object.assign(registry, { unsavedTurnFailures: new Map([[buildThreadIdentityKey("codex", "t"), [failure]]]) });
  index.mockReset().mockResolvedValue({ threads: [warm], directories: [] });
  const overlays = vi.spyOn(store, "getThreadOverlayState");
  await expect(graph.backend.readThreadMetadata(ref)).resolves.toMatchObject({
    lastError: { turnId: "first", message: "Interrupted" },
  });
  expect(overlays).not.toHaveBeenCalled();
  expect(graph.methods).not.toContain("thread.history");
});

it("keeps a supplementary character whole at the diagnostic limit", async () => {
  bindRegistry();
  const graph = await network(false);
  const prefix = "a".repeat(4095);
  index.mockReset().mockResolvedValue({ threads: [{ ...warm, turnFailureLog: [
    { id: "failure", turnId: "turn", error: prefix + "🎯", occurredAt: 1 },
  ] }], directories: [] });
  await expect(graph.backend.readThreadMetadata(ref)).resolves.toMatchObject({ lastError: { message: prefix } });
});

it("reads a failed ACP turn from the warm session on cold and warm navigation and respects rewind", async () => {
  const registry = bindRegistry();
  const graph = await network(false);
  const backend = "acp:antigravity";
  const acp = (registry as unknown as { acpBackend: AcpBackendAdapter }).acpBackend;
  const normalizer = new AcpSessionReplayNormalizer();
  const client = Object.assign(Object.create(AcpAgentClient.prototype) as AcpAgentClient, {
    normalizers: new Map([["t", normalizer]]), sessionLoadsInFlight: new Set(), ownsSession: () => true,
  });
  const entry = { initialized: true, client };
  const row = { ...warm, source: backend };
  const replay = vi.spyOn(acp, "readReplay");
  vi.spyOn(acp, "getSession").mockReturnValue({ sessionId: "t", backendId: backend, status: "idle" } as never);
  vi.spyOn(acp, "sessionToThreadSummary").mockReturnValue(row as never);
  const clients = (acp as unknown as { acpClients: Map<string, unknown> }).acpClients;
  clients.set(backend, entry);
  try {
    normalizer.recordUserPrompt({ sessionId: "t", turnId: "prompt", prompt: "Run" });
    normalizer.recordTurnFailed({ sessionId: "t", turnId: "prompt", error: "Rejected", receivedAt: 9 });
    const read = () => graph.backend.readThreadMetadata({ ...ref, backend });
    index.mockReset().mockResolvedValueOnce({ threads: [], directories: [] })
      .mockResolvedValue({ threads: [row], directories: [] });
    const cold = await read();
    const hot = await read();
    normalizer.rewindToPromptIndex(0);
    const rewound = await read();
    const expected = { turnId: "prompt", message: "Rejected", occurredAt: 9 };
    expect([cold.lastError, hot.lastError, rewound.lastError]).toMatchObject([expected, expected, undefined]);
    expect(replay).not.toHaveBeenCalled();
  } finally {
    clients.delete(backend);
  }
});

it("invalidates a routed reply after only the downstream owner reconnects", async () => {
  bindRegistry();
  const graph = await network(true);
  const { runtime, target, retire } = viewer(graph);
  index.mockReset().mockResolvedValue({ threads: [warm], directories: [] });
  const backend = runtime.remoteBackend(target);
  const read = await backend.readThreadMetadata(ref);
  read.assertCurrent();
  retire();
  const fresh = await backend.readThreadMetadata(ref);
  fresh.assertCurrent();
  expect(graph.client.sessionSignal?.aborted).toBe(false);
  expect(read.assertCurrent).toThrow(expect.objectContaining({ code: E.ERR_PEER_DISCONNECTED }));
});

it("does not start a replacement when the negative route expires during backend selection", async () => {
  const graph = await network(true);
  const { runtime, target, retire } = viewer(graph);
  const registry = bindRegistry();
  vi.spyOn(registry, "inspectOwnedThread").mockResolvedValue(undefined);
  index.mockReset().mockResolvedValue({ threads: [], directories: [] });
  const backend = runtime.remoteBackend(target);
  const start = vi.spyOn(backend, "startThread").mockRejectedValue(new Error("Unexpected replacement"));
  const dispatch = createFactoryRemoteDispatch({
    remote: () => backend, requireLease: vi.fn(), directoryFromKey: () => "/fixture/lab",
    resolveNewBackend: async () => {
      retire();
      return "codex";
    },
  });
  await expect(dispatch({ instanceId: "owner", existingThreadId: "t", issue: {}, workMode: "worktree",
    prompt: "Continue", keyed: false, beforeEffect: vi.fn() } as unknown as Parameters<typeof dispatch>[0]))
    .rejects.toMatchObject({ code: E.ERR_PEER_DISCONNECTED });
  expect(start).not.toHaveBeenCalled();
});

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
  const registry = bindRegistry();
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
  vi.spyOn(registry, "getThreadInfo").mockReturnValue({ identity: ref, lastObservedSequence: 1, archived: true });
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
  const graph = await network(false, false, undefined, undefined, 15, false, false, undefined, undefined, undefined, 19n);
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
      backend: "codex", threadId: "t", executionMode: "default", title: "Owner", titleSource: "explicit",
      model: "chosen", fastMode: false, extraLinkedDirectories: [{ id: "d", label: "Lab", path: "/fixture/lab", kind: "worktree" }],
      agent: { name: "Reader", instructions: "private", instructionLineCount: 1, instructionsTooLong: false, updatedAt: 1 },
      prs: [{ provider: "github.com", org: "example", repo: "repo", number: 3, state: "pending",
        url: "https://github.com/example/repo/pull/3" }],
      turnFailureLog: [{ id: "failure", turnId: "failed", error: "Stopped", occurredAt: 10 }],
    } } }), threadTitleGenerationService: null,
  });
  registry.setThreadPullRequestCanonicalizer(prs => prs.map(pr => ({ ...pr, state: "passing" })));
  Object.assign(registry, { setupApprovalKeys: setup });
  const binding = vi.spyOn(registries, "getDesktopBackendRegistry").mockReturnValue(registry);
  index.mockReset().mockImplementation(({ onCacheMiss }) => onCacheMiss());
  const read = () => graph.backend.readThreadMetadata(ref);
  try {
    const cold = await read();
    expect(cold).toMatchObject({ archived: true, thread: {
      threadStatus: "notLoaded", title: "Owner", model: "chosen", fastMode: false,
      linkedDirectories: [{ id: "d" }], agent: { name: "Reader" }, prs: [{ number: 3, state: "passing" }],
    } });
    expect(cold.thread?.agent).not.toHaveProperty("instructions");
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
  bindRegistry();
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
