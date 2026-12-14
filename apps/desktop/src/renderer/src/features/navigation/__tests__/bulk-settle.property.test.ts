import fc from "fast-check";
import { expect, it } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { threadSummaryIdentityKey } from "../../../lib/federated-thread-events";
import { bulkSettleTargets } from "../bulk-settle";

/**
 * Settle on a selection keeps Settle's promises for every selected thread:
 *
 * - Afterwards each selected thread that could be settled on its own is in
 *   Settled: its own settle, or a settled ancestor's tray.
 * - No settle is redundant: a thread is never settled inside a tray that is
 *   settled, so Unsettle of the tray's head brings the whole tray back.
 * - Nothing working, and no tray with a working thread in it, is settled;
 *   the menu counts those as left alone.
 * - Unsettle names exactly the selected threads settled now.
 *
 * The model below reads the forest by index, without the helper's code.
 */

const COUNT = 7;
type Scenario = {
  parents: number[];
  settled: boolean[];
  pinned: boolean[];
  working: boolean[];
  offered: boolean[];
  selected: boolean[];
};

const flags = () => fc.array(fc.boolean(), { minLength: COUNT, maxLength: COUNT });
const scenario: fc.Arbitrary<Scenario> = fc.record({
  parents: fc.tuple(...Array.from({ length: COUNT }, (_, index) => fc.integer({ min: -1, max: index - 1 }))),
  settled: flags(),
  pinned: flags(),
  working: flags(),
  offered: flags(),
  selected: flags(),
});

function threadsFor(input: Scenario): NavigationThreadSummary[] {
  return input.parents.map((parent, index): NavigationThreadSummary => ({
    id: `t${index}`, title: `Thread ${index}`, titleSource: "explicit", source: "codex", updatedAt: index,
    inbox: { inInbox: false }, linkedDirectories: [],
    threadStatus: input.working[index] ? "active" : "idle",
    ...(parent >= 0 ? { parentThreadId: `t${parent}`, parentThreadBackend: "codex" as const } : {}),
    ...(input.settled[index] ? { settledAt: 1_000 + index } : {}),
    // A pin wins over a stored settle, and only a root is pinned.
    ...(input.pinned[index] && parent < 0 ? { pinnedRank: String(1024 * (index + 1)) } : {}),
  }));
}

function check(input: Scenario) {
  const threads = threadsFor(input);
  const byKey = new Map(threads.map((thread) => [threadSummaryIdentityKey(thread), thread]));
  const selected = threads.filter((_, index) => input.selected[index]);
  const result = bulkSettleTargets(selected, byKey, (thread) => input.offered[Number(thread.id.slice(1))]!);
  const index = (thread: NavigationThreadSummary) => Number(thread.id.slice(1));

  const settledNow = (i: number) => input.settled[i]! && !(input.pinned[i] && input.parents[i]! < 0);
  const ancestors = (i: number): number[] => input.parents[i]! < 0 ? [] : [input.parents[i]!, ...ancestors(input.parents[i]!)];
  const tray = (i: number): number[] => input.parents.flatMap((_, j) => ancestors(j).includes(i) ? [j] : []);
  const works = (i: number) => [i, ...tray(i)].some((j) => input.working[j]);
  const settle = new Set(result.settle.map(index));
  const unsettle = new Set(result.unsettle.map(index));
  const after = (i: number) => settledNow(i) || settle.has(i) || ancestors(i).some((a) => settle.has(a));
  const inSettledBefore = (i: number) => settledNow(i);
  const inSettledAfter = (i: number) => after(i);
  const unsettledBySelection = (i: number) => settledNow(i) && (unsettle.has(i) || ancestors(i).some((a) => unsettle.has(a)));
  // Could be settled on its own: offered, not settled, nothing in its tray working.
  const eligible = (i: number) => input.selected[i]! && input.offered[i]! && !inSettledBefore(i);

  const label = JSON.stringify({ settle: [...settle], unsettle: result.unsettle.map(index), working: result.working });
  for (let i = 0; i < COUNT; i += 1) {
    if (eligible(i) && !works(i)) expect({ label, thread: i, inSettled: inSettledAfter(i) }).toEqual({ label, thread: i, inSettled: true });
  }
  for (const i of settle) {
    expect({ label, thread: i, selected: input.selected[i], redundant: ancestors(i).some((a) => settle.has(a)), works: works(i) })
      .toEqual({ label, thread: i, selected: true, redundant: false, works: false });
  }
  const selectedSettled = [...Array(COUNT).keys()].filter((i) => input.selected[i] && input.offered[i] && settledNow(i));
  const selectedSettledSet = new Set(selectedSettled);
  expect({ label, unsettle: result.unsettle.map(index).sort() })
    .toEqual({ label, unsettle: selectedSettled.filter((i) => !ancestors(i).some((a) => selectedSettledSet.has(a))) });
  expect({ label, working: result.working })
    .toEqual({ label, working: [...Array(COUNT).keys()].filter((i) => eligible(i) && works(i)).length });
  // Label counts reflect every selected thread affected (including selected
  // sub-threads carried by a selected ancestor's tray), matching Archive.
  expect({ label, settleCount: result.settleCount })
    .toEqual({
      label,
      settleCount: [...Array(COUNT).keys()].filter(
        (i) => input.selected[i] && input.offered[i] && !inSettledBefore(i) && inSettledAfter(i),
      ).length,
    });
  expect({ label, unsettleCount: result.unsettleCount })
    .toEqual({
      label,
      unsettleCount: [...Array(COUNT).keys()].filter(
        (i) => input.selected[i] && input.offered[i] && unsettledBySelection(i),
      ).length,
    });

  // When the owner refuses every tray (it checks sub-threads this window has
  // not loaded), the threads each refusal releases are tried on their own:
  // every eligible idle thread is still tried, once.
  const tried: number[] = [];
  const refuseAll = (thread: NavigationThreadSummary): void => {
    tried.push(index(thread));
    for (const held of result.held.get(threadSummaryIdentityKey(thread)) ?? []) refuseAll(held);
  };
  result.settle.forEach(refuseAll);
  expect({ label, tried: [...tried].sort() })
    .toEqual({ label, tried: [...Array(COUNT).keys()].filter((i) => eligible(i) && !works(i)) });
}

