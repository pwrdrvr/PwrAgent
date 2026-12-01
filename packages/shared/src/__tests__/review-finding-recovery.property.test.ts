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
