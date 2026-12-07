import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { buildPreviewSnapshot } from "../preview/resource-checkouts-preview";
import { TranscriptResourceProvider, useTranscriptResourceSnapshot } from "../transcript-resource-context";

afterEach(() => { cleanup(); vi.useRealTimers(); });

it("shares one indexed snapshot and one open-popover refresh across all mounted checkout messages", async () => {
  vi.useFakeTimers();
  const snapshot = buildPreviewSnapshot(100);
  const resource = snapshot.resources[0]!;
  const allocation = resource.allocations[0]!;
  const readId = vi.fn(() => "recorded-1");
  resource.allocations = [{ ...allocation, get allocationId() { return readId(); } }];
  const read = vi.fn(async () => snapshot);
  function Chip({ open }: { open: boolean }) {
    const observed = useTranscriptResourceSnapshot(resource.resourceId, open, false);
    return <span>{observed.grants?.byId.get("recorded-1") && observed.resource?.displayName}</span>;
  }
  function thread(open: boolean) {
    return <TranscriptResourceProvider read={read}>
      <Chip open={open} /><Chip open={open} /><Chip open={false} />
    </TranscriptResourceProvider>;
  }
  const view = render(thread(false));
  await act(async () => {});
  expect(screen.getAllByText(resource.displayName)).toHaveLength(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(read).toHaveBeenCalledTimes(1);
  expect(readId).toHaveBeenCalledTimes(1);

  // Opening after a minute of idle time refreshes immediately. A failed
  // re-read keeps the last good snapshot for every chip.
  read.mockRejectedValueOnce(new Error("offline"));
  await act(async () => { view.rerender(thread(true)); });
  expect(read).toHaveBeenCalledTimes(2);
  expect(screen.getAllByText(resource.displayName)).toHaveLength(3);
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(read).toHaveBeenCalledTimes(3);
  view.rerender(thread(false));
  await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
  expect(read).toHaveBeenCalledTimes(3);
});
