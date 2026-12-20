import fc from "fast-check";
import { expect, it } from "vitest";
import { TranscriptWorkflowReads } from "../app-server/transcript-workflow";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

it("shares one lookup and returns gates only for an unchanged workflow attempt", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 1, max: 8 }), fc.boolean(), async (scheduler, count, fail) => {
    const url = "https://github.com/example/app/actions/runs/88";
    let attempt = 1;
    let calls = 0;
    const observed: number[] = [];
    const reads = new TranscriptWorkflowReads({
      withCiDeploymentCredential: (work) => work(async (_, request) => {
        calls++;
        await scheduler.schedule(Promise.resolve(), request.path);
        if (request.path.endsWith("/pending_deployments")) {
          if (fail) throw new Error("offline");
          return [{
            environment: { id: attempt, name: "stage" }, current_user_can_approve: true,
            reviewers: [{ type: "User", reviewer: { login: "operator" } }],
          }];
        }
        observed.push(attempt);
        return { id: 88, run_attempt: attempt, status: "waiting", head_sha: "a".repeat(40), repository: { full_name: "example/app" } };
      }, () => scheduler.schedule(Promise.resolve(), "check account")),
    });
    const rerun = scheduler.schedule(Promise.resolve(), "rerun").then(() => { attempt++; });
    const burst = Promise.allSettled(Array.from({ length: count }, (_, i) => reads.read(url + "#" + i)));
    let done = false;
    void Promise.all([burst, rerun]).then(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    expect(calls).toBe(fail ? 2 : 3);
    for (const outcome of await burst) {
      expect(outcome.status).toBe(!fail && observed[0] === observed[1] ? "fulfilled" : "rejected");
      if (outcome.status === "fulfilled") {
        expect(fail).toBe(false);
        expect(outcome.value.deployments[0]?.id).toBe(outcome.value.attempt);
      }
    }
  }), { numRuns: dstRunCount(20) });
});
