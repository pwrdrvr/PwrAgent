import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { formatTranscriptTime, formatTranscriptTimeTooltip } from "../../../lib/transcript-time";
import { TranscriptMessage } from "../TranscriptMessage";
import { TranscriptTime } from "../TranscriptTime";
import { TranscriptWorkPhaseGroup } from "../TranscriptWorkPhaseGroup";

afterEach(cleanup);

// The rules: a message you typed shows no label, and its time and controls sit
// in one row under its bubble. A message from anywhere else keeps its
// provenance label in the bubble's header, and its time moves to the same row.
// An answer shows no "Assistant" label; its time and copy control stay
// reachable on hover or focus.

const turn = { id: "turn-1", status: "in_progress" as const };
const createdAt = Date.parse("2026-12-02T09:24:00Z");

function commentary(id: string, text = `Commentary ${id}.`): AppServerThreadEntry {
  return {
    type: "message",
    id,
    role: "assistant",
    phase: "commentary",
    text,
    createdAt,
    turn,
  };
}

function renderOpenGroup(entries: AppServerThreadEntry[]) {
  return render(
    <TranscriptWorkPhaseGroup
      collapsible
      expanded
      entries={entries}
      label="Working"
      skills={[]}
      onToggle={vi.fn()}
    />,
  );
}

function renderMessage(message: Partial<AppServerThreadMessageEntry>) {
  return render(
    <TranscriptMessage
      parentThreadId="thread-1"
      parentThreadBackend="codex"
      skills={[]}
      desktopApi={{ copyText: vi.fn() }}
      onRewind={vi.fn()}
      message={{ type: "message", id: "m", role: "user", text: "Yes", createdAt, ...message }}
    />,
  );
}

function answerState(container: HTMLElement) {
  return [...container.querySelectorAll("article.transcript-message--assistant")].map((article) => ({
    text: article.querySelector(".transcript-message__text")?.textContent,
    floats: article.classList.contains("transcript-message--quiet-header"),
    roleHidden: article
      .querySelector(".transcript-message__role")
      ?.classList.contains("transcript-message__role--hidden"),
  }));
}

describe("answers", () => {
  it("show no Assistant label, wherever they sit in a work group", () => {
    const { container } = renderOpenGroup([
      commentary("m0"),
      commentary("m1"),
      {
        type: "reasoning",
        id: "r2",
        status: "completed",
        summary: ["Checking the manifest."],
        content: [],
        turn,
      },
      commentary("m3"),
    ]);

    const quiet = (text: string) => ({ text, floats: true, roleHidden: true });
    expect(answerState(container)).toEqual([
      quiet("Commentary m0."),
      quiet("Commentary m1."),
      quiet("Commentary m3."),
    ]);
  });

  it("keep the label for screen readers, and their time and copy control", () => {
    const { container } = renderOpenGroup([commentary("m0")]);
    const answer = container.querySelector(".transcript-message--quiet-header");
    expect(answer?.querySelector(".transcript-message__role")?.textContent).toBe("Assistant");
    expect(answer?.querySelector("time.transcript-message__time")).not.toBeNull();
    expect(answer?.querySelector("[aria-label='Copy message']")).not.toBeNull();
  });

  // The time and copy float under the answer, so they never cover the
  // table's Copy, Pin and Expand row or a code block's Copy control at its
  // top corner (the desktop E2E table-toolbar spec checks the geometry).
  it.each([
    ["a table", "| Check | Result |\n| --- | --- |\n| lint | passed |\n\nBoth checks passed.", ".thread-markdown__table-actions"],
    ["a code block", "```sh\npnpm lint\n```\n\nLint passed.", ".transcript-codeblock__copy"],
  ])("float their time and copy under them when they open with %s", (_name, text, corner) => {
    const { container } = renderOpenGroup([commentary("m0"), commentary("m1", text)]);
    expect(container.querySelector(corner)).not.toBeNull();
    expect(answerState(container).map((row) => [row.floats, row.roleHidden])).toEqual([
      [true, true],
      [true, true],
    ]);
  });
});

