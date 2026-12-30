import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "../../test/phase-probes";
import { afterEach, expect, it, vi } from "vitest";
import type { BackendSummary, ListBackendsResponse } from "@pwragent/shared/contracts/backend";
import type {
  DesktopSettingsConfigPatch,
  DesktopSettingsWriteResponse,
  ReadDesktopSettingsResponse,
} from "@pwragent/shared/contracts/settings";
import type { ReadFederationActivityResponse } from "@pwragent/shared/contracts/federation";
import type { ReadUsageActivityResponse, UsageLimitObservation } from "@pwragent/shared/contracts/usage-activity";
import { UsageActivity } from "./UsageActivity";
import { UsageTimeline } from "./UsageTimeline";
import { usageFixture } from "./usage-activity-fixture";
import * as usagePresentation from "./usage-activity-presentation";
import { USAGE_CUSTOM_RANGE_DEBOUNCE_MS } from "./usage-activity-presentation";
import { chooseSelectOption, selectListbox, selectOptionLabels } from "../../test/select";

const HOUR = 3_600_000;

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

it("indexes quota resets once when drawing the history line", () => {
  const pointCount = 128;
  const resetCount = 32;
  const points = Array.from({ length: pointCount }, (_, index) => ({ at: (index + 1) * HOUR, usedPercent: index % 4 * 10 }));
  let resetReads = 0;
  const resets = Array.from({ length: resetCount }, (_, index) => {
    const at = (index * 2 + 2) * HOUR;
    return { kind: "scheduled" as const, at, after: at - HOUR, get before() { resetReads += 1; return at; } };
  });
  const { container } = render(<UsageTimeline
    buckets={[{ from: HOUR, to: pointCount * HOUR, cost: 0, rows: 0, series: [], other: 0, carryIn: 0, estimated: 0, members: [] }]}
    series={[]} member={(key) => ({ title: key })} limit={{ label: "Usage", points, resets }}
    onSelect={vi.fn()} dimension="thread" dimensions={["thread"]} onDimension={vi.fn()} placement="completion" onPlacement={vi.fn()}
  />);
  expect(container.querySelectorAll(".usage-timeline__line polyline")).toHaveLength(resetCount + 1);
  expect(resetReads).toBe(resetCount);
});

function choosePeriod(label: string) {
  fireEvent.click(within(screen.getByRole("group", { name: "Period" })).getByRole("button", { name: label }));
}

/**
 * Fakes the timeouts before render, so the custom-range debounce can be run
 * rather than raced; they still advance with real time, so waitFor works.
 */
function fakeDebounce() {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
}

/** Enters a custom range and runs its debounce, so the read has started. */
async function chooseCustomRange(from: string, to: string) {
  choosePeriod("Custom");
  fireEvent.change(screen.getByLabelText("From"), { target: { value: from } });
  fireEvent.change(screen.getByLabelText("To"), { target: { value: to } });
  await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_CUSTOM_RANGE_DEBOUNCE_MS); });
}

const peers = (list: Array<{ id: string; label: string; status: string; profileName?: string }>) =>
  vi.fn(async () => ({ health: { localLabel: "Local", peers: list } }) as ReadFederationActivityResponse);

it("reads on open, skips offline peers, names outdated ones, and analyzes the selected turn on its owner", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const readUsageActivity = vi.fn(async (request) => {
    if (request.federationTarget?.instanceId === "old") {
      throw new Error("Error invoking remote method 'usage-activity:readUsageActivity': Error: method_not_found: No federation handler registered for backend.readUsageActivity");
    }
    return { rows: request.federationTarget?.scope === "local" ? []
      : [usageFixture({ createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR, completedAt: now - HOUR })],
    readAt: now, rateLimits: [], truncated: false };
  });
  const analyzeUsageActivity = vi.fn(async () => ({ analysis: "A bounded diagnosis.", model: "gpt-6-luna", entries: 4, characters: 8000,
    truncated: true, hasEarlierHistory: true, scope: "turn" as const, pagesRead: 1 }));
  const readFederationActivity = peers([
    { id: "owner", label: "Owner", status: "connected" },
    { id: "old", label: "Old", status: "connected" },
    { id: "offline", label: "Offline", status: "disconnected" },
  ]);
  render(<UsageActivity desktopApi={{ readUsageActivity, analyzeUsageActivity, readFederationActivity }} />);
  expect(await screen.findByRole("button", { name: "Inspect Fixture thread" })).toBeInTheDocument();
  // Discovery settles before the first read, so peers are read once, and an offline peer not at all.
  expect(readUsageActivity).toHaveBeenCalledTimes(3);
  expect(readUsageActivity).not.toHaveBeenCalledWith(expect.objectContaining({ federationTarget: { scope: "remote", instanceId: "offline" } }));
  expect(screen.getByRole("button", { name: "Offline" })).toBeDisabled();
  expect(screen.getByRole("status")).toHaveTextContent("Not included: Old needs a PwrAgent update to share usage · Offline is offline.");
  expect(analyzeUsageActivity).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss notice" }));
  expect(screen.queryByText(/Not included/)).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Inspect Fixture thread" }));
  expect(screen.getByText(/This is a model call of its own, and it uses your limit/)).toBeInTheDocument();
  // Settle the analysis and its automatic tab selection before clicking Details.
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Analyze turn" }));
  });
  await screen.findByText("A bounded diagnosis.");
  expect(screen.getByRole("button", { name: "Analyze turn again" })).toBeEnabled();
  // An analyzed turn splits the inspector, landing on its answer.
  expect(screen.getByRole("tab", { name: "Analysis" })).toHaveAttribute("aria-selected", "true");
  fireEvent.click(screen.getByRole("tab", { name: "Details" }));
  expect(screen.getByRole("group", { name: "Turns in window" })).toBeInTheDocument();
  expect(screen.queryByText("A bounded diagnosis.")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("tab", { name: "Analysis" }));
  expect(analyzeUsageActivity).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "thread", turnId: "turn",
    federationTarget: { scope: "remote", instanceId: "owner" }, model: "gpt-6-luna", entryLimit: 40, characterLimit: 20000 });

  fireEvent.click(within(screen.getByRole("group", { name: "Analysis scope" })).getByRole("button", { name: "Recent entries" }));
  fireEvent.click(screen.getByRole("button", { name: "Analyze thread" }));
  await waitFor(() => expect(analyzeUsageActivity).toHaveBeenCalledTimes(2));
  expect(analyzeUsageActivity).toHaveBeenLastCalledWith({ backend: "codex", threadId: "thread",
    federationTarget: { scope: "remote", instanceId: "owner" }, model: "gpt-6-luna", entryLimit: 40, characterLimit: 20000 });
});

it("offers the owner's Grok models by agent and sends the one chosen, only to an owner that runs them", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const row = usageFixture({ createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR, completedAt: now - HOUR });
  const backend = (kind: string, label: string, available: boolean, models: Array<{ id: string; label: string }>) =>
    ({ kind, label, available, launchpadOptions: { models } }) as unknown as BackendSummary;
  const listBackends = vi.fn(async () => ({ backends: [
    backend("codex", "Codex", true, [{ id: "gpt-6-luna", label: "GPT-6-Luna" }, { id: "gpt-6", label: "GPT-6" }]),
    backend("acp:grok", "Grok", true, [{ id: "grok-4.7", label: "Grok 4.7" }, { id: "grok-4.7-build-fast", label: "Grok 4.7 Fast" }]),
    backend("acp:kimi", "Kimi Code", true, [{ id: "k3", label: "K3" }]),
  ] }) as unknown as ListBackendsResponse);
  let owner: "current" | "older" = "current";
  const readUsageActivity = vi.fn(async () => ({ rows: [row], readAt: now, rateLimits: [], truncated: false,
    ...owner === "current" ? { analysisModelBackends: ["codex" as const, "acp:grok" as const] } : {} }));
  const analyzeUsageActivity = vi.fn(async () => ({ analysis: "Grok's diagnosis.", model: "grok-4.7", entries: 4, characters: 8000,
    truncated: false, hasEarlierHistory: false, scope: "turn" as const, pagesRead: 1, modelBackend: "acp:grok" as const }));
  render(<UsageActivity desktopApi={{ readUsageActivity, analyzeUsageActivity, listBackends }} />);
  fireEvent.click(await screen.findByRole("button", { name: "Inspect Fixture thread" }));
  const picker = screen.getByRole("combobox", { name: "Model" });
  await waitFor(() => expect(selectOptionLabels(picker)).toContain("Grok 4.7"));
  // Codex first, then each agent the owner runs; an agent it cannot run is not offered.
  expect(selectOptionLabels(picker)).toEqual(["GPT-6-Luna", "GPT-6", "Grok 4.7", "Grok 4.7 Fast"]);
  fireEvent.click(picker);
  expect(within(selectListbox(picker)).getByRole("option", { name: /^Grok 4\.7 Fast/ })).toHaveTextContent("Grok");
  fireEvent.click(picker);
  expect(screen.getByText(/The model reads only this excerpt and gets no tools\./)).toBeInTheDocument();

  chooseSelectOption(picker, /^Grok 4\.7(?! Fast)/);
  fireEvent.click(screen.getByRole("button", { name: "Analyze turn" }));
  await screen.findByText("Grok's diagnosis.");
  expect(analyzeUsageActivity).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "thread", turnId: "turn",
    federationTarget: { scope: "local" }, model: "grok-4.7", modelBackend: "acp:grok", entryLimit: 40, characterLimit: 20000 });

  // An owner that predates the field lists no backends, so Grok is not offered
  // and the choice returns to the default.
  owner = "older";
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(selectOptionLabels(screen.getByRole("combobox", { name: "Model" }))).toEqual(["GPT-6-Luna", "GPT-6"]));
  expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent("GPT-6-Luna");
});

it("shows a spinner on Refresh while a read is in flight, over the results it already shows", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const rows = [{ ...usageFixture({ createdAt: now - 3 * HOUR, startedAt: now - 3 * HOUR, completedAt: now - HOUR }), title: "shown thread" }];
  let hold = false;
  const waiting: Array<() => void> = [];
  const readUsageActivity = vi.fn(async () => {
    if (hold) await new Promise<void>((resolve) => { waiting.push(resolve); });
    return { rows, readAt: now, rateLimits: [], truncated: false };
  });
  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  const refresh = await screen.findByRole("button", { name: "Refresh" });
  await waitFor(() => expect(refresh).toBeEnabled());
  expect(refresh.querySelector("span[aria-hidden='true']")).toBeNull();

  hold = true;
  fireEvent.click(refresh);
  const reading = await screen.findByRole("button", { name: "Reading…" });
  expect(reading).toBeDisabled();
  // The ring is PendingSpinner's decorative span beside the label.
  expect(reading.querySelector("span[aria-hidden='true']")).not.toBeNull();

  hold = false;
  await act(async () => { for (const resolve of waiting.splice(0)) resolve(); });
  await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
  expect(screen.getByRole("button", { name: "Refresh" }).querySelector("span[aria-hidden='true']")).toBeNull();
});

it("stops reading and says so when an owner's answer cannot be shown", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  // A row without its usage line throws while the read builds the page.
  const readUsageActivity = vi.fn(async () =>
    ({ rows: [{}], readAt: now, rateLimits: [], truncated: false }) as unknown as ReadUsageActivityResponse);
  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  expect(await screen.findByRole("alert")).toHaveTextContent(/^Could not read usage:/);
  expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();
});

