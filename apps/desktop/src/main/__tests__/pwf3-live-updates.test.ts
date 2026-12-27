import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { FederationEventClass } from "@pwragent/shared/contracts/federation";
import { ownerEvent, type OwnerEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import type { StarMapArrangementEntry } from "@pwragent/shared/contracts/star-map";
import { applySubAgentActivityChanges } from "@pwragent/shared/sub-agent-activity-lines";
import * as navigation from "../app-server/navigation-query-source";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { starMapIntakeEvent } from "../federation/pwf3-star-map-feed";
import { THREAD_LIST_WINDOW_MS } from "../federation/pwf3-thread-list-feed";
import * as storage from "../storage/desktop-overlay-store";
import * as runtimeStorage from "../storage/desktop-runtime-storage";
import { target, viewer } from "./helpers/pwf3-viewer-runtime";

type Viewer = Awaited<ReturnType<typeof viewer>>;
const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
const all = { kind: "all" } as const;
const only = (...threadIds: string[]) => ({ kind: "threads" as const, threads: threadIds.map(threadId => ({ backend: "codex" as const, threadId })) });

function subscribe({ runtime }: Viewer, eventClasses: FederationEventClass[], threadSelection: ReturnType<typeof only> | typeof all = all, consumer = "window") {
  runtime.setEventSubscriptions(consumer, eventClasses.length ? [{ sourceInstanceId: "owner", eventClasses, threadSelection }] : []);
}
const received = ({ events }: Viewer, method: string) => events.filter(({ notification }) => notification.method === method)
  .map(({ backend, federationTarget, notification }) => ({ backend, from: federationTarget, params: notification.params }));

beforeEach(() => { vi.restoreAllMocks(); });

describe.each([false, true])("a native link (gateway %s)", routed => {
  it("shows what a running sub-agent does", async () => {
    const view = await viewer({ routed });
    subscribe(view, ["navigation"]);
    const first = { activities: [{ monitorId: "m", activity: "Running pnpm test" }] };
    await vi.waitFor(() => {
      view.emit("thread/subAgentActivity/updated", first);
      expect(received(view, "thread/subAgentActivity/updated")).toContainEqual({ backend: "codex", from: target(), params: { threadId: "T", ...first } });
    });
    view.emit("thread/subAgentActivity/updated", { activities: [], cleared: ["m"] });
    await vi.waitFor(() => expect(received(view, "thread/subAgentActivity/updated").at(-1)?.params)
      .toEqual({ threadId: "T", activities: [], cleared: ["m"] }), { timeout: 3_000 });
  });

  it.each([
    ["backend/acpRuntimeCapabilities/updated", "acp:grok"],
    ["backend/providerStatus/updated", "acp:antigravity"],
  ])("refreshes a provider catalog after %s, and no thread list", async (method, backend) => {
    const view = await viewer({ routed });
    view.follow();
    await vi.waitFor(() => expect(view.claims()).toBe(true));
    const notices = view.notices().length;
    view.emit(method, { backend, threadId: undefined }, backend);
    await vi.waitFor(() => expect(received(view, "backend/acpRuntimeCapabilities/updated"))
      .toEqual([{ backend, from: target(), params: { backend } }]));
    expect(view.notices()).toHaveLength(notices);
  });

  it("keeps a directory-set watch live, and moves it with every announcement", async () => {
    const setWatched = vi.fn();
    vi.spyOn(navigation, "getNavigationDirectorySetAnnouncer").mockReturnValue({ setWatched, observe: vi.fn() } as never);
    const view = await viewer({ routed, caps: ["navigation_directory_set_events"] });
    const watch = () => view.runtime.watchRemoteDirectorySet("owner");
    expect(watch()).toBeUndefined();
    await vi.waitFor(() => expect(watch()).toEqual({ generation: expect.any(Number) }));
    // The owner announces a change only while its announcer runs.
    expect(setWatched.mock.calls.at(-1)?.[0]).toBe(true);
    const { generation } = watch()!;
    view.emit("navigation/directorySet/changed", { reason: "changed", threadId: undefined });
    await vi.waitFor(() => expect(watch()!.generation).toBeGreaterThan(generation));
    const changed = watch();
    // Another window's demand and ordinary rows leave it as it is.
    subscribe(view, ["navigation"], only("T"));
    view.emit("turn/completed");
    await settle();
    expect(watch()).toEqual(changed);
    view.runtime.setEventSubscriptions("directory-set-watch", []);
    subscribe(view, []);
    await vi.waitFor(() => expect(setWatched.mock.calls.at(-1)?.[0]).toBe(false));
  });

  it("brings an arrangement up to date and follows it", async () => {
    const entry = (index: number): StarMapArrangementEntry =>
      ({ instanceId: "owner", threadKey: `codex:${index}`, dx: index % 3 ? index + 0.4 : null, dy: index % 3 ? -index : null, updatedAt: 100, by: "owner" });
    const stored = Array.from({ length: 250 }, (_, index) => entry(index));
    const merged: StarMapArrangementEntry[] = [];
    vi.spyOn(runtimeStorage, "isAppStateInitialized").mockReturnValue(true);
    vi.spyOn(storage, "getDesktopOverlayStore").mockReturnValue({
      mergeStarMapArrangement: async (entries: StarMapArrangementEntry[]) => { merged.push(...entries); return { accepted: entries }; },
    } as never);
    const view = await viewer({ routed });
    vi.spyOn(view.runtime as unknown as { awaitingAdvertisedRoute(): boolean }, "awaitingAdvertisedRoute").mockReturnValue(false);
    view.owner.desktop.ownerState = ((_topic: string, after?: string) => {
      const start = after ? Number(after) : 0;
      const entries = stored.slice(start, start + 100).map(each => ({ ...each, dx: each.dx === null ? null : Math.round(each.dx) }));
      return { interest: "star_map", entries, ...(start + 100 < stored.length && { next: String(start + 100) }) };
    }) as never;
    subscribe(view, ["navigation", "star_map"]);
    await vi.waitFor(() => expect(merged).toHaveLength(250));
    expect(new Set(merged.map(({ threadKey }) => threadKey)).size).toBe(250);
    expect(merged[1]).toEqual({ ...entry(1), dx: 1 });
    const moved = { ...entry(1), dx: 5, updatedAt: 200 };
    view.owner.engine.publisher.ownerChanged({ interest: "star_map", entries: [moved] } as never);
    await vi.waitFor(() => expect(merged.at(-1)).toEqual(moved));
  });

  it("follows an intake on the machine that runs it", async () => {
    const view = await viewer({ routed });
    view.owner.desktop.ownerState = () => ({ interest: "star_map" });
    subscribe(view, ["navigation", "star_map"]);
    const status = { requestId: "r", phase: "creating", directoryLabel: "Harbor" };
    await vi.waitFor(() => {
      view.emit("starMap/intake/status", { ...status, threadId: undefined });
      expect(received(view, "starMap/intake/status")).toContainEqual({ backend: "codex", from: target(), params: status });
    });
  });

  it("hands a chat the approvals its remote thread waits for, and their end", async () => {
    const view = await viewer({ routed, caps: ["operator_requests", "pending_request_control"] });
    const approval = (threadId: string, requestId: string) => ({ backend: "codex", createdAt: 1,
      notification: { method: "item/commandExecution/requestApproval", params: { threadId, requestId, command: "build" } } });
    // What a connected peer's row says.
    vi.spyOn(view.runtime as unknown as { todoQueueUnavailableInstance(): unknown }, "todoQueueUnavailableInstance").mockReturnValue(undefined);
    vi.spyOn(view.runtime as unknown as { remotePeerAdvertisesCapability(): boolean }, "remotePeerAdvertisesCapability").mockReturnValue(true);
    let pending = [approval("T", "p"), approval("other", "x")];
    const listPending = vi.fn((filter: { threadId?: string; additionalThreads?: { threadId: string }[] }) => {
      const wanted = [filter.threadId, ...(filter.additionalThreads ?? []).map(({ threadId }) => threadId)];
      return pending.filter(({ notification }) => !filter.threadId || wanted.includes(notification.params.threadId));
    });
    Object.assign(view.owner.desktop.questions, { listPending });
    subscribe(view, ["navigation", "transcript", "pending_requests"], only("T"), "messaging");
    const approvals = () => received(view, "item/commandExecution/requestApproval").map(({ params }) => params);
    await vi.waitFor(() => expect(approvals()).toEqual([expect.objectContaining({ threadId: "T", requestId: "p", command: "build" })]));
    pending = [approval("T", "q")];
    const changed = () => view.owner.engine.publisher.operatorChanged(undefined, "requests", { backend: "codex", threadId: "T" });
    await vi.waitFor(() => {
      changed();
      expect(approvals().map(params => (params as { requestId: string }).requestId)).toEqual(["p", "q"]);
    });
    expect(received(view, "serverRequest/resolved").map(({ params }) => params)).toEqual([{ threadId: "T", requestId: "p" }]);
    // The same list again says nothing new.
    changed();
    await settle(250);
    expect(approvals()).toHaveLength(2);
  });
});

it("sends moved cards and the stored arrangement in pages the wire can carry", async () => {
  const entry = (index: number, by = "owner"): StarMapArrangementEntry =>
    ({ instanceId: "owner", threadKey: `codex:${index}`, dx: index - 0.4, dy: -0.2, updatedAt: 1, by });
  vi.spyOn(runtimeStorage, "isAppStateInitialized").mockReturnValue(true);
  const readStarMapArrangementPage = vi.fn(async (after?: string) => ({ entries: [entry(after ? 2 : 1), entry(9, "x".repeat(600))], ...(!after && { nextKey: "k" }) }));
  vi.spyOn(storage, "getDesktopOverlayStore").mockReturnValue({ readStarMapArrangementPage } as never);
  const ownerChanged = vi.fn();
  const runtime = new DesktopFederationRuntime() as unknown as {
    broadcastStarMapArrangement(entries: StarMapArrangementEntry[]): void; nativeStarMap(after?: string): Promise<OwnerEvent>;
  };
  Object.assign(runtime, { router: {}, application: { publisher: { ownerChanged } } });
  runtime.broadcastStarMapArrangement(Array.from({ length: 250 }, (_, index) => entry(index)));
  const sent = ownerChanged.mock.calls.map(([event]) => decodeValue(ownerEvent, encodeValue(ownerEvent, event as OwnerEvent)) as Extract<OwnerEvent, { interest: "star_map" }>);
  expect(sent.map(({ entries }) => entries!.length)).toEqual([100, 100, 50]);
  expect(sent[0]!.entries![3]).toEqual({ ...entry(3), dx: 3, dy: 0 });
  // An entry that the wire cannot carry does not cost the others.
  expect(await runtime.nativeStarMap()).toEqual({ interest: "star_map", entries: [{ ...entry(1), dx: 1, dy: 0 }], next: "k" });
  expect(await runtime.nativeStarMap("k")).toEqual({ interest: "star_map", entries: [{ ...entry(2), dx: 2, dy: 0 }] });
});

describe("the authorization of a live update", () => {
  const send = (view: Viewer) => {
    view.emit("thread/subAgentActivity/updated", { activities: [{ monitorId: "m", activity: "secret" }] });
    view.emit("backend/acpRuntimeCapabilities/updated", { backend: "acp:grok", threadId: undefined }, "acp:grok");
    view.emit("starMap/intake/status", { requestId: "secret", phase: "done", threadId: undefined });
  };
  const arrived = ({ events }: Viewer) => events.filter(({ notification: { method } }) => method === "thread/subAgentActivity/updated"
    || method === "backend/acpRuntimeCapabilities/updated" || method === "starMap/intake/status");

  it.each(["event_subscriptions", "thread_navigation"] as const)("is the grant of its legacy class: nothing without %s", async missing => {
    const view = await viewer();
    view.owner.caps.splice(0, view.owner.caps.length, ...view.owner.caps.filter(cap => cap !== missing));
    subscribe(view, ["navigation", "star_map"]);
    await settle();
    send(view);
    await settle(THREAD_LIST_WINDOW_MS);
    expect(arrived(view)).toEqual([]);
  });

  it("leaves an owner below the version alone", async () => {
    const view = await viewer({ threadsVersion: 16, caps: ["navigation_directory_set_events"] });
    subscribe(view, ["navigation", "star_map"]);
    view.runtime.watchRemoteDirectorySet("owner");
    await settle(60);
    send(view);
    await settle(THREAD_LIST_WINDOW_MS);
    expect(arrived(view)).toEqual([]);
    expect(view.runtime.watchRemoteDirectorySet("owner")).toBeUndefined();
  });

  it("drops activity of a thread this viewer does not follow", async () => {
    const view = await viewer();
    subscribe(view, ["navigation"], only("mine"));
    await vi.waitFor(() => {
      for (const threadId of ["other", "mine"]) view.emit("thread/subAgentActivity/updated", { threadId, activities: [{ monitorId: "m", activity: "a" }] });
      expect(received(view, "thread/subAgentActivity/updated").length).toBeGreaterThan(0);
    }, { timeout: 3_000 });
    expect(received(view, "thread/subAgentActivity/updated").every(({ params }) => (params as { threadId: string }).threadId === "mine")).toBe(true);
  });
});

describe("a burst of sub-agent activity", () => {
  it.each([16, 32, 64])("costs a few markers and ends on the current lines (%i threads)", async n => {
    const view = await viewer();
    const markers = vi.fn();
    const watchOwner = view.client.watchOwner.bind(view.client);
    view.client.watchOwner = (interest, receive, failed, acknowledged) =>
      watchOwner(interest, event => { if (event.interest === "sub_agent_activity" as string) markers(); receive(event); }, failed, acknowledged);
    subscribe(view, ["navigation"]);
    await vi.waitFor(() => expect(markers).toHaveBeenCalledTimes(1));
    // Four sub-agents in each thread make ten tool calls, and one of them ends.
    for (let call = 0; call < 10; call++) {
      for (let t = 0; t < n; t++) {
        for (let m = 0; m < 4; m++) view.emit("thread/subAgentActivity/updated", { threadId: `T${t}`, activities: [{ monitorId: `m${m}`, activity: `step ${call}` }] });
      }
    }
    for (let t = 0; t < n; t++) view.emit("thread/subAgentActivity/updated", { threadId: `T${t}`, activities: [], cleared: ["m0"] });
    const lines = new Map<string, ReadonlyMap<string, string>>();
    const expected = new Map([1, 2, 3].map(m => [`m${m}`, "step 9"]));
    await vi.waitFor(() => {
      lines.clear();
      for (const { params } of received(view, "thread/subAgentActivity/updated")) {
        const { threadId, ...changes } = params as { threadId: string } & Parameters<typeof applySubAgentActivityChanges>[1];
        lines.set(threadId, applySubAgentActivityChanges(lines.get(threadId) ?? new Map(), changes));
      }
      expect([...lines.keys()]).toHaveLength(n);
      for (const each of lines.values()) expect(new Map([...each].sort())).toEqual(expected);
    }, { timeout: 4_000 });
    // 41 events per thread. Markers follow the lines that stand, not the events.
    expect(markers.mock.calls.length - 1).toBeLessThanOrEqual(3);
  });
});

it("keeps its link whenever a read is given up as its answer arrives", async () => {
  const view = await viewer();
  const session = view.first.client;
  const arrival = session as unknown as { dispatch(frame: { lane: number; frameType: number }): Promise<void> };
  const dispatch = arrival.dispatch.bind(session);
  // The answer passes several handlers in turn. Leave between any two of them.
  for (let step = 0; step < 24; step++) {
    const reader = new AbortController();
    const arrived = Promise.withResolvers<void>();
    arrival.dispatch = async frame => {
      const handled = dispatch(frame);
      if (frame.lane === 2 && frame.frameType !== 1) {
        for (let i = 0; i < step; i++) await Promise.resolve();
        reader.abort();
        arrived.resolve();
      }
      return handled;
    };
    const read = view.client.domain.read({ tag: "turn.active", selector: { backend: "codex", threadId: "T" } }, 5_000, reader.signal);
    await arrived.promise;
    await read.catch(() => undefined);
    await settle();
    expect(session.closeCode, `left after ${step} steps`).toBeUndefined();
  }
});

it("reports an intake in any language, cut to what the wire carries", () => {
  const intake = (message: string) => starMapIntakeEvent({ backend: "codex", notification: { method: "starMap/intake/status",
    params: { requestId: "r", phase: "failed", message, directoryLabel: message } } } as AgentEvent)?.intake;
  expect(intake("失敗".repeat(400))).toEqual({ requestId: "r", phase: "failed", message: "失敗".repeat(400).slice(0, 341), directoryLabel: "失敗".repeat(400).slice(0, 341) });
  // Never half of a character.
  expect(intake("x" + "🛰".repeat(600))?.message).toBe("x" + "🛰".repeat(255));
});
