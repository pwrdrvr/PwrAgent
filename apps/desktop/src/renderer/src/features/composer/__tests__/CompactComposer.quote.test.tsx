import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompactComposer } from "../CompactComposer";
import { readComposerQuoteTarget } from "../composer-quote-targets";

afterEach(() => {
  cleanup();
});

describe("CompactComposer quote target", () => {
  it("takes a transcript quote for its own thread into its draft", async () => {
    const view = render(
      <CompactComposer onSend={vi.fn()} threadTitle="Thread t1" quoteThreadKey="codex:t1" />,
    );
    await waitFor(() => expect(readComposerQuoteTarget("codex:t1")).toBeDefined());
    expect(readComposerQuoteTarget("codex:t2")).toBeUndefined();

    let inserted = false;
    act(() => {
      inserted = readComposerQuoteTarget("codex:t1")!("> The cap still holds.");
    });
    expect(inserted).toBe(true);
    const editor = view.container.querySelector<HTMLElement>(".ProseMirror")!;
    expect(editor.querySelector("blockquote")).toHaveTextContent("The cap still holds.");
    expect(editor).toHaveFocus();

    view.unmount();
    expect(readComposerQuoteTarget("codex:t1")).toBeUndefined();
  });

  it("takes no quotes without a thread", () => {
    render(<CompactComposer onSend={vi.fn()} threadTitle="Launchpad" />);
    expect(readComposerQuoteTarget("codex:t1")).toBeUndefined();
  });
});
