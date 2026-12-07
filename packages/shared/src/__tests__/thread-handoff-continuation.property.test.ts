import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  boundThreadHandoffInstructions,
  boundThreadHandoffSummary,
  buildMovedThreadLockNote,
  buildThreadHandoffContinuationPrompt,
  distillThreadTranscript,
  looksLikeThreadHandoffSummary,
  THREAD_HANDOFF_DIGEST_MAX_LENGTH,
  THREAD_HANDOFF_INSTRUCTIONS_MAX_LENGTH,
  THREAD_HANDOFF_SUMMARY_MAX_LENGTH,
} from "../thread-handoff-continuation";

const message = fc.record({
  role: fc.constantFrom("user" as const, "assistant" as const),
  text: fc.string({ maxLength: 6_000, size: "large" }),
});

describe("distillThreadTranscript", () => {
  it("never exceeds its budget", () => {
    fc.assert(fc.property(
      fc.array(message, { maxLength: 40, size: "large" }),
      fc.integer({ min: 1, max: THREAD_HANDOFF_DIGEST_MAX_LENGTH }),
      (messages, maxLength) => {
        expect(distillThreadTranscript(messages, maxLength).length).toBeLessThanOrEqual(maxLength);
      },
    ));
  });

  it("keeps the newest message whenever the first request and it fit", () => {
    fc.assert(fc.property(
      fc.array(message, { minLength: 1, maxLength: 40, size: "large" }),
      (messages) => {
        const last = [...messages].reverse().find((candidate) => candidate.text.trim());
        fc.pre(last !== undefined && last.text.trim().length < 2_000);
        const first = messages.find((candidate) => candidate.role === "user" && candidate.text.trim());
        fc.pre(!first || first.text.trim().length < 2_000);
        expect(distillThreadTranscript(messages)).toContain(last!.text.trim());
      },
    ));
  });

  it("keeps the first request ahead of the latest messages", () => {
    const digest = distillThreadTranscript([
      { role: "user", text: "Fix the flaky queue test" },
      { role: "assistant", text: "Looking at queue.ts" },
      { role: "user", text: "Also check the retry path" },
      { role: "assistant", text: "Both fixed; tests pass" },
    ]);
    expect(digest.indexOf("Fix the flaky queue test")).toBeLessThan(digest.indexOf("Both fixed; tests pass"));
    expect(digest).toContain("## First request");
    expect(digest.match(/Fix the flaky queue test/g)).toHaveLength(1);
  });

  it("drops the oldest recent messages first when the budget is tight", () => {
    const long = "x".repeat(3_000);
    const digest = distillThreadTranscript([
      { role: "user", text: "Task" },
      { role: "assistant", text: `old ${long}` },
      { role: "assistant", text: `middle ${long}` },
      { role: "assistant", text: "newest" },
    ], 3_400);
    expect(digest).toContain("newest");
    expect(digest).not.toContain("old x");
  });

  it("names an empty transcript", () => {
    expect(distillThreadTranscript([{ role: "user", text: "   " }])).toBe("The source thread has no messages.");
  });
});

describe("summary and instruction bounds", () => {
  it("caps and trims", () => {
    fc.assert(fc.property(fc.string({ maxLength: 70_000, size: "large" }), (text) => {
      const summary = boundThreadHandoffSummary(text);
      const instructions = boundThreadHandoffInstructions(text);
      if (!text.trim()) {
        expect(summary).toBeUndefined();
        expect(instructions).toBeUndefined();
        return;
      }
      expect(summary!.length).toBeLessThanOrEqual(THREAD_HANDOFF_SUMMARY_MAX_LENGTH);
      expect(instructions!.length).toBeLessThanOrEqual(THREAD_HANDOFF_INSTRUCTIONS_MAX_LENGTH);
    }), { numRuns: 20 });
  });
});

describe("buildThreadHandoffContinuationPrompt", () => {
  it("carries the summary, the branch and the operator's note", () => {
    const prompt = buildThreadHandoffContinuationPrompt({
      sourceMachine: "Laptop",
      sourceBackendLabel: "Codex",
      summary: "## Goal\nShip it",
      summarySource: "agent",
      branch: "fix/queue",
      carriesWorkspace: true,
      instructions: "  Run the e2e suite first.  ",
    });
    expect(prompt).toContain("moved here from Laptop");
    expect(prompt).toContain("on branch fix/queue");
    expect(prompt).toContain("Run the e2e suite first.");
    expect(prompt).toContain("<handoff-summary source=\"agent\" from=\"Codex\">\n## Goal\nShip it\n</handoff-summary>");
  });

  it("omits the workspace sentence and note when there are none", () => {
    const prompt = buildThreadHandoffContinuationPrompt({
      sourceMachine: "Laptop",
      sourceBackendLabel: "Claude",
      summary: "s",
      summarySource: "digest",
      carriesWorkspace: false,
      instructions: " ",
    });
    expect(prompt).not.toContain("uncommitted");
    expect(prompt).not.toContain("Instructions from the operator");
  });
});

it("names where a moved thread continues", () => {
  expect(buildMovedThreadLockNote("Studio", " Fix flaky test ")).toBe("Moved to Studio. Continue in “Fix flaky test” there.");
  expect(buildMovedThreadLockNote("Studio", undefined)).toBe("Moved to Studio. Continue there.");
});

it("distinguishes structured handoff summaries from normal turn completions", () => {
  expect(looksLikeThreadHandoffSummary("## Goal\nMove queue work\n## Next steps\nRun CI")).toBe(true);
  expect(looksLikeThreadHandoffSummary("### Current state\nAlmost done")).toBe(true);
  expect(looksLikeThreadHandoffSummary("Tests pass.")).toBe(false);
  expect(looksLikeThreadHandoffSummary("Finished editing queue.ts.")).toBe(false);
});
