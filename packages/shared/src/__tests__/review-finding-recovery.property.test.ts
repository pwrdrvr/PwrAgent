import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { readReviewContent } from "../review-output";

function finding(title: string) {
  return JSON.stringify({
    title, body: `Body with ${title}, brackets ]} and a quote ".`, confidence_score: 1,
    code_location: { absolute_file_path: "/repo/a.ts", line_range: { start: 70, end: 71 } },
  });
}

it("recovers exactly the independently valid siblings, including those after the damaged row", () => {
  const titles = fc.array(fc.string().map((text) => `Issue ${text}`), { maxLength: 6, size: "max" });
  fc.assert(fc.property(titles, titles, fc.boolean(), (before, after, truncated) => {
    const damaged = finding("Lost update").replace('"start":70', '"start":7 + 63');
    const rows = [...before.map(finding), damaged, ...after.map(finding)];
    const review = '{"other":{"findings":[]},"findings":[' + rows.join(",")
      + (truncated ? ',{"title":"unfinished' : '],"overall_correctness":"patch is correct"}');
    const result = readReviewContent({ review });
    expect(result.findings.map((item) => item.title)).toEqual([...before, ...after]);
    expect(result.explanation).toContain("Lost update");
    expect(result.explanation).toContain("Invalid line location");
    expect(result.partialTitle).toContain("1 damaged finding");
    expect(result.output).toBeUndefined();
  }));
});

it("stops before apparent findings inside an unterminated string", () => {
  const review = '{"findings":[' + finding("Keep") + ',{"body":"unterminated\n},' + finding("Ambiguous") + ']}';
  const result = readReviewContent({ review });
  expect(result.findings.map((item) => item.title)).toEqual(["Keep"]);
  expect(result.explanation).toContain("could not be read to the end");
  expect(result.output).toBeUndefined();
});

it("retains evidence without a verdict when the only finding has a damaged location", () => {
  const review = '{"findings":[' + finding("Only").replace('"end":71', '"end":7 + 64') + ']}';
  const result = readReviewContent({ review });
  expect(result.partialTitle).toBe("Partial review · 0 validated findings, 1 damaged finding");
  expect(result.findings).toEqual([]);
  expect(result.explanation).toContain("Invalid line location");
  expect(result.output).toBeUndefined();
});

it("parses each verified row once during recovery", () => {
  const rows = Array.from({ length: 8 }, (_, i) => finding(`Row ${i}`));
  rows[3] = rows[3]!.replace('"start":70', '"start":7 + 63');
  const review = '{"findings":[' + rows.join(",") + "]}";
  const parse = vi.spyOn(JSON, "parse");
  try {
    const recovered = readReviewContent({ review });
    const inputs = parse.mock.calls.map(([text]) => text);
    expect(recovered.findings).toHaveLength(7);
    expect(inputs.filter((text) => text === review)).toHaveLength(1);
    for (const row of rows) expect(inputs.filter((text) => text === row)).toHaveLength(1);
    expect(inputs.reduce((length, text) => length + text.length, 0)).toBeLessThan(review.length * 3);
  } finally {
    parse.mockRestore();
  }
});

it("keeps a complete quoted clean report inside a native plain finding", () => {
  const example = '{"findings":[],"overall_correctness":"patch is correct","overall_explanation":"Example only."}';
  const review = "Found a regression.\n\nReview comments:\n- [P1] Reject invalid reports — /repo/a.ts:70\n  For example:\n" + example;
  const result = readReviewContent({ review });
  expect(result.output).toBeUndefined();
  expect(result.findings.map((item) => item.title)).toEqual(["Reject invalid reports"]);
  expect(result.findings[0]?.body).toContain(example);
});

it("retains a valid finding with an explicitly null priority", () => {
  const row = { ...JSON.parse(finding("Unranked")), priority: null };
  const review = JSON.stringify({ findings: [row], overall_correctness: "patch is incorrect", overall_explanation: "Fix it." });
  const result = readReviewContent({ review });
  expect(result.output?.findings).toHaveLength(1);
  expect(result.findings[0]).not.toHaveProperty("priority");
});

it("recovers a sibling after an invalid escape in a closed string", () => {
  const broken = finding("Damaged").replace("Body with", String.raw`Body with \q`);
  const result = readReviewContent({ review: '{"findings":[' + broken + "," + finding("Keep") + "]}" });
  expect(result.partialTitle).toBe("Partial review · 1 validated finding, 1 damaged finding");
  expect(result.findings.map((item) => item.title)).toEqual(["Keep"]);
});

