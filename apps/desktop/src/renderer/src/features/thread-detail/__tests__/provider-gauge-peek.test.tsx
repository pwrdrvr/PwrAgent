import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { ReadUsageActivityResponse } from "@pwragent/shared/contracts/usage-activity";
import { describeRateLimitRow } from "../../../lib/backend-status-format";
import { HOVER_TRANSITION_GRACE_MS } from "../../../lib/useHoverTransitionGrace";
import { TOOLTIP_HOVER_DELAY_MS } from "../../../lib/useViewportTooltip";
import { ThreadContextPanel } from "../ThreadContextPanel";
import { providerPeekEntries } from "../context-panels/ProviderGaugePeek";
import { fiveHourLatches } from "../context-panels/five-hour-latch";

const HOVER_RAIL_REVEAL_DELAY_MS = 350;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  fiveHourLatches.clear();
});

beforeEach(() => {
  vi.useFakeTimers();
});

const thread: NavigationThreadSummary = {
  id: "thread-1",
  title: "Thread",
  titleSource: "explicit",
  source: "codex",
  linkedDirectories: [],
  inbox: { inInbox: false },
};

function backend(
  kind: string,
  label: string,
  rateLimits?: BackendSummary["rateLimits"],
  available = true,
): BackendSummary {
  return {
    kind,
    label,
    available,
    methods: [],
    capabilities: {},
    executionModes: [],
    ...(rateLimits ? { rateLimits } : {}),
  } as unknown as BackendSummary;
}

const BACKENDS = [
  backend("codex", "OpenAI", [
    { name: "5h limit", usedPercent: 12, windowMinutes: 300 },
    { name: "Weekly limit", usedPercent: 36, windowMinutes: 10_080 },
  ]),
  backend("acp:grok", "Grok"),
  backend("claude", "Claude", [{ name: "Weekly limit", usedPercent: 81, windowMinutes: 10_080 }]),
  backend("acp:kimi", "Kimi", [{ name: "Weekly limit", usedPercent: 99, windowMinutes: 10_080 }], false),
];

/** Each pace line a limit shows under its meter makes the peek this much taller. */
const PACE_LINE_HEIGHT = 200;

/** The collapsed rail at the window's right edge: the spine alone. */
function mockLayout(): void {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("context-rail")) return new DOMRect(1152, 0, 48, 800);
    if (this.classList.contains("provider-peek")) {
      const paceLines = this.querySelectorAll(".provider-peek__pace").length;
      return new DOMRect(852, 500, 290, 260 + paceLines * PACE_LINE_HEIGHT);
    }
    if (this.classList.contains("tooltip-hover-bridge")) return new DOMRect(1142, 500, 10, 260);
    return new DOMRect(1160, 740, 32, 32);
  });
}

function renderPanel(
  onActiveTabChange = vi.fn(),
  pinned = false,
  activeTab: ComponentProps<typeof ThreadContextPanel>["activeTab"] = "info",
) {
  mockLayout();
  render(
    <ThreadContextPanel
      activeTab={activeTab}
      backends={BACKENDS}
      pinned={pinned}
      thread={thread}
      onActiveTabChange={onActiveTabChange}
    />,
  );
  return onActiveTabChange;
}

/** `mouseout` then `mouseover`, as the browser reports a move. */
function move(from: Element, to: Element, at = { clientX: 1176, clientY: 756 }): void {
  fireEvent.mouseOut(from, { relatedTarget: to, ...at });
  fireEvent.mouseOver(to, { relatedTarget: from, ...at });
}

function gauge(): HTMLElement {
  return screen.getByRole("tab", { name: /AI provider info/ });
}

function peek(): HTMLElement | null {
  return document.querySelector<HTMLElement>(".provider-peek");
}

async function openPeek(): Promise<HTMLElement> {
  move(document.body, gauge());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(TOOLTIP_HOVER_DELAY_MS);
  });
  return peek()!;
}

