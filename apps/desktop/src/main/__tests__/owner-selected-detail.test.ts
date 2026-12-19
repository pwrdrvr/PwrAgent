import { expect, it, vi } from "vitest";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { FEDERATION_PROTOCOL_VERSION } from "@pwragent/shared/contracts/federation";
import * as registry from "../app-server/backend-registry";
import { detailReadKey } from "../app-server/detail-admission";
import { NavigationDetailService } from "../app-server/navigation-detail-service";
import { NavigationQueryError } from "../app-server/navigation-query-store";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { registerNavigationBackendHandlers } from "../federation/federation-navigation-handlers";
import { legacyClient, network } from "./helpers/pwf3-desktop-network";

const request = { protocol: 2, ref: { backend: "codex", threadId: "same" } } as const;
const page = { ...request, identity: "unresolved", readiness: "ready", revision: "r" } as const;

it("keeps each collection and cursor distinct in the pooled operation", () => {
  const keys = new Set([detailReadKey(request).operation]);
  for (const name of ["subAgents", "worktreeSnapshots"] as const) {
    for (const cursor of [undefined, "next"]) {
      keys.add(detailReadKey({ ...request, collection: { name, cursor } }).operation);
    }
  }
  expect(keys.size).toBe(5);
});

it.each([false, true])("does not retry a detail refusal as an archive lookup (gateway %s)", async routed => {
  const graph = await network(routed);
  const { owner, backend, legacy } = graph;
  if (routed) owner.sourceCapabilities.set("viewer", ["thread_navigation"]);
  else owner.caps.splice(owner.caps.indexOf("thread_detail"), 1);
  const calls = vi.spyOn(graph.first.client, "request");
  await expect(backend.getNavigationSelectedDetail(request)).rejects.toMatchObject({ code: WireErrorCode.ERR_SCOPE_DENIED });
  expect(calls).toHaveBeenCalledTimes(1);
  expect(legacy).not.toHaveBeenCalled();
});

it("separates replacement connections while pooling identical legacy detail reads", async () => {
  const graph = await network(false);
  const { router, capabilities } = legacyClient(graph, false);
  vi.spyOn(registry, "getDesktopBackendRegistry").mockReturnValue(graph.owner.desktop.registry as registry.DesktopBackendRegistry);
  capabilities.push("thread_detail");
  registerNavigationBackendHandlers({ router, backend: new DesktopFederationRuntime().localBackend() });
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const load = vi.spyOn(NavigationDetailService.prototype, "readSelectedDetail").mockImplementation(async () => {
    started.resolve();
    await resume.promise;
    return page;
  });
  const read = (id: string) => router.routeEnvelope({ sourcePeerId: "viewer", envelope: {
    kind: "request", id, protocolVersion: FEDERATION_PROTOCOL_VERSION, createdAt: Date.now(),
    sourceInstanceId: "viewer", targetInstanceId: "owner", method: "backend.getNavigationSelectedDetail", params: request,
  } });
  const stale = read("stale");
  await started.promise;
  router.registerConnection({ ...router.getConnection("viewer")! });
  const fresh = [read("fresh"), read("overlap")];
  await new Promise(resolve => setImmediate(resolve));
  resume.resolve();
  expect(await stale).toMatchObject({ status: "rejected" });
  for (const result of await Promise.all(fresh)) expect(result).toMatchObject({ status: "handled" });
  expect(load).toHaveBeenCalledTimes(2);
});

it.each([false, true])("isolates missing collection names from concurrent configuration reads (malformed first %s)", async malformedFirst => {
  const graph = await network(false);
  const { router, capabilities } = legacyClient(graph, false);
  vi.spyOn(registry, "getDesktopBackendRegistry").mockReturnValue(graph.owner.desktop.registry as registry.DesktopBackendRegistry);
  capabilities.push("thread_detail");
  registerNavigationBackendHandlers({ router, backend: new DesktopFederationRuntime().localBackend() });
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const load = vi.spyOn(NavigationDetailService.prototype, "readSelectedDetail").mockImplementation(async input => {
    started.resolve();
    await resume.promise;
    if (input.collection) throw new NavigationQueryError("navigation_invalid_request", "Unknown selected-detail collection.");
    return page;
  });
  const read = (malformed: boolean) => router.routeEnvelope({ sourcePeerId: "viewer", envelope: {
    kind: "request", id: malformed ? "bad" : "good", protocolVersion: FEDERATION_PROTOCOL_VERSION, createdAt: Date.now(),
    sourceInstanceId: "viewer", targetInstanceId: "owner", method: "backend.getNavigationSelectedDetail",
    params: malformed ? { ...request, collection: {} } : request,
  } });
  const first = read(malformedFirst);
  await started.promise;
  const second = read(!malformedFirst);
  await new Promise(resolve => setImmediate(resolve));
  resume.resolve();
  const [bad, good] = await Promise.all(malformedFirst ? [first, second] : [second, first]);
  expect(bad).toMatchObject({ status: "rejected", cause: { code: "navigation_invalid_request" } });
  expect(good).toMatchObject({ status: "handled", response: { result: page } });
  expect(load).toHaveBeenCalledTimes(2);
});

