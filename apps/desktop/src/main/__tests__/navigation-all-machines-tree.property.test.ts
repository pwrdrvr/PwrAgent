import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { projectNavigationQuery } from "@pwragent/owner-core/navigation-query-projection";
import type {
  NavigationDirectoryRow,
  NavigationQueryPage,
  NavigationQueryRequest,
  NavigationSnapshot,
  NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { threadSummaryIdentityKey } from "../../renderer/src/lib/federated-thread-events";
import {
  buildAllMachinesPresentationOrder,
  buildPresentedDirectoryChildren,
} from "../../renderer/src/features/navigation/all-machines-presentation-order";
import { createSubthreadTrays } from "../../renderer/src/features/navigation/subthread-trays";
import { ALL_MACHINES_MAX_TRAY_PAGES, AllMachinesNavigationEngine } from "../../renderer/src/features/federation/all-machines-navigation-engine";
import { resolveAllMachinesThreadParents } from "../../renderer/src/features/federation/all-machines-thread-parents";

const NOW = 1_700_000_000_000;
const OWNERS = ["m5", "m2", "m4"] as const;
const LOCAL = OWNERS[0];
const DIRECTORY = "directory:/repo";

type ThreadPlan = {
  owner: number;
  /** Index of another planned thread, on any machine. */
  parent: number | undefined;
  createdAt: number;
  pinned: boolean;
  settled: boolean;
  snoozed: boolean;
  folded: boolean;
};

const planArb: fc.Arbitrary<ThreadPlan[]> = fc.integer({ min: 1, max: 10 }).chain((size) => fc.array(
  fc.record({
    owner: fc.integer({ min: 0, max: OWNERS.length - 1 }),
    parent: fc.option(fc.integer({ min: 0, max: size - 1 }), { nil: undefined, freq: 4 }),
    createdAt: fc.integer({ min: 1, max: 5 }),
    pinned: fc.boolean(),
    settled: fc.boolean(),
    snoozed: fc.boolean(),
    folded: fc.boolean(),
  }),
  { minLength: size, maxLength: size },
));

/** Each owner refuses a loop among its own threads; none can see one that crosses machines. */
function acceptedParents(plans: readonly ThreadPlan[]): (number | undefined)[] {
  const parents: (number | undefined)[] = [];
  plans.forEach((plan, index) => {
    let cursor = plan.parent;
    while (cursor !== undefined && cursor !== index && plans[cursor]!.owner === plan.owner) cursor = parents[cursor];
    parents[index] = cursor === index ? undefined : plan.parent;
  });
  return parents;
}

function buildFleet(plans: readonly ThreadPlan[]) {
  const parents = acceptedParents(plans);
  const rows = plans.map((plan, index): NavigationThreadSummary => {
    const parent = parents[index];
    const parentOwner = parent === undefined ? undefined : plans[parent]!.owner;
    return {
      id: `t${index}`,
      source: "codex",
      title: `Thread ${index}`,
      titleSource: "derived",
      createdAt: plan.createdAt,
      updatedAt: plan.createdAt,
      inbox: { inInbox: false },
      linkedDirectories: [{ id: "repo", kind: "local", label: "repo", path: "/repo" }],
      ...(plan.pinned ? { pinnedRank: `a${index}` } : {}),
      ...(plan.settled && !plan.pinned ? { settledAt: 1 } : {}),
      ...(plan.snoozed ? { snoozedUntil: NOW + 60_000, snoozedAt: 1 } : {}),
      ...(plan.folded ? { subthreadsCollapsed: true } : {}),
      ...(parent !== undefined ? {
        parentThreadId: `t${parent}`,
        parentThreadBackend: "codex" as const,
        ...(parentOwner !== plan.owner ? { parentThreadInstanceId: OWNERS[parentOwner!] } : {}),
      } : {}),
    };
  });
  const keys = plans.map((plan, index) => plan.owner === 0 ? `codex:t${index}` : `remote:${OWNERS[plan.owner]}:codex:t${index}`);
  return { rows, parents, keys };
}

function ownerIndex(threads: NavigationThreadSummary[]): NavigationSnapshot {
  return {
    backend: "all",
    fetchedAt: NOW,
    unchanged: false,
    threads,
    inboxThreadKeys: [],
    directories: [{
      key: DIRECTORY, kind: "directory", label: "repo", path: "/repo",
      threadKeys: threads.map((thread) => `codex:${thread.id}`), needsAttentionCount: 0,
    }],
    launchpadDefaults: { backend: "codex", executionMode: "default" },
  };
}

function directoryRow(total: number): NavigationDirectoryRow {
  return {
    key: DIRECTORY, kind: "directory", label: "repo", path: "/repo",
    repositoryKey: "github.com/example/repo", repositoryKeys: ["github.com/example/repo"],
    counts: { total, active: 0, unread: 0, review: 0 },
    pinnedRootCount: 0, unpinnedRootCount: total, launchpadPresent: false,
  };
}

/** Real engine over each owner's real query projection, paged `pageRows` at a time. */
function openFleet(rows: readonly NavigationThreadSummary[], ownerOf: (row: number) => number, pageRows: number) {
  const indexes = new Map(OWNERS.map((owner, ownerNumber) =>
    [owner as string, ownerIndex(rows.filter((_, row) => ownerOf(row) === ownerNumber))]));
  const directoryReads: NavigationQueryRequest[] = [];
  const engine = new AllMachinesNavigationEngine({
    clock: { now: () => NOW, setTimeout: () => 0, clearTimeout: () => undefined },
    queryPage: async (request): Promise<NavigationQueryPage> => {
      const owner = request.federationTarget?.scope === "remote" ? request.federationTarget.instanceId : LOCAL;
      const index = indexes.get(owner)!;
      const envelope = {
        protocol: 2 as const, queryKey: "q", generation: "g", ownerEpoch: "e", countsRevision: "c",
        coverage: { state: "complete" as const },
        counts: { total: index.threads.length, active: 0, unread: 0, review: 0 },
      };
      if (request.query.kind === "directory-index") {
        return { ...envelope, directories: [directoryRow(index.threads.length)], entries: [], complete: true };
      }
      directoryReads.push(request);
      const { entries } = projectNavigationQuery({ index, request });
      const start = Number(request.cursor ?? 0);
      const end = start + Math.min(pageRows, request.pageSize ?? pageRows);
      return { ...envelope, entries: entries.slice(start, end), complete: end >= entries.length,
        ...(end < entries.length ? { nextCursor: String(end) } : {}) };
    },
  });
  return { engine, directoryReads };
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
}

function draw(engine: AllMachinesNavigationEngine) {
  const { directories, threads, threadParents } = engine.getSnapshot();
  const rowsByKey = new Map(threads.map((thread) => [threadSummaryIdentityKey(thread), thread]));
  const order = buildAllMachinesPresentationOrder({
    directories, lensKeys: [], rowsByKey, threadParents, flatDirectories: false, now: NOW,
  });
  const roots = [...order].filter(([id]) => id !== "lens").flatMap(([, entries]) => entries)
    .filter((entry) => entry.placement.kind === "root").map((entry) => rowsByKey.get(entry.key)!);
  const children = [...buildPresentedDirectoryChildren(order, rowsByKey).values()];
  const childrenByParent = new Map(children.flatMap((directory) => [...directory.childThreadsByParentKey]));
  const counts = new Map(children.flatMap((directory) => [...directory.ordinaryChildCounts]));
  const trays = createSubthreadTrays(childrenByParent, roots);
  const rootKeys = roots.map(threadSummaryIdentityKey);
  return {
    rootKeys,
    drawnKeys: rootKeys.flatMap((key) => [key, ...trays.subtree(key).map(threadSummaryIdentityKey)]),
    parentOf: new Map([...childrenByParent].flatMap(([parent, rows]) =>
      rows.map((row) => [threadSummaryIdentityKey(row), parent] as const))),
    counts,
  };
}

const plan = (owner: number, parent?: number, patch: Partial<ThreadPlan> = {}): ThreadPlan => ({
  owner, parent, createdAt: 1, pinned: false, settled: false, snoozed: false, folded: false, ...patch,
});

describe("All Machines thread tree", () => {
  it("draws every unsettled thread once, under its parent on any machine, with a chevron only over drawn rows", async () => {
    await fc.assert(fc.asyncProperty(planArb, async (plans) => {
      const { rows, parents, keys } = buildFleet(plans);
      const { engine } = openFleet(rows, (row) => plans[row]!.owner, 100);
      engine.setTopology({ instanceId: LOCAL, label: LOCAL }, OWNERS.slice(1).map((id) => ({
        id, label: id, role: "client", status: "connected", capabilities: ["thread_navigation"],
      })));
      await settle();
      const drawn = draw(engine);
      engine.dispose();

      const settled = (index: number) => rows[index]!.settledAt !== undefined;
      const shown = keys.filter((_, index) => !settled(index));
      expect([...drawn.drawnKeys].sort()).toEqual([...shown].sort());

      for (const key of shown) {
        const direct = [...drawn.parentOf.values()].filter((parent) => parent === key).length;
        expect(drawn.counts.get(key)).toBe(direct);
      }

      // Everything outside a loop hangs from the parent it names.
      const inLoop = (index: number) => {
        let cursor = parents[index];
        for (let step = 0; step < plans.length && cursor !== undefined; step += 1) {
          if (cursor === index) return true;
          cursor = parents[cursor];
        }
        return false;
      };
      plans.forEach((entry, index) => {
        const parent = parents[index];
        if (settled(index) || entry.snoozed) return;
        if (parent === undefined || settled(parent)) expect(drawn.parentOf.has(keys[index]!)).toBe(false);
        else if (!inLoop(index)) expect(drawn.parentOf.get(keys[index]!)).toBe(keys[parent]);
      });
    }));
  });

  it("breaks each loop at its oldest thread whatever order the machines answer in", () => {
    fc.assert(fc.property(planArb, fc.nat(), (plans, turn) => {
      const { rows, parents, keys } = buildFleet(plans);
      const stamped = rows.map((row, index): NavigationThreadSummary => plans[index]!.owner === 0 ? row : {
        ...row,
        federation: {
          ref: { backend: "codex", threadId: row.id, target: { scope: "remote", instanceId: OWNERS[plans[index]!.owner]! } },
          instanceLabel: "peer", peerStatus: "connected",
        },
      });
      const resolved = resolveAllMachinesThreadParents(stamped, LOCAL);
      const split = turn % stamped.length;
      expect(new Map(resolveAllMachinesThreadParents([...stamped.slice(split), ...stamped.slice(0, split)], LOCAL)))
        .toEqual(new Map(resolved));

      keys.forEach((key, index) => {
        const seen = new Set([key]);
        for (let cursor = resolved.get(key); cursor; cursor = resolved.get(cursor)) {
          expect(seen.has(cursor)).toBe(false);
          seen.add(cursor);
        }
        const parent = parents[index];
        if (resolved.has(key)) expect(resolved.get(key)).toBe(keys[parent!]);
        else if (parent !== undefined) {
          // Only a loop's oldest member loses its parent.
          for (let cursor = parent; cursor !== index; cursor = parents[cursor]!) {
            expect(plans[cursor]!.createdAt).toBeGreaterThanOrEqual(plans[index]!.createdAt);
          }
        }
      });
    }));
  });

  it("keeps two machines' threads that name each other as parents", async () => {
    const plans = [plan(0, 1, { createdAt: 2 }), plan(1, 0, { createdAt: 1 })];
    const { rows, keys } = buildFleet(plans);
    const { engine } = openFleet(rows, (row) => plans[row]!.owner, 100);
    engine.setTopology({ instanceId: LOCAL, label: LOCAL }, [
      { id: "m2", label: "m2", role: "client", status: "connected", capabilities: ["thread_navigation"] },
    ]);
    await settle();
    const drawn = draw(engine);
    engine.dispose();
    expect(drawn.rootKeys).toEqual([keys[1]]);
    expect(drawn.drawnKeys).toEqual([keys[1], keys[0]]);
  });

  it("reads one page per project again once a project's parents are known", async () => {
    // Three levels, so the first load discloses twice.
    const plans = [plan(0), plan(0, 0), plan(0, 1)];
    const { rows, keys } = buildFleet(plans);
    const { engine, directoryReads } = openFleet(rows, () => 0, 100);
    engine.setTopology({ instanceId: LOCAL, label: LOCAL }, []);
    await settle();
    expect(directoryReads).toHaveLength(3);
    engine.refreshNow();
    await settle();
    expect(directoryReads).toHaveLength(4);
    expect(draw(engine).drawnKeys).toEqual(keys);
    engine.dispose();
  });

  it("follows a project's pages for sub-threads past the first, up to its page limit", async () => {
    const plans = [plan(0), ...Array.from({ length: 30 }, () => plan(0, 0))];
    const { rows } = buildFleet(plans);
    const { engine, directoryReads } = openFleet(rows, () => 0, 10);
    engine.setTopology({ instanceId: LOCAL, label: LOCAL }, []);
    await settle();
    expect(draw(engine).drawnKeys).toHaveLength(31);
    expect(directoryReads).toHaveLength(1 + ALL_MACHINES_MAX_TRAY_PAGES);
    engine.dispose();
  });
});
