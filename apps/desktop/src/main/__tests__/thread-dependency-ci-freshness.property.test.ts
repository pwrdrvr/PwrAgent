import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type { ThreadDependencyCondition } from "@pwragent/shared/contracts/thread-dependencies";
import { StateDb } from "../state/state-db";
import { ThreadDependencyStore } from "../state/thread-dependency-store";
import { STALE_CI_ADMISSION, ThreadDependencyCoordinator } from "../app-server/thread-dependency-coordinator";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

/**
 * A "passes CI" prerequisite counts only on a PR status fetched in the last
 * minute, so a wait never fires on a cached green after the head moved.
 *
 * The rules under test:
 * - Safety: when the wait starts its turn, every prerequisite PR's latest
 *   fetch is green and under a minute old.
 * - Liveness: once every PR stays green, the wait fires within a bounded
 *   number of poll cycles, whatever each PR's poll cadence and phase.
 *
 * Before the fix the PR poller fetched each PR on its own cadence (150 s
 * warm, 300 s cold, 4x while the window is hidden). A PR event re-evaluated
 * the wait with only the PR it fetched under a minute old, so an "all" wait
 * over PRs polled out of phase never fired, while its stored evidence showed
 * every prerequisite met.
 *
 * - Honesty: once the poller loses a prerequisite PR (its project paused in
 *   Forge Automation), the wait names it instead of claiming a recheck,
 *   including a PR whose read it asked for just before the pause. Before
 *   that fix the forced read was silently dropped and the dialog showed
 *   "Rechecking" for as long as the pause lasted.
 */

const MINUTE = 60_000;
const TICK = 15_000;
const START = 10_000_000;
const CADENCES = [150_000, 300_000, 600_000, 1_200_000] as const;

type PrModel = {
  cadence: number;
  /** First poll, as a multiple of the tick. */
  phase: number;
  greenAt: number;
  /** A push after green: a new head that is pending until `regreenAt`. */
  push?: { at: number; regreenAt: number };
};

type Scenario = {
  prs: PrModel[];
  /** Forced refreshes that fail before one succeeds. */
  refreshFailures: number;
  mode?: "all" | "any";
  /** The waiting thread is in a turn until then: admission reads busy. */
  busyUntil?: number;
  /** PR watches are held until then (polling off, or the project disallows watches). */
  blockedUntil?: number;
  /** The poller cannot read this PR in [from, until): its project is paused. */
  unreadable?: { index: number; from: number; until: number };
};

const prModel: fc.Arbitrary<PrModel> = fc.record({
  cadence: fc.constantFrom(...CADENCES),
  phase: fc.integer({ min: 0, max: 80 }),
  greenAt: fc.integer({ min: 0, max: 80 }).map((ticks) => ticks * TICK),
  push: fc.option(fc.record({
    after: fc.integer({ min: 1, max: 40 }),
    pending: fc.integer({ min: 1, max: 40 }),
  }), { nil: undefined }),
}).map(({ push, ...rest }) => ({
  ...rest,
  phase: rest.phase % (rest.cadence / TICK),
  ...(push ? { push: { at: rest.greenAt + push.after * TICK, regreenAt: rest.greenAt + (push.after + push.pending) * TICK } } : {}),
}));

const gateTime = fc.option(fc.integer({ min: 1, max: 120 }).map((ticks) => ticks * TICK + 7_000), { nil: undefined });

/** The first poll of a PR that reads it green. */
function firstGreenPoll(model: PrModel): number {
  const first = model.phase * TICK;
  return model.greenAt <= first ? first : first + Math.ceil((model.greenAt - first) / model.cadence) * model.cadence;
}

const scenario: fc.Arbitrary<Scenario> = fc.record({
  prs: fc.array(prModel, { minLength: 2, maxLength: 4, size: "max" }),
  refreshFailures: fc.integer({ min: 0, max: 2 }),
  mode: fc.constantFrom("all" as const, "any" as const),
  busyUntil: gateTime,
  blockedUntil: gateTime,
  // The pause starts after the PR's first green read, so the wait holds a
  // met PR the forced read cannot reach.
  unreadable: fc.option(fc.record({
    index: fc.integer({ min: 0, max: 3 }),
    after: fc.integer({ min: 1, max: 20 }),
    ticks: fc.integer({ min: 20, max: 80 }),
  }), { nil: undefined }),
}).map(({ unreadable, ...value }) => {
  if (!unreadable) return value;
  const index = unreadable.index % value.prs.length;
  const from = firstGreenPoll(value.prs[index]!) + unreadable.after * TICK;
  return { ...value, unreadable: { index, from, until: from + unreadable.ticks * TICK + 7_000 } };
});

