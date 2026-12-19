import { useEffect, useRef, useState } from "react";
import { AlertCircleIcon } from "../../icons/AlertCircleIcon";
import { CheckIcon } from "../../icons/CheckIcon";
import { CopyIcon } from "../../icons/CopyIcon";
import { copyText, copyTextAsCodeBlock } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";

type SettingsCopyValueProps = {
  /** Rendered in the code pill. */
  value: string;
  /** Copied to the clipboard; callbacks run at click time. Defaults to `value`. */
  copyValue?: string | (() => string);
  /** Include a rich code block alongside the original plain text. */
  copyAsCodeBlock?: boolean;
  desktopApi?: DesktopApi;
  label?: string;
  /**
   * Drop the pill and the button's chrome, for a value that is a row's
   * secondary line rather than the thing the row is about.
   *
   * The default treatment is sized to be the control in a `SettingsField`. In
   * a list row -- where the value sits under a title and beside the row's own
   * actions -- it outweighs the name above it and adds a fourth button to a
   * row that already has three. Same behaviour and the same acknowledgement,
   * quieter presentation: a copy is a copy wherever it is offered, and one
   * component is what keeps the wording and the 1.5s reset from drifting.
   */
  compact?: boolean;
  iconOnly?: boolean;
};

/**
 * A monospaced value with a Copy button — for things an operator needs to hand
 * to someone else verbatim (process ids, diagnostic paths). Mirrors the
 * code-pill + Copy pattern already used by the messaging pairing rows.
 */
export function SettingsCopyValue(props: SettingsCopyValueProps) {
  return (
    <div
      className={`settings-copyvalue${
        props.compact ? " settings-copyvalue--compact" : ""
      }`}
    >
      {/* Only the compact variant ellipsizes, so only it needs the value
          back on hover. On the pill the text is already fully visible and a
          tooltip repeating it is noise. */}
      <code
        className="settings-copyvalue__value"
        {...(props.compact ? { title: props.value } : {})}
      >
        {props.value}
      </code>
      <SettingsCopyButton {...props} />
    </div>
  );
}

export function SettingsCopyButton(props: SettingsCopyValueProps & { disabled?: boolean }) {
  const [feedback, setFeedback] = useState<"Copied" | "Copy failed">();
  const resetTimer = useRef<number | undefined>(undefined);

  useEffect(
    () => () => {
      window.clearTimeout(resetTimer.current);
    },
    [],
  );

  const label = props.label ? `Copy ${props.label}` : "Copy";
  const Icon = feedback === "Copied" ? CheckIcon : feedback === "Copy failed" ? AlertCircleIcon : CopyIcon;
  const acknowledge = (success: boolean) => {
    setFeedback(success ? "Copied" : props.iconOnly ? "Copy failed" : undefined);
    window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(() => setFeedback(undefined), 1500);
  };
  return (
    <button
      type="button"
      disabled={props.disabled}
      className={`button button--ghost${props.compact ? " settings-copyvalue__button--compact" : ""}${
        props.iconOnly ? " settings-copyvalue__icon tooltip-target" : ""
      }`}
      aria-label={props.iconOnly ? feedback ?? label : props.label && label}
      data-tooltip={props.iconOnly ? feedback ?? label : undefined}
      onClick={() => {
        const value = typeof props.copyValue === "function" ? props.copyValue() : props.copyValue ?? props.value;
        const copy = props.copyAsCodeBlock ? copyTextAsCodeBlock : copyText;
        void copy(value, props.desktopApi).then(() => acknowledge(true), () => acknowledge(false));
      }}
    >
      {props.iconOnly ? <Icon size={16} /> : feedback ?? "Copy"}
    </button>
  );
}
