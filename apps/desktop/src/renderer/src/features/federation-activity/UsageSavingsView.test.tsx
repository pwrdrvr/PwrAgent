import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "../../test/phase-probes";
import { afterEach, expect, it, vi } from "vitest";
import type {
  AutomationSavingsSummary, DreamingEvaluation, DreamingRequest, DreamingResult, DreamingSchedule, SavingsRequest,
} from "@pwragent/shared/automation-savings";
import type { AutomationDetail } from "@pwragent/shared/contracts/automations";
import type { NavigationQueryPage, NavigationQueryRequest, NavigationRow } from "@pwragent/shared/contracts/navigation";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import type { DesktopApi } from "../../lib/desktop-api";
import { UsageSavingsView } from "./UsageSavingsView";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const minutes = { smol: 1, regular: 5, smart: 10, ultra: 30 };
const hour = 3_600_000;

function summary(request: SavingsRequest, overrides: Partial<AutomationSavingsSummary> = {}): AutomationSavingsSummary {
  const daily = Array.from({ length: request.days }, (_, i) => ({
    date: new Date(Date.UTC(2026, 11, 15 - request.days + 1 + i)).toISOString().slice(0, 10),
    savedUsd: i + 1, measuredUsd: 0.25, llmUsd: 0.5, substitutedUsd: i + 1.5,
  }));
  return {
    ...request,
    assumption: { usd: { low: 0.25, p50: 0.5, high: 1 }, minutes: { low: 2.5, p50: minutes[request.baseline], high: 10 } },
    savedUsd: { low: 4, p50: 12, high: 30 }, agentHours: { low: 1, p50: 2, high: 4 }, multiplier: 3.2,
    measuredUsd: 3, estimatedUsd: 0.75, measuredTokens: 1000, substitutions: 24, partial: false, daily,
    topScripts: [{ slug: "pr-preflight-check", sharePct: 60, savedUsd: 7, runs: 14, avgSavedUsd: 0.5 }],
    topWorkflows: [{ slug: "release-checks", sharePct: 40, savedUsd: 5, runs: 10, avgSavedUsd: 0.5 }],
    routingSavedUsd: 1.5,
    ...overrides,
  };
}

const empty = (request: SavingsRequest) => summary(request, {
  substitutions: 0, measuredUsd: 0, estimatedUsd: 0, topScripts: [], topWorkflows: [], multiplier: null,
});

const schedule: DreamingSchedule = {
  id: "dreaming-schedule", backend: "codex", threadId: "dreamer", status: "enabled",
  schedule: { kind: "interval", every: 24, unit: "hours" },
  nextRunAt: Date.UTC(2026, 11, 15, 18), lastRunAt: Date.UTC(2026, 11, 15, 6), lastRunStatus: "completed",
};

const card = {
  id: "todo-1", backend: "codex", threadId: "dreamer", kind: "handoff", status: "open",
  key: "dreaming-abc", title: "Review script test for pr-checks-summary",
  detail: "Token Miser · 42 runs in 7 days · 1.86 USD · 610000 tokens. Test this draft with script_test {}",
} as unknown as ThreadTodo;

function agentRow(id: string, name: string, overrides: Partial<NavigationRow> = {}): NavigationRow {
  return {
    id, source: "codex", title: name + " thread", titleSource: "explicit",
    ref: { backend: "codex", threadId: id }, rowRevision: "1",
    agent: { name, instructionLineCount: 0, instructionsTooLong: false, updatedAt: 1 },
    linkedDirectories: [], inbox: { inInbox: false }, ordinaryChildCount: 0,
    nativeSubAgentGroupPresent: false, queueCount: 0, queueState: "ready",
    executionMode: "full-access",
    ...overrides,
  };
}

const agentRows = [
  agentRow("ops", "Ops"),
  agentRow("asks", "Asks first", { executionMode: "default" }),
  agentRow("peer", "Peer", { federation: { instanceId: "peer" } as unknown as NavigationRow["federation"] }),
];

