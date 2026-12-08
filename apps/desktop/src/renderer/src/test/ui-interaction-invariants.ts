import { fireEvent } from "@testing-library/react";

/**
 * Reusable Vitest/jsdom interaction and accessibility invariants.
 *
 * These checks require NO browser layout or paint engine and run in tens of
 * milliseconds inside Vitest. They guard the interaction classes that jsdom
 * models faithfully:
 * - Popover / dropdown outside-pointer dismissal & Escape focus restoration (#5106)
 * - WCAG 2.5.3 label-content-name-mismatch (#5107, #5043)
 * - Nested interactive controls (axe `nested-interactive`)
 */

export type InteractionViolation = {
  invariant:
    | "popover-open-state"
    | "popover-outside-dismiss"
    | "popover-escape-dismiss"
    | "focus-restoration"
    | "label-content-name-mismatch"
    | "nested-interactive";
  target: string;
  detail: string;
};

const INTERACTIVE_SELECTOR = [
  "button",
  "a[href]",
  "input:not([type=\"hidden\"])",
  "select",
  "textarea",
  "[role=\"button\"]",
  "[role=\"link\"]",
  "[role=\"option\"]",
  "[role=\"menuitem\"]",
  "[role=\"menuitemcheckbox\"]",
  "[role=\"menuitemradio\"]",
].join(", ");

function describeNode(node: Element): string {
  const tag = node.tagName.toLowerCase();
  const role = node.getAttribute("role");
  const testId = node.getAttribute("data-testid");
  const label = node.getAttribute("aria-label");
  return `${tag}${role ? `[role="${role}"]` : ""}${testId ? `[data-testid="${testId}"]` : ""}${label ? `[aria-label="${label.slice(0, 40)}"]` : ""}`;
}

function normalizeAccessibleWords(raw: string): string[] {
  const normalized = raw
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return normalized ? normalized.split(" ") : [];
}

function isContiguousWordSubsequence(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0) return true;
  if (needle.length > haystack.length) return false;
  for (let start = 0; start <= haystack.length - needle.length; start += 1) {
    let matches = true;
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) {
        matches = false;
        break;
      }
    }
    if (matches) return true;
  }
  return false;
}

/**
 * Matches axe-core's WCAG 2.5.3 visible-text extraction:
 * - Joins text nodes with `""` (no synthetic spaces between adjacent elements,
 *   so `<span>Pinned</span><span>1</span>` reads as `"Pinned1"`).
 * - Includes visible `aria-hidden="true"` text (sighted speech-input users
 *   still see count badges and labels rendered inside `aria-hidden` spans).
 * - Skips non-rendered / visually-hidden elements (`hidden`, `.sr-only`,
 *   `svg`, `style`, `script`, or inline `display: none` / `visibility: hidden`).
 */
function visibleTextOf(element: Element): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      parts.push(node.textContent ?? "");
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (el.hasAttribute("hidden")) return;
    if (el.classList.contains("sr-only")) return;
    if (el instanceof HTMLElement && (el.style.display === "none" || el.style.visibility === "hidden")) {
      return;
    }
    const tag = el.tagName.toLowerCase();
    if (tag === "svg" || tag === "style" || tag === "script") return;
    for (const child of el.childNodes) {
      walk(child);
    }
  };
  walk(element);
  return parts.join("");
}

function accessibleNameOf(element: Element): string | null {
  const ariaLabel = element.getAttribute("aria-label");
  if (ariaLabel !== null && ariaLabel.trim().length > 0) {
    return ariaLabel;
  }
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy) {
    const resolved = labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ")
      .trim();
    if (resolved.length > 0) return resolved;
  }
  return null;
}

/**
 * Checks WCAG 2.5.3 (`label-content-name-mismatch`) in pure jsdom.
 *
 * Whenever a control specifies an explicit `aria-label` / `aria-labelledby`
 * AND displays visible text, the accessible name must contain the visible text
 * so voice-control users can activate it by speaking what they see (#5107, #5043).
 */
