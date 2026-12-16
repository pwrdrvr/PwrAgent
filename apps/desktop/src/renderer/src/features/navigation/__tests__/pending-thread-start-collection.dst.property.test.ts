import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerPendingThreadStart } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationQueryRequest, NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { createNavigationPageState } from "../../../lib/navigation-query-state";
import { navigationQueryFixture } from "../../../test/navigation-query-fixture";
import {
  applyPendingThreadStartReport,
  expireUncollectedStarts,
  LANDED_START_COLLECTION_GRACE_MS as GRACE,
  pendingThreadStartAwaitingSince,
  pendingThreadStartRows,
  retirePendingThreadStart,
  settledStartingThreadKeys,
  type PendingThreadStart,
  type PendingThreadStartReport,
} from "../pending-thread-starts";
import { selectUnlandedStartingThreads } from "../StartingThreadRow";

/**
 * The window's side of an owner-reported start, under generated delivery
 * schedules and elapsed time: reports interleave across starts, repeat, and
 * race a late `listPendingThreadStarts` snapshot; list reads may or may not
 * contain the thread; the monotonic clock advances in uneven steps.
 *
 * Product promises:
 * - While its owner is still working, a start is drawn exactly once, however
 *   long that takes.
 * - A start is never drawn twice, and a retired start never comes back.
 * - Once the owner has ended a start, it stops showing as starting within
 *   the collection grace, even when its thread lands where this view draws
 *   nothing (a collapsed Unpinned section). This is the 8-hour "Starting"
 *   row the operator saw.
 */

type Visibility = "shown" | "hidden";
type Scenario = { created: boolean; visibility: Visibility; setupReports: number; duplicates: number };

function startOf(index: number): AppServerPendingThreadStart {
  return { startId: `start-${index}`, title: `Start ${index}`, submittedAt: 1_000 + index, backend: "codex",
    workMode: "local", cwd: "/repo/project" };
}

const threadKey = (index: number) => `codex:thread-${index}`;

/** A successful sidebar read of the displayed lens, with or without the thread. */
function lensRead(index: number, containsThread: boolean) {
  const threadId = `thread-${index}`;
  const request: NavigationQueryRequest = { protocol: 2, consumer: "main-sidebar", query: { kind: "lens", lens: "inbox" } };
  const row: NavigationThreadSummary = {
    id: threadId, source: "codex", title: threadId, titleSource: "explicit", linkedDirectories: [], inbox: { inInbox: false },
  };
  const page = navigationQueryFixture(request, { directories: [], threads: containsThread ? [row] : [] });
  return {
    browseMode: "inbox" as const,
    resources: new Map([["lens", { id: "lens", loading: false, restoredFromCache: false,
      state: { ...createNavigationPageState(request), page } }]]),
    acceptedPages: new Map([["lens", page]]),
    loadedRows: new Map(containsThread ? [[threadKey(index), row]] : []),
    archivedThreadKeys: new Set<string>(),
  };
}

const DEFAULT_RUNS = 40;

function dstRunCount(defaultRuns: number): number {
  const count = Math.trunc(Number(process.env.MBT_RUNS));
  return Number.isFinite(count) && count >= 1 ? count : defaultRuns;
}