it("starts recovery at the narrated report after a code fragment containing braces", () => {
  const result = readReviewContent({ review: 'I examined return {}.\n{"findings":['
    + finding("Damaged").replace('"start":70', '"start":7 + 63') + "," + finding("Keep") + "]}" });
  expect(result.findings.map((item) => item.title)).toEqual(["Keep"]);
  expect(result.partialTitle).toContain("1 damaged finding");
});

it("validates recovered locations on the file owner's platform", () => {
  const paths = ["/repo/file", "C:\\repo\\file", "\\\\server\\share\\file", "src/main.ts", "C:file", "\\file"];
  const rows = paths.map((path, i) => {
    const row = JSON.parse(finding(`Issue ${i}`));
    row.code_location.absolute_file_path = path;
    return JSON.stringify(row);
  });
  const result = readReviewContent({ review: '{"findings":[' + rows.join(",") + ",{}]}" });
  expect(result.findings.map((row) => row.code_location.absolute_file_path)).toEqual(paths.slice(0, 3));
  expect(result.explanation).toContain("Invalid line location");
});

it("keeps native findings after a fenced example verdict in the introduction", () => {
  const review = '```json\n{"findings":[],"overall_correctness":"patch is correct","overall_explanation":"Example."}\n```\nReview comments:\n- [P1] Real regression — /repo/a.ts:1\n  Fails on startup.';
  expect(readReviewContent({ review }).findings.map((row) => row.title)).toEqual(["Real regression"]);
});

it("preserves later native findings when a body repeats the comments heading", () => {
  const review = "Review comments:\r\n- [P1] First — /repo/a.ts:1\r\n  Log excerpt:\r\nReview comments:\r\n  End excerpt.\r\n- [P2] Second — /repo/b.ts:2\r\n  Still actionable.";
  const result = readReviewContent({ review });
  expect(result.findings.map((row) => row.title)).toEqual(["First", "Second"]);
  expect(result.findings[0]?.body).toContain("End excerpt.");
});

it("withholds a clean verdict when a report ends with an unmatched array delimiter", () => {
  const review = '{"findings":[],"overall_correctness":"patch is correct","overall_explanation":"Done."}]';
  expect(readReviewContent({ review }).invalid).toBe(true);
});

it("retains a native finding whose title contains an em dash", () => {
  const review = "Review comments:\n- [P1] Windows — handle drive letters — C:\\repo\\files.ts:37\n  Links fail.";
  const result = readReviewContent({ review });
  expect(result.findings[0]).toMatchObject({ title: "Windows — handle drive letters", code_location: { absolute_file_path: "C:\\repo\\files.ts" } });
});

it("keeps an inline code example in native prose from clearing a review", () => {
  const review = 'The parser still accepts the placeholder `{"findings":[],"overall_correctness":"patch is correct","overall_explanation":"Example."}`. This loses the reported defect.';
  expect(readReviewContent({ review })).toMatchObject({ output: undefined, invalid: false, explanation: review });
});

it("prefers the report on its own line after a quoted inline report example", () => {
  const example = '{"findings":[],"overall_correctness":"patch is correct","overall_explanation":"Example."}';
  const review = 'The code returned `' + example + '`.\n{"findings":[' + finding("Real issue") + ']}';
  expect(readReviewContent({ review }).findings.map((row) => row.title)).toEqual(["Real issue"]);
});

it("recovers an unwrapped findings array without accepting a verdict from one of its elements", () => {
  const embedded = '{"findings":[],"overall_correctness":"patch is correct","overall_explanation":"Example."}';
  const review = "[" + [finding("First"), embedded, finding("Last")].join(",") + "]";
  const result = readReviewContent({ review });
  expect(result.findings.map((row) => row.title)).toEqual(["First", "Last"]);
  expect(result.sourceIndices).toEqual([0, 2]);
  expect(result.output).toBeUndefined();
  expect(readReviewContent({ review: "[" + embedded }).invalid).toBe(true);
});

it("shows a failed review for a bare empty array and preserves Markdown link prose", () => {
  expect(readReviewContent({ review: "[]" }).invalid).toBe(true);
  const review = "[P1] See [the report](review.md).";
  expect(readReviewContent({ review })).toMatchObject({ invalid: false, explanation: review });
});

it("retains an unscored finding while rejecting invalid reported confidence", () => {
  const location = { absolute_file_path: "/repo/editor.ts", line_range: { start: 1, end: 1 } };
  const row = { title: "Preserve the draft", body: "Closing the editor drops it.", code_location: location };
  const review = JSON.stringify({ findings: [row, { ...row, title: "Bad score", confidence_score: 2 }],
    overall_correctness: "patch is incorrect", overall_explanation: "Check closing the editor." });
  const result = readReviewContent({ review });
  expect(result.findings).toEqual([{ ...row, confidence_score: 0 }]);
  expect(result.partialTitle).toContain("1 damaged finding");
  expect(result.output).toBeUndefined();
});
