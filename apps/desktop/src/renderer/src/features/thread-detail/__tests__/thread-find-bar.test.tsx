import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { ThreadFindBar } from "../ThreadFindBar";
import { TranscriptList } from "../TranscriptList";

// jsdom ships neither the CSS Custom Highlight API (which the find bar uses to
// paint matches without touching the React-rendered transcript) nor
// `scrollIntoView`. Stub both: without the highlight API the bar short-circuits
// and never matches anything, and `scrollIntoView` is the whole subject here.
type HighlightGlobals = {
  Highlight: unknown;
  CSS: { highlights: Map<string, unknown>; escape: (value: string) => string };
};

const scrollIntoView = vi.fn();

beforeEach(() => {
  const globals = globalThis as unknown as HighlightGlobals;
  globals.Highlight = class {
    ranges: Range[];
    constructor(...ranges: Range[]) {
      this.ranges = ranges;
    }
  };
  globals.CSS = {
    highlights: new Map<string, unknown>(),
    escape: (value: string) => value,
  };
  Element.prototype.scrollIntoView = scrollIntoView;
  scrollIntoView.mockClear();
});

afterEach(() => {
  cleanup();
});

/**
 * Renders the bar over a transcript-like container, the way ThreadView does.
 * `entries` stands in for transcript items; `refreshKey` is what ThreadView
 * bumps when the entry count changes (i.e. when messages stream in).
 */
function Harness(props: {
  entries: readonly string[];
  hasMoreHistory?: boolean;
  onLoadOlder?: () => Promise<void> | void;
  refreshKey?: unknown;
  onClose?: () => void;
}): ReactElement {
  const containerRef = useRef<HTMLDivElement>(null);
  return (
    <div>
      <ThreadFindBar
        containerRef={containerRef}
        hasMoreHistory={props.hasMoreHistory}
        onLoadOlder={props.onLoadOlder}
        refreshKey={props.refreshKey ?? props.entries.length}
        onClose={props.onClose ?? (() => {})}
      />
      <div ref={containerRef}>
        {props.entries.map((entry, index) => (
          <p key={index}>{entry}</p>
        ))}
      </div>
    </div>
  );
}

function renderBar(entries: readonly string[], onClose?: () => void): {
  rerenderWith: (next: readonly string[]) => void;
} {
  const view = render(<Harness entries={entries} onClose={onClose} />);
  return {
    rerenderWith: (next: readonly string[]) => {
      view.rerender(<Harness entries={next} onClose={onClose} />);
    },
  };
}

function typeQuery(query: string): void {
  fireEvent.change(findInput(), { target: { value: query } });
}

function findInput(): HTMLElement {
  // The bar's wrapper carries the same aria-label, so scope to the textbox.
  return screen.getByRole("textbox", { name: "Find in thread" });
}

