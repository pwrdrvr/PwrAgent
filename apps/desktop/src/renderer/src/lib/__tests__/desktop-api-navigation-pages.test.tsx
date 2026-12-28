import { navigationBridgeReads, withTranscriptRead } from "../../../../shared/navigation-ipc-result";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { afterEach, expect, it, vi } from "vitest";
import type { PlanStreamFrame } from "@pwragent/shared/plan-step-stream";
import type { NavigationQueryPage, NavigationQueryRequest } from "@pwragent/shared/contracts/navigation";
import { scopeDesktopApiToFederationTarget } from "../federation-desktop-api";
import { getDesktopApi, type DesktopApi } from "../desktop-api";

const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" } };
const page = {
  protocol: 2, queryKey: "q", generation: "g", ownerEpoch: "e", countsRevision: "r", complete: true,
  coverage: { state: "complete" }, counts: { total: 1, active: 0, unread: 0, review: 0 },
  entries: [{ orderKey: "0", placement: { kind: "root" },
    row: { id: "one", source: "codex", title: "One", ref: { backend: "codex", threadId: "one" } } }],
  remoteOwner: { instanceId: "peer", instanceLabel: "Peer / default", peerStatus: "connected" },
} as unknown as NavigationQueryPage;

function expose(api: Partial<DesktopApi>): void {
  (window as Window & { pwragent?: unknown }).pwragent = api;
}

afterEach(() => { delete (window as Window & { pwragent?: unknown }).pwragent; });

it("fills rows in on the API object the preload exposes, which is frozen", async () => {
  // Electron's contextBridge freezes what it exposes. A wrapper must not
  // need to redefine a member of that object or answer differently for one.
  const read = vi.fn(async () => page);
  const platform = "darwin";
  expose(Object.freeze({ getNavigationQueryPage: read, platform }) as Partial<DesktopApi>);
  const api = getDesktopApi()!;
  expect(api.platform).toBe(platform);
  const filled = await api.getNavigationQueryPage!(request);
  expect(read).toHaveBeenCalledExactlyOnceWith(request);
  expect(filled.entries[0]?.row.federation).toMatchObject({ instanceLabel: "Peer / default", peerStatus: "connected" });
  expect(filled.entries[0]?.row.ref.ownerInstanceId).toBe("peer");
  // `federation-desktop-api.ts` spreads this object: every member must be copied.
  const spread = { ...api };
  expect(spread.platform).toBe(platform);
  expect((await spread.getNavigationQueryPage!(request)).entries[0]?.row.federation?.instanceLabel).toBe("Peer / default");
  expect("getNavigationQueryPage" in api).toBe(true);
});

it("returns one object and one read per underlying API, and sees members replaced later", async () => {
  const underlying: Partial<DesktopApi> = { getNavigationQueryPage: vi.fn(async () => page) };
  expose(underlying);
  const api = getDesktopApi()!;
  expect(getDesktopApi()).toBe(api);
  expect(api.getNavigationQueryPage).toBe(api.getNavigationQueryPage);
  const later = vi.fn(async () => ({ ...page, remoteOwner: { ...page.remoteOwner!, instanceLabel: "Renamed" } }));
  underlying.getNavigationQueryPage = later;
  expect((await getDesktopApi()!.getNavigationQueryPage!(request)).entries[0]?.row.federation?.instanceLabel).toBe("Renamed");
  expect(later).toHaveBeenCalledOnce();
});

it("lets a spy on the view replace the underlying read", async () => {
  const underlying: Partial<DesktopApi> = { getNavigationQueryPage: vi.fn(async () => page) };
  expose(underlying);
  const api = getDesktopApi()!;
  const spy = vi.spyOn(api, "getNavigationQueryPage").mockImplementation(async () => ({ ...page, entries: [] }));
  expect((await getDesktopApi()!.getNavigationQueryPage!(request)).entries).toEqual([]);
  expect(spy).toHaveBeenCalledOnce();
});

it("exposes the optional Factory project read from preload through the renderer API", async () => {
  const input = { projectKey: "directory:/fixture", repository: "Fixture" };
  const projection = {
    ...input, repository: { host: "github.com", owner: "Owner", name: "Fixture" },
    authority: { source: "local_owner_git", observedAt: 1 }, inventory: "unobserved", pullRequests: [], truncated: false,
  } as const;
  const readFactoryProject = vi.fn<NonNullable<DesktopApi["readFactoryProject"]>>()
    .mockResolvedValue({ ...projection, pullRequests: [] });
  const underlying: Partial<DesktopApi> = { readFactoryProject };
  expose(underlying);
  expect(await getDesktopApi()?.readFactoryProject?.(input)).toEqual(projection);
  expect(readFactoryProject).toHaveBeenCalledExactlyOnceWith(input);
  expose({});
  expect(getDesktopApi()?.readFactoryProject).toBeUndefined();
});

it("expands the compact plan once for every listener of a frozen desktop API", () => {
  let emit!: (frame: PlanStreamFrame) => void;
  const stop = vi.fn();
  const onAgentEventFrame = vi.fn((listener: typeof emit) => { emit = listener; return stop; });
  expose(Object.freeze({ onAgentEventFrame, onAgentEvent: vi.fn() }));
  const subscribe = getDesktopApi()!.onAgentEvent!;
  const first = vi.fn();
  const second = vi.fn();
  const leave = subscribe(first);
  const detach = subscribe(second);
  const plan = (labels: string[], revision: number): PlanStreamFrame => ({
    backend: "claude", planRevision: revision, notification: { method: "turn/plan/updated", params: {
      threadId: "t", turnId: "u", plan: { steps: labels.map((step) => ({ step, status: "pending" })) },
    } },
  });
  emit(plan(["a"], 1));
  leave();
  emit({ ...plan(["b"], 2), planSplice: { base: 1, index: 1, remove: 0 } });
  expect(second.mock.lastCall?.[0]).toEqual({ backend: "claude", notification: plan(["a", "b"], 2).notification });
  expect(first).toHaveBeenCalledTimes(1);
  expect(onAgentEventFrame).toHaveBeenCalledTimes(1);
  detach();
  expect(stop).toHaveBeenCalledTimes(1);
});

