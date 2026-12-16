import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type {
  ReadUsageActivityResponse,
  UsageLimitObservation,
} from "@pwragent/shared/contracts/usage-activity";
import { ClaudeUsageLimits, UsagePaceCard } from "../UsagePaceCard";
import { usageFixture } from "../../../federation-activity/usage-activity-fixture";
import { usageWhen } from "../../../federation-activity/usage-activity-presentation";
import { useLocalUsagePace } from "../../../federation-activity/useLocalUsagePace";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const HOUR = 3_600_000;
const NOW = new Date(2026, 9, 1, 21, 35).getTime();
/** Monday 8 AM to Monday 8 AM, read Thursday evening. */
const RESET_AT = NOW + 82.42 * HOUR;
const WEEKLY = { name: "Weekly limit", windowKey: "secondary" as const, windowMinutes: 10_080, resetAt: RESET_AT };

function reading(usedPercent: number, observedAt = NOW): UsageLimitObservation {
  return { observedAt, accountKey: "acct", planType: "pro", limits: [{ ...WEEKLY, usedPercent }] };
}

function reader(response: Partial<ReadUsageActivityResponse>) {
  return vi.fn(async () => ({ rows: [], readAt: NOW, rateLimits: [], truncated: false, ...response }));
}

describe("UsagePaceCard", () => {
  it("matches the current quota buckets in bounded work as historical buckets grow", async () => {
    const liveCount = 32;
    const historicalCount = 64;
    let currentBucketReads = 0;
    const limits = Array.from({ length: liveCount }, (_, index) => ({
      ...WEEKLY, limitId: `live-${index}`, usedPercent: 20,
      get windowKey() { currentBucketReads += 1; return "secondary" as const; },
    }));
    const history = Array.from({ length: historicalCount }, (_, index) => ({
      ...WEEKLY, limitId: `historical-${index}`, usedPercent: 10,
    }));
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const read = reader({
      limitObservation: { ...reading(20), limits },
      limitHistory: [{ ...reading(10, NOW - HOUR), limits: history }],
    });
    const { result } = renderHook(() => useLocalUsagePace(read, "live", "account", "openai"));
    await act(async () => { await vi.waitFor(() => expect(read).toHaveBeenCalled()); });
    expect(result.current?.accounts.get("openai")?.series).toHaveLength(liveCount);
    expect(currentBucketReads).toBeLessThanOrEqual(8 * liveCount);
  });

  it("is the Pricing rail's link to Usage Activity before any limit is known", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const openUsageActivity = vi.fn(async () => undefined);
    const readUsageActivity = reader({});
    render(<UsagePaceCard desktopApi={{ openUsageActivity, readUsageActivity }} />);

    await act(async () => {
      await vi.waitFor(() => expect(readUsageActivity).toHaveBeenCalled());
    });
    fireEvent.click(screen.getByRole("button", { name: /Usage Activity/ }));

    expect(openUsageActivity).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Limits, pace, and spend for every instance.")).toBeInTheDocument();
  });

  it("renders nothing where Usage Activity cannot open", () => {
    const { container } = render(<UsagePaceCard desktopApi={{ readUsageActivity: reader({}) }} />);

    expect(container).toBeEmptyDOMElement();
  });

  it("does not present historical quota as current when account metadata is unavailable", async () => {
    const readUsageActivity = reader({ limitHistory: [reading(54)] });
    render(<UsagePaceCard desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }} />);
    await act(async () => { await vi.waitFor(() => expect(readUsageActivity).toHaveBeenCalled()); });
    expect(screen.queryByRole("button", { name: /54% used/ })).not.toBeInTheDocument();
    expect(screen.getByText("Limits, pace, and spend for every instance.")).toBeInTheDocument();
  });

  it("uses the current account even when another account has newer historical readings", async () => {
    const readUsageActivity = reader({
      limitObservation: reading(22),
      limitHistory: [{ ...reading(54, NOW + HOUR), accountKey: "previous-account" }],
    });
    render(<UsagePaceCard desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }} />);
    expect(await screen.findByRole("button", { name: "Open Usage Activity. Weekly limit 22% used." })).toBeInTheDocument();
  });

  it("uses the current plan and quota buckets when the provider changes them", async () => {
    const readUsageActivity = reader({
      limitObservation: {
        ...reading(22), planType: "free",
        limits: [{ ...WEEKLY, windowKey: "primary", usedPercent: 22 }],
      },
      limitHistory: [reading(54, NOW - HOUR)],
    });
    render(<UsagePaceCard desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }} />);
    const card = await screen.findByRole("button", { name: "Open Usage Activity. Weekly limit 22% used." });
    expect(card).toHaveTextContent("Weekly limit · OpenAI Free");
  });

  it("warns when the weekly pace reaches 100% before the reset, with this machine's spend", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const windowStart = RESET_AT - 168 * HOUR;
    const readUsageActivity = reader({
      limitObservation: reading(53),
      limitHistory: [reading(13, windowStart + 24 * HOUR), reading(30, windowStart + 48 * HOUR)],
      rows: [
        usageFixture({ createdAt: NOW - 2 * HOUR, startedAt: NOW - 2 * HOUR, completedAt: NOW - HOUR }),
        // Finished before the window began, so outside its spend.
        usageFixture({ threadId: "earlier", turnId: "earlier", usageLineId: "earlier", createdAt: windowStart - 3 * HOUR,
          startedAt: windowStart - 3 * HOUR, completedAt: windowStart - 2 * HOUR }),
      ],
    });
    render(<UsagePaceCard desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }} />);

    const card = await screen.findByRole("button", { name: "Open Usage Activity. Weekly limit 53% used." });
    expect(card).toHaveClass("is-short");
    expect(card).toHaveAccessibleDescription(/On pace to reach 100% .*, 6 h 3\d m before the reset/);
    expect(card).toHaveTextContent("Weekly limit · OpenAI Pro");
    expect(card.querySelector(".usage-pace-card__hit")).toBeInTheDocument();
    // One $0.0003 turn inside the window; the one before it is not counted.
    expect(card.querySelector(".usage-pace-card__foot")).toHaveTextContent("This machine $0.0003 API-eq.");
  });

  it("names the owning instance when the spend is a remote thread's", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const readUsageActivity = reader({
      limitObservation: reading(53),
      rows: [usageFixture({ createdAt: NOW - 2 * HOUR, startedAt: NOW - 2 * HOUR, completedAt: NOW - HOUR })],
    });
    render(<UsagePaceCard desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }} ownerLabel="Studio / default" />);

    const card = await screen.findByRole("button", { name: "Open Usage Activity. Weekly limit 53% used." });
    expect(card.querySelector(".usage-pace-card__foot")).toHaveTextContent("Studio / default $0.0003 API-eq.");
    expect(card.querySelector(".usage-pace-card__foot")).not.toHaveTextContent("This machine");
  });

  it("keeps the chart, forecast and spend on the current week after an obsolete deadline passes", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    const windowStart = RESET_AT - 168 * HOUR;
    const readUsageActivity = reader({
      limitObservation: reading(53),
      limitHistory: [{ ...reading(47, windowStart - HOUR), limits: [{ ...WEEKLY, usedPercent: 47, resetAt: NOW - HOUR / 2 }] }],
      rows: [usageFixture({ createdAt: windowStart + HOUR, startedAt: windowStart + HOUR, completedAt: NOW - HOUR })],
    });
    render(<UsagePaceCard desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }} />);

    const card = await screen.findByRole("button", { name: "Open Usage Activity. Weekly limit 53% used." });
    expect(card).toHaveAccessibleDescription(/^\+0\.6%\/h On pace to reach 100% .*, 6 h 3\d m before the reset$/);
    expect(card.querySelector(".usage-pace-card__foot")).toHaveTextContent("This machine $0.0003 API-eq.");
    // The window began more than three days ago, not half an hour ago.
    expect(card.querySelector(".usage-pace-card__axis")?.firstElementChild).toHaveTextContent(usageWhen(windowStart, NOW, true));
  });

  it("stays quiet when the pace lands below 100% at the reset", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    render(<UsagePaceCard desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity: reader({ limitObservation: reading(41) }) }} />);

    const card = await screen.findByRole("button", { name: "Open Usage Activity. Weekly limit 41% used." });
    expect(card).not.toHaveClass("is-short");
    expect(card).toHaveAccessibleDescription(/^\+0\.5%\/h On pace for about 80% at the .* reset$/);
    expect(card.querySelector(".usage-pace-card__hit")).not.toBeInTheDocument();
  });

  it("says the limit is reached instead of projecting past it", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    render(<UsagePaceCard desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity: reader({ limitObservation: reading(100) }) }} />);

    const card = await screen.findByRole("button", { name: "Open Usage Activity. Weekly limit 100% used." });
    expect(card).toHaveClass("is-out");
    expect(card).toHaveAccessibleDescription(/^Limit reached\. Resets /);
    expect(card.querySelector(".usage-pace-card__projection")).not.toBeInTheDocument();
  });

  it("keeps a read that was in flight when the limits changed", async () => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    let resolve: (value: ReadUsageActivityResponse) => void = () => undefined;
    const readUsageActivity = vi.fn(() => new Promise<ReadUsageActivityResponse>((done) => { resolve = done; }));
    const backends = (usedPercent: number) => [{
      kind: "codex", label: "OpenAI", available: true, methods: [], executionModes: [],
      capabilities: {} as never, rateLimits: [{ ...WEEKLY, usedPercent }],
    }] as never;
    const desktopApi = { openUsageActivity: vi.fn(), readUsageActivity };
    const { rerender } = render(<UsagePaceCard backends={backends(41)} desktopApi={desktopApi} />);
    await vi.waitFor(() => expect(readUsageActivity).toHaveBeenCalledTimes(1));

    rerender(<UsagePaceCard backends={backends(42)} desktopApi={desktopApi} />);
    resolve({ rows: [], readAt: NOW, rateLimits: [], truncated: false, limitObservation: reading(42) });

    expect(await screen.findByRole("button", { name: "Open Usage Activity. Weekly limit 42% used." })).toBeInTheDocument();
  });

  it("shows the same account's chart immediately after switching threads with changed limits", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const readUsageActivity = reader({ limitObservation: reading(41) });
      const backends = (usedPercent: number) => [{ kind: "codex", rateLimits: [{ ...WEEKLY, usedPercent }], account: { type: "chatgpt", email: "same@example.invalid" } }] as never;
      const desktopApi = { openUsageActivity: vi.fn(), readUsageActivity };
      const first = render(<UsagePaceCard backends={backends(41)} desktopApi={desktopApi} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByRole("button", { name: "Open Usage Activity. Weekly limit 41% used." })).toBeInTheDocument();
      first.unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      readUsageActivity.mockResolvedValue({ rows: [], readAt: NOW + 60_000, rateLimits: [], truncated: false, limitObservation: reading(42, NOW + 60_000) });
      render(<UsagePaceCard backends={backends(42)} desktopApi={desktopApi} />);
      // The refresh budget remains one read per minute; presentation is immediate.
      expect(screen.getByRole("button", { name: "Open Usage Activity. Weekly limit 41% used." })).toBeInTheDocument();
      expect(readUsageActivity).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(readUsageActivity).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: "Open Usage Activity. Weekly limit 42% used." })).toBeInTheDocument();
    } finally { vi.useRealTimers(); }
  });

  it("shows the first Codex chart immediately even when another provider is cached", async () => {
    // The model has a usable Codex chart only after a read containing an
    // OpenAI observation. Time since a Claude-only read cannot defer that read.
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 59_999 }), async (elapsed) => {
      vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        const claude: UsageLimitObservation = { ...reading(5), provider: "anthropic" };
        const readUsageActivity = reader({ limitObservations: [claude] });
        const desktopApi = { openUsageActivity: vi.fn(), readUsageActivity };
        const backends: BackendSummary[] = [{
          kind: "codex", label: "OpenAI", available: true, methods: [], executionModes: [],
          capabilities: {} as BackendSummary["capabilities"],
        }];
        const view = render(<UsagePaceCard backends={backends} desktopApi={desktopApi} />);
        try {
          await act(async () => { await vi.advanceTimersByTimeAsync(0); });
          expect(screen.getByRole("button", { name: /Usage Activity/ })).toHaveTextContent("Limits, pace, and spend");
          expect(readUsageActivity).toHaveBeenCalledTimes(1);

          await act(async () => { await vi.advanceTimersByTimeAsync(elapsed); });
          const codex = reading(41, NOW + elapsed);
          readUsageActivity.mockResolvedValue({
            rows: [], readAt: NOW + elapsed, rateLimits: [], truncated: false, limitObservations: [claude, codex],
          });
          view.rerender(<UsagePaceCard backends={[{ ...backends[0], rateLimits: codex.limits }]} desktopApi={desktopApi} />);
          await act(async () => { await vi.advanceTimersByTimeAsync(0); });
          expect(readUsageActivity).toHaveBeenCalledTimes(2);
          expect(screen.getByRole("button", { name: "Open Usage Activity. Weekly limit 41% used." })).toBeInTheDocument();
        } finally {
          view.unmount();
        }
      } finally {
        vi.useRealTimers();
      }
    }), { numRuns: 16 });
  });

  it("clears another account's chart and reads the new account immediately", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const readUsageActivity = reader({ limitObservation: reading(41) });
      const backends = (email: string) => [{ kind: "codex", rateLimits: [{ ...WEEKLY, usedPercent: 41 }], account: { type: "chatgpt", email } }] as never;
      const desktopApi = { openUsageActivity: vi.fn(), readUsageActivity };
      const view = render(<UsagePaceCard backends={backends("first@example.invalid")} desktopApi={desktopApi} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(screen.getByRole("button", { name: "Open Usage Activity. Weekly limit 41% used." })).toBeInTheDocument();
      readUsageActivity.mockResolvedValue({ rows: [], readAt: NOW, rateLimits: [], truncated: false, limitObservation: { ...reading(85), accountKey: "second" } });
      view.rerender(<UsagePaceCard backends={backends("second@example.invalid")} desktopApi={desktopApi} />);
      expect(screen.queryByRole("button", { name: "Open Usage Activity. Weekly limit 41% used." })).not.toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(readUsageActivity).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: "Open Usage Activity. Weekly limit 85% used." })).toBeInTheDocument();
    } finally { vi.useRealTimers(); }
  });

  it("ignores an old account response that arrives after the new account's chart", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const resolves: Array<(response: ReadUsageActivityResponse) => void> = [];
      const readUsageActivity = vi.fn(() => new Promise<ReadUsageActivityResponse>((resolve) => { resolves.push(resolve); }));
      const backends = (email: string) => [{ kind: "codex", account: { type: "chatgpt", email } }] as never;
      const desktopApi = { openUsageActivity: vi.fn(), readUsageActivity };
      const view = render(<UsagePaceCard backends={backends("first@example.invalid")} desktopApi={desktopApi} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      view.rerender(<UsagePaceCard backends={backends("second@example.invalid")} desktopApi={desktopApi} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(readUsageActivity).toHaveBeenCalledTimes(2);
      await act(async () => resolves[1]({ rows: [], readAt: NOW, rateLimits: [], truncated: false, limitObservation: { ...reading(85), accountKey: "second" } }));
      await act(async () => resolves[0]({ rows: [], readAt: NOW, rateLimits: [], truncated: false, limitObservation: reading(41) }));
      expect(screen.getByRole("button", { name: "Open Usage Activity. Weekly limit 85% used." })).toBeInTheDocument();
      view.unmount();
      render(<UsagePaceCard backends={backends("second@example.invalid")} desktopApi={desktopApi} />);
      expect(screen.getByRole("button", { name: "Open Usage Activity. Weekly limit 85% used." })).toBeInTheDocument();
      expect(readUsageActivity).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("does not throttle a first chart after an earlier read had no account limits", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const readUsageActivity = reader({});
      const desktopApi = { openUsageActivity: vi.fn(), readUsageActivity };
      const first = render(<UsagePaceCard desktopApi={desktopApi} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      first.unmount();
      readUsageActivity.mockResolvedValue({ rows: [], readAt: NOW, rateLimits: [], truncated: false, limitObservation: reading(41) });
      render(<UsagePaceCard desktopApi={desktopApi} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(readUsageActivity).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: "Open Usage Activity. Weekly limit 41% used." })).toBeInTheDocument();
    } finally { vi.useRealTimers(); }
  });

  it("rereads when Codex reports new limits, at most once a minute", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const readUsageActivity = reader({ limitObservation: reading(41) });
      const backends = (usedPercent: number) => [{
        kind: "codex", label: "OpenAI", available: true, methods: [], executionModes: [],
        capabilities: {} as never, rateLimits: [{ ...WEEKLY, usedPercent }],
      }] as never;
      const { rerender } = render(
        <UsagePaceCard backends={backends(41)} desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }} />,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(readUsageActivity).toHaveBeenCalledTimes(1);

      // A fraction of a percent is not a new reading.
      rerender(<UsagePaceCard backends={backends(41.2)} desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(readUsageActivity).toHaveBeenCalledTimes(1);

      rerender(<UsagePaceCard backends={backends(42)} desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }} />);
      rerender(<UsagePaceCard backends={backends(43)} desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(readUsageActivity).toHaveBeenCalledTimes(2);
      rerender(<UsagePaceCard backends={backends(44)} desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(readUsageActivity).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(readUsageActivity).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps cached pace per accountKey so sibling surfaces do not evict each other", async () => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const readUsageActivity = reader({ limitObservation: reading(41) });
      const desktopApi = { openUsageActivity: vi.fn(), readUsageActivity };
      const codexAccountA = [{
        kind: "codex", label: "OpenAI", available: true, methods: [], executionModes: [],
        capabilities: {} as never, rateLimitsAccountKey: "acct-a", rateLimits: [WEEKLY],
      }] as never;
      const codexAccountB = [{
        kind: "codex", label: "OpenAI", available: true, methods: [], executionModes: [],
        capabilities: {} as never, rateLimitsAccountKey: "acct-b", rateLimits: [WEEKLY],
      }] as never;

      const first = render(<UsagePaceCard backends={codexAccountA} desktopApi={desktopApi} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(readUsageActivity).toHaveBeenCalledTimes(1);

      const second = render(<UsagePaceCard backends={codexAccountB} desktopApi={desktopApi} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(readUsageActivity).toHaveBeenCalledTimes(2);

      // Unmount and remount account A within MIN_REREAD: must hit cache without a 3rd read.
      first.unmount();
      render(<UsagePaceCard backends={codexAccountA} desktopApi={desktopApi} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(readUsageActivity).toHaveBeenCalledTimes(2);
      second.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not thrash readUsageActivity when UsagePaceCard and an all-backends consumer alternate within MIN_REREAD", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime(NOW);
    try {
      const bothBackends = [
        {
          kind: "codex",
          account: { type: "chatgpt", email: "user@example.com", planType: "pro" },
          rateLimitsAccountKey: "openai-acct",
          rateLimits: [{ ...WEEKLY, usedPercent: 40 }],
        },
        {
          kind: "claude",
          account: { type: "subscription", email: "user@example.com", planType: "max" },
          rateLimitsAccountKey: "claude-acct",
          rateLimits: [{ name: "Weekly limit", limitId: "seven_day", usedPercent: 25, resetAt: RESET_AT }],
        },
      ] as unknown as BackendSummary[];
      const readUsageActivity = reader({
        limitObservations: [
          reading(40, NOW),
          {
            provider: "anthropic",
            observedAt: NOW,
            accountKey: "claude-acct",
            planType: "max",
            limits: [{ name: "Weekly limit", limitId: "seven_day", usedPercent: 25, resetAt: RESET_AT }],
          },
        ],
      });
      // Mount a UsagePaceCard (which passes Codex-only accountKey) alongside
      // an all-backends consumer (ProviderStatusPanel / ProviderGaugePeek),
      // then remount them repeatedly within MIN_REREAD.
      const { useLocalUsagePace, usagePaceAccountKey } = await import(
        "../../../federation-activity/useLocalUsagePace"
      );
      function AllBackendsProbe({ backends }: { backends: BackendSummary[] }) {
        useLocalUsagePace(readUsageActivity, "all-key", usagePaceAccountKey(backends));
        return null;
      }

      const first = render(
        <>
          <UsagePaceCard backends={bothBackends} desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }} />
          <AllBackendsProbe backends={bothBackends} />
        </>,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      const initialCalls = readUsageActivity.mock.calls.length;
      first.unmount();

      // Repeatedly alternate mounting the two views within the 60s throttle window.
      for (let cycle = 0; cycle < 4; cycle++) {
        vi.advanceTimersByTime(1_000);
        const card = render(
          <UsagePaceCard backends={bothBackends} desktopApi={{ openUsageActivity: vi.fn(), readUsageActivity }} />,
        );
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        card.unmount();

        vi.advanceTimersByTime(1_000);
        const panel = render(<AllBackendsProbe backends={bothBackends} />);
        await act(async () => {
          await vi.advanceTimersByTimeAsync(0);
        });
        panel.unmount();
      }

      // Neither consumer should evict the other's cached pace and force
      // immediate IPC rereads during the 60-second MIN_REREAD window.
      expect(readUsageActivity.mock.calls.length).toBe(initialCalls);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ClaudeUsageLimits", () => {
  it("says credits expire and hides an unknown key behind a generic label", () => {
    const backend = { kind: "claude", rateLimits: [
      { name: "Weekly Fable limit", limitId: "model_scoped:Fable", usedPercent: 40, resetAt: NOW + 50 * HOUR },
      { name: "Cloud session credits", limitId: "iguana_necktie", usedPercent: 30,
        resetAt: NOW + 400 * HOUR, expires: true },
      { name: "Other plan limit", limitId: "walrus_monocle", limitName: "walrus_monocle", usedPercent: 5 },
    ] } as BackendSummary;
    const view = render(<ClaudeUsageLimits backend={backend} />);
    const row = (label: string) => screen.getByText(label).closest("div")!;
    expect(row("Weekly Fable limit")).toHaveTextContent(/40% used · resets /);
    expect(row("Cloud session credits")).toHaveTextContent(/30% used · expires /);
    const other = screen.getByText("Other plan limit");
    expect(other).toHaveAttribute("data-tooltip", "Claude reports this limit as “walrus_monocle”.");
    expect(row("Other plan limit")).toHaveTextContent("Other plan limit5% used");
    // Each limit draws the same meter as AI providers, filled to its share.
    const fills = [...view.container.querySelectorAll<HTMLElement>(".backend-status-list__meter i")];
    expect(fills.map((fill) => fill.style.width)).toEqual(["40%", "30%", "5%"]);
    expect(screen.queryByText(/walrus monocle/)).not.toBeInTheDocument();
  });
});
