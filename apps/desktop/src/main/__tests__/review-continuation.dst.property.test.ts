import fc from "fast-check";
import { expect, it } from "vitest";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import { ReviewAutoFixArming, ReviewAutoFixDispatcher } from "../thread-reviews/review-auto-fix";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const thread = { backend: "codex" as const, threadId: "parent" };

// The provider publishes the result before its terminal. Either can beat
// acknowledgement, and the competing start can be refused at any point.
function replay(competingContinuation = true) {
  const arming = new ReviewAutoFixArming();
  const other = arming.starting(thread, "wait", competingContinuation ? "wrong" : undefined);
  const owner = arming.starting(thread, "auto-fix", "resume");
  const sends: string[] = [];
  const land = () => arming.takeOnCompletion(thread, "result", undefined,
    (text, fix) => sends.push(fix ? text ?? "no continuation" : "missing fix"));
  return {
    sends,
    refuse: () => other.refused(),
    accept: () => owner.accepted("result"),
    land,
    end: () => arming.turnEnded(thread, "result", true),
    archive: () => arming.onThreadArchived(thread),
  };
}

it("keeps early results when an older overlapping start is refused", () => {
  const run = replay();
  run.land();
  run.refuse();
  run.end();
  run.accept();
  expect(run.sends).toEqual(["resume"]);
});

it("does not let an operator wait request swallow an early continuation", () => {
  const run = replay(false);
  run.land();
  run.refuse();
  run.accept();
  run.end();
  expect(run.sends).toEqual(["resume"]);
});

it("does not resurrect an archived review when the thread reopens before acknowledgement", () => {
  const run = replay();
  run.refuse();
  run.land();
  run.archive();
  run.accept();
  run.end();
  expect(run.sends).toEqual([]);
});

it("matches the accepted turn once across competing responses and archive delivery", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.boolean(), async (scheduler, archive, competing) => {
    const run = replay(competing);
    let archived = false;
    let accepted = false;
    let ended = false;
    let expected = false;
    const step = async (label: string, apply: () => void) => {
      await scheduler.schedule(Promise.resolve(), label);
      apply();
      expected ||= accepted && ended && !archived;
      expect(run.sends).toEqual(expected ? ["resume"] : []);
    };
    const steps = [
      step("refuse", run.refuse),
      step("accept", () => { accepted = true; run.accept(); }),
      step("artifact", () => { run.land(); run.land(); })
        .then(() => step("terminal", () => { ended = true; run.end(); run.end(); })),
    ];
    if (archive) steps.push(step("archive", () => { archived = true; run.archive(); }));
    let done = false;
    const result = Promise.all(steps).then(() => undefined, (error: unknown) => error).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    const error = await result;
    if (error) throw error;
  }), { numRuns: dstRunCount(8) });
});

// A completed review's next step has one fate, in every order the owner can
// observe the start, the result, the terminal and the operator's cancel:
// sent once, handed back once because no result came, or cancelled.
it("never loses or repeats a next step", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.boolean(), fc.boolean(),
    async (scheduler, autoFix, reports, cancels) => {
      const arming = new ReviewAutoFixArming();
      const sent: string[] = [];
      const handedBack: string[] = [];
      let cancelled = false;
      arming.onStepUnsent = (_thread, text) => handedBack.push(text);
      const start = arming.starting(thread, autoFix ? "auto-fix" : "wait", "resume");
      const step = async (label: string, apply: () => void) => {
        await scheduler.schedule(Promise.resolve(), label);
        apply();
      };
      const end = () => arming.turnEnded(thread, "result", true);
      const steps = [
        step("accept", () => start.accepted("result")),
        reports
          ? step("artifact", () => {
            arming.takeOnCompletion(thread, "result", undefined, (text) => { if (text) sent.push(text); });
          }).then(() => step("terminal", end))
          : step("terminal", end),
      ];
      if (cancels) {
        steps.push(step("cancel", () => {
          const shown = arming.nextSteps(thread).result !== undefined;
          cancelled = arming.disarm(thread, "result");
          expect(cancelled).toBe(shown);
        }));
      }
      let done = false;
      const result = Promise.all(steps).then(() => undefined, (error: unknown) => error).finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done);
      const error = await result;
      if (error) throw error;
      expect({ sent, handedBack }).toEqual({
        sent: reports && !cancelled ? ["resume"] : [],
        handedBack: !reports && !cancelled ? ["resume"] : [],
      });
      expect(arming.nextSteps(thread)).toEqual({});
    }), { numRuns: dstRunCount(40) });
});

async function archiveWork(size: number) {
  const clock = createSimulatedClock();
  const reviews = new Map<string, ThreadReview>();
  const sends: string[] = [];
  const dispatcher = new ReviewAutoFixDispatcher({
    now: clock.now,
    getReview: (id) => reviews.get(id),
    isThreadArchived: () => false,
    submitTurn: async ({ messageOrigin, input }) => {
      if (!messageOrigin.reviewAutoFix) sends.push(input[0].text);
    },
    submitTurnIfIdle: async () => { throw new Error("unexpected idle admission"); },
    recordRun: () => {},
  });
  try {
    for (let i = 0; i < size; i++) {
      const id = String(i);
      const review: ThreadReview = {
        backend: "codex", threadId: id, id, sourceKey: id, title: "Review", status: "open",
        createdAt: clock.now(), updatedAt: clock.now(),
        items: [{ id, title: "Fix", body: "Details", status: "open", createdAt: clock.now(), updatedAt: clock.now() }],
      };
      reviews.set(id, review);
      await dispatcher.dispatch(id, { thread: review, continuation: id });
    }
    let reads = 0;
    for (let i = 0; i < size; i += 2) {
      dispatcher.onThreadArchived({ backend: "codex", get threadId() { reads++; return String(i); } });
    }
    for (const review of reviews.values()) {
      dispatcher.onFixQueue(review, review.id, "terminal", "turn/completed");
    }
    expect(sends).toEqual([...reviews.keys()].filter((id) => Number(id) % 2 === 1));
    return reads;
  } finally {
    dispatcher.dispose();
    clock.restore();
  }
}

it("bounds archive identity reads independently of unrelated Auto-fix continuations", async () => {
  const reads = [];
  for (const size of [8, 16, 32]) reads.push(await archiveWork(size));
  expect(reads).toEqual([4, 8, 16]);
});