it("keeps the list usable while an analysis runs, and keeps its answer with the turn it read", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const rows = ["first", "second"].map((id, index) => ({ ...usageFixture({ threadId: id, usageLineId: id, turnId: `${id}-turn`,
    createdAt: now - 3 * HOUR, startedAt: now - 3 * HOUR, completedAt: now - HOUR, totalCostMicros: (2 - index) * 1_000_000 }), title: `${id} thread` }));
  let fail!: (cause: Error) => void;
  const analyzeUsageActivity = vi.fn(() => new Promise<never>((_resolve, reject) => { fail = reject; }));
  const readUsageActivity = vi.fn(async () => ({ rows, readAt: now, rateLimits: [], truncated: false }));
  render(<UsageActivity desktopApi={{ readUsageActivity, analyzeUsageActivity }} />);
  fireEvent.click(await screen.findByRole("button", { name: "Inspect first thread" }));
  fireEvent.click(screen.getByRole("button", { name: "Analyze turn" }));
  expect(screen.getByText(/Reading on This instance and asking GPT-6-Luna · 0 s/i)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Analyzing…" })).toBeDisabled();

  // Other threads stay open to inspection; only a second analysis waits.
  fireEvent.click(screen.getByRole("button", { name: "Inspect second thread" }));
  expect(screen.getByText("Another thread's analysis is still running.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Analyze turn" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled();

  await act(async () => { fail(new Error("Error invoking remote method 'usage-activity:analyzeUsageActivity': Error: turn_control permission required")); });
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Analyze turn" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Inspect first thread" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Analysis failedturn_control permission required");
});

it("warns when the pace reaches the limit before its reset and draws that ahead of now", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  // Four days into the week at 80%: 100% a day from now, two days before the reset.
  const observation: UsageLimitObservation = { observedAt: now, accountKey: "acct", planType: "plus",
    limits: [{ name: "Weekly limit", windowKey: "secondary", usedPercent: 80, resetAt: now + 3 * 24 * HOUR, windowMinutes: 10_080 }] };
  const readUsageActivity = vi.fn(async () => ({ rows: [], readAt: now, rateLimits: [], truncated: false, limitObservation: observation }));
  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  expect(await screen.findByText(/On pace to reach 100% .*, 2 days before the reset/)).toBeInTheDocument();
  // The default 7-day clock window is history only; Since reset draws the pace forecast ahead of now.
  expect(screen.queryByText("Now")).not.toBeInTheDocument();
  choosePeriod("Since reset");
  expect(await screen.findByText("At this pace")).toBeInTheDocument();
  expect(screen.getByText("Now")).toBeInTheDocument();
  // The reset lies past the 40% cap; the 100% crossing a day out is inside it.
  expect(screen.getByText(/^100% /)).toBeInTheDocument();
  expect(screen.queryByText(/^Resets /)).not.toBeInTheDocument();

  // Returning to a clock window removes the forecast.
  choosePeriod("7 days");
  await waitFor(() => expect(screen.queryByText("Now")).not.toBeInTheDocument());
  expect(screen.getByText(/On pace to reach 100%/)).toBeInTheDocument();
});

it("stacks spend by model, provider or instance, and narrows the threads to one", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const turn = (id: string, extra: Record<string, unknown>) => ({ ...usageFixture({ threadId: id, usageLineId: id,
    createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR, completedAt: now - HOUR, ...extra }), title: `${id} thread` });
  const readUsageActivity = vi.fn(async (request) => ({ readAt: now, rateLimits: [], truncated: false,
    rows: request.federationTarget?.scope === "local"
      ? [turn("codex", { model: "gpt-6", modelLabel: "GPT-6", totalCostMicros: 2_000_000 })]
      : [turn("grok", { backend: "acp:grok", provider: "xai", model: "grok-5", modelLabel: "Grok 5", totalCostMicros: 1_000_000 })] }));
  render(<UsageActivity desktopApi={{ readUsageActivity, readFederationActivity: peers([{ id: "owner", label: "Owner", status: "connected" }]) }} />);
  await screen.findByRole("button", { name: "Inspect grok thread" });
  const spendBy = screen.getByRole("group", { name: "Spend by" });
  expect(within(spendBy).getAllByRole("button").map((button) => button.textContent)).toEqual(["Thread", "Model", "Provider", "Account", "Instance"]);

  fireEvent.click(within(spendBy).getByRole("button", { name: /^Provider(?::|$)/ }));
  expect(screen.getByRole("button", { name: /^OpenAI · \$2\.00$/ })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /^xAI · \$1\.00$/ }));
  expect(screen.getByText("Provider: xAI")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Inspect codex thread" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Inspect grok thread" })).toBeInTheDocument();

  // Another dimension drops the filter.
  fireEvent.click(within(spendBy).getByRole("button", { name: "Instance" }));
  expect(screen.getByRole("button", { name: "Inspect codex thread" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /^Owner · \$1\.00$/ })).toBeInTheDocument();
  fireEvent.click(within(spendBy).getByRole("button", { name: /^Model(?::|$)/ }));
  expect(screen.getByRole("button", { name: /^Grok 5 · \$1\.00$/ })).toBeInTheDocument();
});

