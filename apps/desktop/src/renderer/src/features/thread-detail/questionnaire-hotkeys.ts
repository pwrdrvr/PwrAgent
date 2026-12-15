// Number keys for the pending question card: 1 to 9 pick that option of the
// question on screen. A digit is only a hotkey when nothing else wants it.

/** Options past this many keep a plain number and no key. */
export const QUESTIONNAIRE_HOTKEY_LIMIT = 9;

/** The digit that picks the option at `index`, or undefined past the ninth. */
export function questionnaireHotkey(index: number): string | undefined {
  return Number.isInteger(index) && index >= 0 && index < QUESTIONNAIRE_HOTKEY_LIMIT
    ? String(index + 1)
    : undefined;
}

export type QuestionnaireHotkeyEvent = Pick<
  KeyboardEvent,
  "key" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey" | "repeat" | "defaultPrevented" | "isComposing"
>;

/**
 * The option a key press picks, or undefined when the press is not a
 * hotkey: another handler took it, it is a chord, a held key repeating, an
 * IME composition, or a digit past the options on screen.
 */
export function questionnaireHotkeyIndex(
  event: QuestionnaireHotkeyEvent,
  optionCount: number,
): number | undefined {
  if (
    event.defaultPrevented
    || event.isComposing
    || event.repeat
    || event.altKey
    || event.ctrlKey
    || event.metaKey
    || event.shiftKey
    || !/^[1-9]$/u.test(event.key)
  ) {
    return undefined;
  }
  const index = Number(event.key) - 1;
  return index < Math.min(optionCount, QUESTIONNAIRE_HOTKEY_LIMIT) ? index : undefined;
}

// Where a digit is text, or a choice in a control of its own.
const TYPING_TARGET_SELECTOR = [
  "input",
  "textarea",
  "select",
  "[contenteditable]:not([contenteditable='false'])",
  "[role='textbox']",
  "[role='searchbox']",
  "[role='combobox']",
  "[role='spinbutton']",
  "[role='slider']",
].join(", ");

// Layers that own the keyboard while they are up.
const LAYER_SELECTOR = [
  "[role='dialog']",
  "[role='alertdialog']",
  "[aria-modal='true']",
  "[role='menu']",
  "[role='menubar']",
  "[role='listbox']",
].join(", ");

/** The transcript pane a card sits in: focus anywhere in it can answer. */
const QUESTIONNAIRE_SCOPE_SELECTOR = ".transcript-list__items";

/** True when focus is in a field, or in something that edits text. */
export function isTypingTarget(element: Element | null): boolean {
  if (!element) return false;
  if (element instanceof HTMLElement && element.isContentEditable) return true;
  return element.closest(TYPING_TARGET_SELECTOR) !== null;
}

/**
 * Whether a digit pressed with focus on `active` may answer `card`.
 *
 * Focus must be in the card's transcript pane or nowhere in particular
 * (`<body>`). Never in a field, never in or under a dialog, menu or list
 * that is open elsewhere, and never while the card itself is inert.
 */
export function questionnaireHotkeyFocusAllowed(active: Element | null, card: Element): boolean {
  if (!card.isConnected || card.closest("[inert]")) return false;
  if (isTypingTarget(active)) return false;
  const ownerDocument = card.ownerDocument;
  for (const layer of Array.from(ownerDocument.querySelectorAll(LAYER_SELECTOR))) {
    if (layer.contains(card)) continue;
    const modal = layer.getAttribute("aria-modal") === "true";
    if (modal || (active !== null && layer.contains(active))) return false;
  }
  const nowhere = active === null
    || active === ownerDocument.body
    || active === ownerDocument.documentElement
    || !active.isConnected;
  if (nowhere) return true;
  const scope = card.closest(QUESTIONNAIRE_SCOPE_SELECTOR) ?? card;
  return scope.contains(active);
}