describe("ThreadFindBar scrolling", () => {
  it("searches older history for a manually entered query with no visible match", () => {
    const onLoadOlder = vi.fn(async () => undefined);
    render(
      <Harness
        entries={["visible tail"]}
        hasMoreHistory
        onLoadOlder={onLoadOlder}
      />,
    );

    typeQuery("hidden needle");

    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Searching older messages…")).toBeInTheDocument();
  });

  it("scrolls to the first match when the operator types a query", () => {
    renderBar(["alpha needle", "beta", "gamma needle"]);
    typeQuery("needle");

    expect(screen.getByText("1 of 2")).toBeInTheDocument();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it("scrolls when the operator steps to the next match", () => {
    renderBar(["alpha needle", "beta", "gamma needle"]);
    typeQuery("needle");
    scrollIntoView.mockClear();

    fireEvent.click(screen.getByLabelText("Next match"));

    expect(screen.getByText("2 of 2")).toBeInTheDocument();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it("scrolls when the operator presses Enter to cycle matches", () => {
    renderBar(["alpha needle", "beta", "gamma needle"]);
    typeQuery("needle");
    scrollIntoView.mockClear();

    fireEvent.keyDown(findInput(), { key: "Enter" });

    expect(screen.getByText("2 of 2")).toBeInTheDocument();
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it("does NOT scroll when new messages arrive and the operator isn't navigating", () => {
    // The reported bug: with the bar open and a stale query, every streamed
    // message re-collects matches and yanked the viewport back to the active
    // one — even though the operator had scrolled away and wasn't finding.
    const bar = renderBar(["alpha needle", "beta"]);
    typeQuery("needle");
    scrollIntoView.mockClear();

    bar.rerenderWith(["alpha needle", "beta", "gamma streamed in"]);

    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("does NOT scroll when a streamed message adds a new match", () => {
    const bar = renderBar(["alpha needle", "beta"]);
    typeQuery("needle");
    scrollIntoView.mockClear();

    bar.rerenderWith(["alpha needle", "beta", "gamma needle"]);

    expect(screen.getByText("1 of 2")).toBeInTheDocument();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("does NOT scroll when the transcript changes under a match count that shrinks", () => {
    const bar = renderBar(["alpha needle", "beta needle"]);
    typeQuery("needle");
    fireEvent.click(screen.getByLabelText("Next match"));
    expect(screen.getByText("2 of 2")).toBeInTheDocument();
    scrollIntoView.mockClear();

    // The active match disappears (a turn collapsed / an item re-rendered).
    bar.rerenderWith(["alpha needle"]);

    expect(screen.getByText("1 of 1")).toBeInTheDocument();
    expect(scrollIntoView).not.toHaveBeenCalled();
  });

  it("restarts at the first match when the operator retypes the query", () => {
    renderBar(["alpha needle", "beta needle"]);
    typeQuery("needle");
    fireEvent.click(screen.getByLabelText("Next match"));
    expect(screen.getByText("2 of 2")).toBeInTheDocument();

    typeQuery("needl");

    expect(screen.getByText("1 of 2")).toBeInTheDocument();
  });

  it("scrolls to the new query's match, not the old query's", () => {
    // Retyping resets the active index, and the index changing is itself enough
    // to re-run the scroll — so the scroll must wait for the matches collected
    // for the NEW query, or it lands on wherever the old query's first hit was.
    renderBar(["alpha", "beta alpha", "gamma"]);
    typeQuery("alpha");
    fireEvent.click(screen.getByLabelText("Next match"));
    scrollIntoView.mockClear();

    typeQuery("gamma");

    expect(screen.getByText("1 of 1")).toBeInTheDocument();
    // `contexts` is the `this` of each call — i.e. the element scrolled. (Not
    // `instances`, which is documented as the `new`-constructed instances and
    // only happens to carry `this` today.)
    const scrolled = scrollIntoView.mock.contexts.at(-1) as Element | undefined;
    expect(scrolled?.textContent).toBe("gamma");
  });

  it("detaches TranscriptList bottom-glue before scrolling to a match while content grows", () => {
    let scrollHeight = 720;
    const clientHeight = 240;
    const entries: AppServerThreadEntry[] = [
      { type: "message", id: "older", role: "assistant", text: "Earlier alpha needle" },
      { type: "message", id: "latest", role: "assistant", text: "Latest streaming reply" },
    ];
    const onViewportChange = vi.fn();

    function GluedHarness(): ReactElement {
      const panelRef = useRef<HTMLElement>(null);
      return (
        <div>
          <ThreadFindBar
            containerRef={panelRef}
            refreshKey={entries}
            onClose={() => undefined}
          />
          <section ref={panelRef}>
            <TranscriptList
              entries={entries}
              loading={false}
              loadingMore={false}
              threadId="thread-find-glue"
              onLoadOlder={async () => undefined}
              onViewportChange={onViewportChange}
            />
          </section>
        </div>
      );
    }

    const view = render(<GluedHarness />);
    const list = screen.getByRole("list");
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => scrollHeight });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => clientHeight });
    list.scrollTop = 480;
    fireEvent.scroll(list);

    scrollIntoView.mockImplementation(() => {
      // Streaming output or a lazy image grows scrollHeight in the same frame
      // that scrollIntoView moves scrollTop up to the match.
      scrollHeight = 840;
      list.scrollTop = 64;
      fireEvent.scroll(list);
    });

    typeQuery("alpha needle");

    expect(list.scrollTop).toBe(64);
    view.unmount();
    expect(onViewportChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ scrollTop: 64, isGluedToBottom: false }),
    );
  });

  it("detaches TranscriptList bottom-glue before seeded deep-link landing frames scroll", () => {
    let scrollHeight = 720;
    const clientHeight = 240;
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames.delete(id);
    });
    try {
      const entries: AppServerThreadEntry[] = [
        {
          type: "message",
          id: "older",
          role: "assistant",
          text: "Deep link target match",
          turn: { id: "turn-1", status: "completed" },
        },
        {
          type: "message",
          id: "latest",
          role: "assistant",
          text: "Latest streaming reply",
          turn: { id: "turn-2", status: "completed" },
        },
      ];
      const onViewportChange = vi.fn();

      function SeededGluedHarness(): ReactElement {
        const panelRef = useRef<HTMLElement>(null);
        return (
          <div>
            <ThreadFindBar
              containerRef={panelRef}
              initialQuery="Deep link target match"
              turnId="turn-1"
              refreshKey={entries}
              onClose={() => undefined}
            />
            <section ref={panelRef}>
              <TranscriptList
                entries={entries}
                loading={false}
                loadingMore={false}
                threadId="thread-find-seed-glue"
                onLoadOlder={async () => undefined}
                onViewportChange={onViewportChange}
              />
            </section>
          </div>
        );
      }

      const view = render(<SeededGluedHarness />);
      const list = screen.getByRole("list");
      Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => scrollHeight });
      Object.defineProperty(list, "clientHeight", { configurable: true, get: () => clientHeight });
      list.scrollTop = 480;
      fireEvent.scroll(list);

      scrollIntoView.mockImplementation(() => {
        scrollHeight = 860;
        list.scrollTop = 48;
        fireEvent.scroll(list);
      });

      const pending = [...frames.entries()];
      frames.clear();
      act(() => {
        for (const [, callback] of pending) {
          callback(0);
        }
      });

      expect(list.scrollTop).toBe(48);
      view.unmount();
      expect(onViewportChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ scrollTop: 48, isGluedToBottom: false }),
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("clears the reading anchor on subsequent seeded landing frames so re-centering does not overshoot", () => {
    let scrollHeight = 720;
    const clientHeight = 240;
    let extraHeightAboveTarget = 0;
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames.delete(id);
    });
    try {
      const entries: AppServerThreadEntry[] = [
        {
          type: "message",
          id: "older-0",
          role: "user",
          text: "Earlier context",
          turn: { id: "turn-0", status: "completed" },
        },
        {
          type: "message",
          id: "target-1",
          role: "assistant",
          text: "Deep link settling match",
          turn: { id: "turn-1", status: "completed" },
        },
        {
          type: "message",
          id: "latest-2",
          role: "assistant",
          text: "Latest streaming reply",
          turn: { id: "turn-2", status: "completed" },
        },
      ];

      function SettlingHarness(): ReactElement {
        const panelRef = useRef<HTMLElement>(null);
        return (
          <div>
            <ThreadFindBar
              containerRef={panelRef}
              initialQuery="Deep link settling match"
              turnId="turn-1"
              refreshKey={entries}
              onClose={() => undefined}
            />
            <section ref={panelRef}>
              <TranscriptList
                entries={entries}
                loading={false}
                loadingMore={false}
                threadId="thread-find-seed-overshoot"
                onLoadOlder={async () => undefined}
              />
            </section>
          </div>
        );
      }

      render(<SettlingHarness />);
      const list = screen.getByRole("list");
      Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => scrollHeight });
      Object.defineProperty(list, "clientHeight", { configurable: true, get: () => clientHeight });
      list.getBoundingClientRect = () => new DOMRect(0, 0, 600, clientHeight);
      const items = [...list.querySelectorAll<HTMLElement>(".transcript-list__item")];
      items.forEach((item, index) => {
        const box = item.firstElementChild as HTMLElement | null;
        if (!box) return;
        box.getBoundingClientRect = () => {
          const baseTop = index * 120 + (index >= 1 ? extraHeightAboveTarget : 0);
          return new DOMRect(0, baseTop - list.scrollTop, 600, 100);
        };
      });

      const drainFrame = () => {
        const pending = [...frames.entries()];
        frames.clear();
        act(() => {
          for (const [, callback] of pending) {
            callback(0);
          }
        });
      };

      // Frame 0 centers the target at scrollTop = 80, capturing a reading anchor.
      scrollIntoView.mockImplementationOnce(() => {
        list.scrollTop = 80;
        fireEvent.scroll(list);
      });
      drainFrame();
      expect(list.scrollTop).toBe(80);

      // Layout grows above the target before frame 1; frame 1 re-centers to 140.
      // Without detaching/clearing the stale reading anchor on frame > 0,
      // onScroll's readingAnchor.restore() adds +60 again and overshoots to 200.
      extraHeightAboveTarget = 60;
      scrollHeight = 780;
      scrollIntoView.mockImplementationOnce(() => {
        list.scrollTop = 140;
        fireEvent.scroll(list);
      });
      drainFrame();

      expect(list.scrollTop).toBe(140);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("cancels queued bottom-follow immediately on landing start and re-detaches on later frames", () => {
    let scrollHeight = 720;
    const clientHeight = 240;
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrameId = 1;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = nextFrameId++;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames.delete(id);
    });
    try {
      const entries: AppServerThreadEntry[] = [
        {
          type: "message",
          id: "older-0",
          role: "user",
          text: "Earlier context",
          turn: { id: "turn-0", status: "completed" },
        },
        {
          type: "message",
          id: "target-1",
          role: "assistant",
          text: "Deep link late match",
          turn: { id: "turn-1", status: "completed" },
        },
      ];

      function LateMatchHarness(): ReactElement {
        const panelRef = useRef<HTMLElement>(null);
        return (
          <div>
            <ThreadFindBar
              containerRef={panelRef}
              initialQuery="Deep link late match"
              turnId="turn-1"
              refreshKey={entries}
              onClose={() => undefined}
            />
            <section ref={panelRef}>
              <TranscriptList
                entries={entries}
                loading={false}
                loadingMore={false}
                threadId="thread-find-seed-late-detach"
                onLoadOlder={async () => undefined}
              />
            </section>
          </div>
        );
      }

      render(<LateMatchHarness />);
      const list = screen.getByRole("list");
      Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => scrollHeight });
      Object.defineProperty(list, "clientHeight", { configurable: true, get: () => clientHeight });

      // TranscriptList's initial bottomFollowFrameRef RAF must already have been
      // cancelled when landing started, leaving only ThreadFindBar's tick RAF.
      expect(frames.size).toBe(1);

      const drainFrame = () => {
        const pending = [...frames.entries()];
        frames.clear();
        act(() => {
          for (const [, callback] of pending) {
            callback(0);
          }
        });
      };

      // Simulate frame 0 landing near the bottom (re-enabling bottom-glue in syncScrollState).
      list.scrollTop = 100;
      fireEvent.scroll(list);
      scrollIntoView.mockImplementationOnce(() => {
        list.scrollTop = 480;
        fireEvent.scroll(list);
      });
      drainFrame();
      expect(list.scrollTop).toBe(480);

      // Frame 1 scrolls up to the real match while scrollHeight grows concurrently.
      scrollIntoView.mockImplementationOnce(() => {
        scrollHeight = 860;
        list.scrollTop = 64;
        fireEvent.scroll(list);
      });
      drainFrame();

      expect(list.scrollTop).toBe(64);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("ThreadFindBar dismissal", () => {
  it("closes on Escape while the find input is focused", () => {
    const onClose = vi.fn();
    renderBar(["alpha needle"], onClose);

    fireEvent.keyDown(findInput(), { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape after focus has moved back into the transcript", () => {
    // The operator ⌘F's, clicks into the transcript to read, then hits Escape
    // expecting the bar to go away. It didn't: the only Escape handler lived on
    // the input.
    const onClose = vi.fn();
    renderBar(["alpha needle"], onClose);
    typeQuery("needle");
    (findInput() as HTMLInputElement).blur();

    fireEvent.keyDown(window, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("leaves Escape alone when another surface already handled it", () => {
    const onClose = vi.fn();
    renderBar(["alpha needle"], onClose);

    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      cancelable: true,
    });
    event.preventDefault();
    window.dispatchEvent(event);

    expect(onClose).not.toHaveBeenCalled();
  });
});

it("cycles through rendered markdown matches in unmounted rows, keeping CSS ranges on live nodes", async () => {
  const entries: AppServerThreadEntry[] = Array.from({ length: 100 }, (_, i) => ({
    type: "message", role: "user", id: String(i),
    text: [2, 50, 98].includes(i) ? `**Needle** ${i}` : `Other message ${i}`,
  }));
  const loadOlder = vi.fn();
  function VirtualFind() {
    const ref = useRef<HTMLDivElement>(null);
    return <>
      <ThreadFindBar containerRef={ref} onClose={() => {}} hasMoreHistory onLoadOlder={loadOlder} />
      <div ref={ref}><TranscriptList entries={entries} loading={false} loadingMore={false} onLoadOlder={loadOlder} /></div>
    </>;
  }
  vi.useFakeTimers();
  const view = render(<VirtualFind />);
  try {
    typeQuery("needle");
    // Each committed detached batch schedules the next browser task.
    for (let i = 0; !screen.queryByText("1 of 3") && i < entries.length; i++) {
      await act(() => vi.advanceTimersByTimeAsync(1));
    }
    const path = [[1, "2"], [2, "50"], [3, "98"], [1, "2"]] as const;
    for (const [step, [count, id]] of path.entries()) {
      if (step) await act(async () => fireEvent.click(screen.getByLabelText("Next match")));
      expect(screen.getByText(`${count} of 3`)).toBeInTheDocument();
      const highlights = CSS.highlights.get("thread-find-active") as unknown as { ranges: Range[] } | undefined;
      const node = highlights?.ranges[0]?.startContainer;
      expect(node?.parentElement?.closest("[data-entry-id]")?.getAttribute("data-entry-id")).toBe(id);
      expect(node?.isConnected).toBe(true);
      expect(view.container.querySelectorAll("[data-entry-id]").length).toBeLessThan(40);
    }
    expect(loadOlder).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});