it("filters totals, tokens, limits and threads by recorded account across owners and account switches", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const row = (id: string, accountKey: string | undefined, cost: number, provider = "openai") => ({
    ...usageFixture({ threadId: id, turnId: `${id}-turn`, usageLineId: id, provider,
      createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR, completedAt: now - HOUR, totalCostMicros: cost * 1_000_000 }),
    title: id, accountKey,
  });
  const old = row("Previous login", "alpha", 1);
  const observation = (accountKey: string): UsageLimitObservation => ({ observedAt: now, accountKey, limits: [] });
  const readUsageActivity = vi.fn(async (request) => ({ readAt: now, rateLimits: [], truncated: false,
    ...request.federationTarget?.scope === "local" ? {
      rows: [old, row("Current login", "beta", 2), row("Unkeyed history", undefined, 3),
        { ...old, accountKey: undefined, line: { ...old.line, scope: "monitor" as const, totalCostMicros: 10_000_000 } }],
      limitObservation: observation("beta"), limitHistory: [observation("alpha")],
    } : { rows: [row("Same account abroad", "alpha", 4), row("Another provider", "alpha", 5, "xai")],
      limitObservation: observation("alpha") } }));
  render(<UsageActivity desktopApi={{ readUsageActivity, readFederationActivity: peers([{ id: "remote", label: "Remote", status: "connected" }]) }} />);
  await screen.findByRole("button", { name: "Inspect Current login" });
  expect(readUsageActivity).toHaveBeenCalledTimes(2);
  const overview = () => screen.getByRole("region", { name: "Usage overview" });
  expect(overview()).toHaveTextContent("$15.00 API-eq.");
  const picker = screen.getByRole("combobox", { name: "Account" });
  expect(selectOptionLabels(picker)).toEqual([
    "All accounts", "OpenAI · Local", "OpenAI · Local +1", "xAI", "No account recorded · Local",
  ]);
  const spendBy = screen.getByRole("group", { name: "Spend by" });
  fireEvent.click(within(spendBy).getByRole("button", { name: /^Provider(?::|$)/ }));
  expect(screen.getByRole("button", { name: /^OpenAI · \$10\.00$/ })).toBeInTheDocument();
  fireEvent.click(within(spendBy).getByRole("button", { name: "Account" }));
  expect(screen.getByRole("button", { name: /^OpenAI · Local \+1 · \$5\.00$/ })).toHaveAttribute("data-tooltip",
    "Show only OpenAI · Local +1: limits, spend and threads");
  fireEvent.click(screen.getByRole("button", { name: /^OpenAI · Local \+1 · \$5\.00$/ }));
  expect(picker).toHaveTextContent("OpenAI · Local +1");
  expect(screen.getByRole("group", { name: "Account scope" })).toHaveTextContent(
    "Showing OpenAI · Local +1 · Local, Remote. Limits, spend, chart and threads are this account only.");
  expect(overview()).toHaveTextContent("$5.00 API-eq.");
  expect(overview()).toHaveTextContent("2 threads · 2 turns ·");
  expect(overview()).toHaveTextContent("Uncached total 600");
  expect(overview()).toHaveTextContent("Output 400");
  expect(screen.getByRole("button", { name: "Inspect Previous login" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Inspect Same account abroad" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Inspect Current login" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Inspect Another provider" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Inspect Previous login" }));
  chooseSelectOption(picker, "OpenAI · Local");
  expect(overview()).toHaveTextContent("$2.00 API-eq.");
  expect(screen.queryByRole("group", { name: "Turns in window" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Inspect Current login" })).toBeInTheDocument();
  chooseSelectOption(picker, "No account recorded · Local");
  expect(overview()).toHaveTextContent("$3.00 API-eq.");
  expect(screen.getByText(/No account was recorded for these turns/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Rename" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Inspect Unkeyed history" })).toBeInTheDocument();
  chooseSelectOption(picker, "All accounts");
  expect(overview()).toHaveTextContent("$15.00 API-eq.");
  expect(screen.queryByRole("group", { name: "Account scope" })).not.toBeInTheDocument();
  expect(readUsageActivity).toHaveBeenCalledTimes(2); // Clock-period account filtering stays local.
});

it("focuses an account's turns and helper costs without any limit reading", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const row = (id: string, accountKey: string, cost: number, helper = false) => ({
    ...usageFixture({ threadId: id, turnId: helper ? undefined : `${id}-turn`, usageLineId: id,
      scope: helper ? "monitor" as const : "turn" as const,
      createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR, completedAt: now - HOUR,
      totalCostMicros: cost * 1_000_000 }),
    title: id, accountKey,
    ...(helper ? { rollup: { kind: "title-helper", count: 2, groupKey: id } } : {}),
  });
  const readUsageActivity = vi.fn(async () => ({ readAt: now, rateLimits: [], truncated: false,
    rows: [row("Account A turn", "alpha", 1), row("Account A helpers", "alpha", 2, true), row("Account B turn", "beta", 4)] }));
  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  await screen.findByRole("button", { name: "Inspect Account B turn" });
  expect(readUsageActivity).toHaveBeenCalledTimes(1);
  chooseSelectOption(screen.getByRole("combobox", { name: "Account" }), "OpenAI · This instance · alph");
  expect(screen.getByRole("region", { name: "Usage overview" })).toHaveTextContent("$3.00 API-eq.");
  expect(screen.getByRole("button", { name: "Inspect Account A helpers" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Inspect Account B turn" })).not.toBeInTheDocument();
  expect(readUsageActivity).toHaveBeenCalledTimes(1);
});

it("reads ten federated profiles, sums their provider usage and selects an account outside the five chart series", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  let activeReads = 0;
  let peakReads = 0;
  const readUsageActivity = vi.fn(async (request) => {
    activeReads += 1;
    peakReads = Math.max(peakReads, activeReads);
    await Promise.resolve();
    activeReads -= 1;
    const index = request.federationTarget.scope === "local" ? 0 : Number(request.federationTarget.instanceId.slice("machine-".length));
    const accountKey = `acct-${index}`;
    return { readAt: now, rateLimits: [], truncated: false,
      rows: [{ ...usageFixture({ threadId: `thread-${index}`, turnId: `turn-${index}`, usageLineId: `line-${index}`,
        createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR, completedAt: now - HOUR, totalCostMicros: (index + 1) * 1_000_000 }),
      title: `Account ${index} work`, accountKey }],
      limitObservation: { observedAt: now, accountKey, limits: [] } };
  });
  const remoteProfiles = Array.from({ length: 9 }, (_, offset) => ({ id: `machine-${offset + 1}`,
    label: `Machine ${offset + 1}`, profileName: `profile-${offset + 1}`, status: "connected" }));
  render(<UsageActivity desktopApi={{ readUsageActivity, readFederationActivity: peers(remoteProfiles) }} />);
  await screen.findByRole("button", { name: "Inspect Account 9 work" });
  expect(readUsageActivity).toHaveBeenCalledTimes(10);
  expect(new Set(readUsageActivity.mock.calls.map(([request]) => request.federationTarget.instanceId ?? "local")).size).toBe(10);
  expect(peakReads).toBe(4);
  const overview = () => screen.getByRole("region", { name: "Usage overview" });
  expect(overview()).toHaveTextContent("$55.00 API-eq.");
  expect(overview()).toHaveTextContent("10 threads · 10 turns ·");
  const picker = screen.getByRole("combobox", { name: "Account" });
  expect(selectOptionLabels(picker)).toHaveLength(11); // All accounts, plus each of the ten accounts.
  expect(selectOptionLabels(picker)).toContain("OpenAI · Machine 9 (profile-9)");
  const spendBy = screen.getByRole("group", { name: "Spend by" });
  fireEvent.click(within(spendBy).getByRole("button", { name: /^Provider(?::|$)/ }));
  expect(screen.getByRole("button", { name: /^OpenAI · \$55\.00$/ })).toBeInTheDocument();
  fireEvent.click(within(spendBy).getByRole("button", { name: "Account" }));
  expect(screen.getByText("Other accounts")).toBeInTheDocument();
  chooseSelectOption(picker, "OpenAI · Local");
  expect(overview()).toHaveTextContent("$1.00 API-eq.");
  expect(overview()).toHaveTextContent("1 thread · 1 turn ·");
  expect(overview()).toHaveTextContent("Uncached total 300");
  expect(overview()).toHaveTextContent("Output 200");
  expect(screen.getByRole("button", { name: "Inspect Account 0 work" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Inspect Account 9 work" })).not.toBeInTheDocument();
  chooseSelectOption(picker, "All accounts");
  expect(overview()).toHaveTextContent("$55.00 API-eq.");
  expect(overview()).toHaveTextContent("10 threads · 10 turns ·");
});

it("keeps a mixed-version ledger copy in its recorded account when the unkeyed peer is read first", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const row = usageFixture({ createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR,
    completedAt: now - HOUR, totalCostMicros: 5_000_000 });
  const readUsageActivity = vi.fn(async (request) => ({ readAt: now, rateLimits: [], truncated: false,
    ...request.federationTarget?.scope === "local" ? { rows: [row] } : {
      rows: [{ ...row, accountKey: "recorded" }],
      limitObservation: { observedAt: now, accountKey: "current", limits: [] },
      limitHistory: [{ observedAt: now - HOUR, accountKey: "recorded", limits: [] }],
    } }));
  render(<UsageActivity desktopApi={{ readUsageActivity, readFederationActivity: peers([{ id: "remote", label: "Remote", status: "connected" }]) }} />);
  await screen.findByRole("button", { name: "Inspect Fixture thread" });
  expect(readUsageActivity).toHaveBeenCalledTimes(2);
  const picker = screen.getByRole("combobox", { name: "Account" });
  chooseSelectOption(picker, "OpenAI · Local +1");
  const overview = () => screen.getByRole("region", { name: "Usage overview" });
  expect(overview()).toHaveTextContent("$5.00 API-eq.");
  expect(overview()).toHaveTextContent("1 thread · 1 turn ·");
  expect(screen.getByRole("button", { name: "Inspect Fixture thread" })).toBeInTheDocument();
  expect(selectOptionLabels(picker).some((label) => label.includes("No account recorded"))).toBe(false);
  expect(readUsageActivity).toHaveBeenCalledTimes(2);
});

it("uses the selected account's reset window rather than another instance's current account", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const reading = (accountKey: string, daysSinceReset: number): UsageLimitObservation => ({
    observedAt: now, accountKey, limits: [{ name: "Weekly limit", windowKey: "secondary", usedPercent: 20,
      resetAt: now + (7 - daysSinceReset) * 24 * HOUR, windowMinutes: 10_080 }],
  });
  const readUsageActivity = vi.fn(async (request) => ({ rows: [], readAt: now, rateLimits: [], truncated: false,
    limitObservation: request.federationTarget?.scope === "local" ? reading("local-account", 4) : reading("remote-account", 2) }));
  render(<UsageActivity desktopApi={{ readUsageActivity, readFederationActivity: peers([{ id: "remote", label: "Remote", status: "connected" }]) }} />);
  await waitFor(() => expect(readUsageActivity).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
  await screen.findByRole("combobox", { name: "Account" });
  choosePeriod("Since reset");
  await waitFor(() => expect(readUsageActivity).toHaveBeenCalledTimes(4));
  await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
  chooseSelectOption(screen.getByRole("combobox", { name: "Account" }), "OpenAI · Remote");
  await waitFor(() => expect(readUsageActivity).toHaveBeenCalledTimes(6));
  await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
  expect(readUsageActivity.mock.calls.slice(-2).map(([request]) => request.from)).toEqual([now - 2 * 24 * HOUR, now - 2 * 24 * HOUR]);
  expect(screen.queryByText(/Limits are the newest reading, from Local/)).not.toBeInTheDocument();
  expect(screen.getByText(/Limits are the newest reading, from Remote/)).toBeInTheDocument();
});

it("shows separate keyless limits for the local dev profile and the default peer on the same host", async () => {
  const now = Date.now();
  const readFederationActivity = vi.fn(async () => ({ health: {
    localLabel: "Host", localShortLabel: "Mini", localProfileName: "dev",
    peers: [{ id: "peer", label: "Host", shortLabel: "Mini", profileName: "default", status: "connected" }],
  } }) as ReadFederationActivityResponse);
  const readUsageActivity = vi.fn(async (request) => ({ rows: [], readAt: now, rateLimits: [], truncated: false,
    limitObservation: { observedAt: now, limits: [{ name: "Weekly limit", windowKey: "secondary" as const,
      usedPercent: request.federationTarget?.scope === "local" ? 19 : 68 }] },
  }));
  render(<UsageActivity desktopApi={{ readUsageActivity, readFederationActivity }} />);

  const band = within(await screen.findByRole("region", { name: "Account limits" }));
  expect(band.getByRole("img", { name: /19% used/ })).toBeInTheDocument();
  expect(band.getByRole("img", { name: /68% used/ })).toBeInTheDocument();
  const instances = within(screen.getByRole("group", { name: "Instances" }));
  expect(instances.getByRole("button", { name: "Host (dev)" })).toHaveTextContent(/^Mini \(dev\)$/);
  expect(instances.getByRole("button", { name: "Host" })).toHaveTextContent(/^Mini$/);
  expect(band.getByRole("button", { name: /account.*Host \(dev\)/i })).toHaveAttribute("aria-pressed", "true");
});

it("shows Claude's limits beside Codex's and follows the provider the window was opened for", async () => {
  const now = new Date(2026, 9, 25, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const codex: UsageLimitObservation = { observedAt: now, accountKey: "codex-account", planType: "pro",
    limits: [{ name: "Weekly limit", windowKey: "secondary", usedPercent: 20, resetAt: now + 3 * 24 * HOUR, windowMinutes: 10_080 }] };
  const claude: UsageLimitObservation = { observedAt: now - 60_000, provider: "anthropic", accountKey: "claude-account",
    planType: "max", limits: [
      { name: "5-hour limit", limitId: "five_hour", usedPercent: 12, resetAt: now + 2 * HOUR, windowMinutes: 300 },
      { name: "Weekly limit", limitId: "seven_day", usedPercent: 41, resetAt: now + 5 * 24 * HOUR, windowMinutes: 10_080 },
      { name: "Weekly Opus limit", limitId: "seven_day_opus", usedPercent: 7, resetAt: now + 5 * 24 * HOUR, windowMinutes: 10_080 },
    ] };
  const readUsageActivity = vi.fn(async (_request: { from: number }) => ({ rows: [], readAt: now, rateLimits: [],
    truncated: false, limitObservation: codex, limitObservations: [{ ...codex, provider: "openai" }, claude] }));
  const lastFrom = () => readUsageActivity.mock.calls.at(-1)?.[0].from;
  let focusProvider: ((provider: string) => void) | undefined;
  const onUsageActivityFocusProvider = vi.fn((callback: (provider: string) => void) => {
    focusProvider = callback;
    return () => { focusProvider = undefined; };
  });
  render(<UsageActivity desktopApi={{ readUsageActivity, onUsageActivityFocusProvider }} initialProvider="anthropic" />);
  expect(await screen.findByRole("button", { name: /^Anthropic Max/ })).toHaveAttribute("aria-pressed", "true");
  choosePeriod("Since reset");
  // Since reset follows Claude's account-wide weekly limit, which began two days ago.
  await waitFor(() => expect(lastFrom()).toBe(now - 2 * 24 * HOUR));
  expect(screen.getByRole("button", { name: /^OpenAI Pro/ })).toHaveAttribute("aria-pressed", "false");
  // Each weekly limit keeps Claude's own name.
  expect(screen.getByRole("img", { name: "Weekly Opus limit 7% used" })).toBeInTheDocument();
  expect(screen.getByRole("img", { name: "5-hour window 12% used" })).toBeInTheDocument();
  expect(selectOptionLabels(screen.getByRole("combobox", { name: "Account" }))).toEqual(
    expect.arrayContaining(["Anthropic Max", "OpenAI Pro"]));

  // Scoped to the Claude account, then opened again from a Codex thread: the
  // scope that would hide Codex goes, and the chart moves to Codex's limit.
  chooseSelectOption(screen.getByRole("combobox", { name: "Account" }), "Anthropic Max");
  expect(await screen.findByRole("group", { name: "Account scope" })).toHaveTextContent("Showing Anthropic Max");
  act(() => focusProvider!("openai"));
  await waitFor(() => expect(screen.queryByRole("group", { name: "Account scope" })).not.toBeInTheDocument());
  await waitFor(() => expect(lastFrom()).toBe(now - 4 * 24 * HOUR));
  await waitFor(() => expect(screen.getByRole("button", { name: /^OpenAI Pro/ })).toHaveAttribute("aria-pressed", "true"));
});

it("reads the last 5 hours for the 5-hour window when the account's only limit is weekly, across its reset", async () => {
  const now = new Date(2026, 9, 22, 17, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  // Codex reports a weekly-only account's limit as its primary window. The
  // operator reset it 11 minutes ago, so it began then.
  const resetSeen = now - 11 * 60_000;
  const weekly = (at: number, usedPercent: number, resetAt: number): UsageLimitObservation => ({ observedAt: at, accountKey: "pro",
    planType: "pro", limits: [{ name: "Weekly limit", windowKey: "primary", usedPercent, resetAt, windowMinutes: 10_080 }] });
  const readUsageActivity = vi.fn(async () => ({ readAt: now, rateLimits: [], truncated: false,
    rows: [usageFixture({ createdAt: now - 3 * HOUR, startedAt: now - 3 * HOUR, completedAt: now - 2 * HOUR })],
    limitHistory: [weekly(now - 3 * HOUR, 40, now + 3 * 24 * HOUR)],
    limitObservation: weekly(resetSeen, 1, resetSeen + 7 * 24 * HOUR) }));
  const { container } = render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  await waitFor(() => expect(readUsageActivity).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
  choosePeriod("Since reset");
  await waitFor(() => expect(readUsageActivity).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
  // Since reset starts at the reset itself.
  expect(readUsageActivity).toHaveBeenLastCalledWith(expect.objectContaining({ from: resetSeen }));
  const five = within(screen.getByRole("group", { name: "Period" })).getByRole("button", { name: "5-hour window" });
  expect(five).toHaveAttribute("title", "The last 5 hours. This account has no 5-hour limit.");
  choosePeriod("5-hour window");
  expect(await screen.findByRole("button", { name: "Inspect Fixture thread" })).toBeInTheDocument();
  expect(readUsageActivity).toHaveBeenCalledTimes(3);
  expect(readUsageActivity).toHaveBeenLastCalledWith(expect.objectContaining({ from: now - 5 * HOUR, to: now }));
  // The weekly line runs through the window with its reset marked, and no
  // forecast: the window is not that limit's.
  expect(screen.getByText("Weekly limit used, observed")).toBeInTheDocument();
  expect(container.querySelectorAll(".usage-timeline__reset")).toHaveLength(1);
  expect(screen.queryByText("At this pace")).not.toBeInTheDocument();
});

it("names an account on this machine, from the scope line, without undoing another window's names", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const row = (id: string, accountKey: string, cost: number) => ({
    ...usageFixture({ threadId: id, turnId: `${id}-turn`, usageLineId: id,
      createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR, completedAt: now - HOUR, totalCostMicros: cost * 1_000_000 }),
    title: id, accountKey,
  });
  let stored: Record<string, string> = {};
  const settings = () => ({ snapshot: { models: { usageAccountNames: { ...stored } } } }) as unknown as ReadDesktopSettingsResponse;
  const readSettings = vi.fn(async () => settings());
  const writeSettingsConfig = vi.fn(async ({ patch }: { patch: DesktopSettingsConfigPatch }) => {
    stored = patch.models!.usageAccountNames!;
    return settings() as unknown as DesktopSettingsWriteResponse;
  });
  const readUsageActivity = vi.fn(async () => ({ readAt: now, rateLimits: [], truncated: false,
    rows: [row("Work thread", "work", 2), row("Home thread", "home", 1)],
    limitObservation: { observedAt: now, accountKey: "home", planType: "plus", limits: [] } }));
  render(<UsageActivity desktopApi={{ readUsageActivity, readSettings, writeSettingsConfig }} />);
  await screen.findByRole("button", { name: "Inspect Home thread" });
  // Mixed rows say which account they ran on.
  expect(within(screen.getByRole("button", { name: "Inspect Home thread" })).getByText("This instance · Unknown model · OpenAI Plus")).toBeInTheDocument();
  expect(within(screen.getByRole("button", { name: "Inspect Work thread" })).getByText("This instance · Unknown model · OpenAI")).toBeInTheDocument();
  const picker = screen.getByRole("combobox", { name: "Account" });
  expect(selectOptionLabels(picker)).toEqual(["All accounts", "OpenAI", "OpenAI Plus"]);
  chooseSelectOption(picker, "OpenAI Plus");
  // Clock periods filter accounts locally, and naming never rereads.
  expect(readUsageActivity).toHaveBeenCalledTimes(1);
  const scope = () => screen.getByRole("group", { name: "Account scope" });
  expect(scope()).toHaveTextContent("Showing OpenAI Plus · This instance. Limits, spend, chart and threads are this account only.");
  expect(screen.getByRole("button", { name: "Inspect Home thread" })).not.toHaveTextContent("OpenAI Plus");

  stored = { "openai:elsewhere": "Named in another window" };
  fireEvent.click(within(scope()).getByRole("button", { name: "Rename" }));
  fireEvent.change(within(scope()).getByRole("textbox", { name: "Account name" }), { target: { value: " Home " } });
  fireEvent.click(within(scope()).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(picker).toHaveTextContent("Home"));
  expect(writeSettingsConfig).toHaveBeenLastCalledWith({ patch: { models: { usageAccountNames: {
    "openai:elsewhere": "Named in another window", "openai:home": "Home" } } } });
  expect(scope()).toHaveTextContent("Showing Home · OpenAI Plus · This instance.");
  expect(screen.getByRole("region", { name: "Usage overview" })).toHaveTextContent("$1.00 API-eq.");

  // Blank returns the derived name.
  fireEvent.click(within(scope()).getByRole("button", { name: "Rename" }));
  fireEvent.change(within(scope()).getByRole("textbox", { name: "Account name" }), { target: { value: "" } });
  fireEvent.click(within(scope()).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(picker).toHaveTextContent("OpenAI Plus"));
  expect(stored).toEqual({ "openai:elsewhere": "Named in another window" });
  expect(readUsageActivity).toHaveBeenCalledTimes(1);
});

it("offers Spend by Account only when the period has more than one account", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const readUsageActivity = vi.fn(async () => ({ readAt: now, rateLimits: [], truncated: false,
    rows: [{ ...usageFixture({ createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR, completedAt: now - HOUR }), accountKey: "only" }] }));
  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  await screen.findByRole("button", { name: "Inspect Fixture thread" });
  expect(within(screen.getByRole("group", { name: "Spend by" })).getAllByRole("button").map((button) => button.textContent))
    .toEqual(["Thread", "Model", "Provider"]);
  expect(screen.getByRole("button", { name: "Inspect Fixture thread" })).not.toHaveTextContent("OpenAI");
});

it("keeps a historical account selected when the new period has no usage for it", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const previous = { ...usageFixture({ threadId: "previous", turnId: "old-turn", usageLineId: "old-line",
    createdAt: now - 48 * HOUR, startedAt: now - 48 * HOUR, completedAt: now - 47 * HOUR, totalCostMicros: 1_000_000 }),
  accountKey: "previous", title: "Previous account" };
  const current = { ...usageFixture({ threadId: "current", turnId: "new-turn", usageLineId: "new-line",
    createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR, completedAt: now - HOUR, totalCostMicros: 9_000_000 }),
  accountKey: "current", title: "Current account" };
  const readUsageActivity = vi.fn(async (request) => ({ readAt: now, rateLimits: [], truncated: false,
    rows: request.from < previous.line.completedAt! ? [previous, current] : [current],
    limitObservation: { observedAt: now, accountKey: "current", limits: [] } }));
  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  await screen.findByRole("button", { name: "Inspect Previous account" });
  chooseSelectOption(screen.getByRole("combobox", { name: "Account" }), "OpenAI · This instance · prev");
  choosePeriod("Today");
  await waitFor(() => expect(readUsageActivity).toHaveBeenLastCalledWith(expect.objectContaining({ from: new Date(2026, 8, 28).getTime() })));
  await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
  expect(screen.getByRole("combobox", { name: "Account" })).toHaveTextContent("OpenAI · This instance · prev");
  expect(screen.getByRole("region", { name: "Usage overview" })).toHaveTextContent("$0.00 API-eq.");
  expect(screen.queryByRole("button", { name: "Inspect Current account" })).not.toBeInTheDocument();
  expect(screen.getByText("No usage in this period")).toBeInTheDocument();
});

it("keeps the thread list at the height its grip was set to", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  window.localStorage.removeItem("pwragent.usageActivity.layout");
  const readUsageActivity = vi.fn(async () => ({ rows: [usageFixture({ createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR, completedAt: now - HOUR })],
    readAt: now, rateLimits: [], truncated: false }));
  const first = render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  const grip = await screen.findByRole("separator", { name: "Resize thread list" });
  expect(document.querySelector(".usage-results")).not.toHaveAttribute("style");
  // A click without a drag keeps the list filling the window, now and next time.
  fireEvent.pointerDown(grip, { clientY: 400, pointerId: 1 });
  fireEvent.pointerUp(grip, { clientY: 400, pointerId: 1 });
  expect(window.localStorage.getItem("pwragent.usageActivity.layout")).toBeNull();
  // jsdom measures nothing, so the first step lands on the floor and the next adds to it.
  fireEvent.keyDown(grip, { key: "ArrowDown" });
  expect(document.querySelector(".usage-results")).toHaveStyle({ height: "220px" });
  fireEvent.keyDown(grip, { key: "ArrowDown" });
  expect(document.querySelector(".usage-results")).toHaveStyle({ height: "244px" });
  first.unmount();

  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  const again = await screen.findByRole("separator", { name: "Resize thread list" });
  expect(document.querySelector(".usage-results")).toHaveStyle({ height: "244px" });
  fireEvent.doubleClick(again);
  expect((document.querySelector(".usage-results") as HTMLElement).style.height).toBe("");
  expect(window.localStorage.getItem("pwragent.usageActivity.layout")).toBeNull();
});

it("rereads when the period or instances change, and on focus once the data is stale", async () => {
  let now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const readUsageActivity = vi.fn(async () => ({ rows: [], readAt: now, rateLimits: [], truncated: false }));
  render(<UsageActivity desktopApi={{ readUsageActivity, readFederationActivity: peers([{ id: "owner", label: "Owner", status: "connected" }]) }} />);
  expect(within(screen.getByRole("group", { name: "Period" })).getByRole("button", { name: "7 days" })).toHaveAttribute("aria-pressed", "true");
  await waitFor(() => expect(readUsageActivity).toHaveBeenCalledTimes(2));
  expect(readUsageActivity).toHaveBeenLastCalledWith(expect.objectContaining({ from: now - 7 * 24 * HOUR, to: now }));

  choosePeriod("24 h");
  await waitFor(() => expect(readUsageActivity).toHaveBeenCalledTimes(4));
  expect(readUsageActivity).toHaveBeenLastCalledWith(expect.objectContaining({ from: now - 24 * HOUR, to: now }));

  choosePeriod("30 days");
  await waitFor(() => expect(readUsageActivity).toHaveBeenCalledTimes(6));
  expect(readUsageActivity).toHaveBeenLastCalledWith(expect.objectContaining({ from: now - 30 * 24 * HOUR, to: now }));

  // Turning an instance off rereads the rest; the last one cannot be turned off.
  fireEvent.click(screen.getByRole("button", { name: "Owner" }));
  await waitFor(() => expect(readUsageActivity).toHaveBeenCalledTimes(7));
  expect(readUsageActivity).toHaveBeenLastCalledWith(expect.objectContaining({ federationTarget: { scope: "local" } }));
  fireEvent.click(screen.getByRole("button", { name: "Local" }));
  expect(screen.getByRole("button", { name: "Local" })).toHaveAttribute("aria-pressed", "true");

  // Fresh data survives a focus; stale data is reread.
  act(() => { window.dispatchEvent(new Event("focus")); });
  expect(readUsageActivity).toHaveBeenCalledTimes(7);
  now += 2 * 60_000;
  act(() => { window.dispatchEvent(new Event("focus")); });
  await waitFor(() => expect(readUsageActivity).toHaveBeenCalledTimes(8));
});

it("defers stale usage and peer reads until leaving Savings", async () => {
  let now = Date.UTC(2026, 8, 28, 12);
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const readUsageActivity = vi.fn(async () => ({ rows: [], readAt: now, rateLimits: [], truncated: false }));
  const readFederationActivity = vi.fn(peers([]));
  render(<UsageActivity desktopApi={{ readUsageActivity, readFederationActivity }} />);
  await waitFor(() => expect(readUsageActivity).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Savings" }));
  now += HOUR;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(readFederationActivity).toHaveBeenCalledTimes(1);
  expect(readUsageActivity).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Limits and spend" }));
  await waitFor(() => expect(readUsageActivity).toHaveBeenCalledTimes(2));
  expect(readFederationActivity).toHaveBeenCalledTimes(2);
});

it("does not poll an open or closed window and advances bounds only on requested refreshes", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const readUsageActivity = vi.fn(async () => ({ rows: [], readAt: now, rateLimits: [], truncated: false }));
  const mounted = render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  expect(readUsageActivity).toHaveBeenCalledTimes(1);
  now += HOUR;
  await act(async () => { await vi.advanceTimersByTimeAsync(HOUR); });
  expect(readUsageActivity).toHaveBeenCalledTimes(1);
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(readUsageActivity).toHaveBeenCalledTimes(2);
  expect(readUsageActivity).toHaveBeenLastCalledWith(expect.objectContaining({ to: now }));
  now += 59_000;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(readUsageActivity).toHaveBeenCalledTimes(2);
  now += 1000;
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(readUsageActivity).toHaveBeenCalledTimes(3);
  now += 1000;
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Refresh" })); });
  expect(readUsageActivity).toHaveBeenCalledTimes(4);
  expect(readUsageActivity).toHaveBeenLastCalledWith(expect.objectContaining({ to: now }));
  mounted.unmount();
  now += HOUR;
  await act(async () => { await vi.advanceTimersByTimeAsync(HOUR); window.dispatchEvent(new Event("focus")); });
  expect(readUsageActivity).toHaveBeenCalledTimes(4);
});

it("filters and ranks threads without rereading or launching analysis", async () => {
  const at = new Date(2026, 8, 28, 10).getTime();
  const row = usageFixture({ createdAt: at, startedAt: at, completedAt: at + 1000 });
  const later = { ...usageFixture({ threadId: "other", usageLineId: "other", completedAt: at + HOUR, createdAt: at, startedAt: at, totalCostMicros: 900, inputTokens: 20, uncachedInputTokens: 10, cachedInputTokens: 10, outputTokens: 10 }), title: "Later thread" };
  const readUsageActivity = vi.fn(async () => ({ rows: [row, later], readAt: at, rateLimits: [], truncated: false }));
  const analyzeUsageActivity = vi.fn();
  fakeDebounce();
  render(<UsageActivity desktopApi={{ readUsageActivity, analyzeUsageActivity }} />);
  await chooseCustomRange("2026-09-28T09:00", "2026-09-28T12:00");
  expect(readUsageActivity).toHaveBeenLastCalledWith(expect.objectContaining({ from: new Date(2026, 8, 28, 9).getTime() }));
  await screen.findByRole("button", { name: "Inspect Later thread" });
  const reads = readUsageActivity.mock.calls.length;
  expect(screen.getAllByRole("button", { name: /^Inspect / })[0]).toHaveAccessibleName("Inspect Later thread");
  chooseSelectOption(screen.getByLabelText("Sort threads"), "Most tokens");
  expect(screen.getAllByRole("button", { name: /^Inspect / })[0]).toHaveAccessibleName("Inspect Fixture thread");
  fireEvent.change(screen.getByLabelText("Find a thread"), { target: { value: "Later" } });
  expect(screen.queryByRole("button", { name: "Inspect Fixture thread" })).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Find a thread"), { target: { value: "" } });
  const plot = screen.getByRole("group", { name: "Filter threads by completion time" });
  // Three hours draw as quarter-hour bars on the clock.
  expect(within(plot).getAllByRole("button")).toHaveLength(12);
  fireEvent.click(within(plot).getByRole("button", { name: /^10\sAM–10:15\sAM:/ }));
  expect(screen.queryByRole("button", { name: "Inspect Later thread" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Inspect Fixture thread" })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /Clear time filter/ }));
  expect(screen.getByRole("button", { name: "Inspect Later thread" })).toBeInTheDocument();
  expect(readUsageActivity).toHaveBeenCalledTimes(reads);
  expect(analyzeUsageActivity).not.toHaveBeenCalled();
});

it("opens a charted thread in the main window, on its owner", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const readUsageActivity = vi.fn(async (request) => ({ readAt: now, rateLimits: [], truncated: false,
    rows: request.federationTarget?.scope === "remote"
      ? [{ ...usageFixture({ threadId: "peer-thread", createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR, completedAt: now - HOUR }), title: "Peer thread" }]
      : [] }));
  const openUsageThreadInMainWindow = vi.fn(async () => undefined);
  render(<UsageActivity desktopApi={{ readUsageActivity, openUsageThreadInMainWindow,
    readFederationActivity: peers([{ id: "owner", label: "Owner", status: "connected" }]) }} />);
  fireEvent.click(await screen.findByRole("button", { name: "Open Peer thread" }));
  expect(openUsageThreadInMainWindow).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "peer-thread",
    federationTarget: { scope: "remote", instanceId: "owner" } });
  fireEvent.click(screen.getByRole("button", { name: "Inspect Peer thread" }));
  fireEvent.click(screen.getByRole("button", { name: "Open thread ↗" }));
  expect(openUsageThreadInMainWindow).toHaveBeenCalledTimes(2);
});

it("says why work is not counted", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const running = { ...usageFixture({ threadId: "running", usageLineId: "running", createdAt: now - HOUR, startedAt: now - HOUR, completedAt: undefined }), title: "Running thread" };
  const earlier = { ...usageFixture({ threadId: "earlier", usageLineId: "earlier", createdAt: now - 30 * HOUR, startedAt: now - 30 * HOUR, completedAt: now - 20 * HOUR }), title: "Earlier thread" };
  const readUsageActivity = vi.fn(async () => ({ rows: [running, earlier], readAt: now, rateLimits: [], truncated: false }));
  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  choosePeriod("24 h");
  fireEvent.click(await screen.findByRole("button", { name: "2 not counted" }));
  expect(within(screen.getByRole("button", { name: "Inspect Running thread" })).getByText("Still running, or its end was never recorded")).toBeInTheDocument();
  expect(within(screen.getByRole("button", { name: "Inspect Earlier thread" })).getByText("Started before this period")).toBeInTheDocument();
});

it("starts Since reset at an unexpected reset and says so", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  // The weekly schedule says the window began days ago; a reset at 9:30 restarted it.
  const resetAt = now + 4 * 24 * HOUR;
  const reading = (at: number, usedPercent: number): UsageLimitObservation => ({ observedAt: at, accountKey: "acct", planType: "plus",
    limits: [{ name: "Weekly limit", windowKey: "secondary", usedPercent, resetAt, windowMinutes: 10_080 }] });
  const before = { ...usageFixture({ threadId: "before", usageLineId: "before", createdAt: now - 5 * HOUR, startedAt: now - 5 * HOUR, completedAt: now - 4 * HOUR }), title: "Before the reset" };
  const after = { ...usageFixture({ threadId: "after", usageLineId: "after", createdAt: now - HOUR, startedAt: now - HOUR, completedAt: now - 30 * 60_000 }), title: "After the reset" };
  const readUsageActivity = vi.fn(async () => ({ rows: [before, after], readAt: now, rateLimits: [], truncated: false,
    limitObservation: reading(now - 10 * 60_000, 7),
    limitHistory: [reading(now - 4 * HOUR, 62), reading(now - 2.5 * HOUR, 1), reading(now - 10 * 60_000, 7)] }));
  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  expect(await screen.findByText(/Unexpected reset seen/)).toBeInTheDocument();
  expect(readUsageActivity).toHaveBeenCalledTimes(1);
  expect(readUsageActivity).toHaveBeenNthCalledWith(1, expect.objectContaining({ from: now - 7 * 24 * HOUR, to: now }));
  choosePeriod("Since reset");
  expect(within(screen.getByRole("group", { name: "Period" })).getByRole("button", { name: "Since reset" })).toHaveAttribute("aria-pressed", "true");
  // Switching to Since reset reads directly over the observed reset window so
  // owners bucket helper rollups cleanly inside it.
  await waitFor(() => expect(readUsageActivity).toHaveBeenCalledTimes(2));
  expect(readUsageActivity).toHaveBeenNthCalledWith(2, expect.objectContaining({ from: now - 2.5 * HOUR, to: now }));
  expect(screen.getByRole("img", { name: "Weekly limit 7% used" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Inspect After the reset" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Inspect Before the reset" })).not.toBeInTheDocument();
  // A turn that finished before the reset is outside the window, not work left uncounted.
  expect(screen.queryByRole("button", { name: /not counted/ })).not.toBeInTheDocument();
});

it("reads a monthly credit limit from its start, once more, within the 31-day bound", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const credit: UsageLimitObservation = { observedAt: now - HOUR, accountKey: "work", planType: "business", limits: [
    { name: "Individual limit", windowKey: "individual", usedPercent: 37.2, used: 37_223, limit: 100_000, resetAt: new Date(2026, 8, 30).getTime() },
    { name: "Credits", windowKey: "credits", hasCredits: true },
  ] };
  const readUsageActivity = vi.fn(async () => ({ rows: [], readAt: now, rateLimits: [], truncated: false, limitObservation: credit }));
  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  expect(await screen.findByRole("img", { name: "Individual limit 37% used" })).toBeInTheDocument();
  expect(screen.getByText(/37.2K of 100K used/)).toBeInTheDocument();
  expect(screen.getByText("Available")).toBeInTheDocument();
  choosePeriod("Since reset");
  await waitFor(() => expect(readUsageActivity).toHaveBeenCalledTimes(2));
  expect(readUsageActivity).toHaveBeenLastCalledWith(expect.objectContaining({ from: new Date(2026, 7, 30).getTime(), to: now }));
});

/** Turns over a 9 AM–noon custom range, which charts as quarter-hour bars. */
async function renderSlices(rows: ReturnType<typeof usageFixture>[], desktopApi: Record<string, unknown> = {}) {
  const readUsageActivity = vi.fn(async () => ({ rows, readAt: new Date(2026, 8, 28, 12).getTime(), rateLimits: [], truncated: false }));
  fakeDebounce();
  render(<UsageActivity desktopApi={{ readUsageActivity, ...desktopApi }} />);
  await chooseCustomRange("2026-09-28T09:00", "2026-09-28T12:00");
  expect(readUsageActivity).toHaveBeenLastCalledWith(expect.objectContaining({ from: new Date(2026, 8, 28, 9).getTime() }));
  await screen.findAllByRole("button", { name: /^Inspect / });
  const plot = screen.getByRole("group", { name: "Filter threads by completion time" });
  return { plot, bar: (label: RegExp) => within(plot).getByRole("button", { name: label }) };
}
const sliceTurn = (thread: string, minute: number, dollars: number, extra: Record<string, unknown> = {}) => {
  const start = new Date(2026, 8, 28, 9, 30).getTime();
  return { ...usageFixture({ threadId: thread, usageLineId: `${thread}-${minute}`, turnId: `${thread}-${minute}`, createdAt: start, startedAt: start,
    completedAt: new Date(2026, 8, 28, 10, minute).getTime(), totalCostMicros: dollars * 1_000_000, ...extra }), title: `${thread} thread` };
};
const cardOf = (bar: HTMLElement) => document.getElementById(bar.getAttribute("aria-describedby") ?? "")!;
const cardRows = (card: HTMLElement) => [...card.querySelectorAll(".usage-slice-card__row")].map((row) => row.textContent);

it("names what is in a slice on hover, in stack order, and follows the segment under the pointer", async () => {
  // Five threads get chart colors; f and g share Other.
  const { plot, bar } = await renderSlices([sliceTurn("a", 5, 4), sliceTurn("a", 6, 3), sliceTurn("b", 5, 6), sliceTurn("c", 5, 5),
    sliceTurn("d", 5, 4), sliceTurn("e", 5, 3), sliceTurn("f", 5, 2), sliceTurn("g", 5, 1), sliceTurn("h", 65, 1)]);
  const slice = bar(/^10\sAM–10:15\sAM:/);
  expect(slice).not.toHaveAttribute("aria-describedby");
  fireEvent.mouseEnter(slice);
  const card = cardOf(slice);
  expect(card).toHaveTextContent(/^10\sAM–10:15\sAM\$28\.00/);
  expect(card).toHaveTextContent("8 completed turns · 7 threads");
  // Top of the stack first: the highest series down to series 0, then Other, counted.
  expect(cardRows(card)).toEqual(["e thread1 turn · $2.57 est. used earlier · This instance$3.00", "d thread1 turn · $3.43 est. used earlier · This instance$4.00",
    "c thread1 turn · $4.29 est. used earlier · This instance$5.00", "b thread1 turn · $5.14 est. used earlier · This instance$6.00", "a thread2 turns · $5.93 est. used earlier · This instance$7.00",
    "2 other threads2 turns$3.00"]);
  expect(card).toHaveTextContent("Click to pin and filter");
  expect(plot).toHaveClass("is-dimmed");
  expect(slice).toHaveClass("is-shown");

  // The segment under the pointer is outlined, and its card row and legend entry light.
  const segment = slice.querySelector(".usage-series--1")!;
  fireEvent.mouseEnter(segment);
  expect(segment).toHaveClass("is-hot");
  expect(card.querySelector(".usage-slice-card__row.is-hot")).toHaveTextContent("b thread");
  expect(document.querySelector(".usage-timeline__legend")).toHaveAttribute("data-hot", "1");
  fireEvent.mouseLeave(slice);
  expect(document.getElementById(card.id)).toBeNull();
  expect(plot).not.toHaveClass("is-dimmed");
  // An empty slice draws no card.
  fireEvent.mouseEnter(bar(/^9\sAM–9:15\sAM:/));
  expect(document.querySelector(".usage-slice-card")).toBeNull();

  // The legend names its threads through the portal tooltip, never a native
  // title, which could linger over the bars and name the wrong one.
  const legend = document.querySelector(".usage-timeline__legend")!;
  expect(legend.querySelectorAll("[title]")).toHaveLength(0);
  expect(legend.querySelector(".usage-timeline__legend-item")).toHaveAttribute("data-tooltip", "a thread");
});

it("keeps the slice card inside the plot when its bar leaves no room beside it", async () => {
  const { bar } = await renderSlices([sliceTurn("a", 5, 7)]);
  const slice = bar(/^10\sAM–10:15\sAM:/);
  // jsdom has no layout: the plot is 600px wide and this one bar fills it,
  // as a single slice does in a window that began minutes ago.
  const rect = (left: number, width: number) => ({ left, right: left + width, width, top: 0, bottom: 110, height: 110, x: left, y: 0 }) as DOMRect;
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("usage-timeline__plot") || this === slice ? rect(100, 600) : original.call(this);
  });
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("usage-slice-card") ? 280 : 0;
  });
  fireEvent.mouseEnter(slice);
  // Flush against the plot's right edge, not 8px past it.
  expect(cardOf(slice).style.left).toBe("320px");
  expect(cardOf(slice).style.right).toBe("");
});

