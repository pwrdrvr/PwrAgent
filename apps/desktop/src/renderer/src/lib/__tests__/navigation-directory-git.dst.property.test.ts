import fc from "fast-check";
import { expect, it } from "vitest";
import { DirectoryGitObservations, directoryGitReadOrder } from "../navigation-directory-git";

// Model the owner's history, independently of the renderer's read tickets.
// Index and configuration replies may finish in any order. A pick's own
// refresh can still echo the baseline from before the folder was created.
async function replay(scheduler: fc.Scheduler, steps: Array<"read" | "pick" | "patch" | "deliver">) {
  const observations = new DirectoryGitObservations();
  const key = "riser";
  let displayed = 0;
  let expected = 0;
  let registration = 0;
  const replies: Promise<void>[] = [];
  for (const [index, step] of steps.entries()) {
    const version = index + 1;
    if (step === "deliver") {
      if (scheduler.count()) await scheduler.waitOne();
    } else if (step === "read") {
      const stale = registration !== 0;
      const order = directoryGitReadOrder();
      replies.push(scheduler.schedule(Promise.resolve(), "directory read").then(() => {
        if (!stale) expected = Math.max(expected, version);
        if (observations.accept(key, order)) displayed = version;
      }));
    } else {
      displayed = expected = version;
      if (step === "patch") {
        observations.patch(key);
      } else {
        registration = version;
        const finish = observations.beginRegistrationRefresh(key);
        replies.push(scheduler.schedule(Promise.resolve(), "registration refresh").then(() => {
          if (registration === version) registration = 0;
          finish();
        }));
      }
    }
    expect(displayed).toBe(expected);
  }
  while (scheduler.count()) {
    await scheduler.waitOne();
    expect(displayed).toBe(expected);
  }
  await Promise.all(replies);
  // A fresh read, including one reporting a real deletion, must win now.
  expect(observations.accept(key, directoryGitReadOrder())).toBe(true);
}

it("rejects an old config both during a registration and after a live update", () =>
  replay(fc.schedulerFor([2, 1, 3]), ["pick", "read", "deliver", "read", "patch"]));

it("keeps the newer read when an older page completes last", () =>
  replay(fc.schedulerFor([2, 1]), ["read", "read"]));

it("uses the latest completed owner observation across delayed page and picker responses", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(),
    fc.array(fc.constantFrom("read", "pick", "patch", "deliver"), { minLength: 1, maxLength: 25 }),
    replay), { numRuns: Number(process.env.MBT_RUNS ?? 20) });
});
