import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi, type Mock } from "vitest";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import type { ListOperatorRequestsRequest, ListOperatorRequestsResponse, OperatorRequestsChangedEvent } from "@pwragent/shared/contracts/operator-requests";
import type { ListThreadTodosRequest, ThreadTodo, ThreadTodosChangedEvent } from "@pwragent/shared/contracts/thread-todos";
import { INBOX_FLEET_LINGER_MS, INBOX_FLEET_READS, InboxFleetStore, type InboxFleetApi, type InboxFleetPeer } from "../inbox-fleet";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const FULL: FederationCapability[] = ["thread_detail", "pending_request_control"];
const peer = (instanceId: string, extra: Partial<InboxFleetPeer> = {}): InboxFleetPeer =>
  ({ instanceId, label: `Machine ${instanceId}`, status: "connected", capabilities: FULL, ...extra });

/** Computers whose queues this test owns. A reply carries what the owner held when the read reached it. */
function fleet(ids: readonly string[]) {
  const truth = new Map(ids.map((id) => [id, { items: new Set<string>(), broken: false }]));
  const reads = new Map(ids.map((id) => [id, 0]));
  const inFlight = new Map<string, number>();
  const most = { perOwner: 0, together: 0 };
  let requests: (event: OperatorRequestsChangedEvent) => void = () => {};
  let todos: (event: ThreadTodosChangedEvent) => void = () => {};
  const held: Array<() => void> = [];
  let holding = false;
  const subscriptions: string[][] = [];
  const projectReads: string[] = [];

  const enter = async <T,>(id: string, value: () => T): Promise<T> => {
    const owner = truth.get(id)!;
    const reply = owner.broken ? undefined : value();
    if (holding) await new Promise<void>((resolve) => { held.push(resolve); });
    if (reply === undefined) throw new Error("no answer");
    return reply;
  };
  const api = {
    listOperatorRequests: vi.fn(async ({ federationTarget }: ListOperatorRequestsRequest) => {
      const id = federationTarget!.instanceId;
      reads.set(id, reads.get(id)! + 1);
      inFlight.set(id, (inFlight.get(id) ?? 0) + 1);
      most.perOwner = Math.max(most.perOwner, inFlight.get(id)!);
      most.together = Math.max(most.together, [...inFlight.values()].reduce((sum, count) => sum + count, 0));
      try {
        return await enter(id, (): ListOperatorRequestsResponse => ({ serverRequests: [], seenKeys: [], questions: [...truth.get(id)!.items]
          .map((messageId) => ({ backend: "codex", threadId: `t-${id}`, messageId, createdAt: 1, federationTarget,
            questions: [{ title: messageId, options: null }] })) }));
      } finally {
        inFlight.set(id, inFlight.get(id)! - 1);
      }
    }),
    listThreadTodos: vi.fn(async ({ federationTarget }: ListThreadTodosRequest) => {
      const id = federationTarget!.instanceId;
      return await enter(id, () => ({ todos: [...truth.get(id)!.items].map((item) =>
        ({ id: `todo-${item}`, federationTarget, backend: "codex", threadId: `t-${id}`, title: item, kind: "reminder", status: "open",
          createdAt: 1, updatedAt: 1 }) as ThreadTodo) }));
    }),
    getNavigationQueryPage: vi.fn(async (request: { federationTarget: { instanceId: string }; query: { identities: Array<{ threadId: string }> } }) => {
      projectReads.push(request.federationTarget.instanceId);
      return { entries: request.query.identities.map(({ threadId }: { threadId: string }) =>
        ({ row: { id: threadId, source: "codex", linkedDirectories: [], checkoutProject: { key: "app", label: "App" } } })) };
    }),
    onOperatorRequestsChanged: (listener: typeof requests) => { requests = listener; return () => { requests = () => {}; }; },
    onThreadTodosChanged: (listener: typeof todos) => { todos = listener; return () => { todos = () => {}; }; },
    setFederationEventSubscriptions: vi.fn(async ({ subscriptions: next }: { subscriptions: Array<{ sourceInstanceId: string }> }) => {
      subscriptions.push(next.map(({ sourceInstanceId }: { sourceInstanceId: string }) => sourceInstanceId));
      return { subscriptions: next };
    }),
  } as unknown as InboxFleetApi;
  const target = (id: string) => ({ scope: "remote" as const, instanceId: id });
  return {
    api, truth, reads, most, subscriptions, projectReads,
    total: () => [...reads.values()].reduce((sum, count) => sum + count, 0),
    announce: (id: string, kind: "request" | "todo") => kind === "request"
      ? requests({ reason: "questions", federationTarget: target(id) }) : todos({ at: 1, federationTarget: target(id) }),
    hold: () => { holding = true; },
    release: () => { holding = false; for (const resolve of held.splice(0)) resolve(); },
  };
}

