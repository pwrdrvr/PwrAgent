import { expect, it, vi } from "vitest";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import type { ThreadQueuedTurnSummary } from "@pwragent/shared/contracts/navigation";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import * as registry from "../app-server/backend-registry";
import * as source from "../app-server/navigation-query-source";
import * as detail from "../app-server/navigation-detail-service";
import { localEngine, ownerCapabilities } from "../app-server/owner-capabilities";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { registerNavigationBackendHandlers } from "../federation/federation-navigation-handlers";
import { legacyClient, network } from "./helpers/pwf3-desktop-network";

const request = { protocol: 2, ref: { backend: "codex", threadId: "same" } } as const;

it.each([false, true])("reads one authorized FIFO through local, standalone, embedded and native engines (gateway %s)", async routed => {
  const graph = await network(routed);
  const { owner, backend, legacy } = graph;
  const host = ownerCapabilities(owner.desktop.registry);
  const project = vi.spyOn(host.navigation, "queue");
  const entry = {
    queueEntryId: "q", createdAt: 1, origin: "messaging", position: 0, displayText: "queued",
    title: "title", model: "model", paused: false, pauseRevision: 4, manualReleaseRequired: true, holdReason: "retry",
    concurrencyWait: { provider: "codex", inFlightCount: 3, effectiveCap: 3, position: 2, tier: "interactive", canStartNow: false },
  } satisfies Required<ThreadQueuedTurnSummary>;
  const rows = Array.from({ length: 205 }, (_, position) => ({ ...entry, position, queueEntryId: String(position) }));
  const scan = vi.fn(() => rows);
  let revision = Symbol();
  const store = Object.assign(owner.desktop.registry, {
    iterateQueuedTurnSummaries: scan, getQueuedExecutionModeForThread: () => ({ mode: "auto", nativeMode: "plan" }),
    queueGeneration: () => revision,
  }) as unknown as registry.DesktopBackendRegistry;
  vi.spyOn(registry, "getDesktopBackendRegistry").mockReturnValue(store);
  vi.spyOn(detail, "getDesktopNavigationDetailService").mockReturnValue(new detail.NavigationDetailService(store));
  const index: NavigationQueryIndex = { directories: [], threads: [{
    id: "same", source: "codex", title: "same", titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false },
  }] };
  vi.spyOn(source, "loadLocalNavigationQueryIndex").mockImplementation(async () => structuredClone(index));
  const local = localEngine("owner", host);
  const runtime = new DesktopFederationRuntime();
  const [standalone, embedded] = [false, true].map(native => {
    const client = legacyClient(graph, native);
    client.capabilities.push("thread_detail");
    registerNavigationBackendHandlers({
      router: client.router, backend: runtime.localBackend(), detailAuthority: owner.engine.detailAuthority,
    });
    return client;
  });
  for (const client of [undefined, standalone.engine, embedded.engine, backend]) {
    scan.mockClear();
    project.mockClear();
    const read = (options: { cursor?: string; knownRevision?: string } = {}) => client
      ? client.getNavigationQueueProjection({ ...request, ...options }) : local.queue({ ...request, ...options });
    const first = await read();
    expect(first.nextCursor).toBeTruthy();
    const second = await read({ cursor: first.nextCursor });
    const third = await read({ cursor: second.nextCursor });
    expect([...first.entries, ...second.entries, ...third.entries]).toEqual(rows);
    for (const page of [first, second, third]) {
      expect(page).toMatchObject({ ...request, revision: first.revision, queuedExecutionMode: "auto", queuedNativeMode: "plan" });
    }
    expect(third.complete).toBe(true);
    expect(scan).toHaveBeenCalledOnce();
    expect(project).toHaveBeenCalledOnce();
    expect(project.mock.calls[0][0]).toMatchObject({
      owner: "owner", principal: client ? "viewer" : "owner",
      route: client ? routed ? ["viewer", "gateway"] : ["viewer"] : ["owner"],
    });
    expect(await read({ knownRevision: first.revision })).toMatchObject({ unchanged: true, entries: [] });
    revision = Symbol();
    rows.reverse().forEach((row, position) => { row.position = position; });
    await expect(read({ cursor: first.nextCursor })).rejects.toThrow();
    const changed = await read({ knownRevision: first.revision });
    expect(changed.revision).not.toBe(first.revision);
    expect(changed.entries).toEqual(rows.slice(0, 100));
  }
  scan.mockClear();
  standalone.capabilities.length = 0;
  await expect(standalone.engine.getNavigationQueueProjection(request)).rejects.toThrow();
  if (routed) owner.sourceCapabilities.set("viewer", ["thread_navigation"]);
  else owner.caps.splice(owner.caps.indexOf("thread_detail"), 1);
  await expect(embedded.engine.getNavigationQueueProjection(request)).rejects.toThrow();
  await expect(backend.getNavigationQueueProjection(request)).rejects.toMatchObject({ code: WireErrorCode.ERR_SCOPE_DENIED });
  expect(scan).not.toHaveBeenCalled();
  expect(legacy).not.toHaveBeenCalled();
});

it("refuses unsupported or expired native queue calls before opening a stream", async () => {
  const { Pwf3Engine } = await import("../federation/pwf3-thread-engine");
  const read = vi.fn(async () => { throw new Error("Unexpected stream"); });
  const engine = new Pwf3Engine({ peer: "owner", navigation: { read, describe: read } });
  await expect(engine.queue({ ...request, protocol: 1 as 2 })).rejects.toMatchObject({ code: WireErrorCode.ERR_INVALID_REQUEST });
  await expect(engine.queue({ ...request, deadlineAt: 1 })).rejects.toMatchObject({ code: WireErrorCode.ERR_DEADLINE_EXCEEDED });
  const controller = new AbortController();
  controller.abort();
  await expect(engine.queue(request, { signal: controller.signal })).rejects.toBe(controller.signal.reason);
  expect(read).not.toHaveBeenCalled();
});
