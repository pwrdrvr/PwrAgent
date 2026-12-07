import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ComposerInputHandle } from "../ComposerInputTypes";
import { usePromptFieldSession } from "../usePromptFieldSession";

function input(value: string, start: number, end = start): ComposerInputHandle {
  const handle = {
    value,
    selectionStart: start,
    selectionEnd: end,
    skillTokenCount: 0,
    setSelectionRange(nextStart: number, nextEnd: number) {
      handle.selectionStart = nextStart;
      handle.selectionEnd = nextEnd;
    },
  };
  return handle as unknown as ComposerInputHandle;
}

function tab(shiftKey = false) {
  let prevented = false;
  return { event: { key: "Tab", shiftKey, preventDefault: () => { prevented = true; } }, prevented: () => prevented };
}

describe("a prompt's {{field}} session", () => {
  // Found by reading the pick path while modeling it: a recent message
  // picked in front of text an earlier prompt left (`/` must start the
  // draft, but the text after the caret stays) kept that prompt's session,
  // so Tab selected braces that were never fields of a picked prompt.
  it("ends when a pick inserts text without a saved prompt's fields", () => {
    const draft = "Render {{user}} card. Compare {{branch}}";
    const { result } = renderHook(() => usePromptFieldSession(draft));
    result.current.picked(true);
    const forward = tab();
    expect(result.current.claimKey(forward.event, input(draft, 0))).toBe(true);

    result.current.picked(false);
    const after = tab();
    expect(result.current.claimKey(after.event, input(draft, 0))).toBe(false);
    expect(after.prevented()).toBe(false);
  });

  it("ends once the draft has no braces left, and does not come back with new ones", () => {
    const { result, rerender } = renderHook(({ draft }) => usePromptFieldSession(draft), {
      initialProps: { draft: "Compare {{branch}}" },
    });
    result.current.picked(true);
    rerender({ draft: "" });
    rerender({ draft: "Typed {{later}}" });
    expect(result.current.claimKey(tab().event, input("Typed {{later}}", 0))).toBe(false);
  });
});
