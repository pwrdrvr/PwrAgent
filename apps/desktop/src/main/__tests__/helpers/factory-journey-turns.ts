import { expect } from "vitest";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { AppServerThreadReviewEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { FACTORY_PR_LATE_SKILLS } from "@pwragent/shared/factory-workflow";
import type { LaunchReviewPorts } from "../../factory/factory-launch-review-ports";
import type { journeyRepository } from "./factory-journey-project";

type Branch = ReturnType<typeof journeyRepository>["branches"][number];
type Result = NonNullable<Awaited<ReturnType<LaunchReviewPorts["readReview"]>>>;

// Keep the provider transcript across owner restarts. The launch journal, review
// admission, signed range checks and evidence parsing all run in production code.
export function journeyTurns(branches: Branch[], events: string[], exhausted?: string, interrupted?: string) {
  const messages = new Map<string, string>();
  const reviews = new Map<string, Result>();
  let interrupts = interrupted ? 1 : 0;
  const turns: Pick<LaunchReviewPorts, "startTurn" | "readTurn" | "startReview" | "readReview"> = {
    async startTurn(input, { model, reasoningEffort, prompt, repair }) {
      const { threadId, worktreePath } = input;
      const branch = branches.find(item => item.threadId === threadId)!;
      expect(worktreePath).toBe(branch.worktreePath);
      expect(model).toBe("gpt-6.1-terra");
      expect(reasoningEffort).toBe("medium");
      for (const name of FACTORY_PR_LATE_SKILLS) expect(prompt).toContain(name);
      const role = repair ? "repair" : "investigate";
      const turnId = role + "-" + messages.size;
      events.push(threadId + ":" + role);
      if (threadId === interrupted && interrupts-- > 0) return { turnId: "interrupted" };
      const commits: string[] = [];
      const verified: string[] = [];
      const regressions: { name: string; red: string; green: string }[] = [];
      if (!repair) {
        expect(branch.check).toThrow(/empty stock/);
        branch.head = branch.save("module.exports = (n, size = 3) => Math.floor(n / size)\n", "Handle empty stock");
        expect(branch.check).toThrow(/partial box/);
        commits.push(branch.head);
        regressions.push({ name: "empty", red: "1", green: "0" });
      } else if (threadId !== exhausted) {
        expect(branch.check).toThrow(/partial box/);
        branch.head = branch.save(branch.correct, "Count a partial box");
        branch.check();
        commits.push(branch.head);
        regressions.push({ name: "partial", red: "1", green: "2" });
        const review = reviews.get(threadId)!.review!;
        expect(repair.id).toBe(review.id);
        review.status = "handled";
        review.fixedThroughCommit = branch.head;
        const item = review.items[0]!;
        item.status = "addressed";
        item.resolution = { actor: "agent", at: Date.now(), note: "Rounding verified through " + branch.head };
        review.resolution = item.resolution;
        review.updatedAt = review.fixedThroughAt = item.resolution.at;
        verified.push(item.id);
      }
      messages.set(turnId, "FACTORY_EVIDENCE " + JSON.stringify({
        headOid: branch.head, commits, verified, regressions,
        model: { command: "node check.cjs", result: "Compared box counts with boundary cases." },
        simulation: { notApplicable: "The count is synchronous and pure." },
        scaling: { notApplicable: "One arithmetic expression, no iteration." },
      }));
      return { turnId };
    },
    async startReview(input, request) {
      const { threadId, backend, branch, headOid, worktreePath, baseOid } = input;
      events.push(threadId + ":review");
      expect(request).toMatchObject({ threadId, backend, cwd: worktreePath, model: "gpt-6.1-terra", afterReview: "auto-fix",
        reasoningEffort: "medium", reviewBackend: backend,
        runMode: "pwragent-sub-agent", target: { type: "baseBranch", branch: baseOid } });
      const turnId = "review-" + threadId;
      const review: ThreadReview = {
        backend, threadId, origin: "automatic", id: "finding-" + threadId, sourceKey: "managed-review:" + turnId + ":result",
        title: "Review", status: "open", createdAt: 0, updatedAt: 0,
        items: [{ id: "round", status: "open", title: "Count a partial box", createdAt: 0, updatedAt: 0 }],
      };
      const entry = {
        type: "review", id: review.sourceKey, review: "Review", turn: { id: turnId, status: "completed" },
        reviewer: { backend, model: "gpt-6.1-terra", reasoningEffort: "medium" },
        context: { workspacePath: worktreePath, gitBranch: branch, baseBranch: baseOid, headCommit: headOid, baseCommit: baseOid },
        output: { overall_correctness: "patch is incorrect", overall_explanation: "Partial boxes are lost", findings: [{}] },
      } as AppServerThreadReviewEntry;
      reviews.set(threadId, { entry, review });
      return { backend, threadId, turnId, reviewThreadId: "independent-" + threadId };
    },
    readReview: async input => reviews.get(input.threadId),
    readTurn: async (_input, attempt) => attempt.turnId === "interrupted" ? { status: "interrupted", text: "" }
      : ({ status: "completed", text: messages.get(attempt.turnId) }),
  };
  return turns;
}
