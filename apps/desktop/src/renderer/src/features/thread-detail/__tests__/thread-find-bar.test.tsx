import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import fc from "fast-check";
import { appendAssistantText } from "../../../lib/assistant-text-stream";
import { useRef, type ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppServerReadThreadResponse, AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { transcriptWindowIn } from "../transcript-window-navigation";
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
  globals.Highlight = class extends Set<Range> {
    get ranges() { return Array.from(this); }
    constructor(...ranges: Range[]) {
      super(ranges);
    }
  };
  globals.CSS = {
    highlights: new Map<string, unknown>(),
    escape: (value: string) => value,
  };
  Element.prototype.scrollIntoView = scrollIntoView;
  scrollIntoView.mockReset();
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

it("keeps transcript-wide match counts without revisiting history on window slides", async () => {
  const length = 100;
  const slides = 4;
  const entries: AppServerThreadEntry[] = Array.from({ length }, (_, i) => ({
    id: String(i), type: "message", role: "user", text: `needle ${i}`,
  }));
  function VirtualFind() {
    const ref = useRef<HTMLDivElement>(null);
    return <>
      <ThreadFindBar containerRef={ref} onClose={() => {}} />
      <div ref={ref}><TranscriptList entries={entries} loading={false} loadingMore={false} onLoadOlder={async () => undefined} /></div>
    </>;
  }
  vi.useFakeTimers();
  const view = render(<VirtualFind />);
  try {
    typeQuery("needle");
    for (let i = 0; !screen.queryByText(`1 of ${length}`) && i < length; i++) {
      await act(() => vi.advanceTimersByTimeAsync(1));
    }
    expect(screen.getByText(`1 of ${length}`)).toBeInTheDocument();
    const nav = transcriptWindowIn(view.container)!;
    let visits = 0;
    // These rows are already indexed and outside every subsequent window.
    for (const row of nav.rows.slice(40, 70)) {
      const id = row.id;
      Object.defineProperty(row, "id", { configurable: true, get: () => { visits++; return id; } });
    }
    const list = view.container.querySelector<HTMLElement>(".transcript-list__items")!;
    Object.defineProperties(list, { clientHeight: { value: 600 }, scrollHeight: { value: length * 88 } });
    for (let i = 1; i <= slides; i++) {
      list.scrollTop = i * 88;
      fireEvent.scroll(list);
      await act(() => vi.advanceTimersByTimeAsync(20));
    }
    expect(visits).toBe(0);
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});

it("cancels a detached batch before restarting Find on a different query", async () => {
  const entries: AppServerThreadEntry[] = Array.from({ length: 90 }, (_, i) => ({
    type: "message", role: "user", id: String(i), text: i === 2 ? "**new**" : "old",
  }));
  function Harness({ open }: { open: boolean }) {
    const ref = useRef<HTMLDivElement>(null);
    return <>
      {open && <ThreadFindBar containerRef={ref} onClose={() => {}} />}
      <div ref={ref}><TranscriptList entries={entries} loading={false} loadingMore={false}
        onLoadOlder={async () => {}} /></div>
    </>;
  }
  vi.useFakeTimers();
  const view = render(<Harness open />);
  try {
    typeQuery("old");
    typeQuery("new");
    view.rerender(<Harness open={false} />);
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(CSS.highlights.size).toBe(0);
    view.rerender(<Harness open />);
    typeQuery("new");
    for (let i = 0; i < 10; i++) await act(() => vi.advanceTimersByTimeAsync(32));
    expect(screen.getByText("1 of 1")).toBeInTheDocument();
    const active = Array.from(CSS.highlights.get("thread-find-active")!)[0] as Range;
    expect(active.toString()).toBe("new");
    expect(active.startContainer.parentElement?.closest("[data-entry-id]")?.id).toBe(
      transcriptWindowIn(view.container)!.rows.find(row => row.entryId === "2")!.id,
    );
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});

type FindOperation = "next" | "previous" | "stream" | "expand" | "collapse" | "prepend" | "commit";

async function replayVirtualFind(operations: FindOperation[]) {
  const activity: AppServerThreadEntry = {
    id: "work", type: "activity", summary: "Inspected fixtures",
    details: [{ id: "detail", kind: "read", label: "needle details" }],
  };
  let entries: AppServerThreadEntry[] = Array.from({ length: 40 }, (_, i) => i === 20 ? activity : ({
    id: String(i), type: "message", role: "user", text: i % 13 === 0 ? "needle" : "other",
  }));
  let expanded = false;
  let streamed = 0;
  let pendingId = "answer";
  let active = 0;
  const onLoadOlder = async () => {};
  function Harness() {
    const ref = useRef<HTMLDivElement>(null);
    return <>
      <ThreadFindBar containerRef={ref} refreshKey={entries} onClose={() => {}} />
      <div ref={ref}><TranscriptList entries={entries} expandedActivityIds={expanded ? ["work"] : []}
        pendingAssistantMessage={{ id: pendingId, type: "message", role: "assistant", text: "live " + "needle ".repeat(streamed) }}
        loading={false} loadingMore={false} onLoadOlder={onLoadOlder} /></div>
    </>;
  }
  const oracle = () => [
    ...entries.flatMap(entry => entry.type === "message"
      ? Array<string>(entry.text.split("needle").length - 1).fill(entry.id)
      : entry === activity && expanded ? [entry.id] : []),
    ...Array<string>(streamed).fill(pendingId),
  ];
  const view = render(<Harness />);
  // The detached search renderer works in batches of 16, then publishes live
  // DOM mutations on the next frame. Drive both clocks to a settled result.
  const settle = async () => {
    for (let i = 0; i < 5; i++) await act(() => vi.advanceTimersByTimeAsync(32));
  };
  try {
    typeQuery("needle");
    await settle();
    for (const [step, op] of operations.entries()) {
      const navigation = op === "next" || op === "previous";
      if (navigation) {
        const count = oracle().length;
        active = (active + (op === "next" ? 1 : -1) + count) % count;
        fireEvent.click(screen.getByLabelText(op === "next" ? "Next match" : "Previous match"));
      } else {
        if (op === "stream") streamed = (streamed + 1) % 3;
        if (op === "commit") {
          entries = [...entries, { id: pendingId, type: "message", role: "assistant", text: "live " + "needle ".repeat(streamed) }];
          pendingId = `answer-${step}`;
          streamed = 0;
        }
        if (op === "expand" || op === "collapse") expanded = op === "expand";
        if (op === "prepend") entries = [{ id: `older-${step}`, type: "message", role: "user", text: "needle" }, ...entries];
        if (active >= oracle().length) active = 0;
        view.rerender(<Harness />);
      }
      await settle();
      const ids = oracle();
      expect(screen.getByText(`${active + 1} of ${ids.length}`)).toBeInTheDocument();
      if (navigation) {
        const highlight = CSS.highlights.get("thread-find-active") as unknown as { ranges: Range[] };
        const range = highlight?.ranges[0];
        expect(range?.toString()).toBe("needle");
        expect(range?.startContainer.parentElement?.closest("[data-entry-id]")?.getAttribute("data-entry-id")).toBe(ids[active]);
      }
    }
  } finally {
    view.unmount();
  }
}

it("matches a linear find oracle through offscreen disclosures, live previews, prepends and navigation", async () => {
  vi.useFakeTimers();
  try {
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom<FindOperation>(
      "next", "previous", "stream", "expand", "collapse", "prepend", "commit",
    ), { minLength: 4, maxLength: 12 }), replayVirtualFind), { numRuns: 3 });
  } finally {
    vi.useRealTimers();
  }
});