it.each(["getNavigationQueryPage", "getNavigationSelectedDetail", "getNavigationQueueProjection",
  "getNavigationLaunchpadConfig"] as const)("restores %s failures after the frozen bridge", async (key) => {
  const error = { code: WireErrorCode.ERR_CURSOR_EXPIRED, message: "[navigation_busy] misleading",
    retryable: true, detail_code: 42, retry_after_ms: 11 };
  const failure = { ok: false as const, error, instanceId: "peer" };
  const preload = navigationBridgeReads(async () => failure);
  // Model the bridge copying only standard Error fields on rejection.
  const read = async () => {
    try {
      return Object.freeze(structuredClone(await preload.navigationResults[key](request as never)));
    } catch (cause) {
      throw new Error(String(cause), { cause });
    }
  };
  expose(Object.freeze({ ...preload, navigationResults: Object.freeze({ [key]: read }) }));
  const api = getDesktopApi()!;
  expect(api[key]).toBe(api[key]);
  await expect(api[key]!(request as never)).rejects.toMatchObject({ ...error, instanceId: "peer" });
});

it("preserves transcript failures and raw pages after the frozen bridge", async () => {
  const error = { code: WireErrorCode.ERR_CURSOR_EXPIRED, message: "Not busy", retryable: true, retry_after_ms: 7 };
  const raw = { backend: "codex", threadId: "t", fetchedAt: 1, replay: {
    entries: [], messages: [], pagination: { supportsPagination: false, hasPreviousPage: false },
  } };
  const readThread = vi.fn()
    .mockResolvedValueOnce(Object.freeze(structuredClone({ ok: false, error, instanceId: "peer" })))
    .mockResolvedValueOnce(raw);
  const preload = withTranscriptRead(navigationBridgeReads(vi.fn()), readThread);
  const direct = vi.fn(preload.readThread);
  expose(Object.freeze({ ...preload, readThread: direct, navigationResults: Object.freeze(preload.navigationResults) }));
  const api = getDesktopApi()!;
  expect(api.readThread).toBe(api.readThread);
  const target = { scope: "remote" as const, instanceId: "peer" };
  const scoped = scopeDesktopApiToFederationTarget(api, target)!;
  // Transcript reads explicitly include the selection's owner.
  const request = { backend: "codex" as const, threadId: "t", viewOnly: true, federationTarget: target };
  await expect(scoped.readThread!(request)).rejects.toMatchObject({ ...error, instanceId: "peer" });
  expect(await scoped.readThread!(request)).toBe(raw);
  expect(readThread).toHaveBeenCalledTimes(2);
  expect(readThread.mock.calls).toEqual([[request], [request]]);
  expect(direct).not.toHaveBeenCalled();
  readThread.mockResolvedValueOnce({ ok: false, error }).mockResolvedValueOnce(raw);
  await expect(preload.readThread(request)).rejects.toMatchObject(error);
  expect(await preload.readThread(request)).toBe(raw);
});

it("unwraps successful pages before expanding remote owner fields", async () => {
  expose({ getNavigationQueryPage: vi.fn().mockResolvedValue({ ok: true, value: page }) });
  const filled = await getDesktopApi()!.getNavigationQueryPage!(request);
  expect(filled.entries[0]?.row.ref.ownerInstanceId).toBe("peer");
});

it.each(["getNavigationQueryPage", "getNavigationSelectedDetail", "getNavigationQueueProjection",
  "getNavigationLaunchpadConfig"] as const)("returns the payload directly to window.pwragent.%s callers", async (key) => {
  const invoke = vi.fn().mockResolvedValue({ ok: true, value: page });
  const preload = Object.freeze(navigationBridgeReads(invoke));
  expect(await preload[key](request as never, "direct")).toEqual(page);
  expect(invoke).toHaveBeenCalledExactlyOnceWith({ method: "backend." + key, params: request }, "direct");
});

it("keeps owner identity and consumer leases across all three remote window reads", async () => {
  const calls: unknown[] = [];
  const api = navigationBridgeReads(async (request, consumer) => {
    calls.push([request.params.federationTarget, consumer]);
    return { ok: false, error: { code: WireErrorCode.ERR_SCOPE_DENIED, retryable: false } };
  });
  expose(Object.freeze(api));
  const target = { scope: "remote", instanceId: "owner" } as const;
  const scoped = scopeDesktopApiToFederationTarget(getDesktopApi(), target)!;
  const selected = { protocol: 2, ref: { backend: "codex", threadId: "one" } } as const;
  const denied = { code: WireErrorCode.ERR_SCOPE_DENIED };
  await expect(scoped.getNavigationQueryPage!(request, "list")).rejects.toMatchObject(denied);
  await expect(scoped.getNavigationSelectedDetail!(selected, "detail")).rejects.toMatchObject(denied);
  await expect(scoped.getNavigationQueueProjection!(selected, "queue")).rejects.toMatchObject(denied);
  const local = { scope: "local" } as const;
  await expect(scoped.getNavigationQueryPage!({ ...request, federationTarget: local }, "local")).rejects.toMatchObject(denied);
  expect(calls).toEqual([[target, "list"], [target, "detail"], [target, "queue"], [local, "local"]]);
});