export function checkLabelContentNameMatch(container: Element): InteractionViolation[] {
  const violations: InteractionViolation[] = [];
  for (const control of container.querySelectorAll(INTERACTIVE_SELECTOR)) {
    if (control.hasAttribute("hidden") || control.getAttribute("aria-hidden") === "true") continue;
    const explicitName = accessibleNameOf(control);
    if (!explicitName) continue;
    const visibleRaw = visibleTextOf(control);
    const visibleWords = normalizeAccessibleWords(visibleRaw);
    if (visibleWords.length === 0) continue;
    const nameWords = normalizeAccessibleWords(explicitName);
    if (!isContiguousWordSubsequence(nameWords, visibleWords)) {
      violations.push({
        invariant: "label-content-name-mismatch",
        target: describeNode(control),
        detail: `Visible label "${visibleRaw.trim()}" (${visibleWords.join(" ")}) is not a contiguous whole-word run in accessible name "${explicitName.trim()}" (${nameWords.join(" ")})`,
      });
    }
  }
  return violations;
}

/**
 * Checks axe's `nested-interactive` rule in pure jsdom.
 *
 * Nested interactive descendants break keyboard traversal and screen-reader
 * announcements (e.g. a button inside a `role="option"` or `role="button"`).
 */
export function checkNoNestedInteractive(container: Element): InteractionViolation[] {
  const violations: InteractionViolation[] = [];
  for (const outer of container.querySelectorAll(INTERACTIVE_SELECTOR)) {
    for (const inner of outer.querySelectorAll(INTERACTIVE_SELECTOR)) {
      if (inner === outer) continue;
      if (inner.getAttribute("aria-hidden") === "true") continue;
      if (inner.getAttribute("tabindex") === "-1" && inner.getAttribute("role") === "presentation") continue;
      violations.push({
        invariant: "nested-interactive",
        target: describeNode(outer),
        detail: `Interactive ${describeNode(outer)} contains nested interactive descendant ${describeNode(inner)}`,
      });
    }
  }
  return violations;
}

/**
 * Verifies the universal popover/dropdown dismissal & focus contract (#5106):
 * 1. Clicking trigger opens `queryPanel()` and sets `aria-expanded="true"` (when used).
 * 2. Dispatching an outside `pointerdown` + `mousedown` closes the panel.
 * 3. Reopening and pressing `Escape` closes the panel and restores focus to `trigger`.
 */
export function checkPopoverDismissalContract(options: {
  trigger: HTMLElement;
  queryPanel: () => HTMLElement | null;
  outsideTarget?: HTMLElement;
  expectFocusRestoreOnEscape?: boolean;
}): InteractionViolation[] {
  const {
    trigger,
    queryPanel,
    outsideTarget = document.body,
    expectFocusRestoreOnEscape = true,
  } = options;
  const violations: InteractionViolation[] = [];

  // 1. Open on click.
  fireEvent.click(trigger);
  const openedPanel = queryPanel();
  if (!openedPanel) {
    violations.push({
      invariant: "popover-open-state",
      target: describeNode(trigger),
      detail: "Clicking trigger did not mount the popover panel",
    });
    return violations;
  }
  if (trigger.hasAttribute("aria-expanded") && trigger.getAttribute("aria-expanded") !== "true") {
    violations.push({
      invariant: "popover-open-state",
      target: describeNode(trigger),
      detail: `Expected aria-expanded="true" while open, got "${trigger.getAttribute("aria-expanded")}"`,
    });
  }

  // 2. Outside pointer press must dismiss.
  fireEvent.pointerDown(outsideTarget);
  fireEvent.mouseDown(outsideTarget);
  if (queryPanel() !== null) {
    violations.push({
      invariant: "popover-outside-dismiss",
      target: describeNode(trigger),
      detail: "Popover stayed open after outside pointerdown/mousedown",
    });
    return violations;
  }

  // 3. Reopen and dismiss via Escape.
  trigger.focus();
  fireEvent.click(trigger);
  const reopenedPanel = queryPanel();
  if (!reopenedPanel) {
    violations.push({
      invariant: "popover-open-state",
      target: describeNode(trigger),
      detail: "Clicking trigger a second time failed to reopen the popover",
    });
    return violations;
  }

  const escapeTarget = (document.activeElement as HTMLElement | null) ?? reopenedPanel;
  fireEvent.keyDown(escapeTarget, { key: "Escape", code: "Escape" });
  if (queryPanel() !== null) {
    violations.push({
      invariant: "popover-escape-dismiss",
      target: describeNode(trigger),
      detail: "Popover stayed open after pressing Escape",
    });
    return violations;
  }

  if (expectFocusRestoreOnEscape && document.activeElement !== trigger) {
    violations.push({
      invariant: "focus-restoration",
      target: describeNode(trigger),
      detail: `Expected focus to return to ${describeNode(trigger)} after Escape, but activeElement is ${document.activeElement ? describeNode(document.activeElement) : "<null>"}`,
    });
  }

  return violations;
}
