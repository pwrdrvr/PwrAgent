import { expect, it } from "vitest";
import { evaluateStudies, startStudy, studyWindow } from "../dreaming-study";

const now = 10 * studyWindow;
const paid = { source: "automation", slug: "ci", micros: 1_000_000, tokens: 0, at: now, success: 1 };
const study = startStudy([paid, paid], "automation", "ci", "id", now);
const cheap = { ...paid, at: now + 1, micros: 100_000 };

it("keeps study scope in every metric and separates an explicit destination from project evidence", () => {
  const projectKey = "directory:/app";
  for (const metric of ["failurePct", "usd", "tokens"] as const) {
    const pinned = { ...study, metric, builderKey: "local", projectKey };
    const directed = { ...pinned, id: "other", projectKey: null, targetProjectKey: projectKey };
    for (const observations of [[], [cheap], [cheap, cheap]]) {
      const [own, profile] = evaluateStudies([pinned, directed], observations, now + 1);
      expect(own).toMatchObject({ projectKey });
      expect(own).not.toHaveProperty("targetProjectKey");
      expect(profile).toMatchObject({ targetProjectKey: projectKey });
      expect(profile).not.toHaveProperty("projectKey");
      expect(own).not.toHaveProperty("builderKey");
    }
  }
});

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

it("keeps an exact ten percent change neutral across dollar amounts and sample sizes", () => {
  const before = { ...paid, micros: 280000 };
  const baseline = startStudy([before, before], "automation", "ci", "id", now);
  for (const [micros, status] of [
    [251999, "improved"], [252000, "unchanged"], [308000, "unchanged"], [308001, "regressed"],
  ] as const) {
    const after = { ...cheap, micros };
    expect(evaluateStudies([baseline], [after, after, after], now + 1)[0]?.status, String(micros)).toBe(status);
  }
});

it("keeps thirteen $0.225 runs neutral against two $0.25 runs", () => {
  const before = { ...paid, micros: 250000 };
  const baseline = startStudy([before, before], "automation", "ci", "id", now);
  const after = Array.from({ length: 13 }, () => ({ ...cheap, micros: 225000 }));
  expect(evaluateStudies([baseline], after, now + 1)[0]?.status).toBe("unchanged");
});
