import { useCallback, useEffect, type ReactNode } from "react";
import { formatPrimaryAccel } from "../../lib/keyboard-accel";
import { getDesktopApi } from "../../lib/desktop-api";
import { useViewportTooltip } from "../../lib/useViewportTooltip";

/**
 * Return as a send-menu shortcut hint: the glyph on macOS, the key name
 * elsewhere, matching how each platform's own menus print it.
 */
export function formatEnterShortcut(): string {
  return getDesktopApi()?.platform === "darwin" ? "↵" : "Enter";
}

/** Why a turn the provider has not named yet cannot take a steer. */
export const TURN_NOT_IDENTIFIED = "Still identifying the running turn";

/** Why a draft that starts with a provider command queues. */
export const COMMAND_NEEDS_OWN_TURN = "Commands start their own turn";

/** Modified Enter as a send-menu shortcut hint. */
export function formatModifiedEnterShortcut(): string {
  return formatPrimaryAccel(formatEnterShortcut());
}

/**
 * What an Enter does while a turn runs. Both composers ask this, so the keys
 * cannot drift apart. `accel` is the platform's primary accelerator: ⌘ on
 * macOS, Ctrl on Windows and Linux.
 *
 * Follow-up behavior picks which one Enter does. On Steer, the default, the
 * accelerator always queues. It must not turn back into a steer when this turn
 * cannot take one: the operator pressed it to queue. On Queue, the accelerator
 * steers. Until the setting loads (`preferSteer` undefined) both keys queue,
 * because a steer cannot be taken back.
 */
export function resolveEnterDelivery(options: {
  accel: boolean;
  canSteer: boolean;
  preferSteer: boolean | undefined;
}): "queue" | "steer" {
  if (options.preferSteer === undefined) return "queue";
  if (options.preferSteer) {
    return options.canSteer && !options.accel ? "steer" : "queue";
  }
  return options.accel ? "steer" : "queue";
}

/**
 * The hint on a mid-turn send button: what it does, and the key for the other
 * action. With Follow-up behavior on Steer and no steer possible, it says why Enter
 * queues instead. Undefined when there is nothing to add to the label.
 */
export function describeSendDelivery(options: {
  canSteer: boolean;
  preferSteer: boolean | undefined;
  steerFirst: boolean;
  /** Why this turn cannot take a steer, when the caller knows. */
  steerBlockedReason?: string;
}): string | undefined {
  if (options.steerFirst) {
    return `Steer this turn · ${formatModifiedEnterShortcut()} to queue after it`;
  }
  if (options.preferSteer) {
    return options.steerBlockedReason
      ? `Queue after this turn · ${options.steerBlockedReason}`
      : undefined;
  }
  return options.preferSteer === false && options.canSteer
    ? `Queue after this turn · ${formatModifiedEnterShortcut()} to steer it in`
    : undefined;
}

/**
 * Shows `hint` on the primary send button. Spread `buttonProps` on the button
 * and render `tooltipNode` beside it. A hint that changes under the pointer is
 * taken down, so it never names an action the button no longer runs.
 *
 * An icon-only button passes its `label`, which the tooltip shows whenever
 * there is no hint.
 */
export function useSendDeliveryTooltip(hint: string | undefined, label?: string): {
  buttonProps: {
    "aria-describedby": string | undefined;
    onBlur: () => void;
    onFocus: (event: { currentTarget: HTMLElement }) => void;
    onMouseEnter: (event: { currentTarget: HTMLElement }) => void;
    onMouseLeave: () => void;
  };
  tooltipNode: ReactNode;
} {
  const { hide, show, tooltipId, tooltipNode, visible } = useViewportTooltip({
    className: "viewport-tooltip",
  });
  useEffect(() => {
    hide();
  }, [hide, hint, label]);
  const showHint = useCallback(
    (event: { currentTarget: HTMLElement }) => {
      const text = hint ?? label;
      if (text) show(event.currentTarget, text);
    },
    [hint, label, show],
  );
  return {
    buttonProps: {
      // The label tooltip repeats the accessible name, so only the hint
      // describes the button.
      "aria-describedby": hint && visible ? tooltipId : undefined,
      onBlur: hide,
      onFocus: showHint,
      onMouseEnter: showHint,
      onMouseLeave: hide,
    },
    tooltipNode,
  };
}
