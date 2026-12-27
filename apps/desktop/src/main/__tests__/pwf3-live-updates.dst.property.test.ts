import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { subscriptionReset } from "@pwragent/federation/pwf3-transport/subscriptions";
import type { FederationEventClass } from "@pwragent/shared/contracts/federation";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import type { StarMapArrangementEntry } from "@pwragent/shared/contracts/star-map";
import * as navigation from "../app-server/navigation-query-source";
import * as storage from "../storage/desktop-overlay-store";
import * as runtimeStorage from "../storage/desktop-runtime-storage";
import { dstRunCount } from "./helpers/dst-kit";
import { SUMMARY_CONSUMER, viewer } from "./helpers/pwf3-viewer-runtime";

type Op =
  | { kind: "row" | "directory" | "readIndex" | "drop" | "relink" | "ownerDrop" | "ownerRelink" | "expire" | "revoke" | "failRead" }
  | { kind: "move"; card: number }
  | { kind: "approval"; thread: number; id: number }
  | { kind: "demand"; navigation: boolean; map: boolean; chat: boolean }
  | { kind: "step"; turns: number }
  | { kind: "wait"; ms: number };

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constantFrom("row" as const, "directory" as const, "readIndex" as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("move" as const), card: fc.nat(3) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("approval" as const), thread: fc.nat(2), id: fc.nat(1) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("demand" as const), navigation: fc.boolean(), map: fc.boolean(), chat: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom("drop" as const, "relink" as const, "relink" as const,
    "ownerDrop" as const, "ownerRelink" as const, "ownerRelink" as const,
    "expire" as const, "expire" as const, "revoke" as const, "failRead" as const) }) },
  // A few turns stop inside a read, a subscription or an acknowledgement.
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("step" as const), turns: fc.integer({ min: 1, max: 6 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(1, 150, 250, 1_000, 3_000) }) },
);

const PAGE = 2;
const turn = () => new Promise<void>(resolve => { setImmediate(resolve); });

