import { useEffect, useRef } from "react";
import type { ComposerInputHandle } from "./ComposerInputTypes";
import { promptFieldKeyAction, type PromptFieldKey } from "./prompt-fields";

/**
 * Whether Tab is stepping through an inserted prompt's `{{fields}}`. Every
 * pick from the / picker sets it: on for a saved prompt with fields, off
 * for anything else, so text kept after the picked one never carries an
 * earlier prompt's session. It also ends when Tab finds no field ahead, or
 * when the draft no longer has any `{{` (sent, cleared, or every field
 * filled), so a later draft never inherits it.
 */
export function usePromptFieldSession(draft: string) {
  const active = useRef(false);
  useEffect(() => {
    if (!draft.includes("{{")) active.current = false;
  }, [draft]);
  const session = useRef({
    /** A pick from the / picker: fields on for a saved prompt that has them, else off. */
    picked(hasFields: boolean) {
      active.current = hasFields;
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
