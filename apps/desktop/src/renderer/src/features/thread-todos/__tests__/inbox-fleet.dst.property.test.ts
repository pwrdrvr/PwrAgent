import fc from "fast-check";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OperatorRequestsChangedEvent } from "@pwragent/shared/contracts/operator-requests";
import type { ThreadTodo, ThreadTodosChangedEvent } from "@pwragent/shared/contracts/thread-todos";
import { InboxFleetStore, type InboxFleetApi } from "../inbox-fleet";

beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
afterEach(() => { vi.useRealTimers(); });

type Step =
  | { kind: "open" | "close"; at: number; item: number; feed: "request" | "todo" }
  | { kind: "drop" | "join"; at: number }
  | { kind: "leave" | "return" | "refuse" | "accept" | "skip" | "fail" | "work" }
  | { kind: "run"; steps: number }
  | { kind: "wait"; ms: number };
const at = fc.nat(1);
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ kind: fc.constantFrom("open" as const, "close" as const), at, item: fc.nat(2), feed: fc.constantFrom("request" as const, "todo" as const) }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constantFrom("drop" as const, "join" as const), at }) },
  { weight: 3, arbitrary: fc.record({ kind: fc.constantFrom("leave" as const, "return" as const, "refuse" as const, "accept" as const, "skip" as const, "fail" as const, "work" as const) }) },
  { weight: 8, arbitrary: fc.record({ kind: fc.constant("run" as const), steps: fc.integer({ min: 1, max: 6 }) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(20, 60, 4_000) }) },
);

/**
 * Two computers and the main process between them. Every call is a step of its
 * own, and a change is announced only to a subscription that is in effect when
 * it happens. So a change that falls between a read and a subscription is lost,
 * as it is in the app.
 */