it.each([false, true])("binds local, legacy, embedded and native detail to one owner service (gateway %s)", async routed => {
  const graph = await network(routed);
  const { owner, backend, legacy } = graph;
  const { ownerCapabilities, localEngine } = await import("../app-server/owner-capabilities");
  const host = ownerCapabilities(owner.desktop.registry);
  const local = localEngine("owner", host);
  vi.spyOn(registry, "getDesktopBackendRegistry").mockReturnValue(owner.desktop.registry as registry.DesktopBackendRegistry);
  const service = vi.spyOn(host.navigation, "selectedDetail");
  const load = vi.spyOn(NavigationDetailService.prototype, "readSelectedDetail").mockImplementation(async input => ({
    ...page, ref: input.ref, lookup: input.lookup, identity: "archived",
    thread: { id: "same", source: "codex", title: "Archive", titleSource: "explicit",
      linkedDirectories: [], inbox: { inInbox: false } },
  }));
  const runtime = new DesktopFederationRuntime();
  const link = { ...request, lookup: "thread-link" } as const;
  const expected = await local.selectedDetail(link);
  expect(load).toHaveBeenCalledOnce();
  const clients = [false, true].map(embedded => {
    const client = legacyClient(graph, embedded);
    client.capabilities.push("thread_detail");
    registerNavigationBackendHandlers({ router: client.router, backend: runtime.localBackend(),
      detailAuthority: owner.engine.detailAuthority });
    return client;
  });
  for (const client of [clients[0].engine, clients[1].engine, backend]) {
    service.mockClear();
    load.mockClear();
    const result = await client.getNavigationSelectedDetail(link);
    expect(result.thread).toEqual(expected.thread);
    expect(result.identity).toBe("archived");
    expect(service).toHaveBeenCalledOnce();
    expect(service.mock.calls[0][0]).toMatchObject({
      principal: "viewer", owner: "owner", route: routed ? ["viewer", "gateway"] : ["viewer"],
    });
    expect(load).toHaveBeenCalledOnce();
    expect(load.mock.calls[0][1]?.includePendingWakes).toBe(true);
  }
  await clients[0].engine.getNavigationSelectedDetail(request);
  expect(load.mock.calls.at(-1)?.[1]?.inlineEnvironmentActionRuns).toBe(false);
  await runtime.localBackend().getNavigationSelectedDetail!(request, { requesterInstanceId: "old-viewer" });
  expect(load.mock.calls.at(-1)?.[1]?.inlineEnvironmentActionRuns).toBe(true);
  load.mockClear();
  if (routed) owner.sourceCapabilities.set("viewer", ["thread_navigation"]);
  else owner.caps.splice(owner.caps.indexOf("thread_detail"), 1);
  await expect(clients[1].engine.getNavigationSelectedDetail(link)).rejects.toThrow();
  await expect(backend.getNavigationSelectedDetail(link)).rejects.toMatchObject({ code: WireErrorCode.ERR_SCOPE_DENIED });
  expect(load).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
});

it("does not expose Git configuration on an embedded detail-only route", async () => {
  const graph = await network(true);
  const { owner } = graph;
  vi.spyOn(registry, "getDesktopBackendRegistry").mockReturnValue(owner.desktop.registry as registry.DesktopBackendRegistry);
  owner.sourceCapabilities.set("viewer", ["thread_detail"]);
  const { engine, router, capabilities } = legacyClient(graph, true);
  capabilities.push("thread_detail");
  registerNavigationBackendHandlers({ router, backend: new DesktopFederationRuntime().localBackend(),
    detailAuthority: owner.engine.detailAuthority });
  const load = vi.spyOn(NavigationDetailService.prototype, "readSelectedDetail").mockResolvedValue({
    ...page, identity: "present", thread: { id: "same", source: "codex", title: "Title", titleSource: "explicit",
      gitBranch: "private", linkedDirectories: [], inbox: { inInbox: false } },
  });
  const result = await engine.getNavigationSelectedDetail({ ...request, knownRevision: "r" });
  expect(result.thread?.title).toBe("Title");
  expect(result.thread?.gitBranch).toBeUndefined();
  expect(load.mock.calls[0][0].knownRevision).toBeUndefined();
  await expect(engine.getNavigationSelectedDetail({ ...request, collection: { name: "stackLayers" } })).rejects.toThrow();
  expect(load).toHaveBeenCalledOnce();
});