const settle = () => vi.advanceTimersByTimeAsync(5_000);
const shown = (store: InboxFleetStore, id: string) => {
  const owner = store.snapshot().owners.get(id);
  return owner && { waits: owner.waits?.map(({ question }) => question!.messageId).sort(), todos: owner.todos?.map(({ title }) => title).sort() };
};

type Step =
  | { kind: "open" | "close"; at: number; item: number; feed: "request" | "todo" }
  | { kind: "drop" | "join" | "break" | "mend"; at: number }
  | { kind: "hold" | "release" | "leave" | "return" | "run" };
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constantFrom("open" as const, "close" as const), at: fc.nat(2), item: fc.nat(3),
    feed: fc.constantFrom("request" as const, "todo" as const) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constantFrom("drop" as const, "join" as const, "break" as const, "mend" as const), at: fc.nat(2) }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constantFrom("hold" as const, "release" as const, "leave" as const, "return" as const, "run" as const) }) },
);

it("ends with what each connected computer holds, and names every other one, in any order of changes", () =>
  fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 30, size: "max" }), async (steps) => {
    const ids = ["a", "b", "c"];
    const world = fleet(ids);
    const store = new InboxFleetStore(world.api);
    const down = new Set<string>();
    const peers = () => store.setPeers(ids.map((id) => peer(id, { status: down.has(id) ? "connecting" : "connected" })));
    peers();
    let stop: (() => void) | undefined = store.watch();
    for (const command of steps) {
      if ("at" in command) {
        const id = ids[command.at]!, owner = world.truth.get(id)!;
        if (command.kind === "open" || command.kind === "close") {
          if (command.kind === "open") owner.items.add(`${id}${command.item}`);
          else owner.items.delete(`${id}${command.item}`);
          // A computer that is away cannot say that something changed.
          if (!down.has(id)) world.announce(id, command.feed);
        } else if (command.kind === "drop" || command.kind === "join") {
          if (command.kind === "drop") down.add(id);
          else down.delete(id);
          peers();
        } else {
          owner.broken = command.kind === "break";
          if (!down.has(id)) world.announce(id, "request");
        }
      } else if (command.kind === "hold") world.hold();
      else if (command.kind === "release") world.release();
      else if (command.kind === "leave") { stop?.(); stop = undefined; }
      else if (command.kind === "return") stop ??= store.watch();
      else await vi.advanceTimersByTimeAsync(10);
    }
    world.release();
    stop ??= store.watch();
    await settle();
    expect(world.most.perOwner).toBeLessThanOrEqual(1);
    const { gaps, reading } = store.snapshot();
    expect(reading).toBe(0);
    for (const id of ids) {
      const { items, broken } = world.truth.get(id)!;
      const gap = gaps.find(({ instanceId }) => instanceId === id)?.reason;
      if (down.has(id)) expect([shown(store, id), gap]).toEqual([undefined, "offline"]);
      else if (broken) expect(gap).toBe("failed");
      else expect([shown(store, id), gap]).toEqual([{ waits: [...items].sort(), todos: [...items].sort() }, undefined]);
    }
    // Off screen it asks for nothing and reads nothing.
    stop();
    await vi.advanceTimersByTimeAsync(INBOX_FLEET_LINGER_MS);
    expect(world.subscriptions.at(-1)).toEqual([]);
    const reads = world.total();
    for (const id of ids) world.announce(id, "request");
    await settle();
    expect(world.total()).toBe(reads);
  }), { numRuns: 100 }));