async function drainSchedulerUntil(scheduler: fc.Scheduler, done: () => boolean, maxSteps = 600): Promise<void> {
  for (let step = 0; step < maxSteps && !done(); step += 1) {
    if (scheduler.count() > 0) await scheduler.waitOne();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  if (!done()) throw new Error(`DST scheduler did not drain after ${maxSteps} steps`);
}

const witnesses = { hiddenExpired: 0, shownCollected: 0, lateReportIgnored: 0 };

/** The window: the same reducers and passes `useThreadNavigation` runs. */
class Window {
  starts: readonly PendingThreadStart[] = [];
  readonly retired = new Set<string>();
  readonly rendered = new Set<string>();
  now = 0;

  report(report: PendingThreadStartReport): void {
    if (this.retired.has(report.start.startId)) witnesses.lateReportIgnored += 1;
    if (report.phase === "ended" && !report.createdThreadId) {
      this.retired.add(report.start.startId);
      this.starts = retirePendingThreadStart(this.starts, report.start.startId);
      return;
    }
    this.starts = applyPendingThreadStartReport(this.starts, report, this.retired, this.now);
    this.collect();
  }

  read(index: number, containsThread: boolean): void {
    if (containsThread) this.rendered.add(threadKey(index));
    const read = lensRead(index, containsThread);
    const entry = this.starts.find(({ start }) => start.startId === startOf(index).startId);
    if (entry?.endedAt !== undefined && entry.createdThreadId
      && settledStartingThreadKeys(new Set([threadKey(index)]), read).size > 0) {
      witnesses.shownCollected += 1;
      this.retired.add(entry.start.startId);
      this.starts = retirePendingThreadStart(this.starts, entry.start.startId);
    }
  }

  /** The grace timer: it fires at each deadline the pass reports. */
  advance(ms: number): void {
    this.now += ms;
    this.collect();
  }

  private collect(): void {
    const { expired } = expireUncollectedStarts(this.starts, pendingThreadStartAwaitingSince, this.now);
    for (const { start } of expired) {
      witnesses.hiddenExpired += 1;
      this.retired.add(start.startId);
    }
    if (expired.length) this.starts = this.starts.filter(({ start }) => !this.retired.has(start.startId));
  }

  drawn(index: number): number {
    const starting = selectUnlandedStartingThreads(pendingThreadStartRows(this.starts, undefined), this.rendered)
      .filter((row) => row.operationId === startOf(index).startId).length;
    return starting + (this.rendered.has(threadKey(index)) ? 1 : 0);
  }
}

const scenarioArbitrary: fc.Arbitrary<Scenario> = fc.record({
  created: fc.boolean(),
  visibility: fc.constantFrom<Visibility>("shown", "hidden"),
  setupReports: fc.nat({ max: 2 }),
  duplicates: fc.nat({ max: 2 }),
});

describe("pending thread start collection under simulated delivery and time", () => {
  it("draws a working start once and never leaves an ended start starting", async () => {
    const numRuns = dstRunCount(DEFAULT_RUNS);
    await fc.assert(fc.asyncProperty(
      fc.array(scenarioArbitrary, { minLength: 1, maxLength: 3 }),
      fc.array(fc.integer({ min: 0, max: 2 * GRACE }), { minLength: 1, maxLength: 6 }),
      fc.scheduler(),
      async (scenarios, ticks, scheduler) => {
        const window = new Window();
        const begun = new Set<number>();
        const ownerEnded = new Set<number>();
        const ownerLanded = new Set<number>();
        const delivered = scenarios.map(() => 0);
        // What the owner holds in memory for `listPendingThreadStarts`.
        const inFlight = new Map<number, PendingThreadStartReport>();
        let pending = 0;
        let failure: unknown;
        const run = (label: string, action: () => void) => {
          pending += 1;
          void scheduler.schedule(Promise.resolve(label), label).then(() => {
            try {
              if (failure === undefined) {
                action();
                check(label);
              }
            } catch (error) {
              failure = error;
            } finally {
              pending -= 1;
            }
          });
        };
        const check = (after: string) => {
          scenarios.forEach((scenario, index) => {
            const drawn = window.drawn(index);
            expect(drawn, `start ${index} drawn at most once after ${after}`).toBeLessThanOrEqual(1);
            if (begun.has(index) && !ownerEnded.has(index)) {
              expect(drawn, `start ${index} is drawn while its owner works, after ${after}`).toBe(1);
            }
            if (!scenario.created && ownerEnded.has(index)) expect(drawn).toBe(0);
          });
        };

        scenarios.forEach((scenario, index) => {
          const reports: PendingThreadStartReport[] = [
            { start: startOf(index), phase: "starting" },
            ...Array.from({ length: scenario.setupReports }, () => ({ start: startOf(index), phase: "setup" as const })),
            ...(scenario.created
              ? [{ start: startOf(index), phase: "landed" as const, createdThreadId: `thread-${index}` },
                { start: startOf(index), phase: "ended" as const, createdThreadId: `thread-${index}` }]
              : [{ start: startOf(index), phase: "ended" as const }]),
          ];
          // The owner emits in order; the window receives each start's live
          // reports in that order, interleaved with other starts.
          const deliver = (at: number) => {
            if (at >= reports.length) return;
            run(`start ${index} ${reports[at]!.phase}`, () => {
              const report = reports[at]!;
              if (report.phase === "ended") {
                ownerEnded.add(index);
                inFlight.delete(index);
              } else inFlight.set(index, report);
              if (report.phase === "landed") ownerLanded.add(index);
              if (report.phase === "starting") begun.add(index);
              window.report(report);
              delivered[index] = at + 1;
              // The window refreshes its lists when a start ends.
              if (report.phase === "ended" && report.createdThreadId) {
                run(`refresh after start ${index} ended`, () => window.read(index, scenario.visibility === "shown"));
              }
              deliver(at + 1);
            });
          };
          deliver(0);
          // A repeat of an earlier report can arrive after the start retires.
          for (let duplicate = 0; duplicate < scenario.duplicates; duplicate += 1) {
            const at = duplicate % reports.length;
            run(`start ${index} repeated ${reports[at]!.phase}`, () => {
              // Only a report already delivered can arrive again.
              if (delivered[index]! > at) window.report(reports[at]!);
            });
          }
          // Sidebar reads: a shown thread appears once the owner has it.
          for (let read = 0; read < 2; read += 1) {
            run(`read ${index}#${read}`, () => window.read(index,
              scenario.created && scenario.visibility === "shown" && ownerLanded.has(index)));
          }
        });
        // A window that opens mid-start reads the owner's in-flight snapshot,
        // and that reply can land after live reports it predates.
        run("snapshot", () => {
          const snapshot = [...inFlight.values()];
          run("snapshot reply", () => { for (const report of snapshot) window.report(report); });
        });
        for (const [at, delta] of ticks.entries()) run(`tick ${at} +${delta}`, () => window.advance(delta));

        await drainSchedulerUntil(scheduler, () => pending === 0);
        if (failure !== undefined) throw failure;

        // Every start is done. After the grace, nothing is left starting.
        window.advance(GRACE);
        scenarios.forEach((scenario, index) => {
          const starting = selectUnlandedStartingThreads(pendingThreadStartRows(window.starts, undefined), window.rendered)
            .filter((row) => row.operationId === startOf(index).startId).length;
          expect(starting, `start ${index} (${JSON.stringify(scenario)}) still starting`).toBe(0);
          expect(window.drawn(index)).toBe(scenario.created && scenario.visibility === "shown" ? 1 : 0);
        });
        expect(window.starts).toEqual([]);
      },
    ), { numRuns });
    // Each promise was exercised, not skipped by generation. A smaller
    // MBT_RUNS override is a smoke run that need not reach every witness.
    if (numRuns >= DEFAULT_RUNS) {
      expect(witnesses.hiddenExpired).toBeGreaterThan(0);
      expect(witnesses.shownCollected).toBeGreaterThan(0);
      expect(witnesses.lateReportIgnored).toBeGreaterThan(0);
    }
  });

  it("regression: a landed start filed in a collapsed section stops starting after the owner ends it", () => {
    // PWR-568 M4 Quinn Timer Lab: created on this machine by a peer agent,
    // landed in Scratch with Unpinned collapsed, and stayed Starting for 8h.
    const window = new Window();
    window.report({ start: startOf(0), phase: "starting" });
    window.report({ start: startOf(0), phase: "landed", createdThreadId: "thread-0" });
    window.report({ start: startOf(0), phase: "ended", createdThreadId: "thread-0" });
    window.read(0, false);
    window.advance(GRACE - 1);
    expect(window.drawn(0)).toBe(1);
    window.advance(1);
    expect(window.drawn(0)).toBe(0);
    window.advance(8 * 60 * 60 * 1000);
    window.report({ start: startOf(0), phase: "landed", createdThreadId: "thread-0" });
    expect(window.drawn(0)).toBe(0);
  });

  it("regression: a start still in setup is held far past the grace", () => {
    const window = new Window();
    window.report({ start: startOf(0), phase: "starting" });
    window.report({ start: startOf(0), phase: "landed", createdThreadId: "thread-0" });
    window.advance(10 * GRACE);
    expect(window.drawn(0)).toBe(1);
  });
});