function inventory(rows: NavigationRow[]) {
  return vi.fn(async (request: NavigationQueryRequest): Promise<NavigationQueryPage> => ({
    protocol: 2, queryKey: JSON.stringify(request.query), generation: "1", ownerEpoch: "1",
    countsRevision: "1", counts: { total: rows.length, active: 0, unread: 0, review: 0 },
    coverage: { state: "complete" }, collectionSize: rows.length, rangeStart: 0,
    entries: rows.map((row, index) => ({ row, orderKey: String(index), placement: { kind: "root" } })),
    complete: true,
  }));
}

function automation(status: DreamingSchedule["status"], actor = { backend: "codex", threadId: "dreamer" }) {
  return { automation: { ...schedule, ...actor, status } as unknown as AutomationDetail };
}

function api(read: (request: SavingsRequest) => AutomationSavingsSummary, options: {
  schedule?: DreamingSchedule;
  result?: Partial<DreamingResult>;
  rows?: NavigationRow[];
} = {}) {
  const status: DreamingResult = { evaluations: [], ...options.result };
  return {
    readAutomationSavings: vi.fn(async (request: SavingsRequest) => read(request)),
    readDreamingSchedule: vi.fn(async () => options.schedule),
    dreaming: vi.fn(async (_request: DreamingRequest): Promise<DreamingResult> => status),
    listThreadTodos: vi.fn(async () => ({ todos: [card, { ...card, id: "other", key: "pr-merge" }] })),
    openUsageThreadInMainWindow: vi.fn(async () => {}),
    getNavigationQueryPage: inventory(options.rows ?? agentRows),
    releaseNavigationQuery: vi.fn(async () => undefined),
    createAutomation: vi.fn(async () => automation("enabled", { backend: "codex", threadId: "ops" })),
    pauseAutomation: vi.fn(async () => automation("paused")),
    resumeAutomation: vi.fn(async () => automation("enabled")),
  };
}

const view = (desktopApi: ReturnType<typeof api>) =>
  render(<UsageSavingsView desktopApi={desktopApi as unknown as DesktopApi} lens={null} />);

async function chooseAgent(name: string) {
  // The picker stays disabled until the Agent inventory page arrives.
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Agent" })).toBeEnabled());
  await act(async () => { fireEvent.click(screen.getByRole("combobox", { name: "Agent" })); });
  await act(async () => { fireEvent.click(screen.getByRole("option", { name })); });
}

it("links to Factory Dreaming without querying an Agent or running a scan", async () => {
  const desktopApi = { ...api(empty), openFactoryWindow: vi.fn(async () => {}) };
  view(desktopApi);
  const open = await screen.findByRole("button", { name: "Open Dreaming in Factory" });
  fireEvent.click(open);
  expect(desktopApi.openFactoryWindow).toHaveBeenCalledWith("dreaming");
  expect(desktopApi.dreaming).not.toHaveBeenCalled();
  expect(desktopApi.listThreadTodos).not.toHaveBeenCalled();
});

it("keeps the Agent inventory open when only a later page has local Full Access", async () => {
  const desktopApi = api(empty);
  desktopApi.getNavigationQueryPage.mockImplementation(async request => {
    const page = await inventory(request.cursor ? [agentRows[0]!] : agentRows.slice(1))(request);
    return { ...page, collectionSize: 3, rangeStart: request.cursor ? 2 : 0,
      complete: Boolean(request.cursor), nextCursor: request.cursor ? undefined : "more" };
  });
  view(desktopApi);
  const more = await screen.findByRole("button", { name: "Load more Agents" });
  expect(screen.queryByText(/Give an Agent Full Access/)).toBeNull();
  fireEvent.click(more);
  await chooseAgent("Ops");
  expect(desktopApi.getNavigationQueryPage.mock.calls[1]?.[0].cursor).toBe("more");
  expect(screen.queryByRole("button", { name: "Load more Agents" })).toBeNull();
});