/** The real viewer runtime, encrypted link, owner engine and publisher. Only time, storage and link faults are simulated. */
async function world(routed: boolean) {
  let row = 0;
  let directory = 0;
  let announcing = false;
  let failReads = 0;
  let up = true;
  // The gateway's link to the owner. The viewer's own link outlives it.
  let ownerUp = true;
  let granted = true;
  const cards = new Map<number, StarMapArrangementEntry>();
  const merged = new Map<string, StarMapArrangementEntry>();
  const pending = new Map<string, object>();
  vi.spyOn(navigation, "getNavigationDirectorySetAnnouncer").mockReturnValue({
    setWatched: (watched: boolean) => { announcing = watched; }, observe: vi.fn(),
  } as never);
  const view = await viewer({ routed, caps: ["navigation_directory_set_events", "operator_requests", "pending_request_control"] });
  vi.spyOn(runtimeStorage, "isAppStateInitialized").mockReturnValue(true);
  vi.spyOn(storage, "getDesktopOverlayStore").mockReturnValue({
    mergeStarMapArrangement: async (entries: StarMapArrangementEntry[]) => {
      await turn();
      const accepted = entries.filter(entry => entry.updatedAt > (merged.get(entry.threadKey)?.updatedAt ?? 0));
      for (const entry of accepted) merged.set(entry.threadKey, entry);
      return { accepted };
    },
  } as never);
  const internals = view.runtime as unknown as {
    application: { client(peer: string): unknown };
    awaitingAdvertisedRoute(): boolean; todoQueueUnavailableInstance(): unknown; remotePeerAdvertisesCapability(): boolean;
    clearNativeWatches(peer: string): void; restoreSubscriptions(ids: string[]): void; publishPeerStatus(id: string, status: string): void;
  };
  vi.spyOn(internals, "awaitingAdvertisedRoute").mockReturnValue(false);
  vi.spyOn(internals, "todoQueueUnavailableInstance").mockReturnValue(undefined);
  vi.spyOn(internals, "remotePeerAdvertisesCapability").mockReturnValue(true);
  vi.spyOn(internals, "publishPeerStatus").mockReturnValue(undefined);
  internals.application.client = () => up ? view.viewer.engine.client("owner") : undefined;
  view.owner.desktop.ownerState = (async (_topic: string, after?: string) => {
    const start = Number(after ?? 0);
    const entries = [...cards.entries()].sort(([a], [b]) => a - b).filter(([card]) => card >= start).slice(0, PAGE);
    await turn();
    if (failReads > 0) { failReads--; throw new Error("storage is busy"); }
    const last = entries.at(-1)?.[0];
    return { interest: "star_map", entries: entries.map(([, entry]) => entry), ...(entries.length === PAGE && { next: String(last! + 1) }) };
  }) as never;
  Object.assign(view.owner.desktop.questions, { listPending: ({ threadId, additionalThreads }: { threadId?: string; additionalThreads?: { threadId: string }[] }) => {
    if (failReads > 0) { failReads--; throw new Error("queue is busy"); }
    if (!threadId) return [...pending.values()];
    const wanted = new Set([threadId, ...(additionalThreads ?? []).map(each => each.threadId)]);
    return [...pending].filter(([key]) => wanted.has(key.split(":")[0]!)).map(([, request]) => request);
  } });

  // The viewer reads a row when a notice names it, as its cache does.
  let seenRow = -1;
  const chat = new Map<string, number>();
  view.runtime.onRemoteBackendEvent(({ notification: { method, params } }) => {
    if (method === "navigation/invalidated") seenRow = row;
    const { threadId, requestId } = params as { threadId?: string; requestId?: string };
    const delta = method === "item/commandExecution/requestApproval" ? 1 : method === "serverRequest/resolved" ? -1 : 0;
    // A chat that left shows nothing, and nobody keeps it for its return.
    if (!delta || !demand.chat) return;
    const key = `${threadId}:${requestId}`;
    chat.set(key, (chat.get(key) ?? 0) + delta);
    expect([0, 1], "an approval is shown once and ends once").toContain(chat.get(key));
  });

  let index: { generation: number; directory: number } | undefined;
  /** `useThreadNavigation`: an index read under this generation is used again. */
  const readIndex = () => {
    const watch = view.runtime.watchRemoteDirectorySet("owner");
    if (watch && watch.generation === index?.generation) return index.directory;
    index = watch && { generation: watch.generation, directory };
    return directory;
  };

  const demand = { navigation: false, map: false, chat: false };
  const subscribe = () => {
    const wants = (eventClasses: FederationEventClass[], wanted: boolean, threads?: string[]) => wanted ? [{
      sourceInstanceId: "owner", eventClasses, threadSelection: threads
        ? { kind: "threads" as const, threads: threads.map(threadId => ({ backend: "codex" as const, threadId })) } : { kind: "all" as const },
    }] : [];
    view.runtime.setEventSubscriptions(SUMMARY_CONSUMER, wants(["navigation"], demand.navigation));
    view.runtime.setEventSubscriptions("renderer:1:star-map", wants(["navigation", "star_map"], demand.map));
    view.runtime.setEventSubscriptions("messaging", wants(["navigation", "transcript", "pending_requests"], demand.chat, ["T0", "T1"]));
  };

  /** A grant comes back with a new link. */
  const regrant = () => {
    if (!granted) view.owner.caps.push("event_subscriptions");
    granted = true;
  };

  let clock = 0;
  async function apply(each: Op) {
    switch (each.kind) {
      case "row":
        row++;
        view.emit("thread/name/updated", { threadId: "T0" });
        return;
      case "directory":
        directory++;
        // An unwatched announcer says nothing.
        if (announcing) view.emit("navigation/directorySet/changed", { reason: "changed", threadId: undefined });
        return;
      case "readIndex": readIndex(); return;
      case "move": {
        const entry = { instanceId: "owner", threadKey: `codex:${each.card}`, dx: ++clock, dy: 0, updatedAt: clock, by: "owner" };
        cards.set(each.card, entry);
        view.owner.engine.publisher.ownerChanged({ interest: "star_map", entries: [entry] });
        return;
      }
      case "approval": {
        const threadId = `T${each.thread}`;
        const key = `${threadId}:r${each.id}`;
        if (!pending.delete(key)) pending.set(key, { backend: "codex", createdAt: 1, notification: {
          method: "item/commandExecution/requestApproval", params: { threadId, requestId: `r${each.id}`, command: "build" } } });
        view.owner.engine.publisher.operatorChanged(undefined, "requests", { backend: "codex", threadId });
        return;
      }
      case "demand":
        Object.assign(demand, { navigation: each.navigation, map: each.map, chat: each.chat });
        // A chat that lets go of a thread takes its messages with it.
        if (!demand.chat) chat.clear();
        subscribe();
        return;
      case "drop":
        if (!up) return;
        up = false;
        links.disconnect();
        internals.clearNativeWatches("owner");
        return;
      case "relink":
        if (up) return;
        regrant();
        links = await view.reconnect();
        up = true;
        internals.clearNativeWatches("owner");
        internals.restoreSubscriptions(["owner"]);
        return;
      case "ownerDrop":
        if (!routed || !ownerUp) return;
        ownerUp = false;
        ownerLink.disconnect();
        return;
      case "ownerRelink":
        if (ownerUp) return;
        regrant();
        ownerLink = await view.relinkOwner();
        ownerUp = true;
        if (!up) return;
        // The gateway announces a new route revision, however short the gap.
        // `retireRelayedRoute` ends the old feeds before it restores them.
        internals.clearNativeWatches("owner");
        internals.restoreSubscriptions(["owner"]);
        return;
      case "expire": {
        // A follower that fell too far behind is told to read again.
        const session = (routed ? ownerLink : links).server;
        const { published } = (session as unknown as { subscriptions: { published: Map<number, { routed: boolean }> } }).subscriptions;
        for (const [id, feed] of [...published]) session.send(subscriptionReset(id, WireErrorCode.ERR_CURSOR_EXPIRED), undefined, feed.routed);
        return;
      }
      case "revoke":
        if (granted) view.owner.caps.splice(view.owner.caps.indexOf("event_subscriptions"), 1);
        granted = false;
        return;
      case "failRead": failReads = Math.min(failReads + 1, 2); return;
      case "step":
        for (let i = 0; i < each.turns; i++) await turn();
        return;
      case "wait":
        await vi.advanceTimersByTimeAsync(each.ms);
        return;
    }
  }
  let links: Pick<Awaited<ReturnType<typeof view.reconnect>>, "disconnect" | "server"> = view.first;
  let ownerLink: typeof links = view.last;

  async function settle() {
    failReads = 0;
    // Longer than each coalescing window and the longest retry these faults cause.
    for (let i = 0; i < 24; i++) {
      await vi.advanceTimersByTimeAsync(500);
      for (let turns = 0; turns < 8; turns++) await turn();
    }
  }

  /** What each reader may rely on once nothing is on its way. */
  async function check() {
    await settle();
    expect(readIndex(), "a directory index in use is current").toBe(directory);
    if (view.claims()) expect(seenRow, "a row under a claimed subscription is current").toBe(row);
    if (!up || !ownerUp || !granted) return;
    if (demand.navigation) expect(view.claims(), "a followed owner is claimed again").toBe(true);
    if (demand.map) expect([...merged.values()].sort((a, b) => a.threadKey.localeCompare(b.threadKey))).toEqual(
      [...cards.values()].sort((a, b) => a.threadKey.localeCompare(b.threadKey)));
    if (demand.chat) expect([...chat].filter(([, shown]) => shown).map(([key]) => key).sort()).toEqual([...pending.keys()].filter(key => !key.startsWith("T2")).sort());
  }
  return { apply, check };
}