const prUrl = (index: number) => `https://github.com/pwrdrvr/trading-system/pull/${30 + index}`;

function truth(model: PrModel, index: number, at: number): PrSummary {
  const pushed = model.push !== undefined && at >= model.push.at;
  const green = pushed ? at >= model.push!.regreenAt : at >= model.greenAt;
  return {
    provider: "github", org: "pwrdrvr", repo: "trading-system", url: prUrl(index), number: 30 + index,
    title: `PR ${index}`, lifecycleState: "open", state: green ? "passing" : "pending",
    checkState: green ? "passing" : "pending", headSha: pushed ? `head-${index}-2` : `head-${index}-1`,
  };
}

let db: StateDb;
let store: ThreadDependencyStore;
let tempDir: string;
let consumers = 0;

beforeEach(() => {
  const temp = createTempStateDb("pwragent-dependency-ci-freshness-");
  tempDir = temp.tempDir;
  db = StateDb.open(temp.dbPath);
  store = new ThreadDependencyStore(db.raw);
});

afterEach(() => { db.close(); removeTempStateDbDir(tempDir); });

async function replay({ prs, refreshFailures, mode = "all", busyUntil, blockedUntil, unreadable }: Scenario): Promise<void> {
  let now = START;
  // Before its first poll a PR is known only from its attachment.
  const fetched = prs.map((model, index) => ({ pr: { ...truth(model, index, -1), headSha: undefined } as PrSummary, fetchedAt: 0 }));
  /** Forced reads the poller made, by PR URL. */
  const forcedReads = new Map<string, number[]>();
  let pendingRefresh: string[] = [];
  let failuresLeft = refreshFailures;
  /** The owner has seen a busy refusal, so it knows the thread is in a turn. */
  let refused = false;
  const submits: { at: number; fetches: typeof fetched }[] = [];
  const consumer = `consumer-${++consumers}`;
  const elapsed = () => now - START;
  const unreadableNow = (index: number) =>
    unreadable?.index === index && elapsed() >= unreadable.from && elapsed() < unreadable.until;
  const agent = new ThreadDependencyCoordinator({
    store,
    now: () => now,
    readThread: async (condition) => {
      const index = Number(condition.threadId.replace("prereq-", ""));
      return { turns: [], prs: Number.isInteger(index) && fetched[index] ? [fetched[index]!] : [] };
    },
    submit: vi.fn(async ({ threadId }) => {
      if (threadId !== consumer) throw new Error(`A previous run's wait fired for ${threadId}`);
      if (busyUntil !== undefined && elapsed() < busyUntil) {
        refused = true;
        return { status: "busy" as const };
      }
      submits.push({ at: now, fetches: fetched.map((entry) => ({ ...entry })) });
      return { status: "started" as const, turnId: "continuation" };
    }),
    changed: async () => undefined,
    hasDeliveryReceipt: (item) => store.hasDeliveryReceipt(item),
    canDispatch: () => blockedUntil === undefined || elapsed() >= blockedUntil,
    describeDispatchBlock: () => "PR watches are paused.",
    refreshPrStatus: ({ check, read }) => {
      // A held wait cannot start a turn, so a forced read would spend forge budget for nothing.
      expect({
        at: elapsed(),
        blocked: blockedUntil !== undefined && elapsed() < blockedUntil,
        busy: refused && busyUntil !== undefined && elapsed() < busyUntil,
      }).toEqual({ at: elapsed(), blocked: false, busy: false });
      // The owner reads only PRs its poller lists; it names the rest, and why.
      const unreadableUrls = check.filter((url) => unreadableNow(prs.findIndex((_, index) => prUrl(index) === url)));
      for (const url of read.filter((entry) => !unreadableUrls.includes(entry))) {
        forcedReads.set(url, [...forcedReads.get(url) ?? [], now]);
        pendingRefresh.push(url);
      }
      return unreadableUrls.map((url) => ({ prUrl: url, reason: "its project is paused in Forge Automation." }));
    },
  });
  const conditions: ThreadDependencyCondition[] = prs.map((_, index) => ({
    backend: "codex", threadId: `prereq-${index}`, when: "ci_passed", prUrl: prUrl(index),
  }));
  const { dependencies: [wait] } = await agent.manage({
    action: "create", backend: "codex", threadId: consumer, conditions, mode, continuation: "Merge the trio.",
  });
  // The dialog shows every prerequisite met: if the wait has not fired, it says why.
  const explained = (label: string) => {
    const shown = agent.active().find((item) => item.id === wait!.id);
    if (!shown || (shown.status !== "waiting" && shown.status !== "ready")) return;
    const met = shown.evidence.filter((entry) => entry.state === "satisfied").length;
    if (mode === "all" ? met < shown.evidence.length : met === 0) return;
    expect({ label, status: shown.status, admission: Boolean(shown.admission) }).toEqual({ label, status: shown.status, admission: true });
    // A PR no read can reach is named, not shown as being rechecked. An
    // "any" wait can still fire on another met PR, so only its sole met PR counts.
    const stuck = unreadable !== undefined && unreadableNow(unreadable.index)
      && shown.evidence[unreadable.index]?.state === "satisfied" && (mode === "all" || met === 1);
    if (stuck) {
      expect({ label, admission: shown.admission }).not.toEqual({ label, admission: STALE_CI_ADMISSION });
      // A held or busy wait names its gate first: no read is asked for then.
      const gated = (blockedUntil !== undefined && elapsed() < blockedUntil)
        || (refused && busyUntil !== undefined && elapsed() < busyUntil);
      if (!gated) {
        expect({ label, admission: shown.admission }).toEqual({ label, admission: expect.stringContaining(
          `#${30 + unreadable.index} is not being checked: its project is paused in Forge Automation.`) });
      }
    }
  };
  const fetch = async (indexes: number[]) => {
    for (const index of indexes) fetched[index] = { pr: truth(prs[index]!, index, elapsed()), fetchedAt: now };
    await agent.handlePrEvent(indexes.map(prUrl));
    explained(`PR event at ${elapsed()}`);
  };
  const stableGreen = prs.map((model) => model.push?.regreenAt ?? model.greenAt);
  const greenFrom = mode === "all" ? Math.max(...stableGreen) : Math.min(...stableGreen);
  const slowest = Math.max(...prs.map((model) => model.cadence));
  const deadline = Math.max(greenFrom, busyUntil ?? 0, blockedUntil ?? 0, unreadable?.until ?? 0)
    + (refreshFailures + 3) * (slowest + MINUTE);
  try {
    for (let step = 0; step * TICK <= deadline && submits.length === 0; step++) {
      now = START + step * TICK;
      // Pausing the project re-evaluates every wait, as the owner does.
      if (unreadable?.from === elapsed()) {
        await agent.handlePrEvent();
        explained(`project paused at ${elapsed()}`);
      }
      const due = prs.flatMap((model, index) => {
        const offset = step * TICK - model.phase * TICK;
        return offset >= 0 && offset % model.cadence === 0 && !unreadableNow(index) ? [index] : [];
      });
      if (due.length) await fetch(due);
      // A forced refresh is one batched read, a second after it is asked for.
      while (pendingRefresh.length && submits.length === 0) {
        const urls = [...new Set(pendingRefresh)];
        pendingRefresh = [];
        if (failuresLeft > 0) {
          failuresLeft--;
          continue;
        }
        now += 1_000;
        await fetch(urls.map((url) => prs.findIndex((_, index) => prUrl(index) === url)).filter((index) => index >= 0));
      }
      // Gates opening deliver their own events, a few seconds into the tick.
      now = START + step * TICK + 7_000;
      if (busyUntil === elapsed()) {
        await agent.handleThreadEvent({ backend: "codex", threadId: consumer }, undefined, true);
        explained(`idle at ${elapsed()}`);
      }
      if (blockedUntil === elapsed()) {
        await agent.handlePrEvent();
        explained(`watches resumed at ${elapsed()}`);
      }
      // Resuming the project re-evaluates every wait, as the owner does.
      if (unreadable?.until === elapsed()) {
        await agent.handlePrEvent();
        explained(`project resumed at ${elapsed()}`);
      }
    }

    // Liveness: a wait whose PRs stay green fires.
    expect({ fired: submits.length, deadline }).toEqual({ fired: 1, deadline });
    // Safety: it fired on fetches that were green and under a minute old.
    const [{ at, fetches }] = submits as [typeof submits[number]];
    const fresh = fetches.map(({ pr, fetchedAt }) => pr.checkState === "passing" && at - fetchedAt <= MINUTE);
    expect({ mode, fresh }).toEqual({ mode, fresh: mode === "all" ? fresh.map(() => true) : fresh.map((value) => value) });
    if (mode === "any") expect(fresh).toContain(true);
    // Budget: a wait forces at most one read of each PR a minute. A PR that
    // could not be read spent no read, so it is asked for again once readable.
    for (const [url, reads] of forcedReads) {
      for (const [index, at] of reads.entries()) {
        if (index > 0) expect({ url, gap: at - reads[index - 1]! >= MINUTE }).toEqual({ url, gap: true });
      }
    }
  } finally {
    // Runs share one store: a wait left waiting must not answer the next run's PR events.
    const left = store.get("codex", consumer, wait!.id);
    if (left?.status === "waiting" || left?.status === "ready") {
      await agent.manage({ action: "cancel", backend: "codex", threadId: consumer, dependencyId: wait!.id });
    }
  }
}

