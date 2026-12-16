import "@testing-library/jest-dom/vitest";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { registerComposerQuoteTarget } from "../../composer/composer-quote-targets";
import { TranscriptList } from "../TranscriptList";

afterEach(() => {
  cleanup();
  document.getSelection()?.removeAllRanges();
});

function renderTranscript(quoteThreadKey?: string) {
  return render(
    <TranscriptList
      entries={[{
        type: "message",
        id: "answer",
        role: "assistant",
        phase: "final",
        text: "The cap still holds.",
        createdAt: 1_000,
      }]}
      parentThreadBackend="codex"
      loading={false}
      loadingMore={false}
      onLoadOlder={async () => undefined}
      quoteThreadKey={quoteThreadKey}
    />,
  );
}

function quotePopover() {
  return document.body.querySelector(".transcript-quote-popover");
}

/** Selects the start of the answer, as a reader would, and lets the frame run. */
async function selectInAnswer(container: HTMLElement) {
  const paragraph = container.querySelector(".transcript-message--assistant .transcript-message__text p");
  const text = paragraph?.firstChild;
  if (!text) throw new Error("answer text missing");
  const range = document.createRange();
  range.setStart(text, 0);
  range.setEnd(text, 7);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  await act(async () => {
    document.dispatchEvent(new Event("selectionchange"));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
}

describe("TranscriptList quote button", () => {
  it("offers Quote only while its thread's composer is mounted, as a Star Map card's is", async () => {
    const { container } = renderTranscript("codex:card-thread");
    await selectInAnswer(container);
    expect(quotePopover()).toBeNull();

    let unregister = () => {};
    act(() => {
      unregister = registerComposerQuoteTarget("codex:card-thread", () => true);
    });
    await selectInAnswer(container);
    expect(quotePopover()).not.toBeNull();

    act(() => unregister());
    expect(quotePopover()).toBeNull();
  });

  it("ignores a composer for another thread", async () => {
    const { container } = renderTranscript("codex:card-thread");
    let unregister = () => {};
    act(() => {
      unregister = registerComposerQuoteTarget("codex:other-thread", () => true);
    });
    await selectInAnswer(container);
    expect(quotePopover()).toBeNull();
    act(() => unregister());
  });

  // Every open tooltip watches <body>'s children for changes that could move
  // its anchor (tooltip-layout-budget.spec.ts). The button's surface used to
  // join <body> as soon as the thread's composer registered, and again each
  // time it came back, so a composer settling while a tooltip was open cost
  // that tooltip a layout read. Until a selection calls for it, nothing joins.
  it("adds nothing to <body> while no selection calls for the button", () => {
    renderTranscript("codex:card-thread");
    const before = document.body.children.length;
    let unregister = () => {};
    act(() => {
      unregister = registerComposerQuoteTarget("codex:card-thread", () => true);
    });
    act(() => unregister());
    act(() => {
      unregister = registerComposerQuoteTarget("codex:card-thread", () => true);
    });
    expect(document.body.children.length).toBe(before);
    act(() => unregister());
  });
});
