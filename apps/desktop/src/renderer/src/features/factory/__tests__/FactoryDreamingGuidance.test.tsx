import "@testing-library/jest-dom/vitest";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "../../../test/phase-probes";
import { DreamingResults } from "../FactoryDreamingResults";
import type { DreamingApi, DreamingPreview } from "../factory-dreaming";

afterEach(cleanup);

const projectKey = "directory:/example";
it("opens a previously tracked repair without offering a second launch after a restart", () => {
  const openThread = vi.fn();
  const startedThread = { backend: "codex" as const, threadId: "saved-child" };
  render(<DreamingResults
    active feedback={{ text: "" }} api={{} as DreamingApi} projects={new Map()} projectKey={projectKey} busy={false}
    openThread={openThread} act={async () => { throw new Error("Unexpected dispatch"); }}
    data={{ schedules: [], truncated: false, scheduleKnown: true, cards: [], errors: [],
      result: { evaluations: [{ id: "adopted", slug: "ci", startedAt: 1, status: "improved", projectKey,
        metric: "failurePct", before: 100, after: 20, beforeRuns: 6, afterRuns: 5, startedThread }] } }}
  />);
  expect(screen.queryByRole("button", { name: /Start|Mark live/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Open fix thread" }));
  expect(openThread).toHaveBeenCalledWith(startedThread);
});

function show(preview: Partial<DreamingPreview>) {
  render(<DreamingResults
    active feedback={{ text: "" }} api={{ readFactoryPortfolios: async () => ({ groups: [] }),
      readDreamingSchedules: async () => ({ schedules: [], truncated: false }) } as unknown as DreamingApi} projects={new Map()} projectKey={projectKey} busy={false}
    openThread={() => { throw new Error("Unexpected navigation"); }}
    act={async () => { throw new Error("Unexpected dispatch"); }}
    data={{ schedules: [], truncated: false, scheduleKnown: true, cards: [], errors: [],
      preview: { projectKey, candidates: [], sampled: false, estimatedUsd: 0, ...preview } }}
  />);
}

it("shows the review and byte change without a launch action or empty result", () => {
  show({ guidance: [{ key: "reflection-1234567890abcdef", file: "AGENTS.md", title: "Trim a duplicate instruction",
    digest: "bbbbbbbbbbbbbbbb", detail: "AGENTS.md · 805 → 405 bytes", beforeBytes: 805, afterBytes: 405,
    plan: "Keep line 6. Remove line 8.", verification: ["Check instruction limits."], citations: [] }] });
  expect(screen.getByText("Trim a duplicate instruction")).toBeInTheDocument();
  expect(screen.getByText(/805 → 405 bytes/)).toBeInTheDocument();
  expect(screen.queryByText(/Keep line 6/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Review instructions" }));
  expect(screen.getByText(/Keep line 6/)).toBeInTheDocument();
  expect(screen.queryByText(/No recurring work/)).toBeNull();
  expect(screen.queryByRole("button", { name: /Start|Track|Test draft/ })).toBeNull();
});

it("never offers to track a manually completed card without a launch receipt", () => {
  show({ proposals: [{ source: "script", slug: "ci", runs: 5, tokens: 300, micros: 0, title: "Fix tests",
    key: "dream-build-" + "1".repeat(64), actor: { backend: "codex", threadId: "agent" }, projectKey,
    kind: "script", plan: "Review", detail: "CI", verification: [], failures: 2, errors: 0,
    lastAt: 1, threads: 2, affectedRuns: 2, retries: 1, status: "done", todoId: "card", launched: false }] });
  expect(screen.getByText(/script · Closed/)).toBeInTheDocument();
  expect(screen.queryByText("Started fixes")).toBeNull();
  expect(screen.queryByText(/script · Started/)).toBeNull();
});