async function replay(routed: boolean, ops: readonly Op[]) {
  const { apply, check } = await world(routed);
  for (const each of ops) await apply(each);
  await check();
  // A late change still arrives: no stream was left dead with a live claim.
  for (const each of [{ kind: "row" }, { kind: "directory" }, { kind: "move", card: 1 }, { kind: "approval", thread: 1, id: 0 }] as const) await apply(each);
  await check();
  // The next run gets its own runtime, link and clock.
  vi.clearAllTimers();
  vi.restoreAllMocks();
}

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] }); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("a native viewer's live updates", () => {
  const chats = (chat: boolean): Op => ({ kind: "demand", navigation: true, map: false, chat });
  const waits: Op = { kind: "approval", thread: 0, id: 0 };

  it("show a new chat what its thread already waits for, although a window holds the feed open", () =>
    replay(false, [chats(false), waits, { kind: "wait", ms: 250 }, { kind: "step", turns: 6 }, chats(true)]));

  it("show a chat that left during a disconnect what changed before it came back", () =>
    replay(true, [chats(true), { kind: "wait", ms: 250 }, { kind: "drop" }, chats(false), { kind: "relink" }, waits, { kind: "wait", ms: 1_000 }, chats(true)]));

  it.each([false, true])("read a directory index again after its feed expired and restarted on the same link (gateway %s)", routed =>
    replay(routed, [{ kind: "readIndex" }, { kind: "wait", ms: 250 }, { kind: "step", turns: 6 }, { kind: "readIndex" }, { kind: "expire" }, { kind: "directory" }]));

  it("are current wherever the viewer relies on them, through drops, failed reads and changing demand", async () => {
    await fc.assert(fc.asyncProperty(fc.boolean(), fc.array(op, { minLength: 3, maxLength: 24, size: "max" }), replay), { numRuns: dstRunCount(4) });
  }, Number(process.env.MBT_RUNS ?? 0) > 100 ? 600_000 : undefined);
});
