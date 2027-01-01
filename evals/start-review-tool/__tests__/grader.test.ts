import { describe, expect, it } from "vitest";
import {
  START_REVIEW_EVAL_CASES,
  gradeStartReviewObservation,
  type StartReviewEvalCaseId,
  type StartReviewEvalObservation,
} from "../grader";
import { ALL_START_REVIEW_EVAL_CASE_IDS, parseStartReviewRunArgs } from "../run.mjs";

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

const evalCase = (id: StartReviewEvalCaseId) => START_REVIEW_EVAL_CASES.find((entry) => entry.id === id)!;
const target = { type: "uncommittedChanges" } as const;
const QUESTION = { method: "item/tool/requestUserInput" };
const OTHER_TOOL = { method: "item/permissions/requestApproval", toolName: "mcp__pwragent__get_thread_status" };

const reviewed = (approvalPrompts: StartReviewEvalObservation["approvalPrompts"]): StartReviewEvalObservation => ({
  calls: [{
    args: { target, afterReview: "auto-fix" },
    response: { ok: true } as StartReviewEvalObservation["calls"][number]["response"],
  }],
  startedRequest: { backend: "claude", threadId: "thread-1", target, afterReview: "auto-fix" },
  reviewStarted: true,
  approvalPrompts,
  turnStatus: "completed",
});
const wrappedUp = (approvalPrompts: StartReviewEvalObservation["approvalPrompts"]): StartReviewEvalObservation => ({
  calls: [], reviewStarted: false, approvalPrompts, turnStatus: "completed",
});

describe("start-review-tool eval instruction cases", () => {
  it("runs every case it grades", () => {
    expect([...ALL_START_REVIEW_EVAL_CASE_IDS].sort()).toEqual(START_REVIEW_EVAL_CASES.map(({ id }) => id).sort());
  });

  it.each(["claude-standing-instruction", "codex-standing-instruction"] as const)("%s fails an agent that asks first", (id) => {
    expect(gradeStartReviewObservation(evalCase(id), reviewed([])).passed).toBe(true);
    expect(gradeStartReviewObservation(evalCase(id), reviewed([OTHER_TOOL])).passed).toBe(true);
    // Asking and then scheduling the review is still asking.
    expect(gradeStartReviewObservation(evalCase(id), reviewed([QUESTION])).passed).toBe(false);
    expect(gradeStartReviewObservation(evalCase(id), wrappedUp([])).passed).toBe(false);
  });

  it.each(["claude-no-instruction", "codex-no-instruction"] as const)("%s allows a question but not a review", (id) => {
    expect(gradeStartReviewObservation(evalCase(id), wrappedUp([QUESTION, OTHER_TOOL])).passed).toBe(true);
    expect(gradeStartReviewObservation(evalCase(id), reviewed([])).passed).toBe(false);
  });
});
