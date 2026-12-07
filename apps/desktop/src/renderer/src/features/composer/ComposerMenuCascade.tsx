import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ChevronRightIcon } from "../../icons";
import { HOVER_TRANSITION_GRACE_MS } from "../../lib/useHoverTransitionGrace";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { placeMenuFlyout } from "./composer-menu-flyout-placement";
import { startMenuAtEnd } from "./composer-menu-start-at-end";

/**
 * The id of the composer menu a cascade's submenu belongs to. The submenu is
 * a portal on `document.body`, outside the menu's element, so the menu reads
 * this mark to tell a press inside its own submenu from one outside it.
 */
export const ComposerMenuOwnerContext = createContext<string | undefined>(undefined);

/** The attribute a submenu carries with its owner menu's id. */
export const COMPOSER_MENU_OWNER_ATTRIBUTE = "data-composer-menu-owner";

/** Whether `target` is inside a submenu that belongs to the menu `menuId`. */
export function isInsideComposerSubmenu(target: EventTarget | null, menuId: string): boolean {
  return target instanceof Element
    && target.closest(`[${COMPOSER_MENU_OWNER_ATTRIBUTE}="${CSS.escape(menuId)}"]`) !== null;
}

/**
 * A composer menu row that opens a submenu beside the whole menu.
 *
 * The submenu is a portal: the menu scrolls past its height cap, and the
 * width clamp can move it with a transform, so a submenu inside it would be
 * clipped to it. Hover opens it, and leaving both the row and the submenu
 * closes it after the hover grace. Enter, Space, ArrowRight or a click open
 * it with focus inside, on its first row (but see `align` below); ArrowLeft
 * and Escape return to the row.
 *
 * `children` receives `close`, which closes the whole menu with focus back
 * on this row first, so the menu hands focus back to its trigger as it does
 * for its own rows.
 *
 * With `align="end"`, for a submenu whose most-used rows are its last, its
 * last row lines up with this row instead, it opens scrolled to its end, and
 * focus starts on its last checked row (`startMenuAtEnd`).
 */