it.each([16, 32, 64])("reads %i computers once, and then only the one that changed", async (count) => {
  const ids = Array.from({ length: count }, (_, index) => `peer-${String(index).padStart(2, "0")}`);
  const world = fleet(ids);
  for (const id of ids) world.truth.get(id)!.items.add(id);
  const store = new InboxFleetStore(world.api);
  store.setPeers(ids.map((id) => peer(id)));
  let draws = 0;
  store.subscribe(() => { draws++; });
  world.hold();
  const stop = store.watch();
  await vi.advanceTimersByTimeAsync(0);
  expect(store.snapshot().reading).toBe(count);
  expect(world.most.together).toBe(INBOX_FLEET_READS);
  world.release();
  await settle();
  expect(store.snapshot().owners.size).toBe(count);
  expect([world.total(), world.projectReads.length, world.subscriptions.length]).toEqual([count, count, 1]);
  expect(draws).toBeLessThanOrEqual(4);
  // 100 changes on one computer while its first re-read is under way.
  world.hold();
  for (let i = 0; i < 100; i++) world.announce(ids[3]!, i % 2 ? "request" : "todo");
  world.release();
  await settle();
  expect(world.total() - count).toBeLessThanOrEqual(2);
  expect(world.reads.get(ids[3]!)! - 1).toBe(world.total() - count);
  // Its thread's project is known. Nothing is left to poll.
  expect(world.projectReads.length).toBe(count);
  expect(vi.getTimerCount()).toBe(0);
  // Another thread of the same window opens the list again at once.
  const reads = world.total();
  stop();
  store.watch();
  await settle();
  expect(world.total()).toBe(reads);
});

it("names a computer that withholds approvals or is too old, and retries a busy one once", async () => {
  const world = fleet(["old", "shy", "busy"]);
  const list = vi.mocked(world.api.listOperatorRequests!);
  const answer = list.getMockImplementation()!;
  list.mockImplementation(async (request) => {
    const id = request!.federationTarget!.instanceId;
    if (id === "old") return { serverRequests: [], questions: [], seenKeys: [], unavailableInstances: [{ instanceId: id, label: "Old", reason: "unsupported" }] };
    if (id === "busy") throw Object.assign(new Error("busy"), { code: "navigation_busy" });
    return await answer(request);
  });
  const store = new InboxFleetStore(world.api);
  store.setPeers([peer("old"), peer("shy", { capabilities: ["thread_detail"] }), peer("busy")]);
  store.watch();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(store.snapshot().gaps.map(({ instanceId, reason }) => [instanceId, reason]))
    .toEqual([["busy", "failed"], ["old", "update"], ["shy", "withheld"]]);
  expect(list.mock.calls.filter(([request]) => request!.federationTarget!.instanceId === "busy")).toHaveLength(2);
});

