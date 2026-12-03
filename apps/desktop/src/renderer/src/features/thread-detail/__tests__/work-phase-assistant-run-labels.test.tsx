import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { TranscriptWorkPhaseGroup } from "../TranscriptWorkPhaseGroup";

afterEach(cleanup);

// The rule: in an open work group, only the first assistant message of a run
// shows its "Assistant" label. A message right after another plain assistant
// message continues the run; any other entry drawn between them ends it.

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

function labelState(container: HTMLElement) {
  return [...container.querySelectorAll("article.transcript-message")].map((article) => ({
    text: article.querySelector(".transcript-message__text")?.textContent,
    continues: article.classList.contains("transcript-message--run-continuation"),
    roleHidden: article
      .querySelector(".transcript-message__role")
      ?.classList.contains("transcript-message__role--hidden"),
  }));
}

describe("assistant run labels in a work group", () => {
  it("labels only the first message of each run of assistant commentary", () => {
    const { container } = renderOpenGroup([
      commentary("m0"),
      commentary("m1"),
      commentary("m2"),
      {
        type: "activity",
        id: "a3",
        summary: "Read release.md",
        status: "completed",
        details: [{
          id: "a3-read",
          kind: "read",
          label: "Read release.md (0ms)",
          path: "/repo/docs/release.md",
          status: "completed",
        }],
        turn,
      },
      commentary("m4"),
      commentary("m5"),
      {
        type: "reasoning",
        id: "r6",
        status: "completed",
        summary: ["Checking the manifest."],
        content: [],
        turn,
      },
      commentary("m7"),
      {
        type: "message",
        id: "u8",
        role: "user",
        text: "Also run lint.",
        createdAt,
        turn,
      },
      commentary("m9"),
    ]);

    const continues = (text: string) => ({ text, continues: true, roleHidden: true });
    const starts = (text: string) => ({ text, continues: false, roleHidden: false });
    expect(labelState(container)).toEqual([
      starts("Commentary m0."),
      continues("Commentary m1."),
      continues("Commentary m2."),
      starts("Commentary m4."),
      continues("Commentary m5."),
      starts("Commentary m7."),
      starts("Also run lint."),
      starts("Commentary m9."),
    ]);
  });

  it("keeps a continuing message's label for screen readers, and its time and copy control", () => {
    const { container } = renderOpenGroup([commentary("m0"), commentary("m1")]);
    const continuing = container.querySelector(".transcript-message--run-continuation");
    expect(continuing?.querySelector(".transcript-message__role")?.textContent).toBe("Assistant");
    expect(continuing?.querySelector("time.transcript-message__time")).not.toBeNull();
    expect(continuing?.querySelector("[aria-label='Copy message']")).not.toBeNull();
  });

  // The floating header would cover the table's Copy, Pin and Expand row, or
  // a code block's Copy control.
  it.each([
    ["a table", "| Check | Result |\n| --- | --- |\n| lint | passed |\n\nBoth checks passed.", ".thread-markdown__table-actions"],
    ["a code block", "```sh\npnpm lint\n```\n\nLint passed.", ".transcript-codeblock__copy"],
  ])("keeps the label on a message that opens with %s", (_name, text, corner) => {
    const { container } = renderOpenGroup([
      commentary("m0"),
      commentary("m1", text),
      commentary("m2"),
    ]);
    expect(container.querySelector(corner)).not.toBeNull();
    expect(labelState(container).map((row) => row.continues)).toEqual([false, false, true]);
    expect(container.querySelectorAll(".transcript-message__role--hidden")).toHaveLength(1);
  });
});
