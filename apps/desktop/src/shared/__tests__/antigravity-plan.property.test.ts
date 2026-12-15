import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  antigravityPlanNeedsAction,
  antigravityPlanRefusal,
  antigravityPlanTierFromSession,
} from "../antigravity-plan";

// Antigravity 1.5.31's own wording, as `agy acp` returns it inside
// `json-rpc error (<code>): …`.
const SELECTION_REQUIRED = "billing plan selection is required; run 'agy login' or launch interactively to select a plan";
const PERSONAL_NOT_ALLOWED = "Personal plans are not allowed for this Google Account. Contact your administrator or choose another plan.";
const projectRefused = (project: string, required: string) =>
  `GCP project ${JSON.stringify(project)} is not permitted by administrator policy (required: ${JSON.stringify(required)})`;

const wrapped = (message: string) => fc.constantFrom(
  message,
  `json-rpc error (-32000): ${message}`,
  `json-rpc error (-32603): authentication failed: ${message}`,
);

// Google Cloud project IDs: 6–30 of [a-z0-9-], letter first, no trailing hyphen.
const projectId = fc.tuple(
  fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz"),
  fc.string({ unit: fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789-"), minLength: 4, maxLength: 28 }),
  fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789"),
).map(([first, middle, last]) => `${first}${middle}${last}`);

describe("Antigravity plan refusals", () => {
  it("names each refusal Antigravity reports, wherever ACP wraps it", () => {
    fc.assert(fc.property(wrapped(SELECTION_REQUIRED), (message) => {
      expect(antigravityPlanRefusal(message)).toEqual({ state: "selection-required" });
    }));
    fc.assert(fc.property(wrapped(PERSONAL_NOT_ALLOWED), (message) => {
      expect(antigravityPlanRefusal(message)).toEqual({ state: "personal-not-allowed" });
    }));
    fc.assert(fc.property(projectId, projectId, fc.boolean(), (used, required, wrap) => {
      const message = projectRefused(used, required);
      expect(antigravityPlanRefusal(wrap ? `json-rpc error (-32000): ${message}` : message))
        .toEqual({ state: "project-not-permitted", requiredProject: required });
    }));
  });

  it("shows a required project only when it is a valid Google Cloud project ID", () => {
    const invalid = fc.oneof(
      fc.string({ maxLength: 40 }).filter((value) => !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u.test(value)),
      fc.constantFrom("Acme-Project", "a", "acme-", "acme project", "acme<b>", "x".repeat(31)),
    );
    fc.assert(fc.property(invalid, (required) => {
      const refusal = antigravityPlanRefusal(
        `GCP project "my-gcp-project" is not permitted by administrator policy (required: "${required.replaceAll("\"", "")}")`,
      );
      expect(refusal?.state).toBe("project-not-permitted");
      if (refusal?.requiredProject !== undefined) {
        expect(refusal.requiredProject).toMatch(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/u);
      }
    }));
  });

  it("leaves every other session error alone", () => {
    for (const message of [
      undefined,
      "",
      "json-rpc error (-32000): Authentication required.",
      "Antigravity could not open an ACP session.",
      "You've reached your Google AI Ultra quota limit.",
      "billing plan selected",
    ]) {
      expect(antigravityPlanRefusal(message)).toBeUndefined();
    }
  });

  it("asks for action exactly for the refusals", () => {
    expect(antigravityPlanNeedsAction(undefined)).toBe(false);
    expect(antigravityPlanNeedsAction({ state: "active", name: "Google AI Ultra", checkedAt: 1 })).toBe(false);
    expect(antigravityPlanNeedsAction({ state: "unreported", checkedAt: 1 })).toBe(false);
    expect(antigravityPlanNeedsAction({ state: "unavailable", checkedAt: 1 })).toBe(false);
    expect(antigravityPlanNeedsAction({ state: "selection-required", checkedAt: 1 })).toBe(true);
    expect(antigravityPlanNeedsAction({ state: "personal-not-allowed", checkedAt: 1 })).toBe(true);
    expect(antigravityPlanNeedsAction({ state: "project-not-permitted", checkedAt: 1 })).toBe(true);
  });
});

describe("Antigravity plan tier from session/new", () => {
  it("reads the tier Antigravity 1.5.31 reports", () => {
    expect(antigravityPlanTierFromSession({
      sessionId: "session",
      _meta: { antigravity: { tier: { name: "Google AI Ultra", id: "g1-ultra-tier", upgradeUri: "" } } },
    })).toEqual({ name: "Google AI Ultra", id: "g1-ultra-tier" });
  });

  it("shows a name only when it is plain display text, and an id only when it is a plain token", () => {
    const name = fc.oneof(fc.string({ maxLength: 100 }), fc.constantFrom("Gemini Enterprise Standard", " Team Premium ", "Ultra\u0000", "Pro‮", "\n"));
    const id = fc.oneof(fc.string({ maxLength: 70 }), fc.constantFrom("ge-standard", "g1.pro_tier", "bad id", undefined, 7));
    fc.assert(fc.property(name, id, (rawName, rawId) => {
      const tier = antigravityPlanTierFromSession({ _meta: { antigravity: { tier: { name: rawName, id: rawId } } } });
      const trimmed = rawName.trim();
      if (!trimmed || trimmed.length > 80 || /\p{C}/u.test(trimmed)) {
        expect(tier).toBeUndefined();
        return;
      }
      expect(tier?.name).toBe(trimmed);
      expect(tier?.id).toBe(typeof rawId === "string" && /^[A-Za-z0-9][\w.-]{0,63}$/u.test(rawId) ? rawId : undefined);
    }));
  });

  it("finds no tier in a session result that has none", () => {
    for (const result of [undefined, null, "session", [], { sessionId: "s" }, { _meta: { antigravity: { tier: "Ultra" } } }, { _meta: { antigravity: [] } }]) {
      expect(antigravityPlanTierFromSession(result)).toBeUndefined();
    }
  });
});
