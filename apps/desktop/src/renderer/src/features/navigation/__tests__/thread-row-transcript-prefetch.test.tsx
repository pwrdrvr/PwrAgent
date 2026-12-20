import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { ThreadRow } from "../ThreadRow";

const thread: NavigationThreadSummary = {
  id: "thread-transcript-prefetch",
  source: "codex",
  title: "Transcript read-ahead",
  titleSource: "explicit",
  updatedAt: 1,
  inbox: { inInbox: false },
  linkedDirectories: [],
};

function renderRow(
  onPrefetchTranscript = vi.fn(),
  rowThread: NavigationThreadSummary = thread,
) {
  const view = render(
    <ThreadRow
      thread={rowThread}
      onPrefetchTranscript={onPrefetchTranscript}
      onSelectThread={vi.fn()}
      onOpenContextMenu={vi.fn()}
    />,
  );
  const row = view.container.querySelector<HTMLElement>(".thread-row-shell")!;
  return { ...view, row, onPrefetchTranscript };
}

describe("ThreadRow transcript read-ahead", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("reads the transcript after the pointer rests on the row for 150ms", () => {
    const { row, onPrefetchTranscript } = renderRow();
    fireEvent.mouseEnter(row);
    act(() => { vi.advanceTimersByTime(149); });
    expect(onPrefetchTranscript).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(onPrefetchTranscript).toHaveBeenCalledExactlyOnceWith(thread);
  });

  it("reads nothing for a pointer passing over the row", () => {
    const { row, onPrefetchTranscript } = renderRow();
    fireEvent.mouseEnter(row);
    act(() => { vi.advanceTimersByTime(100); });
    fireEvent.mouseLeave(row);
    act(() => { vi.advanceTimersByTime(500); });
    expect(onPrefetchTranscript).not.toHaveBeenCalled();
  });

  it("reads at once on a primary pointerdown, without a second read when the timer would fire", () => {
    const { row, onPrefetchTranscript } = renderRow();
    fireEvent.mouseEnter(row);
    fireEvent.pointerDown(row, { button: 0 });
    expect(onPrefetchTranscript).toHaveBeenCalledExactlyOnceWith(thread);
    act(() => { vi.advanceTimersByTime(500); });
    expect(onPrefetchTranscript).toHaveBeenCalledOnce();
  });

  it("reads on a press of the open button but not of the row's other controls", () => {
    const { container, onPrefetchTranscript } = renderRow();
    const open = container.querySelector<HTMLElement>(".thread-row__open")!;
    const others = [...container.querySelectorAll<HTMLElement>("button, [role='button'], a")]
      .filter((control) => !control.classList.contains("thread-row__open"));
    expect(others.length).toBeGreaterThan(0);
    for (const control of others) fireEvent.pointerDown(control, { button: 0 });
    expect(onPrefetchTranscript).not.toHaveBeenCalled();
    fireEvent.pointerDown(open, { button: 0 });
    expect(onPrefetchTranscript).toHaveBeenCalledExactlyOnceWith(thread);
  });

  it("does not read on a secondary-button pointerdown", () => {
    const { row, onPrefetchTranscript } = renderRow();
    fireEvent.pointerDown(row, { button: 2 });
    expect(onPrefetchTranscript).not.toHaveBeenCalled();
  });

  it("cancels a pending read when the row unmounts", () => {
    const { row, onPrefetchTranscript, unmount } = renderRow();
    fireEvent.mouseEnter(row);
    unmount();
    act(() => { vi.advanceTimersByTime(500); });
    expect(onPrefetchTranscript).not.toHaveBeenCalled();
  });

  it("does not hover-prefetch or pointerdown-prefetch ACP thread rows", () => {
    const acpThread: NavigationThreadSummary = {
      ...thread,
      id: "01a286a5-3c61-7e83-9890-8b8a3f490195",
      source: "acp:grok",
    };
    const { row, onPrefetchTranscript } = renderRow(vi.fn(), acpThread);
    fireEvent.mouseEnter(row);
    act(() => { vi.advanceTimersByTime(500); });
    fireEvent.pointerDown(row, { button: 0 });
    expect(onPrefetchTranscript).not.toHaveBeenCalled();
  });
});
