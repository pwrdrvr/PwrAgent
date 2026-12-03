import { useEffect, type RefObject } from "react";

/**
 * Closes a popup when a pointer goes down outside `ref`. `useMenuNavigation`
 * owns a menu's keyboard, not the pointer, so a menu that should close on an
 * outside click pairs the two.
 *
 * Pass `triggerRef` when the trigger is not inside `ref`: a press on it is
 * left to the trigger's own toggle, so the popup does not close on the
 * pointerdown and reopen on the click.
 */
export function useDismissOnOutsidePointer(
  open: boolean,
  ref: RefObject<HTMLElement | null>,
  onDismiss: () => void,
  triggerRef?: RefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Node;
      if (ref.current?.contains(target) || triggerRef?.current?.contains(target)) return;
      onDismiss();
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [open, ref, onDismiss, triggerRef]);
}
