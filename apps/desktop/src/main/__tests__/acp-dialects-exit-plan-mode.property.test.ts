import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { GROK_ACP_DIALECT } from "../acp/acp-dialects";

// Grok's `_x.ai/exit_plan_mode` answer goes back as
// `{ outcome, approved, feedback? }`; the request's plan may arrive under
// either method spelling, key casing, or a wrapped envelope.

const parse = GROK_ACP_DIALECT.parseExitPlanModeRequest!;

describe("Grok exit_plan_mode serialization", () => {
  it("answers with the decision and only non-blank, trimmed feedback", () => {
    fc.assert(fc.property(fc.boolean(), fc.option(fc.string(), { nil: undefined }), (approved, feedback) => {
      const request = parse("_x.ai/exit_plan_mode", { sessionId: "s-1", plan: "Ship it" });
      const response = request!.formatResponse(approved, feedback) as Record<string, unknown>;
      expect(response.approved).toBe(approved);
      expect(response.outcome).toBe(approved ? "accepted" : "rejected");
      const trimmed = feedback?.trim();
      if (trimmed) expect(response.feedback).toBe(trimmed);
      else expect(response).not.toHaveProperty("feedback");
    }));
  });

  it("reads the plan from either method spelling, key casing, and nesting", () => {
    fc.assert(fc.property(
      fc.constantFrom("_x.ai/exit_plan_mode", "x.ai/exit_plan_mode"),
      fc.constantFrom("sessionId", "session_id"),
      fc.constantFrom("plan", "summary", "message"),
      fc.boolean(),
      fc.string({ minLength: 1 }).filter((text) => text.trim().length > 0),
      (method, sessionKey, planKey, nested, plan) => {
        const params = { [sessionKey]: "s-9", [planKey]: plan };
        // A wrapped JSON-RPC envelope carries its method beside the params.
        const request = parse(method, nested ? { method, params } : params);
        expect(request?.sessionId).toBe("s-9");
        expect(request?.planSummary).toBe(plan.trim());
      },
    ));
  });

  it("ignores other methods and a request with no session", () => {
    expect(parse("_x.ai/ask_user_question", { sessionId: "s", plan: "p" })).toBeUndefined();
    expect(parse("_x.ai/exit_plan_mode", { plan: "p" })).toBeUndefined();
  });
});
