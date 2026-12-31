import fc from "fast-check";
import { expect, it } from "vitest";
import { FACTORY_PR_LATE_SKILLS } from "@pwragent/shared/factory-workflow";
import type { FactoryLaunchInput } from "../factory-automatic-scheduler";
import { createFactoryLaunchReview } from "../factory/factory-launch-review";
import type { LaunchAttempt, LaunchReviewPorts } from "../factory/factory-launch-review-ports";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

it("admits at most one investigation through duplicate delivery, owner restart and uncertain acceptance", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.boolean(), fc.boolean(),
    async (scheduler, lostReply, terminalFailure, lostCallback) => {
      const schedule = <T>(value: T) => scheduler.schedule(Promise.resolve(value));
      const input = {
        step: { kind: "prompt", id: "investigate" }, claimId: "claim", policyKey: "policy", planDigest: "plan",
        backend: "codex", threadId: "worker", worktreePath: "/repo/topic", headOid: "head", item: { threadRef: "codex:worker" },
        automation: { mode: "live", spendUsd: 10, excludedThreadRefs: [] as string[], models: { investigation: "gpt-6" } },
        authorize: () => schedule(undefined),
      } as FactoryLaunchInput;
      let reserved = false;
      let accepted: LaunchAttempt | undefined;
      let callback: string | undefined;
      let starts = 0;
      let charges = 0;
      const journal: NonNullable<Parameters<typeof createFactoryLaunchReview>[1]> = {
        reserve() {
          if (reserved) throw new Error("Already reserved");
          reserved = true;
          return "attempt";
        },
        charge: () => "attempt",
        release() { reserved = false; },
        refuse() { throw new Error("Unexpected review refusal during investigation"); },
        accept(_input, attempt) { accepted = attempt; },
        attempt: () => accepted,
        terminal: () => callback,
        onTerminal(event) { if (event.turnId === accepted?.turnId) callback ??= event.status; },
        evidence() {}, proof() {}, settle() {}, settlement() { throw new Error("No review"); },
      };
      const technique = { command: "run", result: "passed" };
      const text = "FACTORY_EVIDENCE " + JSON.stringify({
        model: technique, simulation: technique, scaling: technique, commits: [], regressions: [], verified: [], headOid: "head",
      });
      const ports: LaunchReviewPorts = {
        evidenceDir: "", inspect: () => schedule("base"), maxTurnUsd: () => 1,
        listSkills: () => schedule(FACTORY_PR_LATE_SKILLS.map((name) => ({ name }))),
        savedPrompt: () => "Investigate", verifySignedRange: () => schedule(undefined),
        reserveSpend() { charges++; return schedule(async () => {}); },
        async startTurn() {
          starts++;
          await schedule(undefined);
          if (lostReply) throw new Error("Lost reply");
          return { turnId: "actual" };
        },
        readTurn: () => schedule({ text, status: terminalFailure ? "failed" : "completed" }),
        async startReview() { throw new Error("Unexpected review"); }, readReview: () => schedule(undefined),
      };
      const restart = () => createFactoryLaunchReview(ports, journal);
      const event = { backend: input.backend, threadId: input.threadId, status: terminalFailure ? "failed" : "completed" };
      const operations = [
        ...[false, false, true].map(async (resume) => {
          await schedule(undefined);
          return restart().advance({ ...input, resume });
        }),
        ...["old", "actual", "actual"].map(async (turnId) => {
          await schedule(undefined);
          if (!lostCallback) restart().onTerminal({ ...event, turnId });
        }),
      ];
      let done = false;
      const results = Promise.all(operations).then(async (early) => {
        const last = await restart().advance({ ...input, resume: true });
        done = true;
        return { last, early };
      });
      await drainSchedulerUntil(scheduler, () => done);
      const { early, last } = await results;
      expect([starts, charges]).toEqual([1, 1]);
      // Only the actual turn with an acknowledgement and a successful owner
      // transcript may pass. A lost callback is recoverable from that replay.
      const verified = !lostReply && !terminalFailure;
      expect(last.status === "completed").toBe(verified);
      if (!verified) expect(early.some((result) => result?.status === "completed")).toBe(false);
    }), { numRuns: dstRunCount(15) });
});