export function ComposerMenuCascade(props: {
  /** The row's label. */
  label: ReactNode;
  /** Drawn before the label, as a direct child of the row (its check column). */
  leading?: ReactNode;
  /** The submenu's accessible name. */
  menuLabel: string;
  /** Closes the menu this row is in. */
  closeMenu: () => void;
  /** The row cannot open its submenu. */
  disabled?: boolean;
  /** Which of the submenu's rows lines up with this row; see above. */
  align?: "start" | "end";
  children: (close: () => void) => ReactNode;
}) {
  const ownerId = useContext(ComposerMenuOwnerContext);
  const [open, setOpen] = useState(false);
  /** Opened from the keyboard or a click: focus moves into the submenu. */
  const [focusInside, setFocusInside] = useState(false);
  const [placement, setPlacement] = useState<{ left: number; top: number }>();
  const rowRef = useRef<HTMLButtonElement>(null);
  const flyoutRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<number | null>(null);
  const flyoutId = useId();

  const cancelClose = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);
  useEffect(() => cancelClose, [cancelClose]);

  const closeFlyout = useCallback(() => {
    cancelClose();
    setOpen(false);
    setFocusInside(false);
    setPlacement(undefined);
  }, [cancelClose]);

  const openWithFocus = (): void => {
    cancelClose();
    setOpen(true);
    setFocusInside(true);
  };

  const scheduleClose = (): void => {
    // Focus in the submenu keeps it: the keyboard is using it.
    if (flyoutRef.current?.contains(document.activeElement)) return;
    cancelClose();
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      closeFlyout();
    }, HOVER_TRANSITION_GRACE_MS);
  };

  useMenuNavigation({
    open: open && focusInside && placement !== undefined,
    menuRef: flyoutRef,
    triggerRef: rowRef,
    onClose: closeFlyout,
    includeAriaDisabled: true,
  });

  // After `useMenuNavigation`'s effect, which focuses the first row.
  const placed = placement !== undefined;
  const alignEnd = props.align === "end";
  useEffect(() => {
    if (open && placed && alignEnd && flyoutRef.current !== null) startMenuAtEnd(flyoutRef.current, focusInside);
  }, [alignEnd, focusInside, open, placed]);

  // Placed against the whole menu, not the row, so it never covers the
  // menu's other rows. Measured before paint; it renders hidden until then.
  useLayoutEffect(() => {
    const row = rowRef.current;
    const flyout = flyoutRef.current;
    const menu = row?.closest<HTMLElement>('[role="menu"]');
    if (!open || !row || !flyout || !menu) return;
    const next = placeMenuFlyout({
      menu: menu.getBoundingClientRect(),
      row: row.getBoundingClientRect(),
      width: flyout.offsetWidth,
      height: flyout.offsetHeight,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      align: props.align,
    });
    setPlacement((current) =>
      current && current.left === next.left && current.top === next.top ? current : next);
  });

  // The submenu is placed once against the menu; a scroll of the menu or a
  // resize of the window moves its row out from under it.
  useEffect(() => {
    const menu = rowRef.current?.closest<HTMLElement>('[role="menu"]');
    if (!open || !menu) return;
    const onMove = (): void => {
      const keyboard = flyoutRef.current?.contains(document.activeElement) === true;
      closeFlyout();
      if (keyboard) rowRef.current?.focus();
    };
    menu.addEventListener("scroll", onMove);
    window.addEventListener("resize", onMove);
    return () => {
      menu.removeEventListener("scroll", onMove);
      window.removeEventListener("resize", onMove);
    };
  }, [closeFlyout, open]);

  const closeMenuFromSubmenu = (): void => {
    // Back inside the menu first, so the menu returns focus to its trigger.
    rowRef.current?.focus();
    closeFlyout();
    props.closeMenu();
  };

  const onFlyoutKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      closeFlyout();
      rowRef.current?.focus();
    } else if (event.key === "Tab") {
      // Back on the row, inside the menu, before the menu's own window
      // listener sees this Tab: it then closes the whole menu and Tab moves
      // on from its trigger, as Tab does anywhere else in the menu.
      rowRef.current?.focus();
      closeFlyout();
    }
  };

  const flyoutStyle: CSSProperties = placement
    ? { left: placement.left, top: placement.top }
    : { left: 0, top: 0, visibility: "hidden" };

  return (
    <div
      className="composer-menu-cascade"
      onMouseEnter={() => {
        cancelClose();
        if (!props.disabled) setOpen(true);
      }}
      onMouseLeave={scheduleClose}
    >
      <button
        ref={rowRef}
        aria-controls={open ? flyoutId : undefined}
        aria-expanded={open}
        aria-haspopup="menu"
        className="composer-dropdown__option composer-menu-cascade__row"
        disabled={props.disabled}
        role="menuitem"
        type="button"
        onClick={openWithFocus}
        onKeyDown={(event) => {
          if (event.key === "ArrowRight") {
            event.preventDefault();
            openWithFocus();
          }
        }}
      >
        {props.leading}
        <span className="composer-menu-cascade__label">{props.label}</span>
        <ChevronRightIcon aria-hidden="true" className="composer-menu-cascade__chevron" size={12} />
      </button>
      {open && typeof document !== "undefined"
        ? createPortal(
            <div
              ref={flyoutRef}
              {...{ [COMPOSER_MENU_OWNER_ATTRIBUTE]: ownerId }}
              aria-label={props.menuLabel}
              className="composer-dropdown__menu composer-dropdown__menu--dense composer-thread-options__menu composer-menu-cascade__flyout"
              id={flyoutId}
              role="menu"
              style={flyoutStyle}
              tabIndex={-1}
              onKeyDown={onFlyoutKeyDown}
              onMouseEnter={cancelClose}
              onMouseLeave={scheduleClose}
            >
              {props.children(closeMenuFromSubmenu)}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
