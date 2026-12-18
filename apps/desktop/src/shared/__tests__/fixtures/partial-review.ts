export function partialReviewText(titles: string[], damagedIndex: number): string {
  const findings = titles.map((title, index) => ({
    title,
    body: `Evidence for finding ${index + 1}.`,
    priority: 2,
    confidence_score: 0.97,
    code_location: {
      absolute_file_path: "/repo/test.ts",
      line_range: { start: 12482 + index, end: 12483 + index },
    },
  }));
  return JSON.stringify({
    findings, overall_correctness: "patch is correct", overall_explanation: "Reviewer verdict.",
  }).replace(`"start":${12482 + damagedIndex}`, '"start":482 + 12000');
}
