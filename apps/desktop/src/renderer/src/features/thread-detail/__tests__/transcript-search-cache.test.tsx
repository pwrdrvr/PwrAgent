import { act, cleanup, render, waitFor } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { TranscriptSearchIndex } from "../TranscriptSearchIndex";
import type { TranscriptWindowSearch } from "../transcript-window-navigation";

afterEach(cleanup);

function setup(size: number) {
  const rows = Array.from({ length: size }, (_, i) => ({ id: `row-${i}`, key: String(i), searchIdentity: i }));
  const text: string[] = rows.map((_, i) => i % 2 ? "apricot" : "apple");
  const row = (i: number) => <div key={i} id={rows[i]!.id} className="transcript-list__item">{text[i]}</div>;
  const detached = vi.fn(row);
  const report = vi.fn<TranscriptWindowSearch["report"]>();
  function Harness({ from, request }: { from: number; request: TranscriptWindowSearch }) {
    const contentRef = useRef<HTMLDivElement>(null);
    return <div ref={contentRef}>
      {rows.slice(from, from + 8).map((_, offset) => row(from + offset))}
      <TranscriptSearchIndex rows={rows} contentRef={contentRef} renderRow={detached} request={request} />
    </div>;
  }
  const request = { query: "ap", report };
  const view = render(<Harness from={0} request={request} />);
  function update(from: number, search = request) {
    view.rerender(<Harness from={from} request={search} />);
  }
  return { report, detached, text, update };
}

it.each([16, 32, 64])("refines a query after scrolling across %i rows without detached renders", async size => {
  const { report, detached, update } = setup(size);
  await waitFor(() => expect(report.mock.lastCall?.[0].length).toBe(size));
  for (let from = 8; from < size; from += 8) {
    await act(async () => update(from));
  }
  detached.mockClear();
  update(size - 8, { query: "app", report });
  await waitFor(() => expect(report.mock.lastCall?.[0].length).toBe(size / 2));
  expect(detached.mock.calls.map(([i]) => i)).toEqual([]);
});

it("keeps a last-minute edit across eviction and a simultaneous query restart", async () => {
  const { report, detached, text, update } = setup(24);
  await waitFor(() => expect(report.mock.lastCall?.[0].length).toBe(24));
  detached.mockClear();
  // Both commits precede the MutationObserver delivery.
  text[0] = "apricot apricot";
  update(0);
  update(8);
  await waitFor(() => expect(report.mock.lastCall?.[0].length).toBe(25));
  update(16, { query: "apple", report });
  await waitFor(() => expect(report.mock.lastCall?.[0].length).toBe(11));
  expect(detached).not.toHaveBeenCalled();
});