async function replay(s: fc.Scheduler, steps: readonly Step[]) {
  const ids = ["a", "b"] as const;
  const world = new Map(ids.map((id) => [id as string, { items: new Set<string>(), down: false }]));
  let subscribed = new Set<string>(), refuse = false, skip = false, fail = false, calls = 0, onRequests: (event: OperatorRequestsChangedEvent) => void = () => {};
  let onTodos: (event: ThreadTodosChangedEvent) => void = () => {};
  const looked: string[] = [];
  const call = async <T,>(name: string, value: () => T): Promise<T> => {
    calls++;
    try {
      await s.schedule(Promise.resolve(), name);
      const reply = value();
      await s.schedule(Promise.resolve(), `${name} reply`);
      return reply;
    } finally { calls--; }
  };
  const read = <T,>(id: string, name: string, value: () => T) => call(`${id} ${name}`, () => {
    if (world.get(id)!.down || fail) throw new Error("no answer");
    return value();
  });
  const api = {
    listOperatorRequests: ({ federationTarget }: { federationTarget: { scope: "remote"; instanceId: string } }) => read(federationTarget.instanceId, "requests", () => ({
      serverRequests: [], seenKeys: [], questions: [...world.get(federationTarget.instanceId)!.items].map((messageId) =>
        ({ backend: "codex", threadId: `t-${messageId}`, messageId, createdAt: 1, federationTarget, questions: [{ title: messageId, options: null }] })) })),
    listThreadTodos: ({ federationTarget }: { federationTarget: { scope: "remote"; instanceId: string } }) => read(federationTarget.instanceId, "todos", () => ({
      todos: [...world.get(federationTarget.instanceId)!.items].map((title) => ({ id: title, title, federationTarget, backend: "codex", threadId: "t",
        kind: "reminder", status: "open", createdAt: 1, updatedAt: 1 }) as ThreadTodo) })),
    getNavigationQueryPage: ({ federationTarget, query }: { federationTarget: { instanceId: string }; query: { identities: Array<{ threadId: string }> } }) =>
      read(federationTarget.instanceId, "projects", () => {
        looked.push(...query.identities.map(({ threadId }) => threadId));
        // Threads of the second item belong to no project.
        return { entries: query.identities.map(({ threadId }) => ({ row: { id: threadId, source: "codex", linkedDirectories: [],
          ...(threadId.endsWith("1") ? {} : { checkoutProject: { key: "app", label: "App" } }) } })) };
      }),
    onOperatorRequestsChanged: (listener: typeof onRequests) => { onRequests = listener; return () => { onRequests = () => {}; }; },
    onThreadTodosChanged: (listener: typeof onTodos) => { onTodos = listener; return () => { onTodos = () => {}; }; },
    // The main process applies these as they arrive, in the order the window sent them. Only a reply can be late.
    setFederationEventSubscriptions: ({ subscriptions }: { subscriptions: Array<{ sourceInstanceId: string }> }) => {
      const refused = refuse;
      // It leaves out a computer whose link it just lost, before the window hears of that.
      const accepted = subscriptions.filter(({ sourceInstanceId }) => !(skip && sourceInstanceId === "a"));
      if (!refused) subscribed = new Set(accepted.map(({ sourceInstanceId }) => sourceInstanceId));
      return call("subscribe", () => {
        if (refused) throw new Error("refused");
        return { subscriptions: accepted };
      });
    },
  } as unknown as InboxFleetApi;
  const store = new InboxFleetStore(api);
  const peers = () => store.setPeers(ids.map((id) => ({ instanceId: id, label: id, status: world.get(id)!.down ? "connecting" as const : "connected" as const,
    capabilities: ["pending_request_control" as const, "event_subscriptions" as const, "thread_navigation" as const] })));
  peers();
  let stop: (() => void) | undefined = store.watch();
  const drain = async () => {
    for (let i = 0; i < 2_000; i++) {
      if (s.count()) await s.waitOne();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(s.count() || calls ? 0 : 1_000);
      if (!s.count() && !calls && !vi.getTimerCount()) return;
    }
    throw new Error("The list never came to rest");
  };
  for (const op of steps) {
    if (op.kind === "open" || op.kind === "close") {
      const id = ids[op.at]!, owner = world.get(id)!, item = `${id}${op.item}`;
      if (op.kind === "open") owner.items.add(item);
      else owner.items.delete(item);
      const federationTarget = { scope: "remote" as const, instanceId: id };
      if (subscribed.has(id) && !owner.down) {
        if (op.feed === "request") onRequests({ reason: "questions", federationTarget });
        else onTodos({ at: 1, federationTarget });
      }
    } else if (op.kind === "drop" || op.kind === "join") {
      world.get(ids[op.at]!)!.down = op.kind === "drop";
      peers();
    } else if (op.kind === "leave") { stop?.(); stop = undefined; }
    else if (op.kind === "return") stop ??= store.watch();
    else if (op.kind === "refuse" || op.kind === "accept" || op.kind === "skip") [refuse, skip] = [op.kind === "refuse", op.kind === "skip"];
    else if (op.kind === "fail" || op.kind === "work") fail = op.kind === "fail";
    else if (op.kind === "run") for (let i = 0; i < op.steps && s.count(); i++) await s.waitOne();
    else if (op.kind === "wait") await vi.advanceTimersByTimeAsync(op.ms);
  }
  refuse = skip = fail = false;
  stop ??= store.watch();
  await drain();
  // Nothing else happens. Whatever each computer holds is on screen, or the list says that it could not be read.
  const { gaps, owners, reading } = store.snapshot();
  expect(reading).toBe(0);
  for (const id of ids) {
    const { items, down } = world.get(id)!, gap = gaps.find(({ instanceId }) => instanceId === id)?.reason;
    if (down) { expect([owners.has(id), gap]).toEqual([false, "offline"]); continue; }
    if (gap === "failed") continue;
    expect([gap, owners.get(id)?.waits?.map(({ question }) => question!.messageId).sort(), owners.get(id)?.todos?.map(({ title }) => title).sort()])
      .toEqual([undefined, [...items].sort(), [...items].sort()]);
    // It hears about the next change.
    expect(subscribed.has(id)).toBe(true);
  }
  // One answer about a thread's project is enough, also when it has none.
  expect(looked).toEqual([...new Set(looked)]);
  stop();
  await drain();
  expect([...subscribed]).toEqual([]);
}

it("loses no change between a read and a subscription, whatever is slow, refused or away", () =>
  fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(step, { maxLength: 24, size: "max" }), replay),
    { numRuns: Number(process.env.MBT_RUNS ?? 20) }), 60_000);
