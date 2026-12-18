import fc from "fast-check";
import { expect, it } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { readReviewContent } from "@pwragent/shared/review-output";
import { extractThreadReplayFromReadResult } from "../codex-app-server/desktop-client";
import { artifactFromReviewEntry } from "../messaging/core/messaging-artifact-renderer";
import { reviewArtifactForBackendEvent } from "../messaging/core/messaging-backend-event-helpers";
import { completedThreadReview } from "../thread-reviews/thread-review-events";

const shapes = ["complete", "invalid row", "missing verdict", "no usable rows"] as const;
const forms = ["inline", "fenced", "bare", "data.review_output", "reviewOutput"] as const;
type Shape = typeof shapes[number];
type Form = typeof forms[number];

// The provider event is modeled. Compare the owner, thread/read replay and
// messaging projections against the rows we put in the report.
function replay(shape: Shape, form: Form, count = 1, damagedIndex = 0) {
  const rows = Array.from({ length: count }, (_, i) => ({
    title: `Finding ${i}`, body: "Read the } in this string.", priority: 2, confidence_score: 1,
    code_location: { absolute_file_path: "/src/file.ts", line_range: { start: i + 1, end: i + 1 } },
  }));
  const findings: unknown[] = shape === "no usable rows" ? [null] : [...rows];
  if (shape === "invalid row") findings.splice(damagedIndex % (count + 1), 0, null);
  const report = { findings, ...(shape === "missing verdict" ? {} : { overall_correctness: "patch is incorrect" }),
    overall_explanation: "Fix the reported issues." };
  const raw = JSON.stringify(report);
  const formats = {
    "data.review_output": { data: { review_output: report }, review: "Review finished." },
    reviewOutput: { reviewOutput: report },
    inline: { review: `Checked return {}. Report: ${raw}` },
    fenced: { review: ["```json", raw, "```"].join("\n") },
    bare: { review: raw },
  };
  const item = { id: "exit", type: "exitedReviewMode", ...formats[form] };
  const event: AgentEvent = { backend: "codex", notification: { method: "item/completed",
    params: { threadId: "t", turnId: "turn", item } } };
  const live = completedThreadReview(event)?.entry;
  const stored = extractThreadReplayFromReadResult({ thread: { id: "t", turns: [{ id: "turn", items: [item] }] } })
    .entries.find((entry) => entry.type === "review");
  const message = reviewArtifactForBackendEvent(event, 1);
  const expected = shape === "complete" ? "complete" : shape === "no usable rows" ? "failed" : "partial";
  for (const [label, entry] of Object.entries({ live, stored, message })) {
    if (!entry) throw new Error(`Missing ${label} review`);
    const result = readReviewContent(entry);
    const status = result.invalid ? "failed" : result.partialTitle ? "partial" : result.output ? "complete" : "prose";
    expect({ label, status, titles: result.findings.map((row) => row.title) }).toEqual({
      label, status: expected, titles: expected === "failed" ? [] : rows.map((row) => row.title),
    });
  }
  const artifact = artifactFromReviewEntry(message!);
  expect(artifact.title).toContain(expected === "failed" ? "Review failed" : expected === "partial" ? "Partial review" : "Review artifact");
  expect(artifact.markdown).not.toContain('"findings"');
  if (expected !== "failed") {
    for (const row of rows) expect(artifact.markdown).toContain(`/src/file.ts:${row.code_location.line_range.start}`);
    expect(artifact.markdown).toContain("[P2]");
  }
}

it("keeps later siblings when a native structured report has a null row", () => replay("invalid row", "data.review_output"));
it("recovers a structured report without a verdict or a separate text field", () => replay("missing verdict", "reviewOutput"));
it("retains an inline report after incidental braces in narration", () => replay("invalid row", "inline"));
it("delivers priority and source location for a complete JSON report", () => replay("complete", "bare"));
it("agrees on the verdict and actionable rows across provider representations", () => {
  fc.assert(fc.property(fc.constantFrom(...shapes), fc.constantFrom(...forms), fc.integer({ min: 1, max: 5 }),
    fc.nat({ max: 5 }), (shape, form, count, index) => replay(shape, form, count, index)), { numRuns: 5 });
});

it("makes a malformed structured field fail even when the provider also sends a completion sentence", () => {
  const item = { id: "exit", type: "exitedReviewMode", review: "Review finished.", data: { reviewOutput: "unavailable" } };
  const event: AgentEvent = { backend: "codex", notification: { method: "item/completed",
    params: { threadId: "t", turnId: "turn", item } } };
  const entry = completedThreadReview(event)!.entry;
  expect(readReviewContent(entry).invalid).toBe(true);
  expect(artifactFromReviewEntry(reviewArtifactForBackendEvent(event, 1)!).title).toBe("Review failed");
});