it("settles a parent and its selected sub-thread as one tray", () => {
  // Settling both would leave the sub-thread settled on its own after the
  // parent's Unsettle.
  check({ parents: [-1, 0, -1, -1, -1, -1, -1], settled: Array(COUNT).fill(false), pinned: Array(COUNT).fill(false),
    working: Array(COUNT).fill(false), offered: Array(COUNT).fill(true), selected: [true, true, false, false, false, false, false] });
});

it("tries a held grandchild once when its parent and grandparent are refused", () => {
  check({ parents: [-1, 0, 1, -1, -1, -1, -1], settled: Array(COUNT).fill(false), pinned: Array(COUNT).fill(false),
    working: Array(COUNT).fill(false), offered: Array(COUNT).fill(true), selected: [true, true, true, false, false, false, false] });
});

it("settles an idle sub-thread whose parent works, and leaves the parent", () => {
  check({ parents: [-1, 0, -1, -1, -1, -1, -1], settled: Array(COUNT).fill(false), pinned: Array(COUNT).fill(false),
    working: [true, false, false, false, false, false, false], offered: Array(COUNT).fill(true),
    selected: [true, true, false, false, false, false, false] });
});

it("counts all 7 selected threads when 2 selected parents carry 5 selected sub-threads", () => {
  check({
    parents: [-1, 0, 0, -1, 3, 3, 3],
    settled: Array(COUNT).fill(false),
    pinned: Array(COUNT).fill(false),
    working: Array(COUNT).fill(false),
    offered: Array(COUNT).fill(true),
    selected: Array(COUNT).fill(true),
  });
});

it("counts selected sub-threads inside a selected settled parent's tray for Unsettle", () => {
  check({
    parents: [-1, 0, 0, -1, 3, 3, 3],
    settled: [true, true, true, true, true, true, true],
    pinned: Array(COUNT).fill(false),
    working: Array(COUNT).fill(false),
    offered: Array(COUNT).fill(true),
    selected: Array(COUNT).fill(true),
  });
});

it("resolves parent-child settle and working state even when selected rows are absent from threadsByKey", () => {
  const settledParent: NavigationThreadSummary = {
    id: "sp", title: "Settled Parent", titleSource: "explicit", source: "codex", updatedAt: 1,
    inbox: { inInbox: false }, linkedDirectories: [], threadStatus: "idle", settledAt: 1_000,
  };
  const childOfSettled: NavigationThreadSummary = {
    id: "sc", title: "Settled Child", titleSource: "explicit", source: "codex", updatedAt: 2,
    inbox: { inInbox: false }, linkedDirectories: [], threadStatus: "idle", settledAt: 1_000,
    parentThreadId: "sp", parentThreadBackend: "codex",
  };
  const settledResult = bulkSettleTargets([settledParent, childOfSettled], new Map(), () => true);
  expect({
    settle: settledResult.settle.map((t) => t.id),
    settleCount: settledResult.settleCount,
    unsettle: settledResult.unsettle.map((t) => t.id),
    unsettleCount: settledResult.unsettleCount,
  }).toEqual({ settle: [], settleCount: 0, unsettle: ["sp"], unsettleCount: 2 });

  const idleParent: NavigationThreadSummary = {
    id: "ip", title: "Idle Parent", titleSource: "explicit", source: "codex", updatedAt: 3,
    inbox: { inInbox: false }, linkedDirectories: [], threadStatus: "idle",
  };
  const workingChild: NavigationThreadSummary = {
    id: "wc", title: "Working Child", titleSource: "explicit", source: "codex", updatedAt: 4,
    inbox: { inInbox: false }, linkedDirectories: [], threadStatus: "active",
    parentThreadId: "ip", parentThreadBackend: "codex",
  };
  const workingResult = bulkSettleTargets([idleParent, workingChild], new Map(), () => true);
  expect({
    settle: workingResult.settle.map((t) => t.id),
    settleCount: workingResult.settleCount,
    working: workingResult.working,
  }).toEqual({ settle: [], settleCount: 0, working: 2 });
});