describe("your messages", () => {
  it("show no label, tuck the time into the bubble, and float rewind and copy beside it", () => {
    const { container } = renderMessage({});
    const bubble = container.querySelector("article.transcript-message--user")!;

    expect(bubble.querySelector(".transcript-message__header")).toBeNull();
    expect(bubble.querySelector(".transcript-message__role--hidden")?.textContent).toBe("You");
    const tuck = bubble.querySelector<HTMLElement>(".transcript-message__tuck")!;
    const time = tuck.querySelector(":scope > time.transcript-message__time--tucked")!;
    expect(time.textContent).toBe(formatTranscriptTime(createdAt));
    expect(time.getAttribute("data-tooltip")).toBe(formatTranscriptTimeTooltip(createdAt));
    // The reserved space at the end of the last line carries the same label.
    expect(tuck.style.getPropertyValue("--transcript-tucked-time")).toBe(JSON.stringify(formatTranscriptTime(createdAt)));
    // The label is not part of the message text, so copy and find skip it.
    expect(tuck.querySelector(".transcript-message__text")?.textContent).toBe("Yes");
    const controls = bubble.querySelector(":scope > .transcript-message__controls")!;
    expect([...controls.children].map((child) => child.getAttribute("aria-label"))).toEqual([
      "Rewind to before this message",
      "Copy message",
    ]);
    expect(bubble.querySelectorAll("time")).toHaveLength(1);
  });

  it("keep the time with the floating controls when there is no text to tuck it into", () => {
    const { container } = renderMessage({
      text: "",
      parts: [{ type: "image", url: "data:image/png;base64,QQ==" }],
    });
    expect(container.querySelector(".transcript-message__role--hidden")?.textContent).toBe("You");
    expect(container.querySelector(".transcript-message__controls time")).not.toBeNull();
    expect(container.querySelectorAll("time")).toHaveLength(1);
  });
});

describe("messages you did not type here", () => {
  it("keep their provenance and time in one header row, and float rewind and copy beside the bubble", () => {
    const { container } = renderMessage({
      origin: {
        kind: "messaging",
        messaging: {
          platform: "telegram",
          surface: { id: "dm-1", kind: "dm" },
          actor: { platformUserId: "42", displayName: "Harold" },
        },
      },
    });
    const bubble = container.querySelector("article.transcript-message--injected")!;
    const header = bubble.querySelector(".transcript-message__header")!;

    expect(header.querySelector(".transcript-message__role")?.textContent).toBe("Messaging");
    expect(header.querySelector(".transcript-message__messaging-origin")).not.toBeNull();
    expect(header.querySelector(".transcript-message__header-actions > time")).not.toBeNull();
    expect(header.querySelector("button")).toBeNull();
    expect(bubble.querySelector(":scope > .transcript-message__controls [aria-label='Copy message']")).not.toBeNull();
  });
});

describe("transcript times", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // A memoized row never renders again, so the time itself must notice the
  // day change: otherwise yesterday's message keeps a bare clock time.
  it("relabel today's time as Yesterday when the local day changes", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 4, 23, 58));
    const sent = new Date(2026, 11, 4, 8, 51).getTime();
    const { container } = render(<TranscriptTime className="transcript-message__time" timestamp={sent} />);
    const time = container.querySelector("time")!;
    expect(time.textContent).toBe(formatTranscriptTime(sent, Date.now()));
    expect(time.textContent).not.toMatch(/^Yesterday/);

    act(() => {
      vi.advanceTimersByTime(3 * 60_000);
    });
    expect(time.textContent).toBe(formatTranscriptTime(sent, Date.now()));
    expect(time.textContent).toMatch(/^Yesterday /);
  });

  it("relabel a tucked time and the space it reserves together", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 4, 23, 58));
    const sent = new Date(2026, 11, 4, 8, 51).getTime();
    const { container } = renderMessage({ createdAt: sent });
    const tuck = container.querySelector<HTMLElement>(".transcript-message__tuck")!;

    act(() => {
      vi.advanceTimersByTime(3 * 60_000);
    });
    const label = formatTranscriptTime(sent, Date.now());
    expect(label).toMatch(/^Yesterday /);
    expect(tuck.querySelector("time")?.textContent).toBe(label);
    expect(tuck.style.getPropertyValue("--transcript-tucked-time")).toBe(JSON.stringify(label));
  });
});