describe("AI provider gauge peek", () => {
  it("lists each available provider's tightest limit, worst first", () => {
    const entries = providerPeekEntries(BACKENDS, 0);
    expect(entries.map((entry) => [entry.backend.label, entry.usedPercent])).toEqual([
      ["Claude", 81],
      ["OpenAI", 36],
      ["Grok", undefined],
    ]);
  });

  // Antigravity reports two pools, each with a 5h and a Weekly window. The
  // peek showed only the fullest limit, so Gemini vanished behind Claude/GPT.
  const ANTIGRAVITY = backend("acp:antigravity", "Antigravity", [
    { name: "5h Claude/GPT limit", limitId: "b1", usedPercent: 0, windowMinutes: 300 },
    { name: "Weekly Claude/GPT limit", limitId: "b2", usedPercent: 36, windowMinutes: 10_080 },
    { name: "Weekly Gemini limit", limitId: "b3", usedPercent: 30, windowMinutes: 10_080 },
    { name: "5h Gemini limit", limitId: "b4", usedPercent: 7.4, windowMinutes: 300 },
  ]);

  it("shows each of a provider's pools by its Weekly window", () => {
    const entries = providerPeekEntries([ANTIGRAVITY, BACKENDS[0]!], 0);
    expect(entries.map((entry) => [
      entry.backend.label,
      entry.scopes.map((scope) => [scope.scope, scope.window, scope.limit.name]),
    ])).toEqual([
      ["Antigravity", [
        ["Claude/GPT", "Weekly", "Weekly Claude/GPT limit"],
        ["Gemini", "Weekly", "Weekly Gemini limit"],
      ]],
      // One plan: no scope, and its 5h window stays on the panel.
      ["OpenAI", [[null, "Weekly", "Weekly limit"]]],
    ]);
  });

  describe("a scope's 5h row", () => {
    const RESET = Date.UTC(2030, 0, 1, 12);
    const openAi = (fiveHourUsed: number) => backend("codex", "OpenAI", [
      { name: "5h limit", usedPercent: fiveHourUsed, windowMinutes: 300, resetAt: RESET },
      { name: "Weekly limit", usedPercent: 30, windowMinutes: 10_080 },
    ]);
    const panel = (backends: BackendSummary[]) => (
      <ThreadContextPanel
        activeTab="info"
        backends={backends}
        pinned={false}
        thread={thread}
        onActiveTabChange={vi.fn()}
      />
    );
    const windows = (shown: HTMLElement) =>
      [...shown.querySelectorAll(".provider-peek__window")].map((node) => node.textContent);

    it("shows under the Weekly row while at risk, and stays across a remount", async () => {
      mockLayout();
      const view = render(panel([openAi(85)]));
      let shown = await openPeek();
      expect(windows(shown)).toEqual(["Weekly", "5h"]);
      const rows = shown.querySelectorAll(".provider-peek__scope .provider-peek__limit");
      expect(rows).toHaveLength(2);
      expect(rows[1]).toHaveTextContent("85%");

      // The peek unmounts on the way out; the latch is not its state.
      move(gauge(), document.body);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(HOVER_TRANSITION_GRACE_MS * 2);
      });
      expect(peek()).toBeNull();
      // Between the bounds, with no pace to project from: it keeps its state.
      view.rerender(panel([openAi(70)]));
      shown = await openPeek();
      expect(windows(shown)).toEqual(["Weekly", "5h"]);
      expect(shown).toHaveTextContent("70%");
    });

    it("wears the warning tone once the window has run out", async () => {
      mockLayout();
      render(panel([openAi(100)]));
      const rows = (await openPeek()).querySelectorAll(".provider-peek__limit");
      expect(rows).toHaveLength(2);
      expect(rows[0]).not.toHaveClass("is-warning");
      expect(rows[1]).toHaveClass("is-warning");
    });

    // The latch keys the window, not the scope's label, which becomes
    // "All models" when a second scope appears.
    it("stays shown when the provider gains a second scope", async () => {
      mockLayout();
      const view = render(panel([openAi(85)]));
      move(document.body, gauge());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(TOOLTIP_HOVER_DELAY_MS);
      });
      move(gauge(), document.body);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(HOVER_TRANSITION_GRACE_MS * 2);
      });
      const withSpark = openAi(70);
      withSpark.rateLimits = [
        ...withSpark.rateLimits!,
        { name: "GPT-5.3-Codex-Spark Weekly limit", limitName: "GPT-5.3-Codex-Spark", usedPercent: 4, windowMinutes: 10_080 },
      ];
      view.rerender(panel([withSpark]));
      const shown = await openPeek();
      expect([...shown.querySelectorAll(".provider-peek__scope-name")].map((node) => node.textContent))
        .toEqual(["All models", "Spark"]);
      expect(windows(shown)).toEqual(["Weekly", "5h", "Weekly"]);
    });

    it("stays hidden in the same band without a crossing", async () => {
      mockLayout();
      render(panel([openAi(70)]));
      expect(windows(await openPeek())).toEqual(["Weekly"]);
    });
  });

  // The balance a turn spends once a window runs out, shown as the panel shows it.
  describe("a provider's credit balance", () => {
    const credits = { name: "Credits", limitId: "credits", windowKey: "credits" as const, hasCredits: true, remaining: 29_093 };
    const panel = (backends: BackendSummary[]) => (
      <ThreadContextPanel
        activeTab="info"
        backends={backends}
        pinned={false}
        thread={thread}
        onActiveTabChange={vi.fn()}
      />
    );
    const windows = (shown: HTMLElement) =>
      [...shown.querySelectorAll(".provider-peek__window")].map((node) => node.textContent);

    it("shows beside an exhausted Weekly window", async () => {
      mockLayout();
      render(panel([backend("codex", "OpenAI", [
        { name: "Weekly limit", usedPercent: 100, windowMinutes: 10_080 },
        credits,
      ])]));
      const shown = await openPeek();
      expect(windows(shown)).toEqual(["Credits", "Weekly"]);
      const rows = shown.querySelectorAll(".provider-peek__limit");
      expect(rows[0]).toHaveTextContent("29,093");
      expect(rows[1]).toHaveTextContent("100%");
    });

    it("stands in for limits when it is all the provider reports", async () => {
      mockLayout();
      render(panel([backend("codex", "OpenAI", [credits])]));
      const shown = await openPeek();
      expect(windows(shown)).toEqual(["Credits"]);
      expect(shown).not.toHaveTextContent("No limits reported");
    });

    it("stays out when the provider has no credits", async () => {
      mockLayout();
      render(panel([backend("codex", "OpenAI", [
        { name: "Weekly limit", usedPercent: 40, windowMinutes: 10_080 },
        { ...credits, hasCredits: false, remaining: 0 },
      ])]));
      expect(windows(await openPeek())).toEqual(["Weekly"]);
    });
  });

  // A Codex business account's Individual limit has no window, so it is no
  // allowance's row; the peek used to lead with it as the fullest limit.
  describe("a provider's Individual cap", () => {
    const codex = (individualUsed: number) => backend("codex", "OpenAI", [
      { name: "5h limit", usedPercent: 10, windowMinutes: 300 },
      { name: "Weekly limit", usedPercent: 20, windowMinutes: 10_080 },
      { name: "Individual limit", used: individualUsed, limit: 100 },
    ]);
    const panel = (backends: BackendSummary[]) => (
      <ThreadContextPanel
        activeTab="info"
        backends={backends}
        pinned={false}
        thread={thread}
        onActiveTabChange={vi.fn()}
      />
    );
    const windows = (shown: HTMLElement) =>
      [...shown.querySelectorAll(".provider-peek__window")].map((node) => node.textContent);
    async function closePeek(): Promise<void> {
      move(gauge(), document.body);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(HOVER_TRANSITION_GRACE_MS * 2);
      });
      expect(peek()).toBeNull();
    }

    it("leads its provider at 98 of 100 used, and the provider leads the peek", async () => {
      mockLayout();
      render(panel([BACKENDS[2]!, codex(98)]));
      const shown = await openPeek();
      const providers = [...shown.querySelectorAll<HTMLElement>(".provider-peek__provider")];
      expect(providers.map((provider) => provider.querySelector(".provider-peek__name")!.textContent))
        .toEqual(["OpenAI", "Claude"]);
      // Still in the one window column, so its bar lines up with the rest.
      expect(windows(providers[0]!)).toEqual(["Individual", "Weekly"]);
      const rows = providers[0]!.querySelectorAll(".provider-peek__limit");
      expect(rows[0]).toHaveTextContent("98 of 100 used");
      expect(rows[0]).not.toHaveClass("is-warning");
      expect(rows[1]).toHaveTextContent("20%");
    });

    it("shows at 80%, holds between the bounds, and hides below 60%", async () => {
      mockLayout();
      const view = render(panel([codex(70)]));
      // Never at risk yet: the band alone does not show it.
      expect(windows(await openPeek())).toEqual(["Weekly"]);
      await closePeek();
      view.rerender(panel([codex(85)]));
      expect(windows(await openPeek())).toEqual(["Individual", "Weekly"]);
      await closePeek();
      view.rerender(panel([codex(70)]));
      expect(windows(await openPeek())).toEqual(["Individual", "Weekly"]);
      await closePeek();
      view.rerender(panel([codex(59)]));
      expect(windows(await openPeek())).toEqual(["Weekly"]);
    });

    it("wears the warning tone once the cap has run out", async () => {
      mockLayout();
      render(panel([codex(100)]));
      const rows = (await openPeek()).querySelectorAll(".provider-peek__limit");
      expect(rows[0]).toHaveClass("is-warning");
      expect(rows[1]).not.toHaveClass("is-warning");
    });

    it("stays the fullest limit's row for a provider with no window", async () => {
      mockLayout();
      render(panel([backend("codex", "OpenAI", [{ name: "Individual limit", used: 40, limit: 100 }])]));
      const shown = await openPeek();
      expect(windows(shown)).toHaveLength(1);
      expect(shown).toHaveTextContent("40 of 100 used");
    });
  });

  it("names the pools as subheaders, and the rows by their window alone", async () => {
    mockLayout();
    render(
      <ThreadContextPanel
        activeTab="info"
        backends={[ANTIGRAVITY, BACKENDS[2]!]}
        pinned={false}
        thread={thread}
        onActiveTabChange={vi.fn()}
      />,
    );
    const shown = await openPeek();
    const providers = [...shown.querySelectorAll<HTMLElement>(".provider-peek__provider")];
    const read = (provider: HTMLElement) => ({
      scopes: [...provider.querySelectorAll(".provider-peek__scope-name")].map((node) => node.textContent),
      windows: [...provider.querySelectorAll(".provider-peek__window")].map((node) => node.textContent),
    });
    expect(providers.map((provider) => provider.querySelector(".provider-peek__name")!.textContent))
      .toEqual(["Claude", "Antigravity"]);
    expect(read(providers[0]!)).toEqual({ scopes: [], windows: ["Weekly"] });
    expect(read(providers[1]!)).toEqual({ scopes: ["Claude/GPT", "Gemini"], windows: ["Weekly", "Weekly"] });
    expect(providers[1]).toHaveTextContent("36%");
    expect(providers[1]).toHaveTextContent("30%");
    // The window column replaces the panel's label ("Weekly Gemini limit").
    expect(shown).not.toHaveTextContent(/limit/i);
    expect(shown).not.toHaveTextContent("5h");
    // Every row shares the one window column, so every bar starts at one edge.
    for (const row of shown.querySelectorAll(".provider-peek__limit")) {
      expect(row.firstElementChild).toHaveClass("provider-peek__window");
      expect(row.querySelector(".backend-status-list__meter")).not.toBeNull();
    }
  });

  it("peeks on hover while the rail stays collapsed", async () => {
    renderPanel();
    const shown = await openPeek();
    expect(shown).toBeInTheDocument();
    const names = [...shown.querySelectorAll(".provider-peek__name")].map((name) => name.textContent);
    expect(names).toEqual(["Claude", "OpenAI", "Grok"]);
    expect(shown).toHaveTextContent("No limits reported");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_RAIL_REVEAL_DELAY_MS * 2);
    });
    // The hover reveal never fired: no panel opened behind the peek.
    expect(screen.queryByRole("tabpanel")).not.toBeInTheDocument();
  });

  it("peeks over an open rail showing another panel", async () => {
    renderPanel(vi.fn(), true);
    const shown = await openPeek();
    expect(shown).toBeInTheDocument();
    // The peek is the only tooltip: the tab's own never joins it.
    expect(screen.getAllByRole("tooltip")).toEqual([shown]);
  });

  it("keeps the tab tooltip, not the peek, while the AI providers panel shows", async () => {
    renderPanel(vi.fn(), true, "providers");
    move(document.body, gauge());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TOOLTIP_HOVER_DELAY_MS);
    });
    expect(peek()).toBeNull();
    expect(screen.getByRole("tooltip")).toHaveTextContent(/AI provider info/);
  });

  it("stays open across the bridge and on the card", async () => {
    renderPanel();
    const shown = await openPeek();
    const bridge = shown.querySelector(".tooltip-hover-bridge")!;
    move(gauge(), bridge, { clientX: 1146, clientY: 600 });
    move(bridge, shown, { clientX: 1100, clientY: 600 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_TRANSITION_GRACE_MS * 2);
    });
    expect(peek()).not.toBeNull();
    move(shown, document.body, { clientX: 600, clientY: 600 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_TRANSITION_GRACE_MS + 1);
    });
    expect(peek()).toBeNull();
  });

  it("still opens the full panel on click", async () => {
    const onActiveTabChange = renderPanel();
    await openPeek();
    fireEvent.pointerDown(gauge());
    fireEvent.click(gauge());
    expect(onActiveTabChange).toHaveBeenCalledWith("providers");
    expect(peek()).toBeNull();
  });

  it("opens the panel from the peek's own row", async () => {
    const onActiveTabChange = renderPanel();
    const shown = await openPeek();
    fireEvent.click(shown.querySelector(".project-card__target")!);
    expect(onActiveTabChange).toHaveBeenCalledWith("providers");
    expect(peek()).toBeNull();
  });

  // Found in the running app: the pace read finished after the peek was
  // placed, and the taller card ran off the bottom of the window.
  it("re-places the peek when its pace lines arrive", async () => {
    const now = Date.UTC(2026, 10, 24, 21);
    vi.setSystemTime(now);
    const weekly = {
      name: "Weekly limit",
      windowKey: "secondary" as const,
      windowMinutes: 10_080,
      resetAt: now + 82 * 3_600_000,
    };
    let answer: (response: ReadUsageActivityResponse) => void = () => undefined;
    const readUsageActivity = vi.fn(() => new Promise<ReadUsageActivityResponse>((resolve) => {
      answer = resolve;
    }));
    mockLayout();
    render(
      <ThreadContextPanel
        activeTab="info"
        backends={[backend("codex", "OpenAI", [{ ...weekly, usedPercent: 53 }])]}
        desktopApi={{ readUsageActivity } as unknown as ComponentProps<typeof ThreadContextPanel>["desktopApi"]}
        pinned={false}
        thread={thread}
        onActiveTabChange={vi.fn()}
      />,
    );
    const shown = await openPeek();
    // The read starts once the peek is up, on the next tick.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(readUsageActivity).toHaveBeenCalledTimes(1);
    expect(shown.querySelector(".provider-peek__pace")).toBeNull();
    await act(async () => {
      answer({
        rows: [],
        readAt: now,
        rateLimits: [],
        truncated: false,
        limitObservation: {
          observedAt: now,
          accountKey: "acct",
          planType: "pro",
          limits: [{ ...weekly, usedPercent: 53 }],
        },
      } as unknown as ReadUsageActivityResponse);
      await vi.advanceTimersByTimeAsync(0);
    });
    const placed = peek()!;
    expect(placed.querySelector(".provider-peek__pace")).not.toBeNull();
    const bottom = Number.parseFloat(placed.style.top) + placed.getBoundingClientRect().height;
    expect(bottom).toBeLessThanOrEqual(window.innerHeight);
  });

  // The browser wraps the peek's narrow lines, and jsdom lays nothing out, so
  // this holds the markup to the rule the wrapping follows: the percent sits
  // beside the bar, the reset has its own line, and every time and duration
  // sits whole in one unbreakable phrase ("Sun 9:08 PM" never loses its "PM").
  it("keeps each time and duration in one unbreakable phrase", async () => {
    const now = Date.UTC(2026, 10, 24, 21);
    vi.setSystemTime(now);
    const weekly = { name: "Weekly limit", windowKey: "secondary" as const, windowMinutes: 10_080, resetAt: now + 82 * 3_600_000 };
    const readUsageActivity = vi.fn(async () => ({
      rows: [],
      readAt: now,
      rateLimits: [],
      truncated: false,
      limitObservation: { observedAt: now, accountKey: "phrases", planType: "pro", limits: [{ ...weekly, usedPercent: 53 }] },
    }) as unknown as ReadUsageActivityResponse);
    mockLayout();
    render(
      <ThreadContextPanel
        activeTab="info"
        backends={[backend("codex", "OpenAI", [{ ...weekly, usedPercent: 53 }])]}
        desktopApi={{ readUsageActivity } as unknown as ComponentProps<typeof ThreadContextPanel>["desktopApi"]}
        pinned={false}
        thread={thread}
        onActiveTabChange={vi.fn()}
      />,
    );
    await openPeek();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const row = peek()!.querySelector(".provider-peek__limit")!;
    expect(row.querySelector(".provider-peek__percent")).toHaveTextContent(/^53%$/);
    const reset = row.querySelector(".provider-peek__detail .provider-peek__phrase");
    // The whole reset, in the runner's own locale, in one phrase.
    expect(reset?.textContent).toBe(describeRateLimitRow({ ...weekly, usedPercent: 53 }, now).reset);
    const pace = row.querySelector(".provider-peek__pace")!;
    const phrases = [...pace.querySelectorAll(".provider-peek__phrase")].map((node) => node.textContent!);
    // Everything after the rate is phrases; a line can break only between them.
    expect(phrases.join(" ")).toBe(pace.textContent!.replace(/^\S+\s+/, ""));
    for (let index = 1; index < phrases.length; index++) {
      expect(phrases[index]!.split(" ")[0]).not.toMatch(/^(AM|PM|h|m|days?)$/);
    }
  });

  // Found by the scaling audit: reading the pace only while the peek was up
  // dropped a read still running when it closed, so every glance read again.
  it("reads the pace once across glances that end before it answers", async () => {
    const now = Date.UTC(2026, 10, 25, 9);
    vi.setSystemTime(now);
    const weekly = { name: "Weekly limit", windowKey: "secondary" as const, windowMinutes: 10_080, resetAt: now + 82 * 3_600_000 };
    const readUsageActivity = vi.fn(() => new Promise<ReadUsageActivityResponse>((resolve) => {
      setTimeout(() => resolve({
        rows: [],
        readAt: now,
        rateLimits: [],
        truncated: false,
        limitObservation: { observedAt: now, accountKey: "glances", planType: "pro", limits: [{ ...weekly, usedPercent: 53 }] },
      } as unknown as ReadUsageActivityResponse), 5_000);
    }));
    mockLayout();
    render(
      <ThreadContextPanel
        activeTab="info"
        backends={[backend("codex", "OpenAI", [{ ...weekly, usedPercent: 53 }])]}
        desktopApi={{ readUsageActivity } as unknown as ComponentProps<typeof ThreadContextPanel>["desktopApi"]}
        pinned={false}
        thread={thread}
        onActiveTabChange={vi.fn()}
      />,
    );
    for (let glance = 0; glance < 3; glance += 1) {
      await openPeek();
      move(gauge(), document.body, { clientX: 600, clientY: 600 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(HOVER_TRANSITION_GRACE_MS + 1);
      });
      expect(peek()).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
    }
    expect(readUsageActivity).toHaveBeenCalledTimes(1);
  });

  // React reports a leave to outside the window with `window` as the related
  // target, which `Node.contains` rejects.
  it("closes without an error when the pointer leaves the window from the gauge", async () => {
    const errors: unknown[] = [];
    const record = (event: ErrorEvent) => {
      errors.push(event.error);
      event.preventDefault();
    };
    window.addEventListener("error", record);
    try {
      renderPanel();
      await openPeek();
      fireEvent.mouseOut(gauge(), { relatedTarget: null, clientX: 1199, clientY: 756 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(HOVER_TRANSITION_GRACE_MS + 1);
      });
      expect(peek()).toBeNull();
      expect(errors).toEqual([]);
    } finally {
      window.removeEventListener("error", record);
    }
  });

  it("hands the hover reveal back when the pointer moves on up the spine", async () => {
    renderPanel();
    await openPeek();
    const other = screen.getByRole("tab", { name: /^Details/ });
    move(gauge(), other, { clientX: 1176, clientY: 40 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOVER_RAIL_REVEAL_DELAY_MS + 1);
    });
    expect(screen.getByRole("tabpanel", { name: /^Details/ })).toBeInTheDocument();
  });

  it("shows the remote machine indicator in the peek when viewing a remote peer", async () => {
    mockLayout();
    render(
      <ThreadContextPanel
        activeTab="info"
        backends={BACKENDS}
        providerHost={{ remoteLabel: "M4 Mini" }}
        pinned={false}
        thread={thread}
        onActiveTabChange={vi.fn()}
      />,
    );

    const card = await openPeek();
    expect(card.querySelector(".provider-peek__host")).toHaveTextContent("RemoteM4 Mini");
  });

  it("omits the remote machine indicator in the peek for local providers", async () => {
    renderPanel();
    const card = await openPeek();
    expect(card.querySelector(".provider-peek__host")).toBeNull();
  });

  it("does not leak a latched Individual cap from a remote machine to the local machine", async () => {
    mockLayout();
    const remoteBackends = [
      backend("codex", "OpenAI", [
        { name: "Weekly limit", usedPercent: 20, windowMinutes: 10_080 },
        { name: "Individual limit", usedPercent: 90 },
      ]),
    ];
    const localBackends = [
      backend("codex", "OpenAI", [
        { name: "Weekly limit", usedPercent: 20, windowMinutes: 10_080 },
        { name: "Individual limit", usedPercent: 65 },
      ]),
    ];
    const view = render(
      <ThreadContextPanel
        activeTab="info"
        backends={remoteBackends}
        providerHost={{ remoteLabel: "M4 Mini" }}
        pinned={false}
        thread={thread}
        onActiveTabChange={vi.fn()}
      />,
    );

    const remoteCard = await openPeek();
    expect(remoteCard).toHaveTextContent("Individual");

    view.rerender(
      <ThreadContextPanel
        activeTab="info"
        backends={localBackends}
        pinned={false}
        thread={thread}
        onActiveTabChange={vi.fn()}
      />,
    );
    expect(peek()).not.toHaveTextContent("Individual");
  });
});