it("pins a slice on click, says so in the chart and the list, and walks slices by keyboard", async () => {
  const openUsageThreadInMainWindow = vi.fn(async () => undefined);
  const { plot, bar } = await renderSlices([sliceTurn("a", 5, 7), sliceTurn("b", 5, 6), sliceTurn("c", 5, 5), sliceTurn("d", 5, 4),
    sliceTurn("e", 5, 3), sliceTurn("f", 5, 2), sliceTurn("g", 5, 1), sliceTurn("h", 65, 1)], { openUsageThreadInMainWindow });
  const slice = bar(/^10\sAM–10:15\sAM:/);
  // The bars are one Tab stop, the latest slice with turns in it.
  expect(within(plot).getAllByRole("button").filter((button) => button.tabIndex === 0)).toEqual([bar(/^11\sAM–11:15\sAM:/)]);
  fireEvent.mouseEnter(slice);
  fireEvent.click(slice);
  fireEvent.mouseLeave(slice);
  const card = screen.getByRole("group", { name: /^10\sAM–10:15\sAM slice$/ });
  expect(slice).toHaveAttribute("aria-pressed", "true");
  expect(slice).toHaveClass("is-selected");
  expect(plot).not.toHaveClass("is-dimmed");
  expect(screen.getByRole("button", { name: /^Unpin 10\sAM–10:15\sAM$/ })).toBeInTheDocument();
  expect(document.querySelector(".usage-results__title")).toHaveTextContent("Threads 7 of 8");
  expect(screen.getByRole("button", { name: "Clear time filter" })).toHaveTextContent(/^Completed 10\sAM–10:15\sAM×$/);
  // Pinned, Other lists its threads, and each name opens its thread.
  expect(cardRows(card).slice(-2)).toEqual(["f thread ↗1 turn · $1.71 est. used earlier · This instance$2.00", "g thread ↗1 turn · $0.86 est. used earlier · This instance$1.00"]);
  fireEvent.click(within(card).getByRole("button", { name: "Open g thread" }));
  expect(openUsageThreadInMainWindow).toHaveBeenCalledExactlyOnceWith({ backend: "codex", threadId: "g" });
  expect(within(document.querySelector<HTMLElement>(".usage-timeline__legend")!).getByRole("button", { name: "Open a thread" }))
    .toHaveAttribute("data-tooltip", "Open a thread");

  // The arrows pass over empty slices, and the pin and focus follow.
  act(() => slice.focus());
  fireEvent.keyDown(slice, { key: "ArrowRight" });
  const next = bar(/^11\sAM–11:15\sAM:/);
  expect(next).toHaveFocus();
  expect(next).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("group", { name: /^11\sAM–11:15\sAM slice$/ })).toHaveTextContent("h thread");
  expect(document.querySelector(".usage-results__title")).toHaveTextContent("Threads 1 of 8");
  // Escape from inside the card unpins and puts focus back on the bar.
  const action = within(screen.getByRole("group", { name: /slice$/ })).getByRole("button", { name: "Open h thread" });
  act(() => action.focus());
  fireEvent.keyDown(action, { key: "Escape" });
  expect(screen.queryByRole("group", { name: /slice$/ })).not.toBeInTheDocument();
  expect(next).toHaveFocus();
  expect(next).toHaveAttribute("aria-pressed", "false");
  expect(document.querySelector(".usage-results__title")).toHaveTextContent(/^Threads 8$/);

  // A single-segment slice still pins, and the chip unpins it.
  fireEvent.click(next);
  expect(screen.getByRole("group", { name: /^11\sAM–11:15\sAM slice$/ })).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /^Unpin 11\sAM–11:15\sAM$/ }));
  expect(screen.queryByRole("button", { name: "Clear time filter" })).not.toBeInTheDocument();
  expect(next).toHaveFocus();
});

