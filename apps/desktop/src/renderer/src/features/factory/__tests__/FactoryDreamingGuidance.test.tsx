import "@testing-library/jest-dom/vitest";
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "../../../test/phase-probes";
import { DreamingResults } from "../FactoryDreamingResults";
import type { DreamingApi, DreamingPreview } from "../factory-dreaming";

afterEach(cleanup);

const projectKey = "directory:/example";
it("opens a previously tracked repair without offering a second launch after a restart", () => {
  const openThread = vi.fn();
  const startedThread = { backend: "codex" as const, threadId: "saved-child" };
  render(<DreamingResults
    active feedback={{ text: "" }} api={{} as DreamingApi} projects={new Map([[projectKey, { key: projectKey, label: "Aster", path: "/example" }]])}
    projectKey={projectKey} busy={false} openThread={openThread} act={async () => { throw new Error("Unexpected dispatch"); }}
    data={{ schedules: [], truncated: false, scheduleKnown: true, cards: [], errors: [],
      result: { evaluations: [{ id: "adopted", slug: "ci", startedAt: 1, status: "improved", projectKey,
        metric: "failurePct", before: 100, after: 20, beforeRuns: 6, afterRuns: 5, startedThread, sampled: true },
        ...[{ targetProjectKey: projectKey }, { projectKey: "private-key" }, {}].map((scope, index) => ({
          id: String(index), slug: "ci", startedAt: 1, status: "collecting" as const, metric: "tokens" as const,
          before: 1, beforeRuns: 1, afterRuns: 0, ...scope,
        }))] } }}
  />);
  expect(screen.getByText("Aster · Partial sample")).toBeVisible();
  expect(screen.getByText("Unassigned → Aster")).toBeVisible();
  expect(screen.getByText("Scope unavailable")).toBeVisible();
  expect(screen.getByText("Local profile")).toBeVisible();
  expect(screen.queryByText(/private-key/)).toBeNull();
  expect(screen.queryByRole("button", { name: /Start|Mark live/ })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Open fix thread" }));
  expect(openThread).toHaveBeenCalledWith(startedThread);
});

it("hides a dismissed proposal only until the owner reports it open again", async () => {
  const card = {
    id: "card", backend: "codex" as const, threadId: "agent", status: "open" as const, kind: "handoff" as const,
    key: "dream-build-" + "a".repeat(64), createdAt: 1, updatedAt: 2, title: "Fix repeated checks",
    targetProject: { key: projectKey, path: "/example", label: "Example" },
    action: { type: "start_thread" as const, prompt: "Check", workMode: "worktree" as const, executionMode: "default" as const },
  };
  const api = {
    readFactoryPortfolios: vi.fn(), readDreamingSchedules: vi.fn(),
    listThreadTodos: async () => ({ todos: [card] }),
    resolveThreadTodo: async () => ({ todo: { ...card, status: "dismissed", updatedAt: 3 } }),
  } as unknown as DreamingApi;
  const preview: DreamingPreview = {
    projectKey, candidates: [], sampled: false, estimatedUsd: 0,
    proposals: [{ actor: { backend: card.backend, threadId: card.threadId }, projectKey, key: card.key,
      todoId: card.id, status: "dismissed", title: card.title, source: "workflow", slug: "verify", kind: "script",
      detail: "", plan: "", verification: [], runs: 2, micros: 0, tokens: 0, failures: 2, affectedRuns: 2,
      retries: 0, errors: 0, threads: 1, lastAt: 1 }],
  };
  const view = (updatedAt: number, retained?: DreamingPreview) => <DreamingResults
    active feedback={{ text: "" }} api={api} projects={new Map()} projectKey={projectKey} busy={false}
    openThread={vi.fn()} act={async (_, task) => { await task(); }}
    data={{ schedules: [], truncated: false, scheduleKnown: true, preview: retained, cards: [{ ...card, updatedAt }], errors: [] }}
  />;
  const { rerender } = render(view(2));
  fireEvent.click(screen.getByRole("button", { name: "Review to-do" }));
  fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
  await waitFor(() => expect(screen.queryByText(card.title)).toBeNull());
  rerender(view(2));
  expect(screen.queryByText(card.title)).toBeNull();
  rerender(view(4));
  expect(screen.getByText(card.title)).toBeInTheDocument();
  rerender(view(4, preview));
  expect(screen.getByRole("button", { name: "Review to-do" })).toBeVisible();
  expect(screen.getByText("1. " + card.title)).toBeVisible();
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

it("counts only new scoped repairs against the three offers per run", () => {
  show({ sampled: true, proposals: Array.from({ length: 6 }, (_, i) => ({
    source: "script", slug: "check", runs: 5, tokens: 300, micros: 0, title: "Fix " + i,
    key: "dream-build-" + String(i).repeat(64), projectKey: i ? projectKey : undefined,
    kind: "script", plan: "Review", detail: "CI", verification: [], failures: 2, errors: 0,
    lastAt: 1, threads: 2, affectedRuns: 2, retries: 1, status: i === 5 ? "open" : "new",
  })) });
  expect(screen.getByText(/up to 3 repairs.*at least 4 qualify.*1 more/i)).toBeVisible();
});
