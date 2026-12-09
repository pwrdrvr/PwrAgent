import type { HashReferenceTrigger } from "./hash-references";

/**
 * A `#` popover the operator closed with Escape, named by where its `#`
 * sits: the trigger's `start`, never its query or its end.
 *
 * A `#` query grows with every keystroke, so a dismissal keyed on the query
 * (or on the caret's end offset) ended on the very next character and the
 * popover came straight back. The `#` itself does not move while the
 * operator types inside its reference; it moves only through an edit before
 * it, and making one means taking the caret out of the reference, which
 * ends the dismissal anyway. So the offset needs no position mapping.
 */
export type HashReferenceDismissal = {
  start: number;
};

export type HashReferenceAnchor = Pick<HashReferenceTrigger, "start">;

export function dismissHashReference(
  trigger: HashReferenceAnchor,
): HashReferenceDismissal {
  return { start: trigger.start };
}

/** True while the caret is still inside the dismissed reference. */
export function isHashReferenceDismissed(
  dismissal: HashReferenceDismissal | undefined,
  trigger: HashReferenceAnchor | undefined,
): boolean {
  return Boolean(dismissal && trigger && trigger.start === dismissal.start);
}

/**
 * Drop a dismissal once the caret has left its reference: there is no
 * `#` trigger at the caret, or the trigger belongs to another `#` (the
 * dismissed one was deleted, or a new `#` was typed after it). Call it with
 * the trigger read from the text before any other filtering, so a reference
 * that merely has no rows right now — results still loading, or a query
 * that went cold — keeps its dismissal.
 */
export function reconcileHashReferenceDismissal(
  dismissal: HashReferenceDismissal | undefined,
  trigger: HashReferenceAnchor | undefined,
): HashReferenceDismissal | undefined {
  return isHashReferenceDismissed(dismissal, trigger) ? dismissal : undefined;
}
