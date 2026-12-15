import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "../../test/phase-probes";
import { afterEach, expect, it, vi } from "vitest";
import type { AutomationSavingsSummary, DreamingSchedule, SavingsRequest } from "@pwragent/shared/automation-savings";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import { DREAMING_PROMPT, UsageSavingsView } from "./UsageSavingsView";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const minutes = { smol: 1, regular: 5, smart: 10, ultra: 30 };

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
  backend: "codex", threadId: "dreamer", status: "enabled",
  nextRunAt: Date.UTC(2026, 11, 15, 18), lastRunAt: Date.UTC(2026, 11, 15, 6), lastRunStatus: "completed",
};

const card = {
  id: "todo-1", backend: "codex", threadId: "dreamer", kind: "handoff", status: "open",
  key: "dreaming-abc", title: "Review script test for pr-checks-summary",
  detail: "Token Miser · 42 runs in 7 days · 1.86 USD · 610000 tokens. Test this draft with script_test {}",
} as unknown as ThreadTodo;

function api(read: (request: SavingsRequest) => AutomationSavingsSummary, dreaming?: DreamingSchedule) {
  return {
    readAutomationSavings: vi.fn(async (request: SavingsRequest) => read(request)),
    readDreamingSchedule: vi.fn(async () => dreaming),
    listThreadTodos: vi.fn(async () => ({ todos: [card, { ...card, id: "other", key: "pr-merge" }] })),
    openUsageThreadInMainWindow: vi.fn(async () => {}),
  };
}

it("starts with the getting-started steps and copies the Dreaming prompt", async () => {
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  const desktopApi = api(empty);
  render(<UsageSavingsView desktopApi={desktopApi} lens={null} />);
  const start = await screen.findByRole("region", { name: "Savings start when automation does an Agent’s work" });
  expect(within(start).getAllByRole("listitem").map((item) => item.querySelector("strong")?.textContent))
    .toEqual(["Run Dreaming", "Review proposals", "Savings appear here"]);
  fireEvent.click(within(start).getByRole("button", { name: "Copy Agent prompt" }));
  await waitFor(() => expect(within(start).getByRole("status")).toHaveTextContent("Prompt copied"));
  expect(writeText).toHaveBeenCalledWith(DREAMING_PROMPT);
  // Without a schedule there is no thread to scope a card lookup to.
  expect(desktopApi.listThreadTodos).not.toHaveBeenCalled();
});

it("shows the schedule and its proposals in the getting-started steps", async () => {
  const desktopApi = api(empty, schedule);
  render(<UsageSavingsView desktopApi={desktopApi} lens={null} />);
  const proposals = await screen.findByRole("list", { name: "Open Dreaming proposals" });
  expect(within(proposals).getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByRole("heading", { name: "1 proposal waiting" })).toBeVisible();
  expect(screen.getByText(/Starting one tests the draft and changes no configuration\./)).toBeVisible();
  expect(document.body).not.toHaveTextContent(/publish/i);
  expect(screen.queryByRole("button", { name: "Copy Agent prompt" })).toBeNull();
});

it("reads Dreaming once per Refresh, scoped to the schedule's thread", async () => {
  const desktopApi = api(summary, schedule);
  render(<UsageSavingsView desktopApi={desktopApi} lens={null} />);
  const dreaming = await screen.findByRole("region", { name: "Dreaming" });
  expect(await within(dreaming).findByText("pr-checks-summary")).toBeVisible();
  expect(within(dreaming).getByText("Token Miser · 42 runs in 7 days · 1.86 USD · 610000 tokens")).toBeVisible();
  expect(within(dreaming).getByText("Scheduled")).toBeVisible();
  expect(desktopApi.listThreadTodos).toHaveBeenCalledWith({ status: "open", backend: "codex", threadId: "dreamer" });

  fireEvent.click(screen.getByRole("button", { name: "Smart" }));
  fireEvent.click(screen.getByRole("button", { name: "90d" }));
  await waitFor(() => expect(desktopApi.readAutomationSavings).toHaveBeenLastCalledWith({ days: 90, baseline: "smart" }));
  expect(desktopApi.readDreamingSchedule).toHaveBeenCalledTimes(1);
  expect(desktopApi.listThreadTodos).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(desktopApi.listThreadTodos).toHaveBeenCalledTimes(2));
  expect(desktopApi.readDreamingSchedule).toHaveBeenCalledTimes(2);

  fireEvent.click(await screen.findByText("View draft"));
  expect(screen.getByText("script_test {}")).toBeVisible();
  expect(desktopApi.openUsageThreadInMainWindow).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open thread" }));
  expect(desktopApi.openUsageThreadInMainWindow).toHaveBeenCalledWith({ backend: "codex", threadId: "dreamer" });
});

