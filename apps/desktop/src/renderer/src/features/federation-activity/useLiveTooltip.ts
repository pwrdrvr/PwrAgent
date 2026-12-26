import { useLayoutEffect, useRef, useState, type FocusEvent, type MouseEvent } from "react";
import { useViewportTooltip } from "../../lib/useViewportTooltip";

/**
 * One tooltip shared by the triggers of a surface that polls. A link can
 * change carrier while its tooltip is open, so the open one follows what its
 * trigger says now.
 */
export function useLiveTooltip() {
  const { show, hide, visible, tooltipId, tooltipNode } = useViewportTooltip({ className: "viewport-tooltip" });
  /** What each trigger says in this render. */
  const texts = new Map<string, string>();
  const [openKey, setOpenKey] = useState<string>();
  const opened = useRef<{ key: string; target: HTMLElement; text: string } | undefined>(undefined);
  // Before paint: new words can resize the trigger, and a tooltip closes when
  // its anchor changes size. Showing it again measures the trigger afresh.
  useLayoutEffect(() => {
    const current = opened.current;
    const text = current && texts.get(current.key);
    if (!visible || !current || text === undefined || text === current.text) return;
    current.text = text;
    show(current.target, text);
  });
  const triggerProps = (key: string, text: string) => {
    texts.set(key, text);
    const open = (event: MouseEvent<HTMLElement> | FocusEvent<HTMLElement>) => {
      opened.current = { key, target: event.currentTarget, text };
      setOpenKey(key);
      show(event.currentTarget, text);
    };
    return {
      "aria-describedby": visible && openKey === key ? tooltipId : undefined,
      onMouseEnter: open,
      onFocus: open,
      onMouseLeave: hide,
      onBlur: hide,
    };
  };
  return { hide, tooltipNode, triggerProps };
}
