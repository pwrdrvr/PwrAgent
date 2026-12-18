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

/**
 * Rule: "Now" means the state in force now. The current bar is live while
 * reads are answered, so the readout agrees with the holder and queue beside
 * it; an earlier, busier moment in the same 30 seconds never stands in for
 * now. When reads stopped inside the current bucket the readout says what it
 * shows instead of calling it now.
 */
describe("ResourceUsageChart readout now", () => {
  const sharing = { mode: "counted" as const, capacity: 18, inUse: 18, unitLabel: "CPU slot" };
  const bucketStart = Math.floor(NOW / 30_000) * 30_000;
  const points = [
    { at: bucketStart - 60_000, held: 6, waiting: 40 },
    { at: bucketStart + 1_000, held: 6, waiting: 48 },
    { at: bucketStart + 5_000, held: 18, waiting: 30 },
  ];

  it("reads out the value in force now", () => {
    const chart = usageChart({ sharing, usage: { observedSince: bucketStart - 60_000, points } }, bucketStart + 10_000)!;
    render(<ResourceUsageChart chart={chart} unitLabel="CPU slot" />);
    expect(screen.getByTestId("resources-usage-readout")).toHaveTextContent(/^Now18 held30 waitingcapacity 18$/);
  });

  it("does not call a stopped bucket now", () => {
    const chart = usageChart({
      sharing,
      usage: { observedSince: bucketStart - 60_000, unobservedSince: bucketStart + 3_000, points: points.slice(0, 2) },
    }, bucketStart + 10_000)!;
    render(<ResourceUsageChart chart={chart} unitLabel="CPU slot" />);
    expect(screen.getByTestId("resources-usage-readout")).toHaveTextContent(/^Last seen6 held48 waiting/);
  });
});
