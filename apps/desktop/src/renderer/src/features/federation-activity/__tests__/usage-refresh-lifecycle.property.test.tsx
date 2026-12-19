import "@testing-library/jest-dom/vitest";
import fc from "fast-check";
import { act, cleanup, fireEvent, render, screen, within } from "../../../test/phase-probes";
import { afterEach, expect, it, vi } from "vitest";
import type { ReadUsageActivityResponse } from "@pwragent/shared/contracts/usage-activity";
import { UsageActivity } from "../UsageActivity";
import { usageFixture } from "../usage-activity-fixture";
import { USAGE_CUSTOM_RANGE_DEBOUNCE_MS } from "../usage-activity-presentation";

/**
 * The Limits and spend page shows it is reading exactly while its latest read
 * is in flight. A read that is superseded, or replaced by a range that cannot
 * be read, never leaves the page busy: once nothing is in flight, Refresh is
 * enabled and no spinner remains.
 */

const HOUR = 3_600_000;
const NOW = new Date(2026, 8, 28, 12).getTime();
// UsageActivity rereads on focus once its data is older than this.
const STALE_AFTER = 60_000;

type Command =
  | { kind: "refresh" }
  // 90 days is read in three 31-day pieces, one after another.
  | { kind: "period"; label: "24 h" | "7 days" | "30 days" | "90 days" }
  | { kind: "invalidRange" }
  | { kind: "settle"; pick: number; fail: boolean }
  // The window regains focus after the data has gone stale, which rereads it.
  | { kind: "staleFocus" };

const command: fc.Arbitrary<Command> = fc.oneof(
  fc.constant({ kind: "refresh" as const }),
  fc.record({ kind: fc.constant("period" as const), label: fc.constantFrom("24 h" as const, "7 days" as const, "30 days" as const, "90 days" as const) }),
  fc.constant({ kind: "invalidRange" as const }),
  fc.record({ kind: fc.constant("settle" as const), pick: fc.nat(8), fail: fc.boolean() }),
  fc.constant({ kind: "staleFocus" as const }),
);
// Whether the operator closes the page with reads still in flight.
type Scenario = [commands: Command[], unmountEarly: boolean];
const scenario: fc.Arbitrary<Scenario> = fc.tuple(fc.array(command, { minLength: 1, maxLength: 12, size: "max" }), fc.boolean());

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

type Call = { id: number; resolve: (value: ReadUsageActivityResponse) => void; reject: (cause: Error) => void };