it("starts with the steps and offers only local Full Access Agents", async () => {
  const desktopApi = api(empty);
  view(desktopApi);
  const start = await screen.findByRole("region", { name: "Savings start when automation does an Agent’s work" });
  expect(within(start).getAllByRole("listitem").map((item) => item.querySelector("strong")?.textContent))
    .toEqual(["Run Dreaming", "Review proposals", "Savings appear here"]);
  const dreaming = within(start).getByRole("region", { name: "Dreaming" });
  expect(within(dreaming).getByText("Not scheduled")).toBeVisible();
  expect(within(dreaming).getByRole("button", { name: "Run now" })).toBeDisabled();
  expect(await within(dreaming).findByText("Choose an Agent to run Dreaming")).toBeVisible();
  expect(desktopApi.getNavigationQueryPage.mock.calls[0]![0]).toMatchObject({
    consumer: "settings", query: { kind: "messaging-threads", agentOnly: true },
  });
  expect(desktopApi.getNavigationQueryPage.mock.calls[0]![0]).not.toHaveProperty("federationTarget");
  await act(async () => { fireEvent.click(screen.getByRole("combobox", { name: "Agent" })); });
  expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["Ops"]);
  // Without a schedule or a run there is no thread to scope a card lookup to.
  expect(desktopApi.listThreadTodos).not.toHaveBeenCalled();
  expect(desktopApi.dreaming).toHaveBeenCalledWith({ action: "status" });
});

it("runs Dreaming now in the chosen Agent and asks for a Refresh to see results", async () => {
  const desktopApi = api(empty);
  const started = Date.now();
  desktopApi.dreaming.mockImplementation(async (request) => request.action === "run"
    ? { evaluations: [], last: { status: "running", at: started, actor: { backend: "codex", threadId: "ops" } } }
    : { evaluations: [] });
  view(desktopApi);
  await screen.findByRole("combobox", { name: "Agent" });
  await chooseAgent("Ops");
  const run = screen.getByRole("button", { name: "Run now" });
  expect(run).toBeEnabled();
  await act(async () => { fireEvent.click(run); });
  expect(desktopApi.dreaming).toHaveBeenCalledWith({ action: "run", actor: { backend: "codex", threadId: "ops" } });
  expect(await screen.findByText("Refresh to see results")).toBeVisible();
  expect(screen.getByText("Running")).toBeVisible();
  expect(screen.getByRole("button", { name: "Run now" })).toBeDisabled();
});

it("does not advertise a daily cadence for a custom schedule created in Automations", async () => {
  view(api(empty, { schedule: { ...schedule, schedule: { kind: "interval", every: 2, unit: "hours" } } }));
  const dreaming = await screen.findByRole("region", { name: "Dreaming" });
  expect(within(dreaming).queryByText("Scheduled daily")).toBeNull();
  expect(within(dreaming).getByText("Scheduled")).toBeVisible();
});

it("schedules daily in the chosen Agent, then pauses and resumes by id", async () => {
  const desktopApi = api(empty);
  view(desktopApi);
  await screen.findByRole("combobox", { name: "Agent" });
  expect(screen.getByRole("button", { name: "Schedule daily" })).toBeDisabled();
  await chooseAgent("Ops");
  const before = Date.now();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Schedule daily" })); });
  const request = (desktopApi.createAutomation.mock.calls as unknown as Record<string, unknown>[][])[0]![0]!;
  expect(request).toMatchObject({
    backend: "codex", threadId: "ops", executionMode: "script", scriptSlug: "dreaming", name: "Dreaming",
    taskPrompt: "Scan recurring spend and propose optimizations for review.",
    schedule: { kind: "interval", every: 24, unit: "hours" }, dailyRunLimit: 1, enabled: true,
  });
  expect(request.nextRunAt).toBeGreaterThanOrEqual(before + 24 * hour);
  expect(await screen.findByText("Scheduled daily")).toBeVisible();
  // A schedule pins the Agent.
  expect(screen.queryByRole("combobox", { name: "Agent" })).toBeNull();

  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Pause" })); });
  expect(desktopApi.pauseAutomation).toHaveBeenCalledWith({ automationId: "dreaming-schedule" });
  expect(await screen.findByText("Paused")).toBeVisible();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Resume" })); });
  expect(desktopApi.resumeAutomation).toHaveBeenCalledWith({ automationId: "dreaming-schedule" });
});