it("reads a slice by model, and a pinned model name narrows the threads to it", async () => {
  const { bar } = await renderSlices([sliceTurn("a", 5, 3, { model: "gpt-6", modelLabel: "GPT-6" }),
    sliceTurn("b", 6, 2, { model: "gpt-6", modelLabel: "GPT-6" }), sliceTurn("c", 7, 1, { model: "grok-5", modelLabel: "Grok 5" })]);
  fireEvent.click(within(screen.getByRole("group", { name: "Spend by" })).getByRole("button", { name: /^Model(?::|$)/ }));
  const slice = bar(/^10\sAM–10:15\sAM:/);
  fireEvent.mouseEnter(slice);
  expect(cardOf(slice)).toHaveTextContent("3 completed turns · 2 models");
  expect(cardRows(cardOf(slice))).toEqual(["Grok 51 turn · $0.81 est. used earlier · This instance$1.00", "GPT-62 threads · 2 turns · $4.24 est. used earlier$5.00"]);
  fireEvent.click(slice);
  const card = screen.getByRole("group", { name: /slice$/ });
  fireEvent.click(within(card).getByRole("button", { name: "Grok 5" }));
  expect(screen.getByText("Model: Grok 5")).toBeInTheDocument();
  expect(within(card).getByRole("button", { name: "Grok 5" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.queryByRole("button", { name: "Inspect a thread" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Inspect c thread" })).toBeInTheDocument();
});

it("names each instance toggle by its short name, with the full name as its tooltip", async () => {
  const readUsageActivity = vi.fn(async () => ({ rows: [], readAt: Date.now(), rateLimits: [], truncated: false }));
  const readFederationActivity = vi.fn(async () => ({ health: {
    localLabel: "Harold-MBP-M5-Max", localShortLabel: "M5 Max",
    peers: [
      { id: "win", label: "DESKTOP-17ISFOI", profileName: "dev", shortLabel: "Win-Tower", status: "connected" },
      { id: "win-default", label: "DESKTOP-17ISFOI", profileName: "default", shortLabel: "Win-Tower", status: "connected" },
    ],
  } }) as ReadFederationActivityResponse);
  render(<UsageActivity desktopApi={{ readUsageActivity, readFederationActivity }} />);

  const instances = screen.getByRole("group", { name: "Instances" });
  // The accessible name stays the full name, as for every instance chip.
  const remote = await within(instances).findByRole("button", { name: "DESKTOP-17ISFOI (dev)" });
  expect(remote).toHaveTextContent("Win-Tower (dev)");
  expect(remote).toHaveAttribute("title", "DESKTOP-17ISFOI (dev)");
  const remoteDefault = within(instances).getByRole("button", { name: "DESKTOP-17ISFOI" });
  expect(remoteDefault).toHaveTextContent(/^Win-Tower$/);
  expect(remoteDefault).toHaveAttribute("title", "DESKTOP-17ISFOI");
  const local = within(instances).getByRole("button", { name: "Harold-MBP-M5-Max" });
  expect(local).toHaveTextContent("M5 Max");
});

it("deduplicates OpenAI account daily token history across federated owners, preserves omitted gaps, and keeps ledger detail separate", async () => {
  const now = Date.UTC(2026, 10, 24, 18, 0, 0);
  vi.spyOn(Date, "now").mockReturnValue(now);
  const sharedAccountKey = "acct-pro-shared";
  const measuredAt = Date.UTC(2026, 10, 23, 15, 0, 0);
  const turn = usageFixture({
    usageLineId: "openai-turn-1",
    threadId: "thread-openai",
    turnId: "turn-openai",
    provider: "openai",
    createdAt: measuredAt - 60_000,
    startedAt: measuredAt - 60_000,
    completedAt: measuredAt,
    uncachedInputTokens: 200_000,
    cachedInputTokens: 0,
    outputTokens: 50_000,
    totalTokens: 250_000,
    totalCostMicros: 1_500_000,
  });
  const sharedBuckets = [
    { startDate: "2026-11-21", tokens: 1_000_000 },
    // 2026-11-22 intentionally omitted by provider — must render as gap, not zero.
    { startDate: "2026-11-23", tokens: 2_000_000 },
  ];
  const readUsageActivity = vi.fn(async (request) => {
    const id = request.federationTarget?.instanceId;
    if (id === "legacy-peer") {
      // Older PwrAgent omits accountTokenUsage completely.
      return { rows: [], readAt: now, rateLimits: [], truncated: false };
    }
    if (id === "proxy-outpost") {
      // New Outpost with OpenAI disabled returns an explicit empty array.
      return { rows: [], readAt: now, rateLimits: [], truncated: false, accountTokenUsage: [] };
    }
    return {
      rows: id === "outpost" ? [{ ...turn, accountKey: sharedAccountKey }] : [{ ...turn, accountKey: sharedAccountKey }],
      readAt: now,
      rateLimits: [],
      truncated: false,
      accountTokenUsage: [{
        provider: "openai",
        accountKey: sharedAccountKey,
        planType: "pro",
        observedAt: id === "outpost" ? now - 5_000 : now,
        status: "available" as const,
        dailyUsageBuckets: sharedBuckets,
        summary: {
          lifetimeTokens: 10_000_000,
          peakDailyTokens: 2_000_000,
          currentStreakDays: 12,
          longestStreakDays: 20,
        },
      }],
    };
  });

  render(<UsageActivity desktopApi={{
    readUsageActivity,
    readFederationActivity: peers([
      { id: "outpost", label: "Build Outpost", status: "connected" },
      { id: "proxy-outpost", label: "Proxy Outpost", status: "connected" },
      { id: "legacy-peer", label: "Legacy Mac", status: "connected" },
    ]),
  }} />);

  const trend = await screen.findByRole("region", { name: "Account daily token trend" });
  expect(readUsageActivity).toHaveBeenCalledWith(expect.objectContaining({ includeAccountTokenUsage: true }));
  // Deduplicated across Local + Build Outpost: 1M + 2M = 3M (NOT 6M, and NOT 3.25M adding PwrAgent's 250K!).
  expect(trend).toHaveTextContent("deduplicated across Build Outpost, Local");
  expect(trend).toHaveTextContent("3M tokens across 2 reported days");
  expect(trend).toHaveTextContent("PwrAgent measured this period (included above) 250K");
  expect(trend).toHaveTextContent("Not a quota percentage and not added to PwrAgent's per-thread ledger below");
  expect(trend).toHaveTextContent("today is not yet reported by OpenAI");
  expect(trend).toHaveTextContent("1 omitted day shown as gaps, not zero");
  // Legacy Mac omitted accountTokenUsage -> noted as older peer; Proxy Outpost returned [] -> NOT flagged.
  expect(trend).toHaveTextContent("Legacy Mac did not report account-wide token history");
  expect(trend).not.toHaveTextContent("Proxy Outpost did not report");

  // Omitted date renders as a gap button with an explicit omitted label (never 0 tokens).
  const omittedBar = within(trend).getByRole("button", { name: /Nov 22, 2026 \(UTC\): Not reported by OpenAI \(omitted, not zero\)/ });
  fireEvent.click(omittedBar);
  expect(trend).toHaveTextContent("Omitted by OpenAI (no bucket reported, not zero)");

  // PwrAgent's measured per-thread API-equivalent ledger remains intact below.
  expect(screen.getByRole("button", { name: "Inspect Fixture thread" })).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "Usage overview" })).toHaveTextContent("$1.50 API-eq.");
});

it("shows auth-required status cleanly when Codex uses API-key or signed-out auth", async () => {
  const now = Date.UTC(2026, 10, 24, 18, 0, 0);
  vi.spyOn(Date, "now").mockReturnValue(now);
  const readUsageActivity = vi.fn(async () => ({
    rows: [],
    readAt: now,
    rateLimits: [],
    truncated: false,
    accountTokenUsage: [{
      provider: "openai",
      observedAt: now,
      status: "auth_required" as const,
    }],
  }));

  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  const trend = await screen.findByRole("region", { name: "Account daily token trend" });
  expect(trend).toHaveTextContent("requires a ChatGPT/Codex account sign-in");
});

it("asks a peer that failed the first read for account token history again, not mistaking it for an older peer", async () => {
  const now = new Date(2026, 10, 24, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const resetAt = now + 4 * 24 * HOUR;
  const reading = (at: number, usedPercent: number): UsageLimitObservation => ({ observedAt: at, accountKey: "acct", planType: "plus",
    limits: [{ name: "Weekly limit", windowKey: "secondary", usedPercent, resetAt, windowMinutes: 10_080 }] });
  let peerCalls = 0;
  // Since reset reads twice: the first pass, then once more over the limit
  // window. The peer times out on the first pass only.
  let failNextPeerRead = false;
  const readUsageActivity = vi.fn(async (request) => {
    if (request.federationTarget?.instanceId === "flaky-peer") {
      peerCalls += 1;
      if (failNextPeerRead) { failNextPeerRead = false; throw new Error("peer timed out"); }
      // A current peer answers the flag with an explicit (possibly empty) list.
      return { rows: [], readAt: now, rateLimits: [], truncated: false,
        ...request.includeAccountTokenUsage ? { accountTokenUsage: [] } : {} };
    }
    return { rows: [], readAt: now, rateLimits: [], truncated: false,
      // The 7-day default read carries no limit reading, so Since reset starts
      // without a known window and reads twice, as on a first open.
      ...request.from === now - 7 * 24 * HOUR ? {} : {
        limitObservation: reading(now - 10 * 60_000, 7),
        limitHistory: [reading(now - 4 * HOUR, 62), reading(now - 2.5 * HOUR, 1), reading(now - 10 * 60_000, 7)],
      },
      accountTokenUsage: [{ provider: "openai", accountKey: "acct", observedAt: now, status: "available" as const,
        dailyUsageBuckets: [{ startDate: "2026-11-23", tokens: 1_000 }] }] };
  });
  render(<UsageActivity desktopApi={{
    readUsageActivity,
    readFederationActivity: peers([{ id: "flaky-peer", label: "Flaky Mac", status: "connected" }]),
  }} />);
  await screen.findByRole("region", { name: "Account daily token trend" });
  await waitFor(() => expect(peerCalls).toBe(1));
  await waitFor(() => expect(screen.getByRole("button", { name: "Refresh" })).toBeEnabled());
  failNextPeerRead = true;
  choosePeriod("Since reset");
  await waitFor(() => expect(peerCalls).toBe(3));
  const trend = screen.getByRole("region", { name: "Account daily token trend" });
  await waitFor(() => expect(trend).toHaveTextContent("1K tokens across 1 reported day"));
  const peerReads = readUsageActivity.mock.calls.map(([request]) => request)
    .filter((request) => request.federationTarget?.instanceId === "flaky-peer");
  expect(peerReads.at(-1)).toEqual(expect.objectContaining({ includeAccountTokenUsage: true }));
  expect(trend).not.toHaveTextContent("Flaky Mac did not report");
});

it("labels the chart's peak by its range and the provider's all-time peak separately", async () => {
  const now = Date.UTC(2026, 10, 24, 18, 0, 0);
  vi.spyOn(Date, "now").mockReturnValue(now);
  const readUsageActivity = vi.fn(async () => ({ rows: [], readAt: now, rateLimits: [], truncated: false,
    accountTokenUsage: [{ provider: "openai", accountKey: "acct", observedAt: now, status: "available" as const,
      dailyUsageBuckets: [{ startDate: "2026-11-23", tokens: 2_000_000 }],
      summary: { peakDailyTokens: 9_000_000 } }] }));
  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  const trend = await screen.findByRole("region", { name: "Account daily token trend" });
  await waitFor(() => expect(trend).toHaveTextContent("Peak day 2M"));
  expect(trend).toHaveTextContent("All-time peak 9M");
});

it("shows per-provider tokens, cost, cache savings, and model/day breakdown across federated instances", async () => {
  const now = new Date(2026, 10, 24, 15, 0).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const row = (overrides: Partial<ReturnType<typeof usageFixture>["line"]> & { title?: string }) => {
    const { title, ...lineOverrides } = overrides;
    const fixture = usageFixture({
      createdAt: now - 2 * HOUR,
      startedAt: now - 2 * HOUR,
      completedAt: now - HOUR,
      ...lineOverrides,
    });
    return title ? { ...fixture, title } : fixture;
  };
  const readUsageActivity = vi.fn(async (request) => {
    if (request.federationTarget?.instanceId === "m2-max") {
      return {
        rows: [
          row({
            usageLineId: "claude-1", threadId: "claude-thread", turnId: "claude-turn",
            title: "Claude refactor", backend: "claude", provider: "anthropic",
            model: "claude-opus-4-6", modelLabel: "Claude Opus 4.6",
            uncachedInputTokens: 100_000, cacheWriteInputTokens: 20_000,
            cachedInputTokens: 3_000_000, outputTokens: 50_000, totalTokens: 3_150_000,
            uncachedInputCostMicros: 400_000, cacheWriteInputCostMicros: 125_000,
            cachedInputCostMicros: 1_500_000, outputCostMicros: 1_250_000, totalCostMicros: 3_275_000,
          }),
          row({
            usageLineId: "grok-1", threadId: "grok-thread", turnId: "grok-turn",
            title: "Grok triage", backend: "acp:grok", provider: "xai",
            model: "grok-4", modelLabel: "Grok 4",
            uncachedInputTokens: 50_000, cachedInputTokens: 900_000, outputTokens: 50_000, totalTokens: 1_000_000,
            uncachedInputCostMicros: 150_000, cachedInputCostMicros: 250_000,
            outputCostMicros: 600_000, totalCostMicros: 1_000_000,
          }),
        ],
        readAt: now, rateLimits: [], truncated: false,
      };
    }
    return {
      rows: [
        row({
          usageLineId: "codex-1", threadId: "codex-thread", turnId: "codex-turn",
          title: "Codex fix", backend: "codex", provider: "openai",
          model: "gpt-5.4", modelLabel: "GPT-5.4",
          uncachedInputTokens: 200_000, cachedInputTokens: 6_000_000, outputTokens: 100_000, totalTokens: 6_300_000,
          uncachedInputCostMicros: 500_000, cachedInputCostMicros: 1_500_000,
          outputCostMicros: 1_500_000, totalCostMicros: 3_500_000,
        }),
      ],
      readAt: now, rateLimits: [], truncated: false,
    };
  });

  render(<UsageActivity desktopApi={{
    readUsageActivity,
    readFederationActivity: peers([{ id: "m2-max", label: "M2 Max", status: "connected" }]),
  }} />);

  const overview = await screen.findByRole("region", { name: "Usage overview" });
  expect(overview).toHaveTextContent("10.5M");
  expect(overview).toHaveTextContent("$7.78 API-eq.");
  const providerList = within(overview).getByRole("group", { name: "Usage by provider" });
  expect(providerList).toHaveTextContent("OpenAI");
  expect(providerList).toHaveTextContent("Anthropic");
  expect(providerList).toHaveTextContent("xAI");
  expect(within(overview).getByRole("group", { name: "Token totals and cache savings" })).toHaveTextContent("Cache savings");
  expect(overview).toHaveTextContent("GPT-5.4");
  expect(overview).toHaveTextContent("Claude Opus 4.6");
  expect(overview).toHaveTextContent("Grok 4");
  expect(within(overview).queryByRole("button", { name: "Clear filters" })).not.toBeInTheDocument();

  // A share percentage only ever sits beside the figure it is a share of: the
  // breakdown column left of Share is the active metric, and the provider bar's
  // readout is the share alone (the other metric rides with the thread count).
  const columnBeforeShare = () => {
    const head = [...overview.querySelectorAll(".usage-overview__table-head > span")].map((node) => node.textContent);
    return head[head.indexOf("Share") - 1];
  };
  const providerShareReadouts = () => [...providerList.querySelectorAll(".usage-overview__provider-sub")].map((node) => node.textContent);
  expect(columnBeforeShare()).toBe("Tokens");
  for (const readout of providerShareReadouts()) expect(readout).toMatch(/^(<0\.1|\d+(\.\d)?)%$/);

  // Switching to Cost flips the hero figure to dollars.
  fireEvent.click(within(overview).getByRole("button", { name: "Cost" }));
  expect(overview).toHaveTextContent("Daily API-equivalent cost");
  expect(columnBeforeShare()).toBe("Cost");
  for (const readout of providerShareReadouts()) expect(readout).toMatch(/^(<0\.1|\d+(\.\d)?)%$/);

  // Hovering a trend point shows a tooltip with the time point and providers in descending order.
  const trendHits = within(within(overview).getByRole("group", { name: "Daily provider trend" })).getAllByRole("button");
  fireEvent.mouseEnter(trendHits.at(-1)!);
  const tooltip = within(overview).getByRole("tooltip");
  expect(tooltip).toHaveTextContent(/Nov 24/);
  expect(tooltip).toHaveTextContent("$7.78");
  const tooltipNames = [...tooltip.querySelectorAll(".usage-overview__tooltip-name")].map((node) => node.textContent);
  expect(tooltipNames).toEqual(["OpenAI", "Anthropic", "xAI"]);
  fireEvent.mouseLeave(trendHits.at(-1)!.parentElement!.parentElement!);
  expect(within(overview).queryByRole("tooltip")).not.toBeInTheDocument();

  // Tri-state multi-select: click Anthropic (include), then xAI (multi-include),
  // then Anthropic again (exclude) so only xAI remains, then clear filters.
  // Rows are looked up again after every click, so a re-rendered band cannot
  // leave an assertion reading a detached node.
  const providerRows = () => within(screen.getByRole("group", { name: "Usage by provider" }));
  const anthropicButton = () => providerRows().getByRole("button", { name: /Anthropic/ });
  const xaiButton = () => providerRows().getByRole("button", { name: /xAI/ });
  fireEvent.click(anthropicButton());
  expect(anthropicButton()).toHaveAttribute("aria-pressed", "true");
  // Overview filters scope everything below except account limits: Spend by
  // charts and lists only the included provider's threads.
  const spendByLegend = () => document.querySelector(".usage-timeline__legend")!;
  expect(spendByLegend()).toHaveTextContent("Claude refactor");
  expect(spendByLegend()).not.toHaveTextContent("Codex fix");
  expect(spendByLegend()).not.toHaveTextContent("Grok triage");
  expect(screen.getByRole("button", { name: "Inspect Claude refactor" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Inspect Codex fix" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Inspect Grok triage" })).not.toBeInTheDocument();

  // Adding a second included provider shows both without clearing the first.
  fireEvent.click(xaiButton());
  expect(xaiButton()).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Inspect Claude refactor" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Inspect Grok triage" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Inspect Codex fix" })).not.toBeInTheDocument();

  // Clicking Anthropic a second time flips it to excluded, leaving xAI included.
  fireEvent.click(anthropicButton());
  expect(anthropicButton()).toHaveAttribute("aria-pressed", "false");
  expect(anthropicButton()).toHaveAccessibleName(/, excluded$/);
  expect(screen.queryByRole("button", { name: "Inspect Claude refactor" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Inspect Grok triage" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Inspect Codex fix" })).not.toBeInTheDocument();

  // Removing xAI leaves only Anthropic excluded, so OpenAI + xAI are shown.
  fireEvent.click(within(overview).getByRole("button", { name: "Remove xAI provider filter" }));
  expect(screen.getByRole("button", { name: "Inspect Codex fix" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Inspect Grok triage" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Inspect Claude refactor" })).not.toBeInTheDocument();

  // Clicking Anthropic a third time returns it to unfiltered and clears the filter bar.
  fireEvent.click(anthropicButton());
  expect(anthropicButton()).toHaveAttribute("aria-pressed", "false");
  expect(screen.getByRole("button", { name: "Inspect Claude refactor" })).toBeInTheDocument();
  expect(within(overview).queryByRole("button", { name: "Clear filters" })).not.toBeInTheDocument();

  // Model breakdown rows use the same tri-state include/exclude + Clear filters button.
  // Scoped to the Breakdown rows: an included model also gets a "Remove GPT-5.4 · OpenAI model filter" chip.
  const gptButton = () => within(screen.getByRole("region", { name: "Usage overview" })
    .querySelector<HTMLElement>(".usage-overview__table-body")!).getByRole("button", { name: /GPT-5\.4/ });
  fireEvent.click(gptButton());
  expect(gptButton()).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Inspect Codex fix" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Inspect Claude refactor" })).not.toBeInTheDocument();

  fireEvent.click(gptButton());
  expect(gptButton()).toHaveAttribute("aria-pressed", "false");
  expect(gptButton()).toHaveAccessibleName(/, excluded$/);
  expect(screen.queryByRole("button", { name: "Inspect Codex fix" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Inspect Claude refactor" })).toBeInTheDocument();

  // Clear filters resets everything in one click.
  fireEvent.click(within(overview).getAllByRole("button", { name: "Clear filters" })[0]);
  expect(gptButton()).toHaveAttribute("aria-pressed", "false");
  expect(screen.getByRole("button", { name: "Inspect Codex fix" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Inspect Claude refactor" })).toBeInTheDocument();

  // Switching breakdown tab to Day shows daily totals.
  fireEvent.click(within(overview).getByRole("button", { name: "Day" }));
  expect(overview).toHaveTextContent("3 threads · 3 turns");
});

it("states an excluded Overview row in its accessible name, not as a half-pressed toggle", async () => {
  const now = new Date(2026, 10, 24, 15, 0).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const at = { createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR, completedAt: now - HOUR };
  const readUsageActivity = vi.fn(async () => ({ readAt: now, rateLimits: [], truncated: false,
    rows: [
      usageFixture({ ...at, usageLineId: "codex-1", threadId: "codex-thread", turnId: "codex-turn",
        backend: "codex", provider: "openai", model: "gpt-5.4", modelLabel: "GPT-5.4" }),
      usageFixture({ ...at, usageLineId: "claude-1", threadId: "claude-thread", turnId: "claude-turn",
        backend: "claude", provider: "anthropic", model: "claude-opus-4-6", modelLabel: "Claude Opus 4.6" }),
    ] }));
  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  await screen.findByRole("region", { name: "Usage overview" });
  // Look each row up again after every click, so a re-rendered band cannot
  // leave the assertions reading a detached node.
  const overview = () => screen.getByRole("region", { name: "Usage overview" });
  const rows = {
    provider: () => within(within(overview()).getByRole("group", { name: "Usage by provider" }))
      .getByRole("button", { name: /^Anthropic/ }),
    model: () => within(overview().querySelector<HTMLElement>(".usage-overview__table-body")!)
      .getByRole("button", { name: /Claude Opus 4\.6/ }),
  };

  for (const [label, row] of Object.entries(rows)) {
    expect(row(), label).toHaveAttribute("aria-pressed", "false");
    expect(row(), label).not.toHaveAccessibleName(/excluded/);

    fireEvent.click(row());
    expect(row(), label).toHaveAttribute("aria-pressed", "true");
    expect(row(), label).not.toHaveAccessibleName(/excluded/);

    // The second click removes the row's turns from every total. A toggle
    // announced as "mixed" reads as partially pressed, so the name says it.
    fireEvent.click(row());
    expect(row(), label).toHaveAttribute("data-filter-state", "exclude");
    expect(row(), label).not.toHaveAttribute("aria-pressed", "mixed");
    expect(row(), label).toHaveAttribute("aria-pressed", "false");
    expect(row(), label).toHaveAccessibleName(/, excluded$/);

    fireEvent.click(row());
    expect(row(), label).toHaveAttribute("aria-pressed", "false");
    expect(row(), label).not.toHaveAccessibleName(/excluded/);
  }
});

it("names a sub-day Overview chart without \"Daily\" and puts the period peak on the top axis label", async () => {
  const now = new Date(2026, 10, 24, 15, 0).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const readUsageActivity = vi.fn(async () => ({ readAt: now, rateLimits: [], truncated: false,
    rows: [usageFixture({ createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR, completedAt: now - HOUR })] }));
  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  const overview = await screen.findByRole("region", { name: "Usage overview" });
  // The 7-day default charts one bucket per day; the peak bucket's top edge
  // sits on the top label, which names that peak.
  expect(overview).toHaveTextContent("Daily processed tokens");
  const topEdgeY = () => Math.min(...[...overview.querySelectorAll(".usage-overview__band-line")]
    .flatMap((path) => [...(path.getAttribute("d") ?? "").matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((pair) => Number(pair[2]))));
  expect(topEdgeY()).toBe(0);

  choosePeriod("Today");
  await waitFor(() => expect(readUsageActivity).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(within(screen.getByRole("region", { name: "Usage overview" })).getByRole("group", { name: "Provider trend" })).toBeInTheDocument());
  expect(screen.getByRole("region", { name: "Usage overview" })).toHaveTextContent("Processed tokens");
  expect(screen.getByRole("region", { name: "Usage overview" })).not.toHaveTextContent("Daily");
});

it("says an Overview total is unavailable, not zero, when no instance could be read", async () => {
  const now = new Date(2026, 10, 24, 15, 0).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const readUsageActivity = vi.fn(async () => { throw new Error("database is locked"); });
  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  const overview = await screen.findByRole("region", { name: "Usage overview" });
  expect(overview).toHaveTextContent("Unavailable");
  expect(overview).not.toHaveTextContent("$0.00");
});

it("reads 90 days in pieces every owner accepts and counts turns older than 31 days", async () => {
  const now = new Date(2026, 10, 25, 13, 31).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const old = { ...usageFixture({ threadId: "old", turnId: "old-turn", usageLineId: "old-line",
    createdAt: now - 60 * 24 * HOUR, startedAt: now - 60 * 24 * HOUR, completedAt: now - 60 * 24 * HOUR + HOUR }), title: "Old thread" };
  const recent = { ...usageFixture({ threadId: "recent", turnId: "recent-turn", usageLineId: "recent-line",
    createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR, completedAt: now - HOUR }), title: "Recent thread" };
  const readUsageActivity = vi.fn(async (request: { from: number; to: number }) => {
    // Every owner, including older peers, rejects a window over 31 days.
    if (request.to - request.from > 31 * 24 * HOUR) throw new Error("Select a usage window of at most 31 days.");
    return { readAt: now, rateLimits: [], truncated: false,
      rows: [old, recent].filter((row) => row.line.startedAt! < request.to && row.line.completedAt! >= request.from) };
  });
  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  await screen.findByRole("button", { name: "Inspect Recent thread" });
  expect(screen.queryByRole("button", { name: "Inspect Old thread" })).not.toBeInTheDocument();

  readUsageActivity.mockClear();
  choosePeriod("90 days");
  expect(await screen.findByRole("button", { name: "Inspect Old thread" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Inspect Recent thread" })).toBeInTheDocument();
  const windows = readUsageActivity.mock.calls.map(([request]) => request);
  expect(windows.length).toBeGreaterThan(1);
  expect(Math.min(...windows.map((window) => window.from))).toBe(now - 90 * 24 * HOUR);
  expect(Math.max(...windows.map((window) => window.to))).toBe(now);
  expect(screen.queryByText(/could not be read/)).not.toBeInTheDocument();
  expect(screen.getByRole("region", { name: "Usage overview" })).toHaveTextContent("2 threads · 2 turns");
});

it("coalesces resize pointermove drags through requestAnimationFrame without re-running strip aggregations", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  window.localStorage.removeItem("pwragent.usageActivity.layout");
  const parentRow = {
    ...usageFixture({ threadId: "parent", usageLineId: "parent-1", model: "gpt-6", createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR, completedAt: now - HOUR, totalCostMicros: 1_000_000 }),
    title: "Parent thread",
  };
  const helperRow = {
    ...usageFixture({ threadId: "helper", parentThreadId: "parent", usageLineId: "helper-1", model: "helper-only-model", createdAt: now - 2 * HOUR, startedAt: now - 2 * HOUR, completedAt: now - HOUR, totalCostMicros: 200_000 }),
    title: "Helper thread",
  };
  const readUsageActivity = vi.fn(async () => ({
    rows: [parentRow, helperRow],
    readAt: now,
    rateLimits: [],
    truncated: false,
  }));
  const stripSpy = vi.spyOn(usagePresentation, "usageSpendStrip");
  render(<UsageActivity desktopApi={{ readUsageActivity }} />);
  const parentButton = await screen.findByRole("button", { name: "Inspect Parent thread" });
  expect(parentButton).toHaveTextContent("gpt-6");
  expect(parentButton).not.toHaveTextContent("helper-only-model");
  expect(parentButton).toHaveTextContent("1 helper");

  const stripsAfterLoad = stripSpy.mock.calls.length;
  expect(stripsAfterLoad).toBe(1);

  // Typing in search or changing sort reuses memoized group presentation.
  fireEvent.change(screen.getByPlaceholderText("Find a thread…"), { target: { value: "Parent" } });
  expect(stripSpy).toHaveBeenCalledTimes(stripsAfterLoad);

  const pendingFrames = new Map<number, FrameRequestCallback>();
  let nextFrameId = 1;
  const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
    const id = nextFrameId++;
    pendingFrames.set(id, cb);
    return id;
  });
  const cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
    pendingFrames.delete(id);
  });

  const grip = screen.getByRole("separator", { name: "Resize thread list" });
  const results = document.querySelector(".usage-results") as HTMLElement;
  vi.spyOn(results, "getBoundingClientRect").mockReturnValue({
    height: 300, width: 800, top: 0, left: 0, bottom: 300, right: 800, x: 0, y: 0, toJSON: () => ({}),
  });

  fireEvent.pointerDown(grip, { clientY: 400, pointerId: 1 });
  // Emit 10 rapid pointermove events within a single animation frame.
  for (let i = 1; i <= 10; i += 1) {
    fireEvent.pointerMove(grip, { clientY: 400 + i * 5, pointerId: 1 });
  }
  expect(rafSpy).toHaveBeenCalledTimes(1);
  expect(stripSpy).toHaveBeenCalledTimes(stripsAfterLoad);

  // Flush the single animation frame: DOM updates to the latest position without recomputing strips.
  const [[, frameCallback]] = [...pendingFrames.entries()];
  pendingFrames.clear();
  act(() => { frameCallback(16); });
  expect(results).toHaveStyle({ height: "350px" });
  expect(grip).toHaveAttribute("aria-valuenow", "350");
  expect(stripSpy).toHaveBeenCalledTimes(stripsAfterLoad);

  // Move again and release before the next frame fires: pending rAF is cancelled and final height persisted.
  fireEvent.pointerMove(grip, { clientY: 480, pointerId: 1 });
  expect(rafSpy).toHaveBeenCalledTimes(2);
  fireEvent.pointerUp(grip, { clientY: 480, pointerId: 1 });
  expect(cafSpy).toHaveBeenCalledTimes(1);
  expect(results).toHaveStyle({ height: "380px" });
  expect(JSON.parse(window.localStorage.getItem("pwragent.usageActivity.layout") ?? "{}")).toEqual({ resultsHeight: 380 });
  expect(stripSpy).toHaveBeenCalledTimes(stripsAfterLoad);

  // Drag away from the committed height (380px), paint an intermediate frame, then return to 380px and release
  // before the next frame runs: DOM height and aria-valuenow must still flush back to 380px even when React bails out.
  // A second mouse drag reuses pointer 1, as a real mouse does; capturing any other id throws NotFoundError.
  vi.spyOn(results, "getBoundingClientRect").mockReturnValue({
    height: 380, width: 800, top: 0, left: 0, bottom: 380, right: 800, x: 0, y: 0, toJSON: () => ({}),
  });
  fireEvent.pointerDown(grip, { clientY: 480, pointerId: 1 });
  fireEvent.pointerMove(grip, { clientY: 540, pointerId: 1 });
  const [[, midFrame]] = [...pendingFrames.entries()];
  pendingFrames.clear();
  act(() => { midFrame(32); });
  expect(results).toHaveStyle({ height: "440px" });
  expect(grip).toHaveAttribute("aria-valuenow", "440");

  fireEvent.pointerMove(grip, { clientY: 480, pointerId: 1 });
  fireEvent.pointerUp(grip, { clientY: 480, pointerId: 1 });
  expect(results).toHaveStyle({ height: "380px" });
  expect(grip).toHaveAttribute("aria-valuenow", "380");
  expect(JSON.parse(window.localStorage.getItem("pwragent.usageActivity.layout") ?? "{}")).toEqual({ resultsHeight: 380 });
});

it("classifies PWF3 unsupported and offline wire errors accurately in coverage notices", async () => {
  const now = new Date(2026, 8, 28, 12).getTime();
  vi.spyOn(Date, "now").mockReturnValue(now);
  const readUsageActivity = vi.fn(async (request) => {
    if (request.federationTarget?.instanceId === "old-pwf3") {
      throw new Error("PWF3 request failed (771)");
    }
    if (request.federationTarget?.instanceId === "dropped-pwf3") {
      throw new Error("PWF3 request failed (770)");
    }
    return { rows: [], readAt: now, rateLimits: [], truncated: false };
  });
  const readFederationActivity = peers([
    { id: "old-pwf3", label: "OldPeer", status: "connected" },
    { id: "dropped-pwf3", label: "DroppedPeer", status: "connected" },
  ]);
  render(<UsageActivity desktopApi={{ readUsageActivity, readFederationActivity }} />);
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent(
    "Not included: OldPeer needs a PwrAgent update to share usage · DroppedPeer is offline.",
  ));
});

it("explains a carried-in turn and running work, and places both when they were used", async () => {
  const at = (hour: number, minute = 0) => new Date(2026, 8, 28, hour, minute).getTime();
  const seen = (previousAt: number, time: number, tokens: number, micros: number) => ({ previousAt, at: time, uncachedInputTokens: tokens,
    cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, totalCostMicros: micros });
  // Provider-priced, so a checkpoint's own cost stands. $255.42 in all, $251 of it by 10 AM.
  const priced = { uncachedInputCostMicros: 0, cachedInputCostMicros: 0, outputCostMicros: 0, cacheWriteInputTokens: 0, cachedInputTokens: 0,
    uncachedInputTokens: 1000, inputTokens: 1000, outputTokens: 0, totalTokens: 1000 };
  const long = { ...sliceTurn("orchard", 1, 255.42, { ...priced, createdAt: at(3, 5), startedAt: at(3, 5) }), updatedAt: at(10, 1),
    checkpoints: [seen(at(8, 59), at(9), 900, 240_000_000), seen(at(9, 59), at(10), 980, 251_000_000)] };
  const running = { ...sliceTurn("runner", 0, 6, { ...priced, startedAt: at(11, 1), createdAt: at(11, 1), completedAt: undefined }),
    updatedAt: at(11, 10), running: true as const };
  const { plot } = await renderSlices([long, running, sliceTurn("a", 5, 4)]);

  const band = within(screen.getByRole("region", { name: "Cost attribution" }));
  const item = (term: string) => band.getByText(term).closest("div")!;
  // $15.42 of the long turn, all of the running one, and the contained turn.
  expect(item("Used in this period")).toHaveTextContent("$25.42");
  expect(item("Completed turns")).toHaveTextContent("$4.00");
  expect(item("Carried in")).toHaveTextContent(/\$15\.42of \$255\.42 in 1 turn from before .*\. The rest was used before then/);
  expect(item("Running now")).toHaveTextContent(/\$6\.00so far in 1 turn/);
  expect(band.queryByText("No recorded end")).not.toBeInTheDocument();
  // No share of the plan is claimed for any turn.
  expect(screen.getByRole("region", { name: "Cost attribution" })).not.toHaveTextContent("%");

  // At completion, the default, the bars are the total's turns alone.
  expect(within(plot).getByRole("button", { name: /^10\sAM–10:15\sAM:/ })).toHaveAccessibleName(/\$4\.00, 1 completed turns/);
  const place = within(screen.getByRole("group", { name: "Place cost" }));
  expect(place.getByRole("button", { name: "At completion" })).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(place.getByRole("button", { name: "When used" }));
  const usedPlot = within(screen.getByRole("group", { name: "Filter threads by when usage was reported" }));
  expect(usedPlot.getByRole("button", { name: /^11\sAM–11:15\sAM:/ })).toHaveAccessibleName(/\$6\.00 used, 1 turn$/);
  // Colors now rank by use in the period, so the carried-in turn leads though it completed nothing here.
  expect([...document.querySelectorAll(".usage-timeline__legend .usage-timeline__legend-item")].slice(0, 3).map((entry) => entry.textContent))
    .toEqual(["orchard thread · $15.42", "runner thread · $6.00", "a thread · $4.00"]);

  // This bar holds only the running turn: the list says so and reaches it.
  const results = within(screen.getByRole("region", { name: "Usage results" }));
  expect(results.getByText(/The chart also holds usage from 2 turns outside the total/)).toBeInTheDocument();
  fireEvent.click(usedPlot.getByRole("button", { name: /^11\sAM–11:15\sAM:/ }));
  expect(results.getByText("No completed turns used anything in this bar")).toBeInTheDocument();
  expect(results.queryByRole("button", { name: /^Inspect / })).not.toBeInTheDocument();
  expect(results.getByText(/also holds usage from 1 turn outside the total/)).toBeInTheDocument();
  fireEvent.click(results.getByRole("button", { name: "List it" }));
  expect(results.getAllByRole("button", { name: /^Inspect / }).map((entry) => entry.getAttribute("aria-label"))).toEqual(["Inspect runner thread"]);
  expect(results.getByText("$6.00 in this bar")).toBeInTheDocument();
  expect(results.getByText(/Still running; cost so far/)).toBeInTheDocument();
  fireEvent.click(results.getByRole("button", { name: "Clear time filter" }));
  expect(results.getByRole("button", { name: "Inspect orchard thread" })).toBeInTheDocument();
});

it("hatches the thread whose cost was used earlier, not whichever is lowest in the bar", async () => {
  // "quick" is the larger, so it is drawn lowest; only "slow" ran before the bar.
  const quick = { ...sliceTurn("quick", 5, 6, { startedAt: new Date(2026, 8, 28, 10, 1).getTime() }) };
  const { bar } = await renderSlices([quick, sliceTurn("slow", 5, 4)]);
  const slice = bar(/^10\sAM–10:15\sAM:/);
  expect(slice.querySelector(".usage-series--0 .usage-timeline__hatch")).toBeNull();
  // 30 of its 35 minutes came before 10 AM.
  expect(slice.querySelector<HTMLElement>(".usage-series--1 .usage-timeline__hatch")!.style.height).toMatch(/^85\.7/);
});

it("shows no attribution strip when every turn began and ended in the period", async () => {
  await renderSlices([sliceTurn("a", 5, 4), sliceTurn("b", 6, 2)]);
  expect(screen.queryByRole("region", { name: "Cost attribution" })).not.toBeInTheDocument();
});
