import type { AppServerReviewOutput } from "@pwragent/shared/contracts/normalized-app-server";
import { describe, expect, it } from "vitest";
import {
  formatReviewOutputText,
  parseReviewCouldNotRunText,
  REVIEW_OUTPUT_INSTRUCTIONS,
  REVIEW_OUTPUT_TOOL_INSTRUCTIONS,
  reviewCouldNotRunReasonLabel,
  reviewEntryFindings,
  reviewFieldsFromItem,
  reviewFindingTag,
  withoutRedundantPriorityTag,
} from "../review-output";

type Finding = AppServerReviewOutput["findings"][number];

function finding(title: string, priority?: number): Finding {
  return {
    title,
    body: "The durable record is written after the function returns.",
    confidence_score: 0.9,
    ...(priority === undefined ? {} : { priority }),
    code_location: {
      absolute_file_path: "/repo/src/registry.ts",
      line_range: { start: 17646, end: 17657 },
    },
  };
}

describe("withoutRedundantPriorityTag", () => {
  it("drops a leading tag that repeats the finding's priority", () => {
    expect(withoutRedundantPriorityTag(finding("[P2] Persist provenance", 2)))
      .toMatchObject({ title: "Persist provenance", priority: 2 });
    expect(withoutRedundantPriorityTag(finding(" [p2]  Persist provenance", 2)).title)
      .toBe("Persist provenance");
  });

  it("takes the tag as the priority when the finding has none", () => {
    expect(withoutRedundantPriorityTag(finding("[P0] Data loss on retry")))
      .toMatchObject({ title: "Data loss on retry", priority: 0 });
  });

  it("leaves a tag that contradicts the field, and a title that is only a tag", () => {
    const contradicting = finding("[P1] Persist provenance", 3);
    expect(withoutRedundantPriorityTag(contradicting)).toBe(contradicting);
    const tagOnly = finding("[P2]", 2);
    expect(withoutRedundantPriorityTag(tagOnly)).toBe(tagOnly);
  });

  it("returns an untagged finding unchanged", () => {
    const plain = finding("Persist provenance", 2);
    expect(withoutRedundantPriorityTag(plain)).toBe(plain);
    const midTitle = finding("Handle the [P2] marker in titles", 2);
    expect(withoutRedundantPriorityTag(midTitle)).toBe(midTitle);
  });
});

describe("formatReviewOutputText", () => {
  it("prints a finding's priority once when the reviewer also typed it into the title", () => {
    const text = formatReviewOutputText({
      findings: [finding("[P2] Persist provenance", 2)],
      overall_correctness: "patch is incorrect",
      overall_explanation: "One regression.",
    });

    expect(text).toContain("- [P2] Persist provenance (/repo/src/registry.ts:17646-17657)");
    expect(text).not.toContain("[P2] [P2]");
  });

  it("labels a finding by its category when it has no priority, and otherwise not at all", () => {
    const text = formatReviewOutputText({
      findings: [
        { ...finding("Duplicate CSS rule"), category: "test-coverage" },
        finding("Unlabelled"),
      ],
      overall_correctness: "patch is incorrect",
      overall_explanation: "Two findings.",
    });

    expect(text).toContain("- [Test coverage] Duplicate CSS rule (");
    expect(text).toContain("- Unlabelled (");
    expect(text).not.toContain("P?");
  });
});

describe("reviewFindingTag", () => {
  it("prefers the priority, then the category, then nothing", () => {
    expect(reviewFindingTag({ priority: 1, category: "correctness" })).toBe("P1");
    expect(reviewFindingTag({ category: "simplification" })).toBe("Simplification");
    expect(reviewFindingTag({ category: "  " })).toBeUndefined();
    expect(reviewFindingTag({})).toBeUndefined();
    // Prose in the category field is not a label.
    expect(reviewFindingTag({ category: "x".repeat(41) })).toBeUndefined();
    expect(reviewFindingTag({ category: "two\nlines" })).toBeUndefined();
  });
});

describe("reviewEntryFindings", () => {
  const legacy = (body: string): AppServerReviewOutput => ({
    findings: [{ ...finding("Duplicate CSS rule"), body }],
    overall_correctness: "patch is incorrect",
    overall_explanation: "",
  });

  it("lifts the category a Claude review recorded into the body", () => {
    const [lifted] = reviewEntryFindings({
      output: legacy("Defined twice.\n\nFailure scenario: Drift.\n\nCategory: correctness · Verdict: CONFIRMED"),
      review: "",
      reviewer: { backend: "claude" },
    });
    expect(lifted).toMatchObject({
      category: "correctness",
      body: "Defined twice.\n\nFailure scenario: Drift.\n\nVerdict: CONFIRMED",
    });

    const [categoryOnly] = reviewEntryFindings({
      output: legacy("Failure scenario: Drift.\n\nCategory: simplification"),
      review: "",
      reviewer: { backend: "claude" },
    });
    expect(categoryOnly).toMatchObject({ category: "simplification", body: "Failure scenario: Drift." });

    const [spaced] = reviewEntryFindings({
      output: legacy("Failure scenario: Drift.\n\nCategory: test coverage"),
      review: "",
      reviewer: { backend: "claude" },
    });
    expect(spaced).toMatchObject({ category: "test coverage", body: "Failure scenario: Drift." });
  });

  it("leaves other reviewers' bodies alone", () => {
    const body = "Failure scenario: Drift.\n\nCategory: correctness";
    const [kept] = reviewEntryFindings({ output: legacy(body), review: "", reviewer: { backend: "codex" } });
    expect(kept.body).toBe(body);
    expect(kept.category).toBeUndefined();
  });
});

