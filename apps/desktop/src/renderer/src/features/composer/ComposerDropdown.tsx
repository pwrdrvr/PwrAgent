import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import { PendingSpinner } from "../../components/PendingSpinner";

/**
 * Extracted from Composer.tsx so surfaces beyond the composer footer (the
 * automation editor's execution settings) render the same chip-button
 * dropdown instead of re-styling a native select. The markup, classes, and
 * behavior are unchanged — the composer imports it from here.
 */

export type ComposerDropdownOption = {
  /**
   * Options with an inline description remain focusable with `aria-disabled`
   * so their unavailability reason can be announced. Other options retain
   * native disabled behavior, with tooltip help on the wrapping element.
   */
  disabled?: boolean;
  /** One line under the label, for a choice whose name does not explain it. */
  description?: string;
  label: string;
  /** What the closed trigger shows when this option is chosen. Defaults to `label`. */
  selectedLabel?: string;
  tooltip?: string;
  value: string;
};

/**
 * A titled section of the list, such as one Codex model provider's models.
 * It is an ARIA group inside the same listbox, so arrow keys keep walking
 * every option in order.
 */
export type ComposerDropdownGroup = {
  label: string;
  /** Muted text beside the title, such as the provider's host. */
  detail?: string;
  options: ComposerDropdownOption[];
};

export type ComposerDropdownIcon = (props: { size?: number }) => ReactNode;