describe("Continue After: passes-CI freshness across several PRs", () => {
  it("fires an all-green wait on three PRs polled out of phase (the reported trading-system wait)", async () => {
    // Shrunk from the live wait: #30, #31 and #32 green, warm and cold
    // cadences, first polls minutes apart. Before the fix it never fired.
    await replay({
      prs: [
        { cadence: 150_000, phase: 0, greenAt: 0 },
        { cadence: 300_000, phase: 4, greenAt: 0 },
        { cadence: 300_000, phase: 12, greenAt: 0 },
      ],
      refreshFailures: 0,
    });
  });

  it("fires two green PRs polled at the same cadence 75 seconds apart", async () => {
    // Each poll finds the other PR's fetch 75 s old: neither is ever fresh together.
    await replay({ prs: [{ cadence: 150_000, phase: 0, greenAt: 0 }, { cadence: 150_000, phase: 5, greenAt: 0 }], refreshFailures: 0 });
  });

  it("retries a forced refresh that failed, on a later poll", async () => {
    await replay({ prs: [{ cadence: 600_000, phase: 0, greenAt: 0 }, { cadence: 600_000, phase: 20, greenAt: 0 }], refreshFailures: 2 });
  });

  it("never fires on a refresh that finds a new pending head", async () => {
    // The second PR was pushed after its first green poll; the forced refresh
    // sees the pending head and the wait keeps waiting until it is green.
    await replay({
      prs: [
        { cadence: 150_000, phase: 0, greenAt: 0 },
        { cadence: 300_000, phase: 2, greenAt: 0, push: { at: 60_000, regreenAt: 900_000 } },
      ],
      refreshFailures: 0,
    });
  });

  it("asks for no forced read while PR watches are paused, and fires once they resume", async () => {
    // Shrunk by the wider model: the first fix re-read both PRs every minute
    // while the wait could not start a turn anyway.
    await replay({
      prs: [{ cadence: 150_000, phase: 0, greenAt: 0 }, { cadence: 150_000, phase: 1, greenAt: 0 }],
      refreshFailures: 0,
      blockedUntil: 157_000,
    });
  });

  it("waits out a busy thread without forced reads, then confirms CI and fires", async () => {
    await replay({
      prs: [{ cadence: 300_000, phase: 0, greenAt: 0 }, { cadence: 300_000, phase: 8, greenAt: 0 }],
      refreshFailures: 0,
      busyUntil: 907_000,
    });
  });

  it("names a PR paused just after its read was asked for, and fires once it resumes", async () => {
    // Shrunk by the several-wait model: #30's read was asked for at 450 s and
    // failed; its project paused at 540 s. The wait counted #30 as asked for
    // and kept saying "Rechecking" until that minute aged out.
    await replay({
      prs: [{ cadence: 150_000, phase: 0, greenAt: 375_000 }, { cadence: 150_000, phase: 1, greenAt: 105_000 }],
      refreshFailures: 1,
      unreadable: { index: 0, from: 465_000, until: 607_000 },
    });
  });

  it("names a PR whose project is paused instead of claiming a recheck, and fires once it resumes", async () => {
    // #30 is green, then its project is paused before #31 turns green: the
    // forced read cannot reach #30. Before the fix the wait said "Rechecking"
    // for the whole pause.
    await replay({
      prs: [{ cadence: 150_000, phase: 0, greenAt: 0 }, { cadence: 150_000, phase: 5, greenAt: 0 }],
      refreshFailures: 0,
      unreadable: { index: 0, from: 15_000, until: 607_000 },
    });
  });

  it("fires within a bounded number of polls and only on fresh green fetches", async () => {
    await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: 5 });
  });
});
