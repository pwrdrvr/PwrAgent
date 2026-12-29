import fc from "fast-check";
import { expect, it } from "vitest";
import type { NavigationQueryRequest } from "@pwragent/shared/contracts/navigation";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { NavigationQueryStore } from "../app-server/navigation-query-store";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { network } from "./helpers/pwf3-desktop-network";

const thread = { backend: "codex", threadId: "t" } as const;
const query: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query: { kind: "search", text: "thread" } };
const loadIndex = async (): Promise<NavigationQueryIndex> => ({
  observedAt: 1, coverage: { state: "complete" }, directories: [],
  threads: [{ id: "t", title: "thread", source: "codex", titleSource: "explicit", inbox: { inInbox: true }, updatedAt: 1, linkedDirectories: [] }],
});
const calls = ["list", "detail", "reply"] as const;
/**
 * `route` is a peer gaining a better path, such as a hole-punched link, while
 * the relay it was using stays up. The other two replace one link in place.
 */
const changes = ["viewer link", "owner link", "route", "gateway route", "withdrawn"] as const;
/** Before the request leaves, or once the owner has it. The scheduler then orders the change against the owner's work. */
const moments = ["sent", "received"] as const;
type Moment = typeof moments[number];
type Call = typeof calls[number];
type Change = typeof changes[number];

/** One remote call racing one route change, with the owner's work and the change as separate scheduled steps. */
async function race(scheduler: fc.Scheduler, routed: boolean, call: Call, change: Change, moment: Moment, notified: boolean) {
  const graph = await network(routed);
  const { backend, owner, viewer, gateway, submitTurn, legacy } = graph;
  const next = change === "route" ? await graph.alternate("direct")
    : change === "gateway route" ? await graph.alternate("direct", gateway) : undefined;
  let served = 0;
  const received = Promise.withResolvers<void>();
  async function work() {
    received.resolve();
    await scheduler.schedule(Promise.resolve(), "owner works");
    served++;
  }
  const store = new NavigationQueryStore();
  Object.assign(owner.desktop.backend, {
    async getNavigationQueryPage(request: NavigationQueryRequest) {
      await work();
      return store.readPage({ loadIndex, request, scopeKey: "viewer" });
    },
  });
  Object.assign(owner.reads, { has: () => true, get: work });
  submitTurn.mockImplementation(async () => {
    await work();
    return { status: "started", turnId: "next" } as never;
  });
  const start: Record<Call, () => Promise<unknown>> = {
    list: () => backend.getNavigationQueryPage(query),
    detail: () => backend.readThread(thread),
    reply: () => backend.startTurn({ ...thread, input: [{ type: "text", text: "Continue" }] }),
  };
  let outcome: { ok: true } | { ok: false; code: unknown } | undefined;
  let changed = false;
  const pending = start[call]().then(() => { outcome = { ok: true }; }, (error: unknown) => {
    outcome = { ok: false, code: (error as { code?: unknown }).code ?? String(error) };
  });
  if (moment === "received") await Promise.race([received.promise, pending]);
  const altered = scheduler.schedule(Promise.resolve(), change).then(async () => {
    if (change === "viewer link") await graph.reconnect();
    else if (change === "owner link") await graph.relinkOwner();
    else if (next) next.select();
    else viewer.routes.delete("owner");
    if (notified) for (const node of [viewer, gateway, owner]) node?.engine.refreshNative();
    changed = true;
  });
  // Receipt recovery polls on a real 100 ms timer. The bound only stops a hang.
  await drainSchedulerUntil(scheduler, () => changed && outcome !== undefined, 1_000_000);
  await Promise.all([pending, altered]);
  expect(legacy).not.toHaveBeenCalled();
  return { outcome: outcome!, served, submits: submitTurn.mock.calls.length };
}

function check(call: Call, change: Change, { outcome, submits }: Awaited<ReturnType<typeof race>>) {
  // One request is one turn, whatever the network does.
  expect(submits).toBe(call === "reply" ? (change === "withdrawn" ? submits : 1) : 0);
  expect(submits).toBeLessThanOrEqual(1);
  if (change === "withdrawn") {
    // The peer went offline. Its viewer still has every grant, so nothing was refused.
    if (!outcome.ok) expect([E.ERR_PEER_OFFLINE, E.ERR_PEER_DISCONNECTED]).toContain(outcome.code);
  } else {
    // The app reads again on the new route by itself, and finds a sent reply by its receipt.
    expect({ call, change, outcome }).toEqual({ call, change, outcome: { ok: true } });
  }
}

const cases = changes.flatMap(change => calls.map(call => ({ change, call })));

// A gateway route needs a gateway, so every pinned case is routed. The property covers direct links.
it.each(cases)("answers one $call across a change of $change", async ({ call, change }) => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), async scheduler =>
    check(call, change, await race(scheduler, true, call, change, "received", false))), { numRuns: 1, seed: 1 });
});

it("preserves the offline result when notified of a withdrawn route before detail arrives", async () => {
  const { backend, owner, viewer } = await network(true);
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  Object.assign(owner.reads, { has: () => true, get: () => {
    received.resolve();
    return release.promise;
  } });
  const detail = backend.readThread(thread);
  await received.promise;
  viewer.routes.delete("owner");
  viewer.engine.refreshNative();
  release.resolve();
  await expect(detail).rejects.toMatchObject({ code: E.ERR_PEER_OFFLINE });
});

it("never reports a route change as lost access, and answers across it", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(), fc.boolean(), fc.constantFrom(...calls), fc.constantFrom(...changes), fc.constantFrom(...moments), fc.boolean(),
    async (scheduler, routed, call, change, moment, notified) =>
      check(call, change, await race(scheduler, routed, call, change, moment, notified)),
  ), { numRuns: dstRunCount(5) });
}, process.env.MBT_RUNS ? 600_000 : undefined);

it("answers a read while a new connection settles through a relay and then a direct link", async () => {
  const graph = await network(true);
  const { backend, owner, viewer } = graph;
  const release = Promise.withResolvers<void>();
  let asked = Promise.withResolvers<void>();
  Object.assign(owner.reads, { has: () => true, get: () => { asked.resolve(); return release.promise; } });
  const pending = backend.readThread(thread);
  for (const path of ["relay", "direct"]) {
    await asked.promise;
    asked = Promise.withResolvers<void>();
    (await graph.alternate(path)).select();
    viewer.engine.refreshNative();
  }
  await asked.promise;
  release.resolve();
  await expect(pending).resolves.toMatchObject({ threadId: "t" });
});

it.each([false, true])("still refuses once the viewer stops trusting the peer mid-read (routed %s)", async routed => {
  const { backend, viewer, owner } = await network(routed);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  Object.assign(owner.reads, { has: () => true, get: () => { started.resolve(); return release.promise; } });
  const pending = backend.readThread(thread);
  await started.promise;
  viewer.untrust("owner");
  release.resolve();
  await expect(pending).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
});