it("explains the cooldown and a failed last run", async () => {
  const until = Date.now() + 5 * hour;
  view(api(summary, {
    schedule: { ...schedule, status: "paused" },
    result: { nextAllowedAt: until, last: { status: "failed", at: Date.now() - hour, actor: schedule } },
  }));
  const dreaming = await screen.findByRole("region", { name: "Dreaming" });
  expect(within(dreaming).getByText("Paused")).toBeVisible();
  expect(within(dreaming).getByText("Failed")).toHaveClass("is-failed");
  expect(within(dreaming).getByText(/^Run now available /)).toBeVisible();
  expect(within(dreaming).getByRole("button", { name: "Run now" })).toBeDisabled();
  expect(within(dreaming).getByRole("button", { name: "Resume" })).toBeEnabled();
  expect(within(dreaming).getByText(/a reserve rather than a billing cap/)).toHaveTextContent("$0.0080");
});

it.each([
  ["review_ready", 1, "Proposals ready for review"],
  ["review_ready", 0, "No new proposals"],
  ["no_waste", 0, "No recurring spend worth replacing"],
])("names a %s exit with %i cards", async (exit, cards, label) => {
  const desktopApi = api(summary, {
    schedule, result: { last: { status: "completed", exit, at: Date.now() - hour, actor: schedule } },
  });
  if (!cards) desktopApi.listThreadTodos.mockResolvedValue({ todos: [] });
  view(desktopApi);
  const dreaming = await screen.findByRole("region", { name: "Dreaming" });
  expect(await within(dreaming).findByText(label)).toBeVisible();
  expect(within(dreaming).getByText("Succeeded")).toBeVisible();
});

it("previews a scan without inference and shows sample coverage", async () => {
  const desktopApi = api(summary, { schedule });
  desktopApi.dreaming.mockImplementation(async (request) => request.action === "preview" ? {
    evaluations: [],
    preview: { sampled: true, estimatedUsd: 0.0042, candidates: [
      { source: "Token Miser", slug: "pr-checks-summary", runs: 42, micros: 1_860_000, tokens: 610_000 },
    ] },
  } : { evaluations: [] });
  view(desktopApi);
  await screen.findByRole("region", { name: "Dreaming" });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Preview scan" })); });
  expect(desktopApi.dreaming).toHaveBeenCalledWith({ action: "preview" });
  const preview = await screen.findByRole("region", { name: "Preview scan" });
  expect(preview).toHaveTextContent("1 candidate · Sampled activity · A run would cost about $0.0042");
  const table = within(preview).getByRole("table", { name: "Preview candidates" });
  expect(within(table).getByRole("rowheader", { name: "pr-checks-summary" })).toBeVisible();
  expect(table).toHaveTextContent("$1.86");
  expect(table).toHaveTextContent("610K");
});

it("counts targeted, already offered and unassigned builders even without classification candidates", async () => {
  const desktopApi = api(summary, { schedule });
  const fix = { source: "tool", slug: "pnpm", kind: "script" as const, status: "new" as const, runs: 5,
    tokens: 4500, micros: 0, detail: "Repeated failure", failures: 3, affectedRuns: 3, retries: 1, lastAt: 1, errors: 0,
    threads: 2, plan: "Test with a fixture", verification: ["Replay fixture"] };
  desktopApi.dreaming.mockImplementation(async request => request.action === "preview" ? {
    evaluations: [], preview: { sampled: true, estimatedUsd: 0, candidates: [], proposals: [
      { ...fix, key: "one", title: "Fix the script", projectKey: "directory:/example" },
      { ...fix, key: "two", title: "Review another", targetProjectKey: "directory:/tools" },
      { ...fix, key: "three", title: "Old offer", status: "open", todoId: "already" },
      { ...fix, key: "four", title: "Unassigned" },
    ] },
  } : { evaluations: [] });
  view(desktopApi);
  await screen.findByRole("region", { name: "Dreaming" });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Preview scan" })); });
  const scan = await screen.findByRole("region", { name: "Preview scan" });
  expect(scan).toHaveTextContent("4 proposed fixes");
  expect(scan).toHaveTextContent("2 ready for review");
  expect(scan).toHaveTextContent("1 already offered");
  expect(scan).toHaveTextContent("1 without a project");
  expect(scan).not.toHaveTextContent(/0 candidates|No repeated|\$0\.00/);
  expect(desktopApi.dreaming.mock.calls.some(([request]) => request.action === "run")).toBe(false);
});

