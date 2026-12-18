import { describe, expect, it } from "vitest";
import {
  START_REVIEW_EVAL_CASES,
  gradeStartReviewObservation,
  type StartReviewEvalObservation,
} from "../grader";
import { parseStartReviewRunArgs } from "../run.mjs";

describe("start-review-tool eval grader", () => {
  const astraCase = START_REVIEW_EVAL_CASES.find((c) => c.id === "codex-astra-autofix")!;

  it("passes when an agent one-shots start_review with all requested options and zero permission prompts", () => {
    const observed: StartReviewEvalObservation = {
      calls: [
        {
          args: {
            runMode: "pwragent-sub-agent",
            model: "Astra 6.2",
            reasoningEffort: "high",
            afterReview: "auto-fix",
            target: { type: "uncommittedChanges" },
          },
          response: {
            ok: true,
            data: {
              backend: "codex",
              threadId: "thread-1",
              pendingReviewId: "pending-1",
              status: "scheduled",
              target: { type: "uncommittedChanges" },
              runMode: "pwragent-sub-agent",
              afterReview: "auto-fix",
              reviewBackend: "codex",
              model: "gpt-6.2-astra",
              reasoningEffort: "high",
              invokingTurnId: "turn-1",
              createdAt: 1_773_000_000_000,
              message: "Review scheduled.",
            },
          },
        },
      ],
      startedRequest: {
        backend: "codex",
        threadId: "thread-1",
        target: { type: "uncommittedChanges" },
        runMode: "pwragent-sub-agent",
        afterReview: "auto-fix",
        reviewBackend: "codex",
        model: "gpt-6.2-astra",
        reasoningEffort: "high",
        delivery: "inline",
      },
      reviewStarted: true,
      approvalPrompts: [],
      turnStatus: "completed",
    };

    expect(gradeStartReviewObservation(astraCase, observed)).toEqual({
      passed: true,
      oneShot: true,
      reasons: [],
    });
  });

  it("fails on retries, permission prompts, or dropped options", () => {
    const observed: StartReviewEvalObservation = {
      calls: [
        {
          args: { target: { type: "uncommittedChanges" }, model: "wrong" },
          response: { ok: false, error: { code: "invalid_arguments", message: "bad model" } },
        },
        {
          args: { target: { type: "uncommittedChanges" }, runMode: "pwragent-sub-agent" },
          response: {
            ok: true,
            data: {
              backend: "codex",
              threadId: "thread-1",
              pendingReviewId: "pending-1",
              status: "scheduled",
              target: { type: "uncommittedChanges" },
              invokingTurnId: "turn-1",
              createdAt: 1_773_000_000_000,
              message: "Review scheduled.",
            },
          },
        },
      ],
      startedRequest: {
        backend: "codex",
        threadId: "thread-1",
        target: { type: "uncommittedChanges" },
        runMode: "pwragent-sub-agent",
        delivery: "inline",
      },
      reviewStarted: true,
      approvalPrompts: [{ method: "item/commandExecution/requestApproval", toolName: "mcp__pwragent__start_review" }],
      turnStatus: "completed",
    };

    const grade = gradeStartReviewObservation(astraCase, observed);
    expect(grade.passed).toBe(false);
    expect(grade.oneShot).toBe(false);
    expect(grade.reasons.join("\n")).toContain("unexpected permission prompt");
    expect(grade.reasons.join("\n")).toContain("start_review failed 1 time");
    expect(grade.reasons.join("\n")).toContain("expected 1 start_review call");
    expect(grade.reasons.join("\n")).toContain("afterReview=undefined, expected auto-fix");
    expect(grade.reasons.join("\n")).toContain("model=undefined, expected gpt-6.2-astra");
  });

  it("parses and strips both --cases <value> and --cases=<value> in run.mjs", () => {
    expect(parseStartReviewRunArgs(["--", "--cases=codex-astra-autofix"])).toEqual({
      caseIds: ["codex-astra-autofix"],
      forwardedArgs: [],
      keepTemp: false,
    });
    expect(
      parseStartReviewRunArgs(["--", "--cases", "codex-astra-autofix,claude-code-review-autofix", "--keep-temp"]),
    ).toEqual({
      caseIds: ["codex-astra-autofix", "claude-code-review-autofix"],
      forwardedArgs: ["--keep-temp"],
      keepTemp: true,
    });
    expect(parseStartReviewRunArgs(["--cases=codex-base-branch-wait", "--timeout-ms=60000"])).toEqual({
      caseIds: ["codex-base-branch-wait"],
      forwardedArgs: ["--timeout-ms=60000"],
      keepTemp: false,
    });
  });
});
