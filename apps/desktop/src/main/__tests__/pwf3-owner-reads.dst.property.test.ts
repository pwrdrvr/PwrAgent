import fc from "fast-check";
import { expect, it } from "vitest";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { Pwf3CollectionId as Id } from "@pwragent/shared/contracts/pwf3";
import { LiveCollections } from "../app-server/pwf3-live-collections";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const thread = { backend: "codex", threadId: "0" };
const lens = { collection_id: Id.THREAD_LIST, scope_params: tuple("lens", "full", tuple("inbox")) };
const queue = { collection_id: Id.THREAD_QUEUE, scope_params: tuple(tuple("0", "codex"), "summary") };
const empty = { peers: () => [], todos: async () => [], dependencies: async () => [] };

function inventory(size: number, visit: () => void) {
  return {
    directories: [],
    threads: Array.from({ length: size }, (_, i) => ({
      get id() { visit(); return String(i); },
      source: "codex", title: String(i), titleSource: "explicit", inbox: { inInbox: false }, linkedDirectories: [],
    })),
  } as NavigationQueryIndex;
}

// Scheduler steps end after microtasks drain. The grant at the end of the
// last owner await determines whether the operation may release its result.
async function replay(scheduler: fc.Scheduler, operations: string[], revoke: boolean, cancel: number) {
  const index = inventory(2, () => {});
  let allowed = true;
  const denied = new Error("withdrawn");
  const authorizeNavigation = () => { if (!allowed) throw denied; };
  const inventoryPort = {
    ...empty, authorizeNavigation,
    async index() {
      const result = await scheduler.schedule(Promise.resolve(index), "index");
      authorizeNavigation();
      return result;
    },
    attentionOrder: () => scheduler.schedule(Promise.resolve({ members: new Map() }), "rank"),
  };
  const owner = new LiveCollections(inventoryPort);
  const controllers = operations.map(() => new AbortController());
  const results = operations.map(async (op, i) => {
    const { signal } = controllers[i];
    try {
      if (op === "describe") await owner.describe({ thread, viewOnly: true }, signal);
      else await owner.forRead(op === "queue" ? queue : lens, signal);
      return { op, released: true, expected: allowed && !signal.aborted };
    } catch (error) {
      if (error !== denied && error !== signal.reason) throw error;
      return { op, released: false, expected: allowed && !signal.aborted };
    }
  });
  const actions = [
    scheduler.schedule(Promise.resolve(), "withdraw").then(() => { if (revoke) allowed = false; }),
    scheduler.schedule(Promise.resolve(), "cancel").then(() => controllers[cancel % controllers.length].abort()),
  ];
  let done = false;
  const outcome = Promise.allSettled([...results, ...actions]).then(() => { done = true; });
  await drainSchedulerUntil(scheduler, () => done);
  await outcome;
  for (const result of await Promise.all(results)) {
    expect(result.released, result.op).toBe(result.expected);
  }
}

it("does not release a list after withdrawal between the index and rank reads", () =>
  replay(fc.schedulerFor([3, 5, 4, 2, 1, 6]), ["list", "list", "list"], true, 0));

it("isolates concurrent owner reads across cancellation and grant changes", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(),
    fc.array(fc.constantFrom("list", "queue", "describe"), { minLength: 2, maxLength: 6 }),
    fc.boolean(), fc.nat(), replay), { numRuns: dstRunCount(5) });
});