/** Replays a scenario and returns how many owner reads it issued. */
async function replay([commands, unmountEarly]: Scenario): Promise<number> {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
  // A virtual wall clock: only staleFocus moves it.
  let clock = NOW;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  // Any React or rejection report during the replay fails it.
  const consoleError = vi.spyOn(console, "error");
  const outstanding: Call[] = [];
  const rows = [usageFixture({ createdAt: NOW - 3 * HOUR, startedAt: NOW - 3 * HOUR, completedAt: NOW - HOUR })];
  const readUsageActivity = vi.fn(() => new Promise<ReadUsageActivityResponse>((resolve, reject) => {
    outstanding.push({ id: readUsageActivity.mock.calls.length - 1, resolve, reject });
  }));
  const flush = async () => {
    await act(async () => { await vi.advanceTimersByTimeAsync(USAGE_CUSTOM_RANGE_DEBOUNCE_MS); });
  };
  const settle = async (call: Call, fail: boolean) => {
    await act(async () => {
      if (fail) call.reject(new Error("owner went away"));
      else call.resolve({ rows, readAt: NOW, rateLimits: [], truncated: false });
    });
    await flush();
  };
  const busy = () => screen.queryByRole("button", { name: "Reading…" }) !== null;
  const refresh = () => screen.queryByRole("button", { name: "Refresh" });
  const period = (label: string) =>
    fireEvent.click(within(screen.getByRole("group", { name: "Period" })).getByRole("button", { name: label }));

  try {
    const view = render(<UsageActivity desktopApi={{ readUsageActivity }} />);
    await flush();
    // Whether the latest thing the operator asked for is a read, and the id of
    // that read's first owner call. A superseded read issues no further calls,
    // so every call from that id on belongs to the latest read.
    let latestIsRead = true;
    let latestFrom = 0;
    // Safety at every settled step: the page is busy exactly while the latest
    // read still has an owner call in flight.
    const checkBusy = (label: string) => {
      const expected = latestIsRead && outstanding.some((call) => call.id >= latestFrom);
      expect({ label, busy: busy() }).toEqual({ label, busy: expected });
    };
    checkBusy("open");
    for (const [step, cmd] of commands.entries()) {
      const issuedBefore = readUsageActivity.mock.calls.length;
      if (cmd.kind === "refresh") {
        const button = refresh();
        // A disabled Refresh cannot be pressed; the operator cannot produce it.
        if (!button || button.hasAttribute("disabled")) continue;
        fireEvent.click(button);
      } else if (cmd.kind === "period") {
        // Pressing the period already shown reads nothing.
        period(cmd.label);
      } else if (cmd.kind === "invalidRange") {
        period("Custom");
        fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-09-28T11:00" } });
        fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-09-28T09:00" } });
        latestIsRead = false;
      } else if (cmd.kind === "staleFocus") {
        // Rereads only once something was read; an unreadable range stays one.
        clock += STALE_AFTER + 1;
        fireEvent.focus(window);
      } else {
        if (!outstanding.length) continue;
        const [call] = outstanding.splice(cmd.pick % outstanding.length, 1);
        await settle(call!, cmd.fail);
        checkBusy(`${step}: settle`);
        continue;
      }
      await flush();
      if (readUsageActivity.mock.calls.length > issuedBefore) {
        latestIsRead = true;
        latestFrom = issuedBefore;
      }
      checkBusy(`${step}: ${cmd.kind}`);
      if (!latestIsRead) {
        // The range cannot be read: the page says so and is not reading.
        expect({ step, busy: busy(), alert: screen.queryByRole("alert")?.textContent })
          .toEqual({ step, busy: false, alert: "Choose a start before the end, within 90 days." });
      }
    }
    if (unmountEarly) {
      // Reads finishing after the page closes must not touch it or report errors.
      view.unmount();
      for (let guard = 0; outstanding.length && guard < 200; guard++) await settle(outstanding.shift()!, false);
      expect({ outstanding: outstanding.length, errors: consoleError.mock.calls }).toEqual({ outstanding: 0, errors: [] });
      return readUsageActivity.mock.calls.length;
    }
    // Drain every read still in flight, including later pieces they issue.
    for (let guard = 0; outstanding.length && guard < 200; guard++) await settle(outstanding.shift()!, false);
    expect(consoleError.mock.calls).toEqual([]);
    expect({ outstanding: outstanding.length, busy: busy(), refreshEnabled: refresh()?.hasAttribute("disabled") === false })
      .toEqual({ outstanding: 0, busy: false, refreshEnabled: true });
    return readUsageActivity.mock.calls.length;
  } finally {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  }
}

// Shrunk counterexample: a read in flight, then a range that cannot be read.
// The range bumped the read sequence and returned without clearing the busy
// state, and the superseded read returned early without clearing it either, so
// "Reading…" stayed up and Refresh stayed disabled for good.
it("clears the busy state when an unreadable range supersedes a read in flight", async () => {
  await replay([[{ kind: "invalidRange" }], false]);
});

// Shrunk counterexample with the superseded-read guard removed: the opening
// read finished while the 24 h read was in flight, cleared the busy state and
// showed its stale result.
it("stays busy when an older read finishes while the latest is in flight", async () => {
  await replay([[{ kind: "period", label: "24 h" }, { kind: "settle", pick: 0, fail: false }], false]);
});

// Witness: the generated staleFocus command reaches the focus reread at all.
it("rereads stale data when the window regains focus", async () => {
  const settled = { kind: "settle" as const, pick: 0, fail: false };
  const withoutFocus = await replay([[settled], false]);
  expect(await replay([[settled, { kind: "staleFocus" }], false])).toBeGreaterThan(withoutFocus);
});

it("shows the page busy exactly while its latest read is in flight", async () => {
  // Renders the real page, so CI keeps the policy's five runs. A wider local
  // sweep raises this temporarily (300 runs passed when it was added).
  await fc.assert(fc.asyncProperty(scenario, async (value) => { await replay(value); }), { numRuns: 5 });
});

// Scaling: a superseded read stops issuing owner calls, so changing the period
// k times while a long read is in flight costs about one call per change, not
// one per change for every 31-day piece of its window. Measured: k = 5, 10, 20
// issued 8, 11, 21 calls; with superseded reads still fetching, k = 20 issued 41.
it("issues about one owner call per superseded read", async () => {
  const k = Number(process.env.USAGE_SUPERSEDE_COUNT ?? 6);
  const changes: Command[] = Array.from({ length: k }, (_, index) =>
    ({ kind: "period" as const, label: index % 2 ? "30 days" as const : "90 days" as const }));
  const calls = await replay([changes, false]);
  // The opening read, one in-flight call per superseded read, and the last
  // read's own pieces (at most three).
  expect(calls).toBeLessThanOrEqual(1 + k + 3);
});
