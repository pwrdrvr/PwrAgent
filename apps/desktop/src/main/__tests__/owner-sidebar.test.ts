import { expect, it, vi } from "vitest";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import * as registry from "../app-server/backend-registry";
import * as source from "../app-server/navigation-query-source";
import { localEngine, ownerCapabilities } from "../app-server/owner-capabilities";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { registerNavigationBackendHandlers } from "../federation/federation-navigation-handlers";
import { legacyClient, network } from "./helpers/pwf3-desktop-network";

const request = { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" }, pageSize: 1 } as const;

it.each([false, true])("uses the same owner and one read per sidebar page across engines (gateway %s)", async routed => {
  const graph = await network(routed);
  const { owner, backend, legacy } = graph;
  const host = ownerCapabilities(owner.desktop.registry);
  const authorize = vi.spyOn(host.navigation, "authorize");
  vi.spyOn(registry, "getDesktopBackendRegistry").mockReturnValue(owner.desktop.registry as registry.DesktopBackendRegistry);
  const index: NavigationQueryIndex = {
    directories: [], threads: (["claude", "codex"] as const).map(source => ({
      id: "same", source, title: source, titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false },
    })),
  };
  const loadIndex = vi.fn(async () => index);
  vi.spyOn(source, "loadSidebarNavigationQueryIndex").mockImplementation(loadIndex);
  vi.spyOn(source, "loadLocalNavigationQueryIndex").mockImplementation(loadIndex);
  const local = localEngine("owner", host, { scopeKey: "renderer-local", loadIndex });
  const runtime = new DesktopFederationRuntime();
  function envelope(embedded: boolean) {
    const client = legacyClient(graph, embedded);
    client.capabilities.splice(0, 1, "thread_navigation");
    registerNavigationBackendHandlers({
      router: client.router, backend: runtime.localBackend(), sidebarAuthority: owner.engine.sidebarAuthority,
    });
    return client;
  }
  const standalone = envelope(false);
  const embedded = envelope(true);
  const expected = await local.sidebar(request);
  expect(expected.entries).toHaveLength(1);
  expect(expected.nextCursor).toBeTruthy();
  expect(loadIndex).toHaveBeenCalledOnce();
  const path = routed ? ["viewer", "gateway"] : ["viewer"];
  for (const client of [standalone.engine, embedded.engine, backend]) {
    loadIndex.mockClear();
    authorize.mockClear();
    const page = await client.getNavigationQueryPage(request);
    expect(authorize.mock.calls.at(-1)?.[0]).toMatchObject({ owner: "owner", principal: "viewer", route: path });
    expect(loadIndex).toHaveBeenCalledOnce();
    expect(page.entries).toEqual(expected.entries);
    expect(page.counts).toEqual(expected.counts);
    expect(page.queryKey).toEqual(expected.queryKey);
    const next = await client.getNavigationQueryPage({ ...request, cursor: page.nextCursor });
    expect(next.entries).toHaveLength(1);
    expect(next.entries[0].row.source).not.toEqual(page.entries[0].row.source);
    expect(next.nextCursor).toBeUndefined();
  }
  loadIndex.mockClear();
  standalone.capabilities.length = 0;
  await expect(standalone.engine.getNavigationQueryPage(request)).rejects.toThrow();
  if (routed) owner.sourceCapabilities.set("viewer", ["turn_control"]);
  else owner.caps.splice(owner.caps.indexOf("thread_navigation"), 1);
  await expect(embedded.engine.getNavigationQueryPage(request)).rejects.toThrow();
  await expect(backend.getNavigationQueryPage(request)).rejects.toMatchObject({ code: WireErrorCode.ERR_SCOPE_DENIED });
  expect(loadIndex).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
});