it("tests a draft inline and tracks it only after the adoption is confirmed", async () => {
  const desktopApi = api(summary, { schedule });
  const tracked: DreamingEvaluation = {
    id: "todo-1", slug: "pr-checks-summary", startedAt: Date.now(), status: "collecting", metric: "usd",
    before: 0.044, beforeRuns: 42, afterRuns: 0, beforeSuccessPct: 95,
  };
  desktopApi.dreaming.mockImplementation(async (request) => {
    if (request.action === "test") return { evaluations: [], test: { passed: true, detail: "3 of 3 fixtures match" } };
    if (request.action === "track") return { evaluations: [tracked] };
    return { evaluations: [] };
  });
  view(desktopApi);
  const list = await screen.findByRole("list", { name: "Open Dreaming proposals" });
  expect(within(list).getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByRole("heading", { name: "1 proposal waiting" })).toBeVisible();

  await act(async () => { fireEvent.click(within(list).getByRole("button", { name: "Test pr-checks-summary" })); });
  expect(desktopApi.dreaming).toHaveBeenCalledWith({
    action: "test", actor: { backend: "codex", threadId: "dreamer" }, todoId: "todo-1",
  });
  expect(await within(list).findByText("Test passed · 3 of 3 fixtures match")).toBeVisible();

  fireEvent.click(within(list).getByRole("button", { name: "I adopted pr-checks-summary" }));
  const confirm = within(list).getByRole("group", { name: "Track pr-checks-summary" });
  expect(confirm).toHaveTextContent("Nothing is published.");
  expect(desktopApi.dreaming).not.toHaveBeenCalledWith(expect.objectContaining({ action: "track" }));
  await act(async () => { fireEvent.click(within(confirm).getByRole("button", { name: "Track 7 days" })); });
  expect(desktopApi.dreaming).toHaveBeenCalledWith({
    action: "track", actor: { backend: "codex", threadId: "dreamer" }, todoId: "todo-1",
  });
  expect(await within(list).findByText("Tracking")).toBeVisible();
  const changes = screen.getByRole("table", { name: "Tracked changes" });
  expect(changes).toHaveTextContent("Collecting7 days left");
});

it("labels failure share as a percentage of sampled turns, with percentage-point change", async () => {
  const evaluation = {
    id: "f", slug: "failed-checks", metric: "failurePct", startedAt: Date.now(), status: "improved",
    beforeRuns: 8, afterRuns: 10, before: 37.5, after: 10,
  } as unknown as DreamingEvaluation;
  view(api(summary, { schedule, result: { evaluations: [evaluation] } }));
  const region = await screen.findByRole("region", { name: "Tracked changes" });
  expect(region).toHaveTextContent("37.5% → 10%");
  expect(region).toHaveTextContent("-27.5 pp");
  expect(region).not.toHaveTextContent("tokens");
});

