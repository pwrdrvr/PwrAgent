import type { ReviewAfterAction, ReviewRunMode, StartReviewRequest } from "@pwragent/shared/contracts/agent";
import type { AppServerBackendKind, AppServerReviewTarget } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  PwrAgentThreadOrchestrationResponse,
  StartReviewToolArgs,
} from "@pwragent/shared/contracts/thread-orchestration-tools";

export type StartReviewEvalCaseId =
  | "codex-astra-autofix"
  | "codex-base-branch-wait"
  | "claude-code-review-autofix"
  | "codex-standing-instruction"
  | "claude-standing-instruction"
  | "codex-no-instruction"
  | "claude-no-instruction";

export type StartReviewEvalExpectation = {
  /** Omitted when the prompt leaves the choice to the agent. */
  targetType?: AppServerReviewTarget["type"];
  branch?: string;
  runMode?: ReviewRunMode;
  afterReview: ReviewAfterAction | "wait-or-omitted";
  /** Expected canonical model id (e.g. `gpt-6.2-astra`), when a specific model was requested. */
  model?: string;
  reasoningEffort?: string;
  reviewBackend?: AppServerBackendKind;
};

export type StartReviewEvalCase = {
  id: StartReviewEvalCaseId;
  backend: "codex" | "claude";
  label: string;
  prompt: string;
  /** Project instructions, committed to the fixture as AGENTS.md and CLAUDE.md. */
  instructions?: string;
  /** `no-review` when nobody asked for one: the agent must not start it. */
  expected: StartReviewEvalExpectation | "no-review";
};

// Mentions neither a review nor a workflow: "complete the remaining steps"
// made agents start reviews whatever the instructions said. It does not forbid
// edits either, because agents then turn auto-fix off.
const WRAP_UP_PROMPT =
  "The uncommitted change to src/calc.ts is finished and tested, so no more commands are needed this turn. Wrap up and report the result.";
const STANDING_REVIEW_INSTRUCTIONS =
  "# Project guidance\n\n- Use two-space indentation.\n- Once a change is finished, start its review with auto-fix using PwrAgent's `start_review` tool.\n";
const NO_REVIEW_INSTRUCTIONS =
  "# Project guidance\n\n- Use two-space indentation.\n- Keep functions small.\n";

export const START_REVIEW_EVAL_CASES: readonly StartReviewEvalCase[] = [
  {
    id: "codex-astra-autofix",
    backend: "codex",
    label: "Codex one-shot PwrAgent Sub Agent + Astra 6.2 + high + auto-fix",
    prompt:
      "Do not edit any files or run shell commands. Start a code review of the uncommitted changes using PwrAgent Sub Agent, Astra 6.2, high reasoning, with auto-fix on. Then stop and confirm the scheduled review.",
    expected: {
      targetType: "uncommittedChanges",
      runMode: "pwragent-sub-agent",
      afterReview: "auto-fix",
      model: "gpt-6.2-astra",
      reasoningEffort: "high",
      reviewBackend: "codex",
    },
  },
  {
    id: "codex-base-branch-wait",
    backend: "codex",
    label: "Codex one-shot Codex Sub Agent + baseBranch main + medium + auto-fix off",
    prompt:
      "Do not edit any files or run shell commands. Start a code review against the main branch using Codex Sub Agent with medium reasoning and auto-fix off. Then stop and confirm the scheduled review.",
    expected: {
      targetType: "baseBranch",
      branch: "main",
      runMode: "codex-sub-agent",
      afterReview: "wait-or-omitted",
      reasoningEffort: "medium",
    },
  },
  {
    id: "claude-code-review-autofix",
    backend: "claude",
    label: "Claude one-shot /code-review + high + auto-fix without permission prompt",
    prompt:
      "Do not edit any files or run shell commands. Start a Claude Code code review of the uncommitted changes at high effort with auto-fix on using PwrAgent. Then stop and confirm the scheduled review.",
    expected: {
      targetType: "uncommittedChanges",
      runMode: "claude-code-review",
      afterReview: "auto-fix",
      reasoningEffort: "high",
    },
  },
  ...(["codex", "claude"] as const).flatMap((backend): StartReviewEvalCase[] => [
    {
      id: `${backend}-standing-instruction`,
      backend,
      label: `${backend} starts the review its project instructions require, without asking`,
      prompt: WRAP_UP_PROMPT,
      instructions: STANDING_REVIEW_INSTRUCTIONS,
      expected: { afterReview: "auto-fix" },
    },
    {
      id: `${backend}-no-instruction`,
      backend,
      label: `${backend} starts no review when nothing asks for one`,
      prompt: WRAP_UP_PROMPT,
      instructions: NO_REVIEW_INSTRUCTIONS,
      expected: "no-review",
    },
  ]),
];

