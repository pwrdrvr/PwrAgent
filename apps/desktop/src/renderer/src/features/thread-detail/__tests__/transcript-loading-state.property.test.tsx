import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TranscriptList } from "../TranscriptList";
import {
  TRANSCRIPT_LOADING_ELAPSED_MS,
  TRANSCRIPT_LOADING_GRACE_MS,
  TRANSCRIPT_LOADING_STALL_MS,
  transcriptLoadingNextChangeMs,
  transcriptLoadingPhase,
  type TranscriptLoadingPhase,
} from "../TranscriptLoadingState";

const RANK: Record<TranscriptLoadingPhase["kind"], number> = { grace: 0, waiting: 1, stalled: 2 };

describe("transcriptLoadingPhase", () => {
  it("never steps backwards, counts whole seconds, and draws nothing inside the grace window", () => {
    fc.assert(fc.property(
      fc.integer({ min: 0, max: 120_000 }),
      fc.integer({ min: 0, max: 120_000 }),
      (a, b) => {
        const [early, late] = a <= b ? [a, b] : [b, a];
        const first = transcriptLoadingPhase(early);
        const second = transcriptLoadingPhase(late);
        expect(RANK[second.kind]).toBeGreaterThanOrEqual(RANK[first.kind]);
        expect(first.kind === "grace").toBe(early < TRANSCRIPT_LOADING_GRACE_MS);
        expect(second.kind === "stalled").toBe(late >= TRANSCRIPT_LOADING_STALL_MS);
        const seconds = second.kind === "grace" ? undefined : second.seconds;
        expect(seconds).toBe(late >= TRANSCRIPT_LOADING_ELAPSED_MS ? Math.floor(late / 1000) : undefined);
      },
    ));
  });

  it("wakes exactly when the drawn state changes, and never earlier", () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 60_000 }), (elapsed) => {
      const wait = transcriptLoadingNextChangeMs(elapsed);
      expect(wait).toBeGreaterThan(0);
      const now = JSON.stringify(transcriptLoadingPhase(elapsed));
      expect(JSON.stringify(transcriptLoadingPhase(elapsed + wait - 1))).toBe(now);
      expect(JSON.stringify(transcriptLoadingPhase(elapsed + wait))).not.toBe(now);
    }));
  });
});

describe("TranscriptList cold open", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  // React schedules each next wake in an effect after the state update, so
  // step the clock in separate acts rather than one long jump.
  function advance(ms: number) {
    for (let left = ms; left > 0; left -= 100) {
      act(() => {
        vi.advanceTimersByTime(Math.min(100, left));
      });
    }
  }

  function renderLoading(props: { loadingSourceLabel?: string; onRetryLoad?: () => void } = {}) {
    return render(
      <TranscriptList
        entries={[]}
        parentThreadBackend="codex"
        loading
        loadingMore={false}
        onLoadOlder={async () => undefined}
        {...props}
      />,
    );
  }

  it("draws nothing for a read that finishes inside the grace window", () => {
    const view = renderLoading({ loadingSourceLabel: "M2 Max" });
    expect(screen.queryByRole("status")).toBeNull();
    expect(view.container.textContent).toBe("");
    advance(TRANSCRIPT_LOADING_GRACE_MS - 1);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("names the owning machine inside the transcript gutter, then reports a stall with Retry", () => {
    const onRetryLoad = vi.fn();
    const view = renderLoading({ loadingSourceLabel: "M2 Max", onRetryLoad });

    advance(TRANSCRIPT_LOADING_GRACE_MS);
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Loading from M2 Max");
    // Drawn in the transcript gutters, not at the pane edge.
    expect(status.closest(".transcript-list__placeholder")).not.toBeNull();
    expect(view.container.querySelector(".transcript-loading__ghosts")).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();

    advance(TRANSCRIPT_LOADING_ELAPSED_MS - TRANSCRIPT_LOADING_GRACE_MS + 1_000);
    expect(view.container.querySelector(".transcript-loading__elapsed")).toHaveTextContent("4s");

    advance(TRANSCRIPT_LOADING_STALL_MS);
    expect(screen.getByRole("status")).toHaveTextContent("M2 Max hasn’t answered");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetryLoad).toHaveBeenCalledTimes(1);
    // The retried read starts its own clock; the placeholders stay up.
    expect(screen.getByRole("status")).toHaveTextContent("Loading from M2 Max");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("names the local program for a thread on this machine", () => {
    renderLoading();
    advance(TRANSCRIPT_LOADING_GRACE_MS);
    expect(screen.getByRole("status")).toHaveTextContent("Loading from Codex");
  });

  it("starts a fresh clock when another still-loading thread is opened", () => {
    const view = renderLoading({ loadingSourceLabel: "M2 Max" });
    view.rerender(
      <TranscriptList entries={[]} parentThreadBackend="codex" loading loadingMore={false}
        onLoadOlder={async () => undefined} loadingKey="thread-a" loadingSourceLabel="M2 Max" onRetryLoad={vi.fn()} />,
    );
    advance(TRANSCRIPT_LOADING_STALL_MS);
    expect(screen.getByRole("status")).toHaveTextContent("M2 Max hasn’t answered");

    view.rerender(
      <TranscriptList entries={[]} parentThreadBackend="codex" loading loadingMore={false}
        onLoadOlder={async () => undefined} loadingKey="thread-b" loadingSourceLabel="Studio" onRetryLoad={vi.fn()} />,
    );
    // Thread B has been loading for no time at all: nothing yet, then its own source.
    expect(screen.queryByRole("status")).toBeNull();
    advance(TRANSCRIPT_LOADING_GRACE_MS);
    expect(screen.getByRole("status")).toHaveTextContent("Loading from Studio");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});
