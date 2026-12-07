import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { CheckIcon, ChevronDownIcon, type IconProps } from "../../icons";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { placeTodoModelMenu } from "./todo-model-menu-placement";

/**
 * Keeps a fact chip's popover beside its chip: under it, aligned with the
 * card's facts, flipped up when the window has no room below. It follows
 * the chip as the card scrolls or resizes, and as its own content grows.
 */
export function useTodoFactMenuPlacement(params: {
  open: boolean;
  triggerRef: RefObject<HTMLElement | null>;
  menuRef: RefObject<HTMLElement | null>;
  width: number;
  /** Clip a portaled panel to its owning pane. Defaults to the window. */
  boundarySelector?: string;
}): { left: number; top: number; maxHeight?: number; maxWidth?: number } {
  const { open, triggerRef, menuRef, width, boundarySelector } = params;
  const [position, setPosition] = useState<{ left: number; top: number; maxHeight?: number; maxWidth?: number }>({ left: 0, top: 0 });
  const place = useCallback(() => {
    const trigger = triggerRef.current?.getBoundingClientRect();
    const menu = menuRef.current;
    if (!trigger || !menu) return;
    const facts = triggerRef.current?.closest(".thread-todo-card__facts, .todo-dispatch-chips")?.getBoundingClientRect();
    const rect = boundarySelector ? triggerRef.current?.closest(boundarySelector)?.getBoundingClientRect() : undefined;
    const pane = rect?.width && rect.height ? rect : undefined;
    const left = Math.max(0, pane?.left ?? 0);
    const top = Math.max(0, pane?.top ?? 0);
    const viewportWidth = Math.max(0, Math.min(window.innerWidth, pane?.right ?? window.innerWidth) - left);
    const viewportHeight = Math.max(0, Math.min(window.innerHeight, pane?.bottom ?? window.innerHeight) - top);
    const maxWidth = pane ? Math.max(0, viewportWidth - 16) : undefined;
    const placed = placeTodoModelMenu({
      trigger: { left: trigger.left - left, top: trigger.top - top, bottom: trigger.bottom - top },
      alignLeft: facts ? facts.left - left : undefined,
      menuHeight: menu.scrollHeight + menu.offsetHeight - menu.clientHeight,
      menuWidth: Math.min(menu.offsetWidth || width, maxWidth ?? Infinity),
      viewportHeight,
      viewportWidth,
    });
    const next = { ...placed, left: placed.left + left, top: placed.top + top, maxWidth };
    setPosition((current) => current.maxWidth === next.maxWidth && current.left === next.left && current.top === next.top && current.maxHeight === next.maxHeight
      ? current : next);
  }, [menuRef, triggerRef, width, boundarySelector]);
  useLayoutEffect(() => { if (open) place(); });
  useLayoutEffect(() => {
    if (!open) return;
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place);
    if (triggerRef.current) observer?.observe(triggerRef.current);
    if (menuRef.current) observer?.observe(menuRef.current);
    const pane = boundarySelector ? triggerRef.current?.closest(boundarySelector) : undefined;
    if (pane) observer?.observe(pane);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open, place, triggerRef, menuRef, boundarySelector]);
  return position;
}

/** Closes a popover on a pointer press outside it and its chip. */
export function useCloseOnOutsidePointer(params: {
  open: boolean;
  triggerRef: RefObject<HTMLElement | null>;
  menuRef: RefObject<HTMLElement | null>;
  onClose: () => void;
}): void {
  const { open, triggerRef, menuRef, onClose } = params;
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node) && !triggerRef.current?.contains(event.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [open, triggerRef, menuRef, onClose]);
}

export type TodoFactMenuEntry =
  | {
      kind: "item";
      key: string;
      label: string;
      /** A short note after the label: why it is the default, or why it is off. */
      detail?: string;
      checked: boolean;
      disabled?: boolean;
      onSelect: () => void;
    }
  | { kind: "separator"; key: string }
  | { kind: "note"; key: string; text: string };

/**
 * One editable fact on a start-thread card: a chip that names the value the
 * start will use, and a menu of the alternatives. The chip carries an accent
 * border while the value differs from the card's default.
 */
export function TodoFactMenu(props: {
  /** The menu's name, and the chip's: "Machine for the new thread". */
  label: string;
  value: string;
  entries: TodoFactMenuEntry[];
  changed?: boolean;
  disabled?: boolean;
  /** Shown on the chip when it is disabled or at rest. */
  tooltip?: string;
  footnote?: ReactNode;
  testId?: string;
  /** Leads the chip in the collapsed row, where no label names the fact. */
  icon?: ComponentType<IconProps>;
  /** The icon alone, with no value or chevron: Standard speed, as in the composer. */
  iconOnly?: boolean;
  /** Lit like the composer's Fast toggle, for a paid speed tier. */
  lit?: boolean;
}) {
  const Icon = props.icon;
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const id = useId();
  const close = useCallback(() => setOpen(false), []);
  useMenuNavigation({ open, menuRef, triggerRef, onClose: close });
  useCloseOnOutsidePointer({ open, triggerRef, menuRef, onClose: close });
  const position = useTodoFactMenuPlacement({ open, triggerRef, menuRef, width: 260 });
  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={props.disabled}
        className={`composer-dropdown__button todo-model-picker__chip${props.tooltip ? " tooltip-target" : ""}${
          props.changed ? " is-changed" : ""}${props.iconOnly && Icon ? " is-icon-only" : ""}${props.lit ? " is-lit" : ""}`}
        aria-label={`${props.label}: ${props.value}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        data-tooltip={open ? undefined : props.tooltip}
        data-testid={props.testId}
        onClick={() => setOpen(!open)}
      >
        {Icon ? <span className="todo-model-picker__lead" aria-hidden="true"><Icon size={12} /></span> : null}
        {props.iconOnly && Icon ? null : (
          <>
            <span className="composer-dropdown__label">{props.value}</span>
            <span className="composer-dropdown__icon" aria-hidden="true"><ChevronDownIcon size={12} /></span>
          </>
        )}
      </button>
      {open ? createPortal(
        <div
          ref={menuRef}
          id={id}
          className="todo-split__menu todo-model-picker__menu todo-fact-menu"
          style={position}
          role="menu"
          aria-label={props.label}
          tabIndex={-1}
        >
          {props.entries.map((entry) => {
            if (entry.kind === "separator") return <div key={entry.key} className="todo-split__separator" role="separator" />;
            if (entry.kind === "note") return <p key={entry.key} className="todo-model-picker__error" role="presentation">{entry.text}</p>;
            return (
              <button
                key={entry.key}
                type="button"
                role="menuitemradio"
                className="todo-split__item"
                aria-checked={entry.checked}
                aria-disabled={entry.disabled ? true : undefined}
                onClick={() => {
                  if (entry.disabled) return;
                  entry.onSelect();
                  close();
                }}
              >
                <span className="todo-split__item-check" aria-hidden="true">
                  {entry.checked ? <CheckIcon size={12} /> : null}
                </span>
                <span className="todo-split__item-label">{entry.label}</span>
                {entry.detail ? <span className="todo-model-picker__detail">{entry.detail}</span> : null}
              </button>
            );
          })}
          {props.footnote ? <p className="todo-model-picker__footnote">{props.footnote}</p> : null}
        </div>,
        document.body,
      ) : null}
    </>
  );
}
