import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import type { FactoryConditionalMergeGate } from "@pwragent/shared/factory-autopilot";
import { PublishedStageTrace } from "../FactoryStageTrace";

afterEach(() => {
  cleanup();
});

const baseGate: FactoryConditionalMergeGate = {
  id: "gate-1",
  projectKey: "project",
  repository: "owner/repo",
  prNumber: 1,
  prUrl: "https://github.com/owner/repo/pull/1",
  method: "squash",
  requestedSkills: [],
  instructions: "",
  threadRef: "pwragent://thread/worker?backend=codex",
  threadBackend: "codex",
  threadId: "worker",
  status: "waiting_review_and_ci",
  armedAt: 1_798_286_400_000,
  updatedAt: 1_798_286_400_000,
  recommendation: "merge",
  assessment: {
    status: "assessed",
    band: "low",
    provider: "jev",
    model: "jev-1.16.0",
    headOid: "a".repeat(40),
    baseOid: "b".repeat(40),
    reason: "limited impact, low regression risk, high coverage.",
    spendStatus: "estimated",
    spendUsd: 0.00000252,
    reservedUsd: 0.05,
    files: [],
    protectedPaths: [],
    tests: [],
    reviews: [],
  },
};

it("distinguishes exact small estimated spend from the reservation ceiling", () => {
  const view = render(<PublishedStageTrace gate={baseGate} head={"a".repeat(40)} base={"b".repeat(40)} />);
  expect(view.container).toHaveTextContent("jev jev-1.16.0 · Estimated spend · $0.00000252 · Reservation ceiling · $0.05");
});

it("shows unavailable spend without zeroing out the reservation ceiling when unpriced", () => {
  const unpriced: FactoryConditionalMergeGate = {
    ...baseGate,
    assessment: {
      ...baseGate.assessment!,
      spendStatus: "unavailable",
      spendUsd: undefined,
      reservedUsd: 0.05,
    },
  };
  const view = render(<PublishedStageTrace gate={unpriced} head={"a".repeat(40)} base={"b".repeat(40)} />);
  expect(view.container).toHaveTextContent("Estimated spend · Unavailable · Reservation ceiling · $0.05");
});
