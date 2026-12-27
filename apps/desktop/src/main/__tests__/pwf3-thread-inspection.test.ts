import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { expect, it, vi } from "vitest";
import { FederationRpcEndpoint } from "@pwragent/federation/federation-rpc";
import { buildThreadIdentityKey, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import * as registries from "../app-server/backend-registry";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { createOverlayStoreMock } from "./helpers/backend-registry-fixture";
import { DesktopBackendRegistry } from "../app-server/backend-registry";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { createFederatedThreadInspectionHandler } from "../federation/federated-thread-inspection-service";
import { createFactoryRemoteDispatch } from "../factory/factory-peer-dispatch";
import { network } from "./helpers/pwf3-desktop-network";
import { toolsFor } from "./helpers/thread-status-tool";

const index = vi.hoisted(() => vi.fn());
vi.mock(import("../app-server/navigation-query-source"), async original => ({
  ...await original(), loadLocalNavigationQueryIndex: index,
}));

const ref = { backend: "codex", threadId: "t", instanceId: "owner" } as const;
it.each([false, true])("uses a single negotiated read for status, card validation and Factory (gateway %s)", async routed => {
  const graph = await network(routed, false, undefined, undefined, 15, false, false, undefined, undefined, undefined, 3n);
  const runtime = new DesktopFederationRuntime();
  const target = { scope: "remote", instanceId: "owner" } as const;
  const rpc = new FederationRpcEndpoint({ localInstanceId: "viewer", remoteInstanceId: "owner", sendEnvelope: graph.legacy });
  Object.assign(runtime, {
    application: graph.viewer.engine, rpcFor: () => rpc,
    connectedPeerTargets: () => [{ target, label: "Owner", capabilities: ["thread_navigation", "thread_detail"] }],
  });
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
  const registry = createDesktopBackendRegistry({
    codexClient: {
      close: async () => {}, onNotification: () => () => {}, onPendingRequest: () => () => {},
      hasAppServerProcess: () => running, readThreadSummary: summary, readArchivedThreadMembership: membership,
      listThreads: list, readConfiguredMcpServerNames: async () => [],
    } as never,
    overlayStore: createOverlayStoreMock(), threadTitleGenerationService: null,
  });
  const binding = vi.spyOn(registries, "getDesktopBackendRegistry").mockReturnValue(registry);
  index.mockReset().mockImplementation(({ onCacheMiss }) => onCacheMiss());
  const read = () => graph.backend.readThreadMetadata(ref);
  try {
    await expect(read()).resolves.toMatchObject({ archived: true, thread: { threadStatus: "notLoaded" } });
    expect(membership).toHaveBeenCalledWith(new Set(["t"]), expect.anything(), true);
    expect(summary).toHaveBeenCalledWith("t", { ifRunning: true });
    archived = false;
    await expect(read()).resolves.toMatchObject({ archived: false });
    current = false;
    await expect(read()).rejects.toThrow();
    present = false;
    await expect(read()).resolves.toBeUndefined();
    running = false;
    await expect(read()).rejects.toThrow();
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
