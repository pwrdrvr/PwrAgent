import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import {
  derivePlanReviewStates,
  isPlanProposal,
  PLAN_APPROVAL_TEXT,
  planReviewApproveAction,
  planReviewRequestChangesAction,
  planRevisionText,
  readPlanReplyDecision,
  readPlanReviewRequest,
  type PlanReviewContext,
  type PlanReviewState,
} from "../plan-review";

// Rules (from the plan review card's design):
// - A proposal's state follows the first user reply after it: the approval
//   reply approves it, the revision reply requests changes, any other reply
//   leaves it read-only.
// - With no reply, work after it (activity, review, a newer proposal) leaves
//   it read-only; otherwise it awaits review only while the thread is idle
//   and no other request is waiting.
// - The state reads only the entries, so a live window and a cold replay of
//   the same transcript (different entry ids) draw the same states, and a
//   reply that already landed never changes as the transcript grows.

type Step =
  | { kind: "user"; reply: "approve" | "revise" | "other" }
  | { kind: "assistant" }
  | { kind: "reasoning" }
  | { kind: "checklist" }
  | { kind: "activity" }
  | { kind: "review" }
  | { kind: "proposal" };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant("user" as const), reply: fc.constantFrom("approve" as const, "revise" as const, "other" as const) }),
  fc.constantFrom<Step>(
    { kind: "assistant" },
    { kind: "reasoning" },
    { kind: "checklist" },
    { kind: "activity" },
    { kind: "review" },
    { kind: "proposal" },
  ),
);

/** Builds a transcript the way providers emit one: it opens with a prompt. */
function buildEntries(steps: readonly Step[], idPrefix: string): AppServerThreadEntry[] {
  const entries: AppServerThreadEntry[] = [
    { type: "message", id: `${idPrefix}u0`, role: "user", text: "Plan how to retry uploads." },
  ];
  steps.forEach((step, index) => {
    const id = `${idPrefix}${index}`;
    switch (step.kind) {
      case "user":
        entries.push({
          type: "message",
          id,
          role: "user",
          text: step.reply === "approve"
            ? PLAN_APPROVAL_TEXT
            : step.reply === "revise"
              ? planRevisionText("Keep the budget configurable.")
              : "Let's park this.",
        });
        break;
      case "assistant":
        entries.push({ type: "message", id, role: "assistant", text: "Here is my thinking." });
        break;
      case "reasoning":
        entries.push({ type: "reasoning", id, summary: ["Weighing options"], content: [] } as unknown as AppServerThreadEntry);
        break;
      case "checklist":
        entries.push({ type: "plan", id, steps: [{ step: "Read the worker", status: "completed" }] });
        break;
      case "activity":
        entries.push({ type: "activity", id, summary: "Ran tests", status: "completed", details: [] } as unknown as AppServerThreadEntry);
        break;
      case "review":
        entries.push({ type: "review", id, review: "Looks fine." } as unknown as AppServerThreadEntry);
        break;
      case "proposal":
        entries.push({ type: "plan", id, markdown: `## Plan ${index}\n1. Do it`, steps: [] });
        break;
    }
  });
  return entries;
}

/** Oracle: a direct forward reading of the rules, one proposal at a time. */
function oracle(entries: readonly AppServerThreadEntry[], context: PlanReviewContext): Map<string, PlanReviewState> {
  const states = new Map<string, PlanReviewState>();
  entries.forEach((entry, index) => {
    if (!isPlanProposal(entry)) return;
    const after = entries.slice(index + 1);
    const reply = after.find((next) => next.type === "message" && next.role === "user");
    if (reply && reply.type === "message") {
      const text = reply.text.trim();
      states.set(entry.id, text === PLAN_APPROVAL_TEXT
        ? "approved"
        : text.startsWith("Revise the plan before implementing it:") ? "changes-requested" : "none");
      return;
    }
    const work = after.some((next) => next.type === "activity" || next.type === "review" || isPlanProposal(next));
    if (work) states.set(entry.id, "none");
    else if (context.localReply?.planId === entry.id) states.set(entry.id, context.localReply.decision);
    else states.set(entry.id, context.threadRunning || context.hasPendingRequest ? "none" : "pending");
  });
  return states;
}

const contextArb = fc.record({ threadRunning: fc.boolean(), hasPendingRequest: fc.boolean() });
const stepsArb = fc.array(stepArb, { maxLength: 24, size: "max" });

function orderedStates(entries: readonly AppServerThreadEntry[], states: Map<string, PlanReviewState>) {
  return entries.filter(isPlanProposal).map((entry) => states.get(entry.id));
}

