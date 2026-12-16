import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { GROK_ACP_DIALECT } from "../acp/acp-dialects";

// Grok's `_x.ai/exit_plan_mode` answer is `{ outcome, approved?, feedback? }`;
// the request's plan may arrive as `planContent` (what Grok sends) or an older
// name, under either method spelling, key casing, or a wrapped envelope.

const parse = GROK_ACP_DIALECT.parseExitPlanModeRequest!;

describe("Grok exit_plan_mode serialization", () => {
  it("answers accepted with approved, abandoned without, and only non-blank trimmed feedback", () => {
    fc.assert(fc.property(
      fc.constantFrom("accepted" as const, "abandoned" as const),
      fc.option(fc.string(), { nil: undefined }),
      (outcome, feedback) => {
        const request = parse("_x.ai/exit_plan_mode", { sessionId: "s-1", planContent: "Ship it" });
        const response = request!.formatResponse(outcome, feedback) as Record<string, unknown>;
        expect(response.outcome).toBe(outcome);
        if (outcome === "accepted") expect(response.approved).toBe(true);
        else expect(response).not.toHaveProperty("approved");
        const trimmed = feedback?.trim();
        if (trimmed) expect(response.feedback).toBe(trimmed);
        else expect(response).not.toHaveProperty("feedback");
      },
    ));
  });

  it("reads the plan from either method spelling, key casing, field name, and nesting", () => {
    fc.assert(fc.property(
      fc.constantFrom("_x.ai/exit_plan_mode", "x.ai/exit_plan_mode"),
      fc.constantFrom("sessionId", "session_id"),
      fc.constantFrom("planContent", "plan_content", "plan", "summary", "message"),
      fc.boolean(),
      fc.string({ minLength: 1 }).filter((text) => text.trim().length > 0),
      (method, sessionKey, planKey, nested, plan) => {
        const params = { [sessionKey]: "s-9", [planKey]: plan };
        // A wrapped JSON-RPC envelope carries its method beside the params.
        const request = parse(method, nested ? { method, params } : params);
        expect(request?.sessionId).toBe("s-9");
        expect(request?.planMarkdown).toBe(plan.trim());
      },
    ));
  });

  it("prefers planContent, the field Grok sends", () => {
    expect(parse("_x.ai/exit_plan_mode", {
      sessionId: "s", toolCallId: "call-2", planContent: "# Plan", message: "Exit plan mode",
    })).toMatchObject({ toolCallId: "call-2", planMarkdown: "# Plan" });
  });

  it("ignores other methods and a request with no session", () => {
    expect(parse("_x.ai/ask_user_question", { sessionId: "s", planContent: "p" })).toBeUndefined();
    expect(parse("_x.ai/exit_plan_mode", { planContent: "p" })).toBeUndefined();
  });
});