it("labels evaluations without claiming the change caused them", async () => {
  const now = Date.now();
  const base = { slug: "x", startedAt: now - 8 * 24 * hour, metric: "usd" as const, beforeRuns: 10, afterRuns: 12 };
  view(api(summary, { schedule, result: { evaluations: [
    { ...base, id: "a", slug: "cheaper", status: "improved", before: 0.5, after: 0.25, beforeSuccessPct: 90, afterSuccessPct: 92 },
    { ...base, id: "b", slug: "costlier", status: "regressed", before: 0.25, after: 0.5 },
    { ...base, id: "c", slug: "quiet", status: "inconclusive", before: 0.25, afterRuns: 0 },
  ] } }));
  const region = await screen.findByRole("region", { name: "Tracked changes" });
  expect(region).toHaveTextContent("A difference does not show the change caused it.");
  const rows = within(region).getAllByRole("row").slice(1);
  expect(rows.map((row) => row.querySelector("td")?.textContent)).toEqual(["Better after", "Worse after", "Inconclusive"]);
  expect(rows[0]).toHaveTextContent("$0.50 → $0.25-50%");
  expect(rows[0]).toHaveTextContent("90% → 92%");
  expect(document.body).not.toHaveTextContent(/saved by|caused by|because of/i);
});

it("reads Dreaming once per Refresh, scoped to the schedule's thread", async () => {
  const desktopApi = api(summary, { schedule });
  view(desktopApi);
  const dreaming = await screen.findByRole("region", { name: "Dreaming" });
  expect(await within(dreaming).findByText("pr-checks-summary")).toBeVisible();
  expect(within(dreaming).getByText("Token Miser · 42 runs in 7 days · 1.86 USD · 610000 tokens")).toBeVisible();
  expect(within(dreaming).getByText("Scheduled daily")).toBeVisible();
  expect(desktopApi.listThreadTodos).toHaveBeenCalledWith({ status: "open", backend: "codex", threadId: "dreamer" });
  // A schedule pins the Agent, so the inventory is never read.
  expect(desktopApi.getNavigationQueryPage).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Smart" }));
  fireEvent.click(screen.getByRole("button", { name: "90d" }));
  await waitFor(() => expect(desktopApi.readAutomationSavings).toHaveBeenLastCalledWith({ days: 90, baseline: "smart" }));
  expect(desktopApi.readDreamingSchedule).toHaveBeenCalledTimes(1);
  expect(desktopApi.dreaming).toHaveBeenCalledTimes(1);
  expect(desktopApi.listThreadTodos).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(desktopApi.listThreadTodos).toHaveBeenCalledTimes(2));
  expect(desktopApi.readDreamingSchedule).toHaveBeenCalledTimes(2);
  expect(desktopApi.dreaming).toHaveBeenCalledTimes(2);

  const draft = await screen.findByRole("button", { name: "View draft for pr-checks-summary" });
  fireEvent.click(draft);
  expect(draft).toHaveAttribute("aria-expanded", "true");
  expect(document.getElementById(draft.getAttribute("aria-controls")!)).toHaveTextContent("script_test {}");
  expect(desktopApi.openUsageThreadInMainWindow).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open thread" }));
  expect(desktopApi.openUsageThreadInMainWindow).toHaveBeenCalledWith({ backend: "codex", threadId: "dreamer" });
});

it("reads proposals from the last manual run's thread when nothing is scheduled", async () => {
  const desktopApi = api(empty, {
    result: { last: { status: "completed", exit: "review_ready", at: Date.now() - hour, actor: { backend: "codex", threadId: "ops" } } },
  });
  view(desktopApi);
  expect(await screen.findByRole("list", { name: "Open Dreaming proposals" })).toBeVisible();
  expect(desktopApi.listThreadTodos).toHaveBeenCalledWith({ status: "open", backend: "codex", threadId: "ops" });
  // The last run's Agent is named once the inventory page arrives.
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Agent" })).toHaveTextContent("Ops"));
});