describe("derivePlanReviewStates", () => {
  it("matches the forward oracle", () => {
    fc.assert(fc.property(stepsArb, contextArb, (steps, context) => {
      const entries = buildEntries(steps, "e");
      expect(derivePlanReviewStates(entries, context)).toEqual(oracle(entries, context));
    }));
  });

  it("draws the same states live and on replay, whatever the entry ids", () => {
    fc.assert(fc.property(stepsArb, contextArb, (steps, context) => {
      const live = buildEntries(steps, "live-");
      const replay = buildEntries(steps, "item_");
      expect(orderedStates(live, derivePlanReviewStates(live, context)))
        .toEqual(orderedStates(replay, derivePlanReviewStates(replay, context)));
    }));
  });

  it("never moves a plan the transcript already answered as entries stream in", () => {
    fc.assert(fc.property(stepsArb, contextArb, (steps, context) => {
      const full = buildEntries(steps, "e");
      const finalStates = derivePlanReviewStates(full, context);
      for (let length = 1; length <= full.length; length += 1) {
        const prefix = full.slice(0, length);
        const states = derivePlanReviewStates(prefix, context);
        for (const [id, state] of states) {
          const answered = prefix.slice(prefix.findIndex((entry) => entry.id === id) + 1)
            .some((entry) => entry.type === "message" && entry.role === "user");
          if (answered) expect(finalStates.get(id)).toBe(state);
        }
      }
    }));
  });

  it("asks about at most one plan, the newest proposal, and only while idle", () => {
    fc.assert(fc.property(stepsArb, contextArb, (steps, context) => {
      const entries = buildEntries(steps, "e");
      const pending = [...derivePlanReviewStates(entries, context)].filter(([, state]) => state === "pending");
      expect(pending.length).toBeLessThanOrEqual(1);
      if (pending.length === 1) {
        expect(context.threadRunning || context.hasPendingRequest).toBe(false);
        expect(pending[0][0]).toBe(entries.filter(isPlanProposal).at(-1)?.id);
      }
    }));
  });

  it("lets a sent reply stand in only until the transcript shows one", () => {
    const entries = buildEntries([{ kind: "proposal" }], "e");
    const planId = entries[1].id;
    const localReply = { planId, decision: "approved" as const };
    expect(derivePlanReviewStates(entries, { threadRunning: true, hasPendingRequest: false, localReply }).get(planId))
      .toBe("approved");
    const answered = [...entries, ...buildEntries([{ kind: "user", reply: "other" }], "r").slice(1)];
    expect(derivePlanReviewStates(answered, { threadRunning: true, hasPendingRequest: false, localReply }).get(planId))
      .toBe("none");
  });

  // Shrunk counterexamples from dropping the work-after rule.
  it.each([
    ["a newer proposal", "proposal"],
    ["a review", "review"],
    ["tool activity", "activity"],
  ] as const)("leaves a plan followed by %s read-only", (_name, kind) => {
    const entries = buildEntries([{ kind: "proposal" }, { kind }], "e");
    expect(derivePlanReviewStates(entries, { threadRunning: false, hasPendingRequest: false }).get(entries[1].id))
      .toBe("none");
  });

  it("never reviews a progress checklist", () => {
    const entries = buildEntries([{ kind: "checklist" }], "e");
    expect(derivePlanReviewStates(entries, { threadRunning: false, hasPendingRequest: false }).size).toBe(0);
  });
});

describe("plan replies", () => {
  it("reads back the revision reply for any notes", () => {
    fc.assert(fc.property(fc.string(), (notes) => {
      expect(readPlanReplyDecision(planRevisionText(notes))).toBe("changes-requested");
    }));
    expect(readPlanReplyDecision(PLAN_APPROVAL_TEXT)).toBe("approved");
    expect(readPlanReplyDecision(`  ${PLAN_APPROVAL_TEXT}\n`)).toBe("approved");
    expect(readPlanReplyDecision("Implement the plan. Also add tests.")).toBeUndefined();
  });
});

describe("Grok plan review request", () => {
  const request = (params: Record<string, unknown>) => ({
    method: "item/commandExecution/requestApproval",
    params: { threadId: "t", requestId: "7", ...params },
  });

  it("reads only exit_plan_mode requests, with the plan they carry", () => {
    expect(readPlanReviewRequest(request({ acpMethod: "_x.ai/exit_plan_mode", acpPlanMarkdown: " ## Plan " })))
      .toEqual({ requestId: "7", markdown: "## Plan" });
    expect(readPlanReviewRequest(request({ acpMethod: "_x.ai/exit_plan_mode" }))?.markdown).toBeTruthy();
    expect(readPlanReviewRequest(request({ acpMethod: "session/request_permission" }))).toBeUndefined();
    expect(readPlanReviewRequest(undefined)).toBeUndefined();
  });

  it("answers Approve with accept and Request changes with decline plus trimmed notes", () => {
    expect(planReviewApproveAction().response).toEqual({ decision: "accept" });
    expect(planReviewRequestChangesAction("  Keep it small. ").response)
      .toEqual({ decision: "decline", feedback: "Keep it small." });
  });
});
