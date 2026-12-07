import { useEffect, useRef } from "react";
import type { ComposerInputHandle } from "./ComposerInputTypes";
import { promptFieldKeyAction, type PromptFieldKey } from "./prompt-fields";

/**
 * Whether Tab is stepping through an inserted prompt's `{{fields}}`. It
 * starts when a prompt with fields is picked and ends when Tab finds no
 * field ahead, or when the draft no longer has any `{{` (it was sent,
 * cleared, or every field filled), so a later draft never inherits it.
 */
export function usePromptFieldSession(draft: string) {
  const active = useRef(false);
  useEffect(() => {
    if (!draft.includes("{{")) active.current = false;
  }, [draft]);
  const session = useRef({
    begin() {
      active.current = true;
    },
    /** Moves to the next or previous field and returns true when the key was claimed. */
    claimKey(event: PromptFieldKey & { preventDefault: () => void }, input: ComposerInputHandle): boolean {
      const action = promptFieldKeyAction({
        event,
        active: active.current,
        text: input.value,
        selectionStart: input.selectionStart,
        selectionEnd: input.selectionEnd,
      });
      if (action?.type === "finish") active.current = false;
      if (action?.type !== "select") return false;
      event.preventDefault();
      input.setSelectionRange(action.field.start, action.field.end);
      return true;
    },
  });
  return session.current;
}
