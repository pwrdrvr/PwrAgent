import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ResourceUsageChart } from "../ResourceUsageChart";
import { usageChart } from "../resource-usage";

afterEach(cleanup);

const NOW = 1_800_000_015_000;

/**
 * Rule: every time the chart prints reads as English. An age under a minute
 * is "just now", never "now ago", in both the hover readout and the note
 * saying when recording began.
 */
describe("ResourceUsageChart", () => {
  it("says just now for ages under a minute", () => {
    const chart = usageChart({
      sharing: { mode: "counted", capacity: 4, inUse: 2, unitLabel: "slots" },
      usage: { observedSince: NOW - 40_000, points: [{ at: NOW - 40_000, held: 2, waiting: 1 }] },
    }, NOW)!;
    render(<ResourceUsageChart chart={chart} unitLabel="CPU slot" />);
    expect(screen.getByText(/Recording began just now/)).toBeInTheDocument();

    const plot = screen.getByTestId("resources-usage-plot");
    plot.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 60, right: 300, bottom: 60, x: 0, y: 0, toJSON: () => ({}) });
    // The second-to-last bar ended under a minute ago.
    fireEvent.pointerMove(plot, { clientX: 300 * (chart.bars.length - 1.5) / chart.bars.length });
    const readout = screen.getByTestId("resources-usage-readout");
    expect(readout).toHaveTextContent(/^just now/);
    expect(readout.textContent).not.toMatch(/now ago/);
  });
});

/**
 * Rule: on this machine's CPU pool the chart shows the whole machine's busy
 * CPUs beside what is held, so held but idle capacity is visible. Each
 * bucket's busy value sits on the bar that starts where it does, the line
 * breaks where a bucket has no samples, and the readout names it.
 */
describe("ResourceUsageChart busy CPUs", () => {
  const sharing = { mode: "counted" as const, capacity: 18, inUse: 8, unitLabel: "slots" };
  const bucket = (offset: number) => Math.floor(NOW / 30_000) * 30_000 - offset * 30_000;

  it("draws the machine's busy CPUs against what is held", () => {
    const chart = usageChart({
      sharing,
      usage: {
        observedSince: NOW - 40 * 60_000, points: [{ at: NOW - 40 * 60_000, held: 8, waiting: 42 }],
        busy: [{ startAt: bucket(3), busyCpus: 2.1 }, { startAt: bucket(1), busyCpus: 1.4 }, { startAt: bucket(0), busyCpus: 2.5 }],
      },
    }, NOW)!;
    expect(chart.peakBusy).toBe(2.5);
    expect(chart.bars.at(-1)).toMatchObject({ held: 8, waiting: 42, busyCpus: 2.5 });
    expect(chart.bars.at(-3)!.busyCpus).toBeUndefined();
    render(<ResourceUsageChart chart={chart} unitLabel="CPU slot" />);
    // Three sampled buckets with a gap: two runs, the first a lone point
    // that still draws as a dot.
    const d = screen.getByTestId("resources-usage-busy").getAttribute("d")!;
    expect(d.match(/M/g)).toHaveLength(2);
    expect(d.match(/h0/g)).toHaveLength(2);
    expect(screen.getByTestId("resources-usage-readout")).toHaveTextContent("8 held42 waitingcapacity 182.5 busy");
    expect(screen.getByRole("figure")).toHaveAccessibleName("Held and waiting CPU slots and busy CPUs over the last 30 minutes");
  });

  it("draws no busy line for a resource without machine load", () => {
    const chart = usageChart({ sharing, usage: { observedSince: NOW - 60_000, points: [{ at: NOW - 60_000, held: 2, waiting: 0 }] } }, NOW)!;
    expect(chart.peakBusy).toBeUndefined();
    render(<ResourceUsageChart chart={chart} unitLabel="CPU slot" />);
    expect(screen.queryByTestId("resources-usage-busy")).toBeNull();
    expect(screen.getByTestId("resources-usage-readout")).not.toHaveTextContent("busy");
  });
});
