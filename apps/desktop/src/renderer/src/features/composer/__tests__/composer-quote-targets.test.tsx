import { act, cleanup, renderHook } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComposerInputHandle } from "../ComposerInputTypes";
import {
  readComposerQuoteTarget,
  registerComposerQuoteTarget,
  useComposerQuoteTarget,
  useQuoteTargetForThread,
} from "../composer-quote-targets";

afterEach(() => {
  cleanup();
});

function inputWith(appendQuote: (quote: string) => boolean) {
  const ref = createRef<ComposerInputHandle>() as { current: ComposerInputHandle | null };
  ref.current = { appendQuote } as unknown as ComposerInputHandle;
  return ref;
}

describe("composer quote targets", () => {
  it("routes a quote to the newest composer for the thread, and to none for another", () => {
    const older = vi.fn(() => true);
    const newer = vi.fn(() => true);
    const offOlder = registerComposerQuoteTarget("codex:alpha", older);
    const offNewer = registerComposerQuoteTarget("codex:alpha", newer);
    expect(readComposerQuoteTarget("codex:alpha")).toBe(newer);
    expect(readComposerQuoteTarget("codex:beta")).toBeUndefined();
    expect(readComposerQuoteTarget(undefined)).toBeUndefined();
    offNewer();
    expect(readComposerQuoteTarget("codex:alpha")).toBe(older);
    offOlder();
    expect(readComposerQuoteTarget("codex:alpha")).toBeUndefined();
  });

  it("follows the composer's thread and leaves with it", () => {
    const appendQuote = vi.fn(() => true);
    const inputRef = inputWith(appendQuote);
    const transcript = renderHook(({ threadKey }) => useQuoteTargetForThread(threadKey), {
      initialProps: { threadKey: "codex:alpha" },
    });
    expect(transcript.result.current).toBeUndefined();

    // Not yet showing its thread: no target.
    const composer = renderHook(
      ({ threadKey }: { threadKey: string | undefined }) => useComposerQuoteTarget(threadKey, inputRef),
      { initialProps: { threadKey: undefined as string | undefined } },
    );
    expect(transcript.result.current).toBeUndefined();

    composer.rerender({ threadKey: "codex:alpha" });
    expect(transcript.result.current).toBeDefined();
    expect(transcript.result.current?.("> quoted")).toBe(true);
    expect(appendQuote).toHaveBeenCalledWith("> quoted");

    // The composer moved to another thread: this transcript has no target.
    composer.rerender({ threadKey: "codex:beta" });
    expect(transcript.result.current).toBeUndefined();
    transcript.rerender({ threadKey: "codex:beta" });
    expect(transcript.result.current).toBeDefined();

    act(() => composer.unmount());
    expect(transcript.result.current).toBeUndefined();
  });

  it("reports an editor that refused the quote", () => {
    const inputRef = inputWith(() => false);
    const composer = renderHook(() => useComposerQuoteTarget("codex:gamma", inputRef));
    expect(readComposerQuoteTarget("codex:gamma")?.("> quoted")).toBe(false);
    inputRef.current = null;
    expect(readComposerQuoteTarget("codex:gamma")?.("> quoted")).toBe(false);
    composer.unmount();
  });
});