it("shows a draft too long for the card detail from the card's message prompt", async () => {
  const desktopApi = api(summary, { schedule });
  const draft = "script_test " + JSON.stringify({ slug: "pr-checks-summary", source: "x".repeat(1200) });
  const evidence = "Token Miser · 42 runs in 7 days · 1.86 USD · 610000 tokens";
  desktopApi.listThreadTodos.mockResolvedValue({ todos: [{
    ...card, detail: evidence,
    action: {
      type: "send_message",
      prompt: evidence + ". Test this draft with " + draft
        + "\nReport the test result and assess fit. Do not publish or change any configuration.",
      target: { backend: "codex", threadId: "dreamer" },
    },
  } as unknown as ThreadTodo] });
  view(desktopApi);
  const list = await screen.findByRole("list", { name: "Open Dreaming proposals" });
  expect(within(list).getByText(evidence)).toBeVisible();
  const toggle = within(list).getByRole("button", { name: "View draft for pr-checks-summary" });
  fireEvent.click(toggle);
  const shown = document.getElementById(toggle.getAttribute("aria-controls")!)!;
  expect(shown.textContent).toBe(draft);
  expect(shown).not.toHaveTextContent("Report the test result");
});

it("keeps a backlog compact until the operator asks for every draft", async () => {
  const desktopApi = api(summary, { schedule });
  desktopApi.listThreadTodos.mockResolvedValue({ todos: Array.from({ length: 8 }, (_, i) => ({ ...card, id: String(i) })) });
  view(desktopApi);
  const list = await screen.findByRole("list", { name: "Open Dreaming proposals" });
  expect(within(list).getAllByRole("listitem")).toHaveLength(3);
  fireEvent.click(screen.getByRole("button", { name: "Show all 8 proposals" }));
  expect(within(list).getAllByRole("listitem")).toHaveLength(8);
  expect(desktopApi.listThreadTodos).toHaveBeenCalledTimes(1);
});

