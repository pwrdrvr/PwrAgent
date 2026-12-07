import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import { formatTranscriptTime, formatTranscriptTimeTooltip } from "../../../lib/transcript-time";
import { buildCodexHookPromptEntry, codexFileImagePlaceholder } from "@pwragent/shared/codex-protocol-items";
import { TranscriptActivity } from "../TranscriptActivity";
import { TranscriptMessage } from "../TranscriptMessage";
import { TranscriptTime } from "../TranscriptTime";
import { TranscriptWorkPhaseGroup } from "../TranscriptWorkPhaseGroup";

afterEach(cleanup);

// The rules: a message you typed shows no label. Every message on your side
// has one row under its bubble, its time then rewind and copy; a message from
// anywhere else keeps its provenance label in the bubble's header. An answer
// shows no "Assistant" label; its copy and time sit in a row under its last
// line. Both rows show on hover or focus.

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
    // The row under the answer is the article's last child, after its text.
    actionsUnder: article.lastElementChild?.matches(".transcript-message__answer-actions") === true
      && article.querySelector(".transcript-message__header") === null,
    roleHidden: article
      .querySelector(".transcript-message__role")
      ?.classList.contains("transcript-message__role--hidden"),
  }));
}

describe("answers", () => {
  it("shows an unavailable file image without requesting its opaque ID", () => {
    const part = codexFileImagePlaceholder({ type: "image", fileId: "file-A" })!;
    const view = renderMessage({ text: "", parts: [part] });
    expect(view.getByText(/Image unavailable.*file-A/)).toBeTruthy();
    expect(view.container.querySelector("img")).toBeNull();
  });

  it("labels the hook and keeps its run ID next to its prompt", () => {
    const entry = buildCodexHookPromptEntry({
      type: "hookPrompt", id: "hook", fragments: [{ hookRunId: "stop:0", text: "Revise the draft" }],
    })!;
    const view = render(<TranscriptActivity entry={entry} expanded />);
    expect(view.getByText("Hook prompt")).toBeTruthy();
    expect(view.getByText("Revise the draft").closest("li")?.textContent).toContain("Hook run stop:0");
    expect(view.container.querySelector(".transcript-message--user")).toBeNull();
  });

  it("discloses memory paths, inclusive lines, notes and thread references separately from answer text", () => {
    const view = renderMessage({
      role: "assistant", text: "Revised answer",
      memoryCitation: { entries: [{ path: "MEMORY.md", lineStart: 2, lineEnd: 5, note: "Prior decision" }], threadIds: ["earlier-thread"] },
    });
    expect(view.getByText("Memory sources").closest("details")?.textContent).toContain("MEMORY.md:2–5 — Prior decision");
    expect(view.getByText("earlier-thread")).toBeTruthy();
    expect(view.container.querySelector(".transcript-message__text")?.textContent).toBe("Revised answer");
  });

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

    const quiet = (text: string) => ({ text, actionsUnder: true, roleHidden: true });
    expect(answerState(container)).toEqual([
      quiet("Commentary m0."),
      quiet("Commentary m1."),
      quiet("Commentary m3."),
    ]);
  });

  it("keep the label for screen readers, and put copy then time in the row under them", () => {
    const { container } = renderOpenGroup([commentary("m0")]);
    const answer = container.querySelector("article.transcript-message--assistant");
    expect(answer?.querySelector(".transcript-message__role")?.textContent).toBe("Assistant");
    const row = answer?.querySelector(":scope > .transcript-message__answer-actions");
    expect([...row?.children ?? []].map((child) => child.getAttribute("aria-label") ?? child.tagName))
      .toEqual(["Copy message", "TIME"]);
  });

  // The copy and time sit under the answer, so they never cover the table's
  // Copy, Pin and Expand row or a code block's Copy control at its top corner
  // (the desktop E2E table-toolbar spec checks the geometry).
  it.each([
    ["a table", "| Check | Result |\n| --- | --- |\n| lint | passed |\n\nBoth checks passed.", ".thread-markdown__table-actions"],
    ["a code block", "```sh\npnpm lint\n```\n\nLint passed.", ".transcript-codeblock__copy"],
  ])("put their copy and time under them when they open with %s", (_name, text, corner) => {
    const { container } = renderOpenGroup([commentary("m0"), commentary("m1", text)]);
    expect(container.querySelector(corner)).not.toBeNull();
    expect(container.querySelectorAll("[aria-label='Copy message']")).toHaveLength(2);
    expect(answerState(container).map((row) => row.roleHidden)).toEqual([true, true]);
    // A split-off table is its own article: the row goes under the last one.
    const articles = [...container.querySelectorAll("article.transcript-message--assistant")];
    expect(articles.at(-1)?.lastElementChild?.matches(".transcript-message__answer-actions")).toBe(true);
  });
});

describe("your messages", () => {
  it("show no label, and put the time, rewind and copy in the row under the bubble", () => {
    const { container } = renderMessage({});
    const bubble = container.querySelector("article.transcript-message--user")!;

    expect(bubble.querySelector(".transcript-message__header")).toBeNull();
    expect(bubble.querySelector(".transcript-message__role--hidden")?.textContent).toBe("You");
    // The time is not part of the message text, so copy and find skip it.
    expect(bubble.querySelector(".transcript-message__text")?.textContent).toBe("Yes");
    const controls = bubble.querySelector(":scope > .transcript-message__controls")!;
    expect([...controls.children].map((child) => child.getAttribute("aria-label") ?? child.tagName)).toEqual([
      "TIME",
      "Rewind to before this message",
      "Copy message",
    ]);
    const time = controls.querySelector(":scope > time.transcript-message__time")!;
    expect(time.textContent).toBe(formatTranscriptTime(createdAt));
    expect(time.getAttribute("data-tooltip")).toBe(formatTranscriptTimeTooltip(createdAt));
    expect(bubble.querySelectorAll("time")).toHaveLength(1);
  });

  it("keep the time in the row under the bubble when the message has no text", () => {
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
  it("keep their provenance in the header, and put the time, rewind and copy under the bubble", () => {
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
    expect(header.querySelector("time")).toBeNull();
    expect(header.querySelector("button")).toBeNull();
    expect(bubble.querySelector(":scope > .transcript-message__controls > time")).not.toBeNull();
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
});
