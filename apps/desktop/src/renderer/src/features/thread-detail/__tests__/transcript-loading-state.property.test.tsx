import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TranscriptList } from "../TranscriptList";
import {
  TRANSCRIPT_LOADING_ELAPSED_MS,
  TRANSCRIPT_LOADING_GRACE_MS,
  TRANSCRIPT_LOADING_STALL_MS,
} from "../TranscriptLoadingState";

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
    // The live region is already mounted, but empty and unstyled.
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    expect(screen.getByRole("status")).not.toHaveAttribute("class");
    expect(view.container.textContent).toBe("");
    expect(view.container.querySelector(".transcript-loading__ghosts")).toBeNull();
    advance(TRANSCRIPT_LOADING_GRACE_MS - 1);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    expect(view.container.textContent).toBe("");
  });

  // Some screen readers (VoiceOver with Chromium) announce only changes to a
  // live region that already exists. The status must therefore be one node,
  // mounted empty during grace and filled in place, never re-created.
  it("keeps one status node from grace through waiting, stall, and Retry", () => {
    renderLoading({ loadingSourceLabel: "M2 Max", onRetryLoad: vi.fn() });
    const region = screen.getByRole("status");
    expect(region).toBeEmptyDOMElement();
    // AT may hold back announcements from a live region inside a busy subtree.
    expect(region.closest("[aria-busy='true']")).toBeNull();

    advance(TRANSCRIPT_LOADING_GRACE_MS);
    expect(screen.getByRole("status")).toBe(region);
    expect(region).toHaveTextContent("Loading from M2 Max");

    advance(TRANSCRIPT_LOADING_ELAPSED_MS);
    expect(screen.getByRole("status")).toBe(region);

    advance(TRANSCRIPT_LOADING_STALL_MS);
    expect(screen.getByRole("status")).toBe(region);
    expect(region).toHaveTextContent("M2 Max hasn’t answered");

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.getByRole("status")).toBe(region);
    expect(region).toHaveTextContent("Loading from M2 Max");
    expect(screen.getAllByRole("status")).toHaveLength(1);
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
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    advance(TRANSCRIPT_LOADING_GRACE_MS);
    expect(screen.getByRole("status")).toHaveTextContent("Loading from Studio");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});