export function useDismissableMenu<T extends HTMLElement>(
  open: boolean,
  onDismiss: () => void,
) {
  const ref = useRef<T>(null);
  // A layer, so a menu open inside a modal dialog (BranchPicker in Handoff to
  // New Worktree) answers Escape before the dialog does. The dialog claims
  // the key at window capture, so the document listener below never sees it
  // there; it still closes a menu that focus has left outside any dialog.
  useDismissableLayer({ open, onDismiss, surfaceRef: ref });

  useEffect(() => {
    if (!open) {
      return;
    }

    const handlePointerDown = (event: PointerEvent): void => {
      if (!ref.current?.contains(event.target as Node)) {
        onDismiss();
      }
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        onDismiss();
      }
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [onDismiss, open]);

  return ref;
}

export function ComposerDropdown(props: {
  ariaLabel: string;
  /** Lets a containing menu include this trigger in its arrow-key walk. */
  triggerRole?: "menuitem";
  /**
   * A change of this choice is in flight. The trigger disables, sets
   * `aria-busy`, and swaps its icon for the shared pending ring, so the chip
   * itself says the selection is still being applied.
   */
  busy?: boolean;
  compact?: boolean;
  /**
   * Give the open list the thread options menu's row density (28px action
   * rows) instead of the pickers' 30px rows. For a short list of plain names.
   */
  dense?: boolean;
  disabled?: boolean;
  /**
   * A command outside the listbox, such as the Environment chip's "Edit
   * environments…". It is a button, not an option, so choosing it never
   * changes the value. It sits at the end of the menu farthest from the
   * trigger, so the pointer reaches the choices first.
   */
  menuAction?: { label: string; icon?: ComposerDropdownIcon; onSelect: () => void };
  icon?: ComposerDropdownIcon;
  /**
   * Draw the trigger as the icon alone, in a toggle-sized circle. The label
   * still names the choice through `ariaLabel` and `tooltip`, so pass both.
   */
  iconOnly?: boolean;
  id?: string;
  kind?: "branch";
  /**
   * `below` is for a trigger near the top of the window, such as the thread
   * header's machine chip. The menu is then `position: fixed` under the
   * trigger, so a clipping row (the header's eyebrow row clips) cannot cut it.
   */
  menuPlacement?: "above" | "below";
  /**
   * `danger` is Full Access. `remote` marks a chip whose choice routes the
   * thread to another machine: an accent rim and an accent icon, louder than
   * a neutral chip and quieter than the solid Full Access fill. `offline`
   * is that machine while it is unreachable: a dashed rim, muted. `active`
   * is an opt-in mode that is on, drawn like `.composer__toggle.is-active`.
   */
  tone?: "active" | "danger" | "remote" | "offline";
  onChange: (value: string) => void;
  onOpenChange?: (open: boolean) => void;
  onPointerEnter?: () => void;
  options: ComposerDropdownOption[];
  /** Title over `options`, drawn only when `groups` adds more sections. */
  optionsLabel?: string;
  /** Further titled sections after `options` and the Other submenu. */
  groups?: ComposerDropdownGroup[];
  /** A note under the list, such as why other models are missing. */
  footnote?: string;
  otherOptions?: ComposerDropdownOption[];
  otherLabel?: string;
  tooltip?: string;
  value: string;
}) {
  const [open, setOpen] = useState(false);
  const [showOther, setShowOther] = useState(false);
  const [otherMenuPosition, setOtherMenuPosition] = useState({ left: 0, top: 0 });
  const [belowMenuPosition, setBelowMenuPosition] = useState({ right: 0, top: 0 });
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [tooltipOption, setTooltipOption] = useState<string>();
  const listboxId = useId();
  const otherListboxId = useId();
  const onOpenChange = props.onOpenChange;
  const otherButtonRef = useRef<HTMLButtonElement>(null);
  const firstOtherOptionRef = useRef<HTMLButtonElement>(null);
  const otherMenuRef = useRef<HTMLDivElement>(null);
  // The Other row holds the choices least likely to be wanted, so it sits
  // at the end of the list farthest from the trigger: first when the menu
  // opens up, last when it opens down.
  const otherFirst = props.menuPlacement !== "below";
  // The flyout runs from the Other row along the menu, toward the trigger:
  // top edges aligned when the row is first, bottom edges when it is last.
  // It stays inside the window.
  const otherMenuTop = useCallback((row: DOMRect, height: number): number => {
    const padding = 8;
    const anchored = otherFirst ? row.top : row.bottom - height;
    return Math.max(padding, Math.min(anchored, window.innerHeight - height - padding));
  }, [otherFirst]);
  const otherOptions = props.otherOptions ?? [];
  const groups = (props.groups ?? []).filter((group) => group.options.length > 0);
  const groupOptions = groups.flatMap((group) => group.options);
  const showingOther = showOther && otherOptions.length > 0;
  const selectedOption =
    [...props.options, ...otherOptions, ...groupOptions].find((option) => option.value === props.value)
    ?? props.options[0]
    ?? otherOptions[0]
    ?? groupOptions[0];
  const selectedLabel = selectedOption?.selectedLabel ?? selectedOption?.label ?? props.value;
  const showsSelectedLabel = !(props.iconOnly && props.icon);
  const accessibleName = showsSelectedLabel && props.ariaLabel !== selectedLabel
    ? `${props.ariaLabel}: ${selectedLabel}`
    : props.ariaLabel;
  const closeMenu = useCallback((): void => {
    setOpen(false);
    setShowOther(false);
    onOpenChange?.(false);
    if (props.triggerRole) buttonRef.current?.focus();
  }, [onOpenChange, props.triggerRole]);
  const ref = useDismissableMenu<HTMLDivElement>(open, closeMenu);
  // Right-aligned to the trigger: it sits toward the window's right.
  const placeBelowMenu = useCallback((): void => {
    const trigger = buttonRef.current?.getBoundingClientRect();
    if (!trigger) return;
    setBelowMenuPosition({
      right: Math.max(8, window.innerWidth - trigger.right),
      top: trigger.bottom + 8,
    });
  }, []);
  // A fixed menu does not follow its trigger, so follow it on resize.
  const belowMenuOpen = open && props.menuPlacement === "below";
  useEffect(() => {
    if (!belowMenuOpen) return undefined;
    window.addEventListener("resize", placeBelowMenu);
    return () => window.removeEventListener("resize", placeBelowMenu);
  }, [belowMenuOpen, placeBelowMenu]);
  const Icon = props.icon;
  const getTooltipHorizontalBounds = useCallback((target: HTMLElement) => {
    const composerSetup = target.closest<HTMLElement>(
      ".composer__setup, .composer__launchpad-bar",
    );
    if (!composerSetup) {
      return undefined;
    }
    const { left, right } = composerSetup.getBoundingClientRect();
    return { left, right };
  }, []);
  const { tooltipId, show, showAfterDelay, hide, visible, tooltipNode } =
    useViewportTooltip({
      className: "viewport-tooltip",
      getHorizontalBounds: getTooltipHorizontalBounds,
    });

  useEffect(() => {
    if (!open) {
      hide();
    }
  }, [hide, open]);

  useEffect(() => {
    if (open && showingOther) {
      firstOtherOptionRef.current?.focus();
    }
  }, [open, showingOther]);

  // The flyout is first placed from an estimate of 30px rows, but a row
  // with a description line is taller. Once it is laid out, place it again
  // from its real height, and again whenever its rows change while open
  // (a provider's catalog state can arrive then).
  useLayoutEffect(() => {
    if (!open || !showingOther) return;
    const row = otherButtonRef.current?.getBoundingClientRect();
    const height = otherMenuRef.current?.getBoundingClientRect().height;
    if (!row || !height) return;
    const top = otherMenuTop(row, height);
    setOtherMenuPosition((current) => (Math.abs(current.top - top) < 0.5 ? current : { ...current, top }));
  }, [open, showingOther, props.otherOptions, otherMenuTop]);

  useEffect(() => {
    if (!open || !props.triggerRole) return;
    const selected = ref.current?.querySelector<HTMLButtonElement>('[role="option"][aria-selected="true"]');
    // The first real choice, or the Other row when every real choice is off.
    const first = ref.current?.querySelector<HTMLButtonElement>('[role="option"]:not(:disabled):not([aria-haspopup])')
      ?? ref.current?.querySelector<HTMLButtonElement>('[role="option"]:not(:disabled)');
    (selected ?? first)?.focus();
  }, [open, props.triggerRole, ref]);

  const renderOptions = (options: ComposerDropdownOption[], menuId: string, focusFirst: boolean) =>
    options.map((option, index) => {
      // Indexed rather than keyed on the value: branch names and model ids
      // are not safe fragments for a DOM id.
      const descriptionId = option.description
        ? `${menuId}-description-${index}`
        : undefined;
      return (
        <div
          key={option.value}
          role="presentation"
          onBlur={hide}
          onFocus={(event) => {
            if (option.tooltip) {
              setTooltipOption(option.value);
              show(event.currentTarget.parentElement!, option.tooltip);
            }
          }}
          onMouseEnter={(event) => {
            if (option.tooltip) {
              setTooltipOption(option.value);
              // Anchor above the whole list so help cannot cover its rows.
              showAfterDelay(event.currentTarget.parentElement!, option.tooltip);
            }
          }}
          onMouseLeave={hide}
        >
          <button
            aria-description={option.tooltip}
            aria-describedby={[
              descriptionId,
              visible && tooltipOption === option.value ? tooltipId : undefined,
            ].filter(Boolean).join(" ") || undefined}
            aria-disabled={option.disabled ? true : undefined}
            disabled={option.disabled && !option.description}
            aria-selected={option.value === props.value}
            className="composer-dropdown__option"
            ref={focusFirst && index === 0 ? firstOtherOptionRef : undefined}
            role="option"
            type="button"
            onClick={() => {
              // Described options stay focusable so their reason is reachable.
              if (option.disabled) {
                return;
              }
              hide();
              closeMenu();
              if (option.value !== props.value) {
                props.onChange(option.value);
              }
            }}
          >
            <span aria-hidden="true" className="composer-dropdown__check">
              {option.value === props.value ? "✓" : ""}
            </span>
            <span className="composer-dropdown__option-body">
              <span className="composer-dropdown__option-label">{option.label}</span>
              {option.description ? (
                <span
                  aria-hidden="true"
                  className="composer-dropdown__option-description"
                  id={descriptionId}
                >
                  {option.description}
                </span>
              ) : null}
            </span>
          </button>
        </div>
      );
    });

  const toggleOtherMenu = (): void => {
    if (showingOther) {
      setShowOther(false);
      return;
    }
    const row = otherButtonRef.current?.getBoundingClientRect();
    if (row) {
      const width = Math.min(260, window.innerWidth - 16);
      const height = Math.min(420, window.innerHeight - 128, otherOptions.length * 30 + 12);
      const padding = 8;
      const right = Math.max(padding, row.right + 4);
      const left = row.left - width - 4;
      const nextLeft = right + width + padding <= window.innerWidth
        ? right
        : left >= padding
          ? left
          : Math.max(padding, Math.min(row.left, window.innerWidth - width - padding));
      setOtherMenuPosition({ left: nextLeft, top: otherMenuTop(row, height) });
    }
    setShowOther(true);
  };

  const otherRow = otherOptions.length > 0 ? (
    <button
      aria-controls={showingOther ? otherListboxId : undefined}
      aria-expanded={showingOther}
      aria-haspopup="listbox"
      aria-selected={false}
      className="composer-dropdown__option"
      ref={otherButtonRef}
      role="option"
      type="button"
      onClick={toggleOtherMenu}
    >
      <span aria-hidden="true" className="composer-dropdown__check" />
      <span className="composer-dropdown__option-label">{props.otherLabel ?? "Other"}</span>
      <span aria-hidden="true" className="composer-dropdown__option-chevron">›</span>
    </button>
  ) : null;

  const listContent = (
    <>
      {groups.length > 0 && props.optionsLabel && props.options.length > 0 ? (
        <div aria-hidden="true" className="composer-dropdown__group-label">
          <span>{props.optionsLabel}</span>
        </div>
      ) : null}
      {/* Under the options' title: its older models belong to that section. */}
      {otherFirst ? otherRow : null}
      {renderOptions(props.options, listboxId, false)}
      {groups.map((group, groupIndex) => (
        <div
          aria-label={group.label}
          className="composer-dropdown__group"
          key={group.label}
          role="group"
        >
          <div aria-hidden="true" className="composer-dropdown__group-label">
            <span>{group.label}</span>
            {group.detail ? (
              <span className="composer-dropdown__group-detail">{group.detail}</span>
            ) : null}
          </div>
          {renderOptions(group.options, `${listboxId}-group-${groupIndex}`, false)}
        </div>
      ))}
      {otherFirst ? null : otherRow}
    </>
  );

  // A menu opening up from the composer footer puts its last row beside the
  // trigger, under the pointer. The command goes to the far end instead:
  // above the list when it opens up, below it when it opens down.
  const actionAfterList = props.menuPlacement === "below";
  const menuActionRow = props.menuAction ? (
    <div className="composer-dropdown__menu-action">
      {actionAfterList ? (
        <div aria-hidden="true" className="composer-dropdown__separator" />
      ) : null}
      <button
        className="composer-dropdown__option composer-dropdown__menu-action-button"
        type="button"
        onClick={() => {
          hide();
          closeMenu();
          props.menuAction?.onSelect();
        }}
      >
        <span aria-hidden="true" className="composer-dropdown__check">
          {props.menuAction.icon ? <props.menuAction.icon size={12} /> : null}
        </span>
        <span className="composer-dropdown__option-label">{props.menuAction.label}</span>
      </button>
      {actionAfterList ? null : (
        <div aria-hidden="true" className="composer-dropdown__separator" />
      )}
    </div>
  ) : null;

  // Density is the menu's own class, so it survives whatever wraps the menu.
  const menuClassName = [
    "composer-dropdown__menu",
    props.menuPlacement === "below" ? "composer-dropdown__menu--below" : "",
    props.dense ? "composer-dropdown__menu--dense" : "",
  ].filter(Boolean).join(" ");

  return (
    <div
      className={[
        "composer-dropdown",
        props.compact ? "composer-dropdown--compact" : "",
        props.kind === "branch" ? "composer-dropdown--branch" : "",
        props.iconOnly && Icon ? "composer-dropdown--icon-only" : "",
        props.tone === "active" ? "composer-dropdown--active" : "",
        props.tone === "danger" ? "composer-dropdown--danger" : "",
        props.tone === "remote" ? "composer-dropdown--remote" : "",
        props.tone === "offline" ? "composer-dropdown--offline" : "",
        open ? "composer-dropdown--open" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      onKeyDown={props.triggerRole ? (event) => {
        if (!open) return;
        const options = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)')];
        const at = options.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === "ArrowDown" ? options[(at + 1) % options.length]
          : event.key === "ArrowUp" ? options[(at - 1 + options.length) % options.length]
          : event.key === "Home" ? options[0]
          : event.key === "End" ? options[options.length - 1] : undefined;
        if (next) {
          event.preventDefault();
          event.stopPropagation();
          next.focus();
        }
      } : undefined}
      onPointerEnter={props.onPointerEnter}
      onMouseEnter={(event) => {
        if (!open && props.tooltip) {
          showAfterDelay(event.currentTarget, props.tooltip);
        }
      }}
      onMouseLeave={hide}
      ref={ref}
    >
      <button
        role={props.triggerRole}
        aria-description={props.tooltip}
        aria-describedby={visible && !open ? tooltipId : undefined}
        aria-controls={open ? listboxId : undefined}
        aria-expanded={open}
        aria-busy={props.busy || undefined}
        aria-haspopup="listbox"
        aria-label={accessibleName}
        className="composer-dropdown__button"
        data-value={props.value}
        ref={buttonRef}
        disabled={
          props.disabled
          || props.busy
          || props.options.length + otherOptions.length + groupOptions.length === 0
        }
        id={props.id}
        type="button"
        value={props.value}
        onBlur={hide}
        onFocus={(event) => {
          if (!open && props.tooltip) {
            show(event.currentTarget, props.tooltip);
          }
        }}
        onClick={() => {
          hide();
          const nextOpen = !open;
          if (nextOpen && props.menuPlacement === "below") placeBelowMenu();
          setOpen(nextOpen);
          if (nextOpen) {
            setShowOther(false);
          }
          onOpenChange?.(nextOpen);
        }}
      >
        {props.busy ? (
          <span aria-hidden="true" className="composer-dropdown__icon">
            <PendingSpinner
              pairing="standalone"
              size="sm"
              standaloneReason="The ring replaces the icon beside the environment's name, which does not say setup is running."
            />
          </span>
        ) : Icon ? (
          <span aria-hidden="true" className="composer-dropdown__icon">
            <Icon size={props.iconOnly ? 15 : 13} />
          </span>
        ) : null}
        {props.iconOnly && Icon ? null : (
          <span className="composer-dropdown__label">
            {selectedLabel}
          </span>
        )}
      </button>
      {/* The listbox carries its own name: the trigger's label does not reach
          it through `aria-controls`, and an unnamed one is an axe
          `aria-input-field-name` failure on every dropdown in the app. */}
      {open && (props.menuAction || props.footnote) ? (
        <div
          className={menuClassName}
          style={props.menuPlacement === "below" ? belowMenuPosition : undefined}
        >
          {menuActionRow && !actionAfterList ? menuActionRow : null}
          <div aria-label={props.ariaLabel} id={listboxId} role="listbox">
            {listContent}
          </div>
          {props.footnote ? (
            <p className="composer-dropdown__footnote">{props.footnote}</p>
          ) : null}
          {menuActionRow && actionAfterList ? menuActionRow : null}
        </div>
      ) : open ? (
        <div
          aria-label={props.ariaLabel}
          className={menuClassName}
          id={listboxId}
          role="listbox"
          style={props.menuPlacement === "below" ? belowMenuPosition : undefined}
        >
          {listContent}
        </div>
      ) : null}
      {open && showingOther ? (
        <div
          aria-label={`${props.ariaLabel}: ${props.otherLabel ?? "Other"}`}
          className="composer-dropdown__menu composer-dropdown__menu--other"
          id={otherListboxId}
          ref={otherMenuRef}
          role="listbox"
          style={otherMenuPosition}
        >
          {renderOptions(otherOptions, otherListboxId, true)}
        </div>
      ) : null}
      {tooltipNode}
    </div>
  );
}
