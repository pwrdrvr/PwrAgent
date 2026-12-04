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

  // The floating header would cover the table's Copy, Pin and Expand row, or
  // a code block's Copy control.
  it.each([
    ["a table", "| Check | Result |\n| --- | --- |\n| lint | passed |\n\nBoth checks passed.", ".thread-markdown__table-actions"],
    ["a code block", "```sh\npnpm lint\n```\n\nLint passed.", ".transcript-codeblock__copy"],
  ])("keep the header in the flow when they open with %s", (_name, text, corner) => {
    const { container } = renderOpenGroup([commentary("m0"), commentary("m1", text)]);
    expect(container.querySelector(corner)).not.toBeNull();
    expect(answerState(container).map((row) => [row.floats, row.roleHidden])).toEqual([
      [true, true],
      [false, true],
    ]);
  });
});

describe("your messages", () => {
  it("show no label, and keep rewind, copy and the time in one row under the bubble", () => {
    const { container } = renderMessage({});
    const turnElement = container.querySelector(".transcript-user-turn")!;
    const bubble = turnElement.querySelector(":scope > article.transcript-message--user")!;
    const meta = turnElement.querySelector(":scope > .transcript-message-meta")!;

    expect(bubble.querySelector(".transcript-message__header")).toBeNull();
    expect(bubble.querySelector(".transcript-message__role--hidden")?.textContent).toBe("You");
    expect(bubble.querySelector("time")).toBeNull();
    expect([...meta.children].map((child) => child.getAttribute("aria-label") ?? child.tagName)).toEqual([
      "Rewind to before this message",
      "Copy message",
      "TIME",
    ]);
    expect(meta.querySelector("time")?.textContent).toBe(formatTranscriptTime(createdAt));
    expect(meta.querySelector("time")?.getAttribute("data-tooltip")).toBe(formatTranscriptTimeTooltip(createdAt));
  });

  it("keep only that row when there is nothing to draw in a bubble", () => {
    const { container } = renderMessage({ text: "" });
    expect(container.querySelector(".transcript-message__role")).toBeNull();
    expect(container.querySelector(".transcript-message")).toBeNull();
    expect(container.querySelector(".transcript-user-turn > .transcript-message-meta time")).not.toBeNull();
  });

  it("keep that row for a message that is only images", () => {
    const { container } = renderMessage({
      text: "",
      parts: [{ type: "image", url: "data:image/png;base64,QQ==" }],
    });
    expect(container.querySelector(".transcript-message__role--hidden")?.textContent).toBe("You");
    expect(container.querySelector(".transcript-message-meta time")).not.toBeNull();
  });
});

describe("messages you did not type here", () => {
  it("keep their provenance in the header, and move the time under the bubble", () => {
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
    const turnElement = container.querySelector(".transcript-user-turn--injected")!;
    const header = turnElement.querySelector("article .transcript-message__header")!;

    expect(header.querySelector(".transcript-message__role")?.textContent).toBe("Messaging");
    expect(header.querySelector(".transcript-message__messaging-origin")).not.toBeNull();
    expect(header.querySelector("time, .transcript-message__header-actions")).toBeNull();
    expect(turnElement.querySelector(":scope > .transcript-message-meta time")).not.toBeNull();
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
});