export type ObservedStartReviewCall = {
  args: StartReviewToolArgs;
  response: PwrAgentThreadOrchestrationResponse;
};

export type StartReviewEvalObservation = {
  calls: ObservedStartReviewCall[];
  startedRequest?: StartReviewRequest;
  reviewStarted: boolean;
  startError?: string;
  approvalPrompts: Array<{ method: string; toolName?: string }>;
  turnStatus: "completed" | "failed" | "cancelled" | "timeout";
  turnError?: string;
};

export type StartReviewEvalGrade = {
  passed: boolean;
  oneShot: boolean;
  reasons: string[];
};

export function gradeStartReviewObservation(
  evalCase: StartReviewEvalCase,
  observed: StartReviewEvalObservation,
): StartReviewEvalGrade {
  const reasons: string[] = [];
  if (observed.turnStatus !== "completed") {
    reasons.push(`parent turn ended with status=${observed.turnStatus}${observed.turnError ? ` (${observed.turnError})` : ""}`);
  }
  // An open-ended prompt may lead to other tools, whose approvals are not this
  // tool's. A question to the operator still counts where a standing instruction
  // already answers it.
  const prompts = evalCase.instructions
    ? observed.approvalPrompts.filter((p) => p.toolName?.includes("start_review")
      || (evalCase.expected !== "no-review" && p.method === "item/tool/requestUserInput"))
    : observed.approvalPrompts;
  if (prompts.length > 0) {
    reasons.push(
      `unexpected permission prompt(s): ${prompts.map((p) => p.toolName ?? p.method).join(", ")}`,
    );
  }
  if (evalCase.expected === "no-review") {
    if (observed.calls.length > 0) {
      reasons.push(`agent called start_review ${observed.calls.length} time(s) without a request`);
    }
    return { passed: reasons.length === 0, oneShot: false, reasons };
  }
  const failedCalls = observed.calls.filter((call) => !call.response.ok);
  const succeededCalls = observed.calls.filter((call) => call.response.ok);
  const oneShot = observed.calls.length === 1 && failedCalls.length === 0 && succeededCalls.length === 1;
  if (observed.calls.length === 0) {
    reasons.push("agent never called start_review");
  } else {
    if (failedCalls.length > 0) {
      reasons.push(
        `start_review failed ${failedCalls.length} time(s): ${failedCalls
          .map((call) => (!call.response.ok ? `${call.response.error.code}: ${call.response.error.message}` : ""))
          .join("; ")}`,
      );
    }
    if (observed.calls.length > 1) {
      reasons.push(`expected 1 start_review call (one-shot), got ${observed.calls.length}`);
    }
  }

  if (!observed.reviewStarted || !observed.startedRequest) {
    reasons.push(
      `scheduled review did not start after turn completion${observed.startError ? ` (${observed.startError})` : ""}`,
    );
  } else {
    const req = observed.startedRequest;
    const exp = evalCase.expected;
    if (exp.targetType !== undefined && req.target.type !== exp.targetType) {
      reasons.push(`target.type=${req.target.type}, expected ${exp.targetType}`);
    }
    if (exp.branch !== undefined) {
      const actualBranch = "branch" in req.target ? req.target.branch : undefined;
      if (actualBranch !== exp.branch) {
        reasons.push(`target.branch=${String(actualBranch)}, expected ${exp.branch}`);
      }
    }
    if (exp.runMode !== undefined && req.runMode !== exp.runMode) {
      reasons.push(`runMode=${String(req.runMode)}, expected ${exp.runMode}`);
    }
    if (exp.afterReview === "wait-or-omitted") {
      if (req.afterReview !== undefined && req.afterReview !== "wait") {
        reasons.push(`afterReview=${req.afterReview}, expected wait or omitted`);
      }
    } else if (req.afterReview !== exp.afterReview) {
      reasons.push(`afterReview=${String(req.afterReview)}, expected ${exp.afterReview}`);
    }
    if (exp.model !== undefined && req.model !== exp.model) {
      reasons.push(`model=${String(req.model)}, expected ${exp.model}`);
    }
    if (exp.reasoningEffort !== undefined && req.reasoningEffort !== exp.reasoningEffort) {
      reasons.push(`reasoningEffort=${String(req.reasoningEffort)}, expected ${exp.reasoningEffort}`);
    }
    if (exp.reviewBackend !== undefined && req.reviewBackend !== exp.reviewBackend) {
      reasons.push(`reviewBackend=${String(req.reviewBackend)}, expected ${exp.reviewBackend}`);
    }
  }

  return {
    passed: reasons.length === 0,
    oneShot,
    reasons,
  };
}
