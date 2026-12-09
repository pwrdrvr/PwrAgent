import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import { groupRuns } from "../../components/Select";
import { placePanel, type PanelPosition } from "../../components/MessagingSurfacePicker";
import { CheckIcon, SearchIcon } from "../../icons";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useDismissOnOutsidePointer } from "../../lib/useDismissOnOutsidePointer";
import {
  filterLinearProjectOptions,
  LINEAR_PROJECT_MANUAL_VALUE,
  type LinearProjectOption,
} from "./factory-linear-project-options";

/** How far PageUp and PageDown move the cursor, as in `Select`. */
const PAGE_STEP = 10;

/**
 * The Linear project field for a team with too many projects to arrow
 * through. The closed field looks and is named like the plain `Select` it
 * replaces; it opens a fixed-size panel with a search field that matches a
 * project's name or Linear identifier, over the same grouped options.
 *
 * Focus moves into the search field, which owns the keyboard: the arrows,
 * PageUp/PageDown and Enter walk the list through `aria-activedescendant`,
 * and typing is the typeahead. A printable key on the closed field opens the
 * panel with that key already typed.
 */
export function FactoryLinearProjectPicker(props: {
  value: string;
  options: readonly LinearProjectOption[];
  onChange: (value: string) => void;
  className?: string;
  placeholder: string;
  disabled?: boolean;
  ref?: Ref<HTMLButtonElement>;
  "aria-label": string;
  "aria-describedby"?: string;
}) {
  const { options, value, onChange, disabled } = props;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [position, setPosition] = useState<PanelPosition | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const baseId = useId();
  const dialogId = `${baseId}-dialog`;
  const listboxId = `${baseId}-listbox`;
  const optionId = (index: number) => `${baseId}-option-${index}`;

  const forwardedRef = props.ref;
  const setTriggerRef = useCallback((node: HTMLButtonElement | null) => {
    triggerRef.current = node;
    if (typeof forwardedRef === "function") forwardedRef(node);
    else if (forwardedRef) forwardedRef.current = node;
  }, [forwardedRef]);

  const selected = options.find((option) => option.value === value);
  const visible = filterLinearProjectOptions(options, query);
  const cursor = Math.min(active, visible.length - 1);
  const anyMatch = visible.some((option) => option.value !== LINEAR_PROJECT_MANUAL_VALUE);

  const openWith = (seed: string) => {
    const restingIndex = seed === "" ? options.findIndex((option) => option.value === value) : -1;
    setQuery(seed);
    setActive(Math.max(0, restingIndex));
    setOpen(true);
  };
  const dismiss = useCallback(() => setOpen(false), []);
  const commit = (index: number) => {
    const option = visible[index];
    if (!option) return;
    setOpen(false);
    triggerRef.current?.focus();
    onChange(option.value);
  };

  useDismissableLayer({ open, onDismiss: dismiss, surfaceRef: panelRef, triggerRef, tabThrough: true });
  useDismissOnOutsidePointer(open, panelRef, dismiss, triggerRef);

  const reposition = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) setPosition(placePanel(rect));
  }, []);

  // Before paint, so the panel never shows at a stale position for a frame.
  useLayoutEffect(() => {
    if (open) reposition();
    else setPosition(null);
  }, [open, reposition]);

  useEffect(() => {
    if (!open) return;
    // Capture phase: the field sits in a scrolling pane, and its scroll does
    // not bubble to window. The panel's own list scrolling moves nothing.
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && panelRef.current?.contains(event.target)) return;
      reposition();
    };
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", reposition);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", reposition);
    };
  }, [open, reposition]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  useEffect(() => {
    if (open) document.getElementById(`${baseId}-option-${cursor}`)?.scrollIntoView?.({ block: "nearest" });
  }, [open, cursor, baseId]);

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (disabled || open || event.metaKey || event.ctrlKey) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      openWith("");
    } else if (event.key.length === 1 && event.key !== " " && !event.altKey) {
      event.preventDefault();
      openWith(event.key);
    }
  };

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    const last = visible.length - 1;
    const move = (index: number) => {
      event.preventDefault();
      setActive(Math.max(0, Math.min(last, index)));
    };
    if (event.key === "ArrowDown") move(cursor + 1);
    else if (event.key === "ArrowUp") move(cursor - 1);
    else if (event.key === "PageDown") move(cursor + PAGE_STEP);
    else if (event.key === "PageUp") move(cursor - PAGE_STEP);
    else if (event.key === "Enter") {
      event.preventDefault();
      commit(cursor);
    }
  };

  const panel = open && position ? createPortal((
    <div
      ref={panelRef}
      id={dialogId}
      role="dialog"
      aria-label={props["aria-label"]}
      className="factory-linear-project-picker"
      style={{
        top: position.top,
        left: position.left,
        // Caps only: the stylesheet sets the box, and these keep it inside a
        // small window. `placePanel` measured the room on the side it chose.
        maxWidth: position.width,
        maxHeight: position.height,
        transform: position.flipped ? "translateY(-100%)" : undefined,
      }}
      // React bubbles a portal's events through the component tree, so a
      // press in the panel would otherwise reach the card the field sits in.
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onWheel={(event) => event.stopPropagation()}
    >
      <div className="project-picker__search">
        <span aria-hidden="true" className="project-picker__search-icon">
          <SearchIcon size={13} />
        </span>
        <input
          autoFocus
          type="text"
          className="project-picker__search-input"
          role="combobox"
          aria-label="Find a Linear project"
          placeholder="Find a project by name or ID"
          aria-expanded="true"
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-activedescendant={cursor >= 0 ? optionId(cursor) : undefined}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={handleSearchKeyDown}
        />
      </div>
      {/* Outside the listbox, which drops a non-option child, and a status so
          a search that stops matching is announced rather than silent. */}
      {anyMatch ? null : (
        <p role="status" className="factory-linear-project-picker__empty">
          No projects match “{query.trim()}”.
        </p>
      )}
      <div
        id={listboxId}
        role="listbox"
        // Never a Tab stop: focus stays in the search field.
        tabIndex={-1}
        aria-label="Linear projects"
        className="factory-linear-project-picker__list"
        // A press on a row or the scrollbar must not take focus from the
        // search field the keyboard is working in.
        onMouseDown={(event) => event.preventDefault()}
      >
        {groupRuns(visible).map((run) => {
          const rows = run.indexes.map((index) => {
            const option = visible[index];
            const isSelected = option.value === selected?.value;
            const descriptionId = option.description ? `${optionId(index)}-description` : undefined;
            return (
              <div
                key={option.value}
                id={optionId(index)}
                role="option"
                aria-selected={isSelected}
                aria-describedby={descriptionId}
                className={index === cursor ? "select-option is-active" : "select-option"}
                onPointerMove={() => {
                  if (index !== cursor) setActive(index);
                }}
                onClick={() => commit(index)}
              >
                <span aria-hidden="true" className="select-option__check">
                  {isSelected ? <CheckIcon size={12} /> : null}
                </span>
                <span className="select-option__body">
                  <span className="select-option__label">{option.label}</span>
                  {option.description ? (
                    <span aria-hidden="true" className="select-option__description" id={descriptionId}>
                      {option.description}
                    </span>
                  ) : null}
                </span>
              </div>
            );
          });
          if (run.group === undefined) return rows;
          const labelId = `${baseId}-group-${run.indexes[0]}`;
          return (
            <div key={labelId} role="group" aria-labelledby={labelId}>
              <div id={labelId} role="presentation" className="select-group__label">{run.group}</div>
              {rows}
            </div>
          );
        })}
      </div>
    </div>
  ), document.body) : null;

  return (
    <>
      <button
        ref={setTriggerRef}
        type="button"
        role="combobox"
        className={["select-trigger", props.className].filter(Boolean).join(" ")}
        aria-label={props["aria-label"]}
        aria-describedby={props["aria-describedby"]}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        data-value={value}
        disabled={disabled}
        onClick={() => {
          if (open) setOpen(false);
          else openWith("");
        }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span
          className={[
            "select-trigger__value",
            selected === undefined ? "select-trigger__value--placeholder" : undefined,
            selected ? "tooltip-target" : undefined,
          ].filter(Boolean).join(" ")}
          data-tooltip={selected?.label}
        >
          {selected?.label ?? props.placeholder}
        </span>
        <span aria-hidden="true" className="select-trigger__chevron" />
      </button>
      {panel}
    </>
  );
}