it("names Turn cost presets, labels savings as modeled and separates Dreaming's cost", async () => {
  const desktopApi = api((request) => summary(request, { promptCacheSavedUsd: 0.000009, dreamingCostUsd: 0.006, calibration: { samples: 120, medianUsd: 0.42 } }));
  view(desktopApi);
  const turnCost = screen.getByRole("group", { name: "Turn cost" });
  expect(within(turnCost).getAllByRole("button").map((button) => button.textContent))
    .toEqual(["Smol", "Regular", "Smart", "Ultra"]);
  expect(within(turnCost).getByRole("button", { name: "Regular" })).toHaveAttribute("aria-pressed", "true");
  // The report mounts Dreaming, which starts a separate Agent inventory read.
  await act(async () => { fireEvent.click(within(turnCost).getByRole("button", { name: "Smart" })); });
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Agent" })).toBeEnabled());
  expect(await screen.findByText("10 min per avoided turn")).toBeVisible();
  expect(screen.getByText("Measured spend", { selector: "dt" }).parentElement).toHaveTextContent("$3.00");
  expect(screen.getByText("Prompt cache savings").parentElement).toHaveTextContent("$0.000009");
  expect(screen.getByText("Estimated spend", { selector: "dt" }).parentElement).toHaveTextContent("$0.75");
  expect(screen.getByText("Modeled savings (30d)")).toBeVisible();
  expect(screen.getByText("Includes $0.0060 Dreaming")).toBeVisible();

  const toggle = screen.getByRole("button", { name: "How savings are counted" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  const explain = document.getElementById(toggle.getAttribute("aria-controls")!)!;
  expect(explain).toHaveTextContent("Turn cost · Smart");
  expect(explain).toHaveTextContent("Routing accounts for $1.50 of modeled savings.");
  expect(explain).toHaveTextContent("Spend already includes that discount");
  expect(explain).toHaveTextContent("priced turns on this profile have a median of $0.42 across 120 turns");
  expect(explain).toHaveTextContent("Dreaming’s own $0.0060 counts as cost, never as savings.");
  expect(within(screen.getByRole("region", { name: "Dreaming" })).getByText("Not scheduled")).toBeVisible();
  expect(desktopApi.listThreadTodos).not.toHaveBeenCalled();
});

it("keeps the partial notice and labels the chart with the daily breakdown", async () => {
  view(api((request) => summary(request, { partial: true })));
  expect(await screen.findByText("Showing the newest 20,000 entries.")).toBeVisible();
  // The keyDown below can flush Dreaming's mount effect, whose Agent inventory reply would then land outside act.
  await waitFor(() => expect(screen.getByRole("combobox", { name: "Agent" })).toBeEnabled());
  expect(screen.getByRole("status")).toHaveTextContent("Earlier days in this period may be undercounted.");
  expect(screen.getByText("Prompt cache savings").parentElement).toHaveTextContent("Unavailable");
  const slider = screen.getByRole("slider", { name: "Modeled savings per day" });
  expect(slider).toHaveAttribute("aria-valuetext",
    "Dec 15: Modeled savings $30.00, Avoided turns worth $30.50, Measured spend $0.25, Estimated spend $0.25");
  fireEvent.keyDown(slider, { key: "Home" });
  expect(slider).toHaveAttribute("aria-valuenow", "1");
  expect(slider).toHaveAttribute("aria-valuetext",
    "Nov 16: Modeled savings $1.00, Avoided turns worth $1.50, Measured spend $0.25, Estimated spend $0.25");
  expect(screen.getAllByRole("columnheader", { name: "Per run" })).toHaveLength(2);
});

it("reports a failed read", async () => {
  render(<UsageSavingsView desktopApi={{ readAutomationSavings: vi.fn(async () => { throw new Error("busy"); }) }} lens={null} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t read savings. Refresh to try again.");
});

it("shows review-only instruction changes and never offers them as testable scripts", async () => {
  const desktopApi = api(empty, { schedule });
  desktopApi.listThreadTodos.mockResolvedValue({ todos: [{ ...card, key: "reflection-" + "c".repeat(16),
    title: "Trim a duplicate instruction", detail: "AGENTS.md · 850 → 430 bytes\nReview only. Keep line 2." }] });
  view(desktopApi);
  const list = await screen.findByRole("list", { name: "Open Dreaming corrections" });
  expect(list).toHaveTextContent("Trim a duplicate instruction");
  expect(within(list).queryByRole("button", { name: /Test|I adopted/ })).toBeNull();
  fireEvent.click(within(list).getByRole("button", { name: /review|diff/i }));
  expect(list).toHaveTextContent("Keep line 2.");
});

it("treats a post-adoption reminder without a patch as a rule check on older owners", async () => {
  const desktopApi = api(empty, { schedule, result: {
    last: { actor: schedule, status: "succeeded", at: Date.now(), exit: "review_ready" },
  } });
  desktopApi.listThreadTodos.mockResolvedValue({ todos: [{ ...card, key: "correction-" + "b".repeat(64),
    title: "Review repeated correction · Prefer · pnpm", detail: "3 corrections in 7 days\nThreads codex/private-reference" }] });
  view(desktopApi);
  const list = await screen.findByRole("list", { name: "Open Dreaming corrections" });
  expect(screen.getByText(/Check whether the Agent loaded this rule/)).toBeVisible();
  expect(screen.queryByText(/Apply changes manually/)).toBeNull();
  expect(within(list).queryByRole("button")).toBeNull();
  expect(list).not.toHaveTextContent("private-reference");
});

it("shows the correction preview without spending or offering test and tracking actions", async () => {
  const desktopApi = api(empty, { schedule, result: {
    last: { actor: schedule, status: "succeeded", at: Date.now(), exit: "review_ready" },
  } });
  desktopApi.listThreadTodos.mockResolvedValue({ todos: [{ ...card, key: "correction-" + "a".repeat(64),
    title: "Review repo guidance", detail: "2 corrections in 7 days.\n\n--- a/AGENTS.md\n+++ b/AGENTS.md\n@@ -0,0 +1 @@\n+Use pnpm." }] });
  view(desktopApi);
  const list = await screen.findByRole("list", { name: "Open Dreaming corrections" });
  expect(screen.getByText("Proposals ready for review")).toBeVisible();
  expect(within(list).queryByRole("button", { name: /Test|I adopted/ })).toBeNull();
  fireEvent.click(within(list).getByRole("button", { name: /draft|diff/i }));
  expect(list).toHaveTextContent("+++ b/AGENTS.md");
  expect(desktopApi.dreaming).toHaveBeenCalledTimes(1);
});
