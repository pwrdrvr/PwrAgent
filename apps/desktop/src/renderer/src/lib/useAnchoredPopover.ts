import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
} from "react";
import { useDismissableLayer } from "./useDismissableLayer";

const POPOVER_WIDTH = 360;
const POPOVER_MARGIN = 16;

/**
 * A masthead button's popover: a portal on `<body>` placed under its button,
 * so a narrow sidebar's overflow never clips it. Opening moves focus into it,
 * because Tab from the button would skip a portal at the end of `<body>`;
 * Escape gives focus back. A press anywhere else closes it.
 */
export function useAnchoredPopover(available: boolean): {
  open: boolean;
  setOpen: (next: boolean | ((current: boolean) => boolean)) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  surfaceRef: RefObject<HTMLDivElement | null>;
  position: CSSProperties | undefined;
} {
  const [open, setOpen] = useState(false);
  // Its content left while it was open. Kept open, it would come back by
  // itself with the next thing to show, whenever that is.
  if (open && !available) setOpen(false);
  const [position, setPosition] = useState<CSSProperties>();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  useDismissableLayer({
    open,
    onDismiss: () => setOpen(false),
    surfaceRef,
    triggerRef,
  });
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(POPOVER_WIDTH, window.innerWidth - 2 * POPOVER_MARGIN);
      const left = Math.max(POPOVER_MARGIN, Math.min(rect.left - 8, window.innerWidth - width - POPOVER_MARGIN));
      setPosition({ top: rect.bottom + 6, left, width });
    };
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open]);

  useEffect(() => {
    if (open) surfaceRef.current?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && (surfaceRef.current?.contains(target) || triggerRef.current?.contains(target))) return;
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open]);

  return { open, setOpen, triggerRef, surfaceRef, position };
}
