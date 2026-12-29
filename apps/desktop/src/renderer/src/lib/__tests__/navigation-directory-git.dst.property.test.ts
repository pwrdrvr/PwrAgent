import fc from "fast-check";
import { expect, it } from "vitest";
import { DirectoryGitObservations, directoryGitReadOrder, withDirectoryGitDetails } from "../navigation-directory-git";

it("keeps a same-branch inventory through upstream failure and clears obsolete sync fields", () => {
  const inventory = { branches: ["main"], baseBranches: ["origin/main"], recentCommits: [] };
  const previous = { ...inventory, currentBranch: "main", ahead: 1 };
  const failed = { currentBranch: "main", syncState: "status-unavailable" as const, statusUnavailableReason: "upstream" };
  const status = withDirectoryGitDetails(failed, previous);
  expect(status).toEqual({ ...inventory, ...failed });
  expect(withDirectoryGitDetails({ currentBranch: "main" }, status)).toEqual({ ...inventory, currentBranch: "main" });
  expect(withDirectoryGitDetails({ currentBranch: "other" }, status)).toEqual({ currentBranch: "other" });
  expect(withDirectoryGitDetails({ ...failed, directoryMissing: true }, status)?.branches).toBeUndefined();
});

it("keeps the newest owner sample across index refreshes regardless of cache age", () => {
  fc.assert(fc.property(fc.array(fc.nat(50), { minLength: 1, maxLength: 20 }), (samples) => {
    const observations = new DirectoryGitObservations();
    const key = "riser";
    let displayed = 25;
    observations.accept(key, directoryGitReadOrder(), displayed);
    for (const fetchedAt of samples) {
      if (observations.accept(key, directoryGitReadOrder(), fetchedAt)) displayed = fetchedAt;
    }
    expect(displayed).toBe(Math.max(25, ...samples));
    observations.resetOwner();
    expect(observations.accept(key, directoryGitReadOrder(), 1)).toBe(true);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 20) });
});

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
