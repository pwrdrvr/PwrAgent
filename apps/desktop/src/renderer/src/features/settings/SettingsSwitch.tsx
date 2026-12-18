import { useRef } from "react";
import { useSettingsFieldReveal } from "./settings-reveal";
import type { SettingsSearchRequirement } from "./settings-search";

/** A standalone switch outlines the row around it, not just itself. */
const revealedRow = (element: HTMLElement) => element.parentElement ?? element;

/**
 * Track-and-thumb switch primitive used by every settings toggle.
 * Replaces native `<input type="checkbox">` so we get a calmer visual
 * register that matches the rest of the v2 design: a bare track with no box
 * around it, filled with the accent when on.
 *
 * There is no "On"/"Off" word. It was `aria-hidden` (the state is
 * `aria-checked`), and beside a track it made the switch read as a bordered
 * button floating in the row. The thumb's position carries the state
 * without colour, which is what WCAG 1.4.1 asks of it.
 *
 * Rendered as `<button role="switch">` so screen readers and tests
 * still recognize it as a toggle. Space and Enter naturally activate
 * the button (browser default).
 */
export function SettingsSwitch(props: {
  checked: boolean;
  disabled?: boolean;
  /** The switch's `aria-label`. */
  label: string;
  /** A write this switch started has not come back yet. The visible
   *  affordance is the sibling `SettingsPendingIndicator`; this only marks
   *  the control itself busy. */
  pending?: boolean;
  /** Held in its state by something else. Unlike `disabled` it stays
   *  focusable, so `describedBy` can tell a keyboard user why. */
  locked?: boolean;
  describedBy?: string;
  /** Read by the Settings search index generator; see `SettingsSearchProps`. */
  searchKeywords?: readonly string[];
  searchRequires?: SettingsSearchRequirement;
  /** Marks this switch as the next step when a reveal lands on its row. */
  revealFocus?: boolean;
  onChange: (next: boolean) => void;
}) {
  // A switch outside a field (a connection row's policy) is a setting of its
  // own, found by its label. Inside a field, the field reveals.
  const ref = useRef<HTMLButtonElement | null>(null);
  useSettingsFieldReveal(props.label, ref, revealedRow);
  return (
    <button
      ref={ref}
      aria-busy={props.pending ? true : undefined}
      aria-checked={props.checked}
      aria-describedby={props.describedBy}
      aria-disabled={props.locked ? true : undefined}
      aria-label={props.label}
      className={`settings-switch${props.checked ? " is-on" : ""}${
        props.locked ? " is-locked" : ""
      }`}
      data-reveal-focus={props.revealFocus ? "" : undefined}
      disabled={props.disabled}
      role="switch"
      type="button"
      onClick={() => {
        if (props.locked) return;
        props.onChange(!props.checked);
      }}
    >
      <span aria-hidden="true" className="settings-switch__track">
        <span className="settings-switch__thumb" />
      </span>
    </button>
  );
}