describe("REVIEW_OUTPUT_INSTRUCTIONS", () => {
  it("defines the strict JSON output contract and P0-P3 calibration rubric", () => {
    expect(REVIEW_OUTPUT_INSTRUCTIONS).toContain("Return only one JSON object");
    expect(REVIEW_OUTPUT_INSTRUCTIONS).toContain('"patch is correct"');
    expect(REVIEW_OUTPUT_INSTRUCTIONS).toContain('"patch is incorrect"');
    expect(REVIEW_OUTPUT_INSTRUCTIONS).toContain("Do not wrap the JSON in Markdown fences");
    expect(REVIEW_OUTPUT_INSTRUCTIONS).toMatch(/0 \(P0\):/);
    expect(REVIEW_OUTPUT_INSTRUCTIONS).toMatch(/1 \(P1\):/);
    expect(REVIEW_OUTPUT_INSTRUCTIONS).toMatch(/2 \(P2\):/);
    expect(REVIEW_OUTPUT_INSTRUCTIONS).toMatch(/3 \(P3\):/);
    expect(REVIEW_OUTPUT_INSTRUCTIONS).toContain("Put the numeric priority in the priority field");
  });
});

describe("parseReviewCouldNotRunText", () => {
  it("reads a could-not-run report from the final text, after prose or in a fence", () => {
    expect(parseReviewCouldNotRunText(
      'The sandbox stopped me.\n```json\n{"status":"could_not_run","reason":"sandbox","explanation":" git diff was blocked. "}\n```',
    )).toEqual({ reason: "sandbox", explanation: "git diff was blocked." });
  });

  it("files an unknown reason under other, and needs an explanation", () => {
    expect(parseReviewCouldNotRunText('{"status":"could_not_run","reason":"tired","explanation":"No network."}'))
      .toEqual({ reason: "other", explanation: "No network." });
    expect(parseReviewCouldNotRunText('{"status":"could_not_run","reason":"sandbox","explanation":"  "}'))
      .toBeUndefined();
  });

  it("ignores reviews and objects that do not say could_not_run", () => {
    expect(parseReviewCouldNotRunText(JSON.stringify({
      findings: [], overall_correctness: "patch is correct", overall_explanation: "Fine.",
    }))).toBeUndefined();
    expect(parseReviewCouldNotRunText('{"status":"completed","explanation":"Done."}')).toBeUndefined();
    expect(parseReviewCouldNotRunText("No JSON here.")).toBeUndefined();
    expect(parseReviewCouldNotRunText(undefined)).toBeUndefined();
  });

  // Rule: a report is read to its own closing brace, so text around it,
  // braces included, neither hides it nor stands in for it.
  it("reads a report followed by prose with braces, or after another object", () => {
    const sandbox = { reason: "sandbox", explanation: "git diff was blocked." };
    expect(parseReviewCouldNotRunText(
      '{"status":"could_not_run","reason":"sandbox","explanation":"git diff was blocked."}\nI tried `git diff ${BASE}`.',
    )).toEqual(sandbox);
    expect(parseReviewCouldNotRunText(
      '{"reason":"first attempt"} then\n{"status":"could_not_run","reason":"sandbox","explanation":"git diff was blocked."}',
    )).toEqual(sandbox);
    expect(parseReviewCouldNotRunText(
      '{"status":"could_not_run","reason":"sandbox","explanation":"a } in {braces} and \\"quotes\\"."} {',
    )).toEqual({ reason: "sandbox", explanation: 'a } in {braces} and "quotes".' });
  });
});

describe("could-not-run review items", () => {
  it("restores the report from a published item, including a reply with no verdict", () => {
    const couldNotRun = { reason: "no_verdict", explanation: "I could not read the diff." };
    expect(reviewFieldsFromItem({ data: { couldNotRun } }, "Review could not run: I could not read the diff."))
      .toEqual({ review: "Review could not run: I could not read the diff.", couldNotRun });
  });

  it("names each reason for the card", () => {
    expect(reviewCouldNotRunReasonLabel("sandbox")).toBe("Blocked by sandbox");
    expect(reviewCouldNotRunReasonLabel("no_verdict")).toBe("No verdict");
  });

  it("tells reviewers to report a review they cannot run instead of answering in prose", () => {
    expect(REVIEW_OUTPUT_INSTRUCTIONS).toContain('"status":"could_not_run"');
    expect(REVIEW_OUTPUT_TOOL_INSTRUCTIONS).toContain('status: "could_not_run"');
    for (const reason of ["access_denied", "sandbox", "missing_context", "other"]) {
      expect(REVIEW_OUTPUT_TOOL_INSTRUCTIONS).toContain(reason);
    }
  });
});