it("stays linear in threadsByKey when threads have unloaded legacy parent links", () => {
  class CountingMap<K, V> extends Map<K, V> {
    iterSteps = 0;
    override *[Symbol.iterator](): MapIterator<[K, V]> {
      for (const entry of super[Symbol.iterator]()) {
        this.iterSteps += 1;
        yield entry;
      }
    }
  }
  const n = 200;
  const byKey = new CountingMap<string, NavigationThreadSummary>();
  const threads: NavigationThreadSummary[] = [];
  for (let i = 0; i < n; i += 1) {
    const thread: NavigationThreadSummary = {
      id: `t${i}`, title: `Thread ${i}`, titleSource: "explicit", source: "codex", updatedAt: i,
      inbox: { inInbox: false }, linkedDirectories: [], threadStatus: "idle",
      ...(i >= 2 ? { parentThreadId: `unloaded-parent-${i}` } : {}),
    };
    threads.push(thread);
    byKey.set(threadSummaryIdentityKey(thread), thread);
  }
  const result = bulkSettleTargets(threads.slice(0, 2), byKey, () => true);
  expect(result.settleCount).toBe(2);
  // Pre-fix O(n^2) fallback scanned 39,800 entries here; linear indexing visits at most 2n.
  expect(byKey.iterSteps).toBeLessThanOrEqual(2 * n);
});

it("does not suppress selected settled children owned by a different instance during bulk Unsettle", () => {
  const remoteRef = (instanceId: string, threadId: string) => ({
    instanceLabel: instanceId,
    peerStatus: "connected" as const,
    capabilities: ["turn_control" as const],
    ref: { backend: "codex" as const, threadId, target: { scope: "remote" as const, instanceId } },
  });
  // Local settled parent -> remote settled child -> local settled grandchild.
  const localParent: NavigationThreadSummary = {
    id: "local-parent", title: "Local Parent", titleSource: "explicit", source: "codex", updatedAt: 3,
    inbox: { inInbox: false }, linkedDirectories: [], threadStatus: "idle", settledAt: 1_000,
  };
  const remoteChild: NavigationThreadSummary = {
    id: "remote-child", title: "Remote Child", titleSource: "explicit", source: "codex", updatedAt: 2,
    inbox: { inInbox: false }, linkedDirectories: [], threadStatus: "idle", settledAt: 1_000,
    parentThreadId: localParent.id, parentThreadBackend: "codex",
    federation: remoteRef("peer-a", "remote-child"),
  };
  const remoteSameOwnerGrandchild: NavigationThreadSummary = {
    id: "remote-grandchild", title: "Remote Grandchild", titleSource: "explicit", source: "codex", updatedAt: 1,
    inbox: { inInbox: false }, linkedDirectories: [], threadStatus: "idle", settledAt: 1_000,
    parentThreadId: remoteChild.id, parentThreadBackend: "codex", parentThreadInstanceId: "peer-a",
    federation: remoteRef("peer-a", "remote-grandchild"),
  };
  const localGrandchildUnderRemote: NavigationThreadSummary = {
    id: "local-grandchild", title: "Local Grandchild", titleSource: "explicit", source: "codex", updatedAt: 1,
    inbox: { inInbox: false }, linkedDirectories: [], threadStatus: "idle", settledAt: 1_000,
    parentThreadId: remoteChild.id, parentThreadBackend: "codex", parentThreadInstanceId: "peer-a",
  };
  const all = [localParent, remoteChild, remoteSameOwnerGrandchild, localGrandchildUnderRemote];
  const byKey = new Map(all.map((thread) => [threadSummaryIdentityKey(thread), thread]));
  const result = bulkSettleTargets(all, byKey, () => true);
  // remoteSameOwnerGrandchild is covered by remoteChild (same owner peer-a),
  // whereas remoteChild and localGrandchildUnderRemote cross an owner boundary
  // and must each receive their own Unsettle request.
  expect(result.unsettle.map((thread) => thread.id)).toEqual([
    "local-parent",
    "remote-child",
    "local-grandchild",
  ]);
  expect(result.unsettleCount).toBe(4);
});

it("keeps Settle's promises for any selection", () => {
  fc.assert(fc.property(scenario, check), { numRuns: Number(process.env.MBT_RUNS ?? 100) });
});