it("keeps a backlog compact until the operator asks for every draft", async () => {
  const desktopApi = api(summary, schedule);
  desktopApi.listThreadTodos.mockResolvedValue({ todos: Array.from({ length: 8 }, (_, i) => ({ ...card, id: String(i) })) });
  render(<UsageSavingsView desktopApi={desktopApi} lens={null} />);
  const list = await screen.findByRole("list", { name: "Open Dreaming proposals" });
  expect(within(list).getAllByRole("listitem")).toHaveLength(3);
  fireEvent.click(screen.getByRole("button", { name: "Show all 8 proposals" }));
  expect(within(list).getAllByRole("listitem")).toHaveLength(8);
  expect(desktopApi.listThreadTodos).toHaveBeenCalledTimes(1);
});

it("names Turn cost presets and explains the count on demand", async () => {
  const desktopApi = api(summary);
  render(<UsageSavingsView desktopApi={desktopApi} lens={null} />);
  const turnCost = screen.getByRole("group", { name: "Turn cost" });
  expect(within(turnCost).getAllByRole("button").map((button) => button.textContent))
    .toEqual(["Smol", "Regular", "Smart", "Ultra"]);
  expect(within(turnCost).getByRole("button", { name: "Regular" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(within(turnCost).getByRole("button", { name: "Smart" }));
  expect(await screen.findByText("10 min per avoided turn")).toBeVisible();

  const toggle = screen.getByRole("button", { name: "How savings are counted" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  const explain = document.getElementById(toggle.getAttribute("aria-controls")!)!;
  expect(explain).toHaveTextContent("Turn cost · Smart");
  expect(explain).toHaveTextContent("Routing rules saved $1.50 of the total.");
  // Not scheduled: the report still says so, and nothing is looked up by thread.
  expect(within(screen.getByRole("region", { name: "Dreaming" })).getByText("Not scheduled")).toBeVisible();
  expect(desktopApi.listThreadTodos).not.toHaveBeenCalled();
});

it("keeps the partial notice and labels the chart with the daily breakdown", async () => {
  render(<UsageSavingsView desktopApi={api((request) => summary(request, { partial: true }))} lens={null} />);
  expect(await screen.findByText("Showing the newest 20,000 entries.")).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent("Earlier days in this period may be undercounted.");
  const slider = screen.getByRole("slider", { name: "Saved per day" });
  expect(slider).toHaveAttribute("aria-valuetext", "Dec 15: Saved $30.00, Avoided turns worth $30.50, LLM spend $0.50, Measured spend $0.25");
  fireEvent.keyDown(slider, { key: "Home" });
  expect(slider).toHaveAttribute("aria-valuenow", "1");
  expect(slider).toHaveAttribute("aria-valuetext", "Nov 16: Saved $1.00, Avoided turns worth $1.50, LLM spend $0.50, Measured spend $0.25");
  expect(screen.getAllByRole("columnheader", { name: "Per run" })).toHaveLength(2);
});

it("reports a failed read", async () => {
  render(<UsageSavingsView desktopApi={{ readAutomationSavings: vi.fn(async () => { throw new Error("busy"); }) }} lens={null} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t read savings. Refresh to try again.");
});
