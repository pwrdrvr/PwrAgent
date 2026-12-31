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

/** Modified Enter as a send-menu shortcut hint. */
export function formatModifiedEnterShortcut(): string {
  return formatPrimaryAccel(formatEnterShortcut());
}

/** Name the alternate action on the primary send button. */
export function useQueueSteerTooltip(enabled: boolean, steerFirst: boolean, label?: string): {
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
    if (!enabled) hide();
  }, [enabled, hide]);
  const showHint = useCallback(
    (event: { currentTarget: HTMLElement }) => {
      if (enabled) {
        const shortcut = formatModifiedEnterShortcut();
        show(event.currentTarget, steerFirst
          ? `Steer this turn · ${shortcut} to queue after it`
          : `Queue after this turn · ${shortcut} to steer it in`);
      } else if (label) show(event.currentTarget, label);
    },
    [enabled, label, show, steerFirst],
  );
  return {
    buttonProps: {
      // The label tooltip repeats the accessible name, so only the chord
      // hint describes the button.
      "aria-describedby": enabled && visible ? tooltipId : undefined,
      onBlur: hide,
      onFocus: showHint,
      onMouseEnter: showHint,
      onMouseLeave: hide,
    },
    tooltipNode,
  };
}