it("resolves a refresh only once a read that began after it has landed", async () => {
  const world = fleet(["a"]);
  world.truth.get("a")!.items.add("a0");
  const store = new InboxFleetStore(world.api);
  store.setPeers([peer("a")]);
  store.watch();
  await settle();
  world.hold();
  world.announce("a", "request");
  await vi.advanceTimersByTimeAsync(0);
  // Answered here. The read under way still carries the item.
  world.truth.get("a")!.items.clear();
  let landed = false;
  void store.refresh("a").then(() => { landed = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(landed).toBe(false);
  world.release();
  await vi.advanceTimersByTimeAsync(0);
  expect([landed, shown(store, "a")]).toEqual([true, { waits: [], todos: [] }]);
});

// Found by the scheduler model. The list then kept what it had read first, and looked current.
it.each([
  ["refuses the subscription", () => { throw new Error("busy"); }],
  ["leaves a computer out of it without a word", () => ({ subscriptions: [] })],
])("asks again when the main process %s, and reads what changed until then", async (_name, first) => {
  const world = fleet(["a"]);
  vi.mocked(world.api.setFederationEventSubscriptions!).mockImplementationOnce(async () => first());
  const store = new InboxFleetStore(world.api);
  store.setPeers([peer("a", { capabilities: [...FULL, "event_subscriptions", "thread_navigation"] })]);
  store.watch();
  await settle();
  // Nobody announces this one: the computer has no subscriber.
  world.truth.get("a")!.items.add("a0");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(shown(store, "a")).toEqual({ waits: ["a0"], todos: ["a0"] });
  expect([world.subscriptions, world.total(), vi.getTimerCount()]).toEqual([[["a"]], 2, 0]);
});

it("does not wait for a computer whose link carries no changes", async () => {
  const world = fleet(["old"]);
  vi.mocked(world.api.setFederationEventSubscriptions!).mockImplementation(async () => ({ subscriptions: [] }));
  const store = new InboxFleetStore(world.api);
  store.setPeers([peer("old")]);
  store.watch();
  await vi.advanceTimersByTimeAsync(60_000);
  expect([vi.mocked(world.api.setFederationEventSubscriptions!).mock.calls.length, world.total(), vi.getTimerCount()]).toEqual([1, 1, 0]);
});

it("looks a thread without a project up once, not on every change", async () => {
  const world = fleet(["a"]);
  world.truth.get("a")!.items.add("a0");
  const lookups = vi.fn(async () => ({ entries: [{ row: { id: "t-a", source: "codex", linkedDirectories: [] } }] }));
  const store = new InboxFleetStore({ ...world.api, getNavigationQueryPage: lookups as unknown as InboxFleetApi["getNavigationQueryPage"] });
  store.setPeers([peer("a")]);
  store.watch();
  await settle();
  for (let i = 0; i < 5; i++) { world.announce("a", "request"); await settle(); }
  expect(lookups).toHaveBeenCalledTimes(1);
  expect(store.snapshot().projects.size).toBe(0);
});

// Found by the scheduler model. The computer went on announcing to a list that had closed.
it("releases its subscription on closing, also when the last release was refused", async () => {
  const world = fleet(["a"]);
  const store = new InboxFleetStore(world.api);
  store.setPeers([peer("a")]);
  const stop = store.watch();
  await settle();
  vi.mocked(world.api.setFederationEventSubscriptions!).mockImplementationOnce(async () => { throw new Error("busy"); });
  store.setPeers([peer("a", { status: "connecting" })]);
  await vi.advanceTimersByTimeAsync(0);
  expect(world.subscriptions).toEqual([["a"]]);
  stop();
  await vi.advanceTimersByTimeAsync(INBOX_FLEET_LINGER_MS);
  expect([world.subscriptions, vi.getTimerCount()]).toEqual([[["a"], []], 0]);
});

// An approval that the window already had went away when only the to-dos could be read.
it.each([
  ["listOperatorRequests", { waits: undefined, todos: ["a0"] }],
  ["listThreadTodos", { waits: ["a0"], todos: undefined }],
] as const)("does not report %s as empty while it cannot be read, and keeps what it last read", async (half, first) => {
  const world = fleet(["a"]);
  world.truth.get("a")!.items.add("a0");
  const read = vi.mocked(world.api[half]!) as unknown as Mock<(request: unknown) => Promise<unknown>>, answer = read.getMockImplementation()!;
  const label = "Machine a", store = new InboxFleetStore(world.api);
  const fails = async () => { throw new Error("no answer"); };
  // The main process answers for a computer that is away, or too old to ask.
  const away = async () => ({ serverRequests: [], questions: [], seenKeys: [], todos: [], unavailableInstances: [{ instanceId: "a", label, reason: "disconnected" }] });
  const tell = async (reply: typeof answer) => { read.mockImplementation(reply); world.announce("a", "todo"); await settle(); };
  read.mockImplementation(fails);
  store.setPeers([peer("a")]);
  store.watch();
  await settle();
  expect(shown(store, "a")).toEqual(first);
  await tell(away);
  expect([shown(store, "a"), store.snapshot().gaps[0]?.reason]).toEqual([first, "offline"]);
  await tell(answer);
  expect([shown(store, "a"), store.snapshot().gaps]).toEqual([{ waits: ["a0"], todos: ["a0"] }, []]);
  for (const reply of [fails, away]) {
    await tell(reply);
    expect(shown(store, "a")).toEqual({ waits: ["a0"], todos: ["a0"] });
    expect(store.snapshot().gaps).toHaveLength(1);
  }
});