it("reconnects a live query when a pending row crosses the virtual threshold in either direction", async () => {
  const entries: AppServerThreadEntry[] = Array.from({ length: 24 }, (_, i) => ({
    type: "message", role: "user", id: String(i), text: i === 1 ? "needle" : "other",
  }));
  function Harness({ pending }: { pending: boolean }) {
    const ref = useRef<HTMLDivElement>(null);
    return <>
      <ThreadFindBar containerRef={ref} refreshKey={entries} onClose={() => {}} />
      <div ref={ref}><TranscriptList entries={entries} loading={false} loadingMore={false} onLoadOlder={async () => {}}
        pendingActivityEntry={pending ? { type: "activity", summary: "needle", id: "pending", details: [] } : undefined} /></div>
    </>;
  }
  vi.useFakeTimers();
  const view = render(<Harness pending={false} />);
  try {
    typeQuery("needle");
    expect(screen.getByText("1 of 1")).toBeInTheDocument();
    view.rerender(<Harness pending />);
    for (let i = 0; i < 5; i++) await act(() => vi.advanceTimersByTimeAsync(32));
    expect(screen.getByText("1 of 2")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Next match"));
    expect(screen.getByText("2 of 2")).toBeInTheDocument();
    await act(async () => view.rerender(<Harness pending={false} />));
    expect(screen.getByText("1 of 1")).toBeInTheDocument();
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});

it("keeps the selected hit as earlier deferred text changes its ordinal", async () => {
  const ref = { backend: "codex" as const, threadId: "thread", turnId: "turn", entryId: "remote", revision: "r" };
  const deferred: AppServerThreadEntry = {
    type: "reasoning", id: "remote", summary: [], content: [], preview: "Preview", bodyDeferred: true, bodyRef: ref,
  };
  const entries: AppServerThreadEntry[] = [deferred, ...Array.from({ length: 99 }, (_, i) => ({
    type: "message" as const, role: "user" as const, id: String(i), text: i >= 97 ? "needle" : "other",
  }))];
  let resolve!: (response: AppServerReadThreadResponse) => void;
  const readThread = vi.fn(() => new Promise<AppServerReadThreadResponse>(done => { resolve = done; }));
  const onLoadOlder = vi.fn();
  function VirtualFind() {
    const container = useRef<HTMLDivElement>(null);
    return <>
      <ThreadFindBar containerRef={container} onClose={() => {}} hasMoreHistory onLoadOlder={onLoadOlder} />
      <div ref={container}><TranscriptList threadId="thread" entries={entries} loading={false} loadingMore={false}
        onLoadOlder={onLoadOlder} expandedActivityIds={["remote"]} desktopApi={{ readThread }} /></div>
    </>;
  }
  render(<VirtualFind />);
  // Start away from the hits so Find's reveal sets the virtual scroll offset.
  // jsdom's scrollIntoView stub cannot move the viewport for a mounted hit.
  const list = screen.getByRole("list");
  fireEvent.keyDown(list, { key: "Home" });
  list.scrollTop = 0;
  fireEvent.scroll(list);
  expect(list.querySelector('[data-entry-id="98"]')).toBeNull();
  typeQuery("needle");
  await screen.findByText("1 of 2");
  const expectSelectedHit = (count: string) => {
    expect(screen.getByText(count)).toBeInTheDocument();
    const range = Array.from(CSS.highlights.get("thread-find-active") ?? [])[0];
    const row = range?.startContainer.parentElement?.closest("[data-entry-id]");
    expect(list.contains(row ?? null)).toBe(true);
    expect(row?.getAttribute("data-entry-id")).toBe("98");
    expect(range?.toString()).toBe("needle");
  };
  await act(async () => fireEvent.click(screen.getByLabelText("Next match")));
  await waitFor(() => expectSelectedHit("2 of 2"));
  await act(async () => resolve({
    backend: "codex", threadId: "thread", fetchedAt: 1, replay: {
      entries: [{ ...deferred, bodyDeferred: false, bodyRef: undefined, content: ["needle"] }],
      messages: [], pagination: { supportsPagination: false, hasPreviousPage: false },
    },
  }));
  await waitFor(() => expectSelectedHit("3 of 3"));
  expect(onLoadOlder).not.toHaveBeenCalled();
});

type PendingCountNavigation = { needles: number[]; frames: number; clicks: number[] };

// Navigating to an unmounted hit mounts its row during the commit, and the
// MutationObserver indexes that row's text only at the next microtask. Any
// count report committed in the same flush (here a collection batch that is
// still waiting on a deferred body) must not clear the active highlight the
// landing just painted. Rule: once every hit is counted, if the active hit's
// row is mounted after the click and count report commit, the active
// highlight covers its match without advancing another animation frame.
async function replayNavigationWithPendingCounts({ needles, frames, clicks }: PendingCountNavigation) {
  const deferred: AppServerThreadEntry = {
    type: "reasoning", id: "remote", summary: [], content: [], preview: "Preview", bodyDeferred: true,
    bodyRef: { backend: "codex", threadId: "thread", turnId: "turn", entryId: "remote", revision: "r" },
  };
  const hitRows = [...needles].sort((a, b) => a - b).map(String);
  const entries: AppServerThreadEntry[] = [deferred, ...Array.from({ length: 99 }, (_, i) => ({
    type: "message" as const, role: "user" as const, id: String(i), text: hitRows.includes(String(i)) ? "needle" : "other",
  }))];
  const readThread = vi.fn(() => new Promise<AppServerReadThreadResponse>(() => {}));
  function VirtualFind() {
    const container = useRef<HTMLDivElement>(null);
    return <>
      <ThreadFindBar containerRef={container} onClose={() => {}} />
      <div ref={container}><TranscriptList threadId="thread" entries={entries} loading={false} loadingMore={false}
        onLoadOlder={async () => {}} expandedActivityIds={["remote"]} desktopApi={{ readThread }} /></div>
    </>;
  }
  CSS.highlights.clear();
  const view = render(<VirtualFind />);
  try {
    typeQuery("needle");
    // Partial frames leave collection batches for the never-resolving body
    // queued, so a click can commit in the same flush as a count report.
    for (let i = 0; i < frames; i++) await act(() => vi.advanceTimersByTimeAsync(8));
    for (const advance of clicks) {
      if (!screen.queryByText(/^\d+ of \d+$/)) continue;
      // A window slide can mount a deferred reasoning row and start its read
      // in a passive effect. Await that commit with the navigation.
      await act(async () => {
        fireEvent.click(screen.getByLabelText("Next match"));
        vi.advanceTimersByTime(advance);
      });
      const highlight = CSS.highlights.get("thread-find-active") as unknown as { ranges: Range[] } | undefined;
      const range = highlight?.ranges[0];
      const start = range?.startContainer;
      const paintedRow = (start instanceof Element ? start : start?.parentElement)?.closest("[data-entry-id]");
      // A highlight inside a mounted row never paints stale or replaced text.
      if (paintedRow?.isConnected) expect(range?.toString()).toBe("needle");
      // jsdom cannot scroll, so the window may evict the landed row. The rule
      // holds only for a mounted active row; DOM order is hit order.
      const [, ordinal, total] = screen.queryByText(/^\d+ of \d+$/)?.textContent?.match(/^(\d+) of (\d+)$/) ?? [];
      const expected = Number(total) === hitRows.length ? hitRows[Number(ordinal) - 1] : undefined;
      if (!expected || !document.querySelector(`[data-entry-id="${expected}"]`)) continue;
      expect(range?.toString()).toBe("needle");
      expect(paintedRow?.getAttribute("data-entry-id")).toBe(expected);
    }
  } finally {
    view.unmount();
  }
}

it("keeps the active highlight when a count report commits with the navigation that mounts its row", async () => {
  vi.useFakeTimers();
  try {
    await fc.assert(fc.asyncProperty(fc.record({
      needles: fc.uniqueArray(fc.integer({ min: 0, max: 98 }), { minLength: 1, maxLength: 4 }),
      frames: fc.integer({ min: 1, max: 3 }),
      clicks: fc.array(fc.constantFrom(0, 8, 16), { minLength: 1, maxLength: 3 }),
    }), replayNavigationWithPendingCounts), {
      numRuns: 5,
      // Found by timing in CI: one frame moves the window off row 98, then
      // Next commits together with the next collection batch.
      examples: [[{ needles: [97, 98], frames: 1, clicks: [0] }]],
    });
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ...["before &amp; after", "escape \\* text", "one\ntwo", "> quote", "- bullet", "# heading",
    "See #42. prose", "A :rocket: launch"].map(initial => ({
    query: "absent", initial, chunk: "a".repeat(64), hits: 0,
  })),
  { query: "missing", initial: "start", chunk: "\n\n" + "a".repeat(62), hits: 0 },
  { query: "nomatch", initial: "prose", chunk: " words, (x). #no & more!".repeat(3).slice(0, 64), hits: 0 },
  { query: "absent", initial: "start", chunk: "a".repeat(64), hits: 0 },
  { query: "aaa", initial: "**bold** aaa start", chunk: "a".repeat(64), hits: 1 },
])("bounds search and highlight work for $query in a growing Markdown text node starting with $initial", async ({ query, initial, chunk, hits }) => {
  const entries: AppServerThreadEntry[] = Array.from({ length: 50 }, (_, i) => ({
    type: "message", role: "user", id: String(i), text: "history",
  }));
  const message = { type: "message", id: "answer", role: "assistant", text: "" } as const;
  let pending = appendAssistantText(message, undefined, initial);
  function HarnessWithPreview() {
    const ref = useRef<HTMLDivElement>(null);
    return <>
      <ThreadFindBar containerRef={ref} onClose={() => {}} />
      <div ref={ref}><TranscriptList entries={entries} loading={false} loadingMore={false}
        pendingAssistantMessage={pending}
        onLoadOlder={async () => {}} /></div>
    </>;
  }
  vi.useFakeTimers();
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(4500);
  const view = render(<HarnessWithPreview />);
  try {
    typeQuery(query);
    const tick = async () => {
      await act(() => vi.advanceTimersByTimeAsync(105));
      await act(() => vi.advanceTimersByTimeAsync(20));
    };
    await tick();
    // Typing a matching query detaches bottom-follow. Settle that window
    // transition on the first admitted preview before measuring the stream.
    pending = appendAssistantText(message, pending, "x");
    view.rerender(<HarnessWithPreview />);
    await tick();
    const node = view.container.querySelector('[data-entry-id="answer"] :is(p, li, h1)')!.lastChild!;
    const base = node.textContent!;
    let characters = 0;
    const matchAll = String.prototype.matchAll;
    vi.spyOn(String.prototype, "matchAll").mockImplementation(function (this: string, pattern) {
      if (pattern instanceof RegExp && pattern.source === query) characters += this.length;
      return matchAll.call(this, pattern);
    });
    const paints = vi.spyOn(CSS.highlights, "set");
    const cleared = vi.spyOn(CSS.highlights, "delete");
    const overlay = CSS.highlights.get("thread-find")!;
    const added = vi.spyOn(overlay, "add");
    const removed = vi.spyOn(overlay, "delete");
    const created = vi.spyOn(document, "createRange");
    const updates = Number(process.env.FIND_PROBE_UPDATES ?? 8);
    for (let i = 1; i <= updates; i++) {
      pending = appendAssistantText(message, pending, chunk);
      view.rerender(<HarnessWithPreview />);
      await tick();
      if (chunk.startsWith("\n")) {
        expect(node.nodeValue).toBe(base);
        expect(node.parentElement?.parentElement?.lastElementChild?.textContent).toBe(chunk.trim());
      } else {
        expect(node.nodeValue).toBe(base + chunk.repeat(i));
      }
      expect(node.isConnected).toBe(true);
      const expected = hits ? Math.floor(i * chunk.length / query.length) : 0;
      expect(overlay.size).toBe(expected + hits);
      expect(added.mock.calls.length).toBe(expected);
      expect(removed.mock.calls.length).toBe(0);
      expect(created.mock.calls.length).toBe(expected);
      expect(characters).toBeLessThanOrEqual(i * (64 + 2 * query.length));
      if (process.env.FIND_PROBE_UPDATES && [32, 64, 128].includes(i)) {
        console.info({ query, updates: i, characters, ranges: expected, paints: paints.mock.calls.length });
      }
    }
    expect(paints.mock.calls.length).toBe(0);
    expect(cleared.mock.calls.length).toBe(0);
  } finally {
    vi.restoreAllMocks();
    view.unmount();
    vi.useRealTimers();
  }
});
