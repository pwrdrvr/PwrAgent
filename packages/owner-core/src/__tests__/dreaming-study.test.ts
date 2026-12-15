import { expect, it } from "vitest";
import { evaluateStudies, startStudy, studyWindow } from "../dreaming-study";

const now = 10 * studyWindow;
const paid = { source: "automation", slug: "ci", micros: 1_000_000, tokens: 0, at: now, success: 1 };
const study = startStudy([paid, paid], "automation", "ci", "id", now);
const cheap = { ...paid, at: now + 1, micros: 100_000 };

it("counts only matching post-adoption runs and never equates absence with improvement", () => {
  const other = [{ ...cheap, source: "workflow" }, { ...cheap, slug: "lint" }, paid, { ...cheap, at: now + studyWindow + 1 }];
  expect(evaluateStudies([study], other, now + studyWindow)[0]).toMatchObject({ status: "inconclusive", afterRuns: 0 });
  expect(evaluateStudies([study], [cheap], now + 1)[0]).toMatchObject({ status: "collecting" });
  expect(evaluateStudies([study], [...other, cheap, cheap], now + studyWindow)[0]).toMatchObject({
    before: 1, after: 0.1, status: "improved", afterRuns: 2,
  });
});

it("marks lower success as regression even if the successful runs got cheaper", () => {
  const failure = { ...cheap, micros: null, success: 0 };
  expect(evaluateStudies([study], [cheap, failure, cheap, failure], now + 1)[0]).toMatchObject({
    beforeSuccessPct: 100, afterSuccessPct: 50, status: "regressed",
  });
});
