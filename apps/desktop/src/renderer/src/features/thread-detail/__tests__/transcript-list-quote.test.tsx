import "@testing-library/jest-dom/vitest";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { registerComposerQuoteTarget } from "../../composer/composer-quote-targets";
import { TranscriptList } from "../TranscriptList";

afterEach(() => {
  cleanup();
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

describe("TranscriptList quote button", () => {
  it("offers Quote only while its thread's composer is mounted, as a Star Map card's is", () => {
    renderTranscript("codex:card-thread");
    expect(quotePopover()).toBeNull();

    let unregister = () => {};
    act(() => {
      unregister = registerComposerQuoteTarget("codex:card-thread", () => true);
    });
    expect(quotePopover()).not.toBeNull();

    act(() => unregister());
    expect(quotePopover()).toBeNull();
  });

  it("ignores a composer for another thread", () => {
    renderTranscript("codex:card-thread");
    let unregister = () => {};
    act(() => {
      unregister = registerComposerQuoteTarget("codex:other-thread", () => true);
    });
    expect(quotePopover()).toBeNull();
    act(() => unregister());
  });
});
