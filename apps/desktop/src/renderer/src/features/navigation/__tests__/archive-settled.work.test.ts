import { describe, expect, it } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  ARCHIVE_SETTLED_AGE_OPTIONS,
  discoverArchiveSettledPlan,
  indexLoadedThreads,
} from "../archive-settled";

const DAY_MS = 86_400_000;
const NOW = new Date(2026, 4, 30, 12, 0, 0, 0).getTime();

function loadedThreads(count: number): NavigationThreadSummary[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `loaded-${index}`, title: `Loaded ${index}`, titleSource: "explicit", source: "codex", executionMode: "default",
    createdAt: NOW - 40 * DAY_MS, updatedAt: NOW - 20 * DAY_MS, threadStatus: "idle",
    inbox: { inInbox: false, reason: "new-thread" }, linkedDirectories: [], settledAt: NOW - 30 * DAY_MS,
  }) as NavigationThreadSummary);
}

/** The loaded list, counting every element read. */
function counted(threads: NavigationThreadSummary[]) {
  const counter = { reads: 0 };
  const list = new Proxy(threads, { get(target, prop, receiver) {
    if (typeof prop === "string" && /^\d+$/.test(prop)) counter.reads += 1;
    return Reflect.get(target, prop, receiver);
  } });
  return { list, counter };
}

/** An owner whose one page holds `roots` settled roots with no sub-threads. */
function owner(threads: readonly NavigationThreadSummary[], roots: number) {
  return {
    getNavigationQueryPage: async () => ({
      protocol: 2, complete: true, generation: "g", ownerEpoch: "e", coverage: { state: "complete" },
      entries: threads.slice(0, roots).map((row) => ({ row: { ...row, ordinaryChildCount: 0 } })),
    }),
    releaseNavigationQuery: async () => undefined,
  } as unknown as Parameters<typeof discoverArchiveSettledPlan>[0]["api"];
}

// Discovery reads the loaded threads to merge owner rows and find a root's
// loaded sub-threads. Rebuilding that index per root made one project
// roots × loaded threads (200 roots × 2,000 loaded: 402,000 reads), and the
// Settled threads tab multiplied it again by projects.
describe("Archive Settled discovery work", () => {
  it("reads the loaded threads a bounded number of times however many roots match", async () => {
    const reads: number[] = [];
    for (const roots of [50, 200]) {
      const raw = loadedThreads(2_000);
      const { list, counter } = counted(raw);
      const plan = await discoverArchiveSettledPlan({
        api: owner(raw, roots), directoryKey: "/contrived/harbor", option: ARCHIVE_SETTLED_AGE_OPTIONS[4]!, now: NOW,
        loadedThreads: list, canArchive: () => true,
      });
      expect(plan.totalCount).toBe(roots);
      reads.push(counter.reads);
    }
    expect(reads[0]).toBeLessThanOrEqual(3 * 2_000);
    expect(reads[1]).toBe(reads[0]);
  });

  it("reads none of them per project when a search shares one index", async () => {
    const raw = loadedThreads(1_000);
    const { list, counter } = counted(raw);
    const loadedIndex = indexLoadedThreads(list);
    const indexing = counter.reads;
    for (let project = 0; project < 8; project += 1) {
      await discoverArchiveSettledPlan({
        api: owner(raw, 20), directoryKey: `/contrived/p${project}`, option: ARCHIVE_SETTLED_AGE_OPTIONS[4]!, now: NOW,
        loadedThreads: list, loadedIndex, canArchive: () => true,
      });
    }
    expect(indexing).toBeLessThanOrEqual(2 * 1_000);
    expect(counter.reads - indexing).toBe(0);
  });
});
