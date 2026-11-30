import type { KeyboardEvent } from "react";

/**
 * Whether a key press in an answer box should send the answer. It follows the
 * composer: Enter sends, Shift+Enter or Alt+Enter inserts a newline, any
 * other modified Enter does nothing, and an IME composition keeps its Enter.
 * A held Enter's auto-repeat does nothing either: the box keeps focus as the
 * card moves to the next question, so a repeat would answer that one unread.
 */
export function isAnswerSubmitKey(event: KeyboardEvent<HTMLElement>): boolean {
  if (
    event.key !== "Enter"
    || event.repeat
    || event.shiftKey
    || event.altKey
    || event.metaKey
    || event.ctrlKey
  ) {
    return false;
  }
  return !(
    (event as { isComposing?: boolean }).isComposing
    || event.nativeEvent?.isComposing
    || event.keyCode === 229
  );
}
