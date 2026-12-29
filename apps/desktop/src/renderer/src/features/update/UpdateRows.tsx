import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore, type FocusEvent } from "react";
import { ProgressStrip } from "../../components/ProgressStrip";
import { CloseIcon } from "../../icons";
import { isFocusVisible } from "../../lib/DataTooltipLayer";
import { ReleaseNotesLink } from "./ReleaseNotesLink";
import {
  STARTS_WORK,
  type UpdateItem,
  type UpdateItemAction,
  type UpdateItemKey,
  type UpdateItemLink,
  type UpdateRow,
  type UpdatesStore,
  type UpdatesView,
} from "./updates-store";

export function useUpdatesView(store: UpdatesStore): UpdatesView {
  return useSyncExternalStore(store.subscribe, store.getView);
}

/**
 * Holds the rows still while the pointer is over the container, or keyboard
 * focus is inside it. Focus a click left behind does not count: the rows would
 * stay frozen until the next click elsewhere.
 */
export function useUpdatesHold(
  store: UpdatesStore,
  containerRef: { readonly current: HTMLElement | null },
): {
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  onFocus: (event: FocusEvent<HTMLElement>) => void;
  onBlur: (event: FocusEvent<HTMLElement>) => void;
} {
  const pointer = useRef(false);
  const focus = useRef(false);
  const focusedRow = useRef<HTMLElement | null>(null);
  const apply = useCallback(() => store.hold(pointer.current || focus.current), [store]);
  // React sends no blur for a control its own commit removes, such as Update
  // all once nothing is left to run. Without this the rows would stay held,
  // and the keyboard on `<body>`. `UpdateRows` places focus first when it
  // knows better, because a child's effects run before its parent's.
  useLayoutEffect(() => {
    if (!focus.current) return;
    const container = containerRef.current;
    const active = document.activeElement;
    if (container?.contains(active)) return;
    if (!active || active === document.body) {
      const next = focusedRow.current?.isConnected
        ? focusedRow.current
        : container?.querySelector<HTMLElement>(".updates-tray__toggle") ?? container;
      next?.focus();
      if (container?.contains(document.activeElement)) return;
    }
    focus.current = false;
    apply();
  });
  // Unmounting under the pointer sends no leave event.
  useEffect(() => () => store.hold(false), [store]);
  return {
    onPointerEnter: () => {
      pointer.current = true;
      apply();
    },
    onPointerLeave: () => {
      pointer.current = false;
      apply();
    },
    onFocus: (event) => {
      focus.current = isFocusVisible(event.target);
      focusedRow.current = event.target.closest<HTMLElement>("[data-update-item]");
      apply();
    },
    onBlur: (event) => {
      if (event.currentTarget.contains(event.relatedTarget)) return;
      focus.current = false;
      apply();
    },
  };
}

type FocusTarget =
  /** The row whose button started work, which is about to lose the button. */
  | { kind: "row"; key: UpdateItemKey }
  /** The row that takes the place of one that left. */
  | { kind: "dismiss"; key: UpdateItemKey };

/** Clears the scroller's edge fade, which paints over its last 24px. */
const REVEAL_MARGIN_PX = 16;

/**
 * Scrolls a row's end into view, where its buttons are. Not `scrollIntoView`,
 * which also scrolls whatever is around the list.
 */
function revealRow(row: HTMLElement | null | undefined): void {
  const scroller = row?.closest<HTMLElement>(".updates-tray__rows, .updates-popover");
  if (!row || !scroller) return;
  const view = scroller.getBoundingClientRect();
  const box = row.getBoundingClientRect();
  const below = box.bottom + REVEAL_MARGIN_PX - view.bottom;
  const above = view.top + REVEAL_MARGIN_PX - box.top;
  if (below > 0) scroller.scrollTop += below;
  else if (above > 0) scroller.scrollTop -= above;
}

/** The rows both hosts list. */
export function UpdateRows(props: {
  id?: string;
  store: UpdatesStore;
  rows: readonly UpdateRow[];
  reveal: UpdatesView["reveal"];
  /** One row on its own: it keeps its strip's frame, and its action the accent. */
  lone: boolean;
}) {
  const { reveal, rows, store } = props;
  const listRef = useRef<HTMLUListElement>(null);
  const pending = useRef<FocusTarget | undefined>(undefined);
  const revealed = useRef<{ reveal: UpdatesView["reveal"] } | undefined>(undefined);

  const rowElement = (key: UpdateItemKey): HTMLElement | null | undefined =>
    listRef.current?.querySelector<HTMLElement>(`[data-update-item="${key}"]`);
  const holdsFocus = (key: UpdateItemKey): boolean =>
    rowElement(key)?.contains(document.activeElement) === true;

  // Runs after every commit, because the button leaves in a later one than
  // the click: the producer has to publish its run first.
  useLayoutEffect(() => {
    const target = pending.current;
    if (!target) return;
    const active = document.activeElement;
    if (active && active !== document.body) {
      if (target.kind === "dismiss" || !holdsFocus(target.key)) pending.current = undefined;
      return;
    }
    pending.current = undefined;
    if (target.kind === "row") {
      rowElement(target.key)?.focus();
      return;
    }
    const row = rowElement(target.key);
    (row?.querySelector<HTMLElement>("[data-update-dismiss]:not(:disabled)") ?? row)?.focus();
  });

  // A failure below the fold would leave its Try again unseen, so the list
  // opens at one, and scrolls to the row the store names after that.
  useLayoutEffect(() => {
    const opening = revealed.current === undefined;
    if (revealed.current && revealed.current.reveal === reveal) return;
    revealed.current = { reveal };
    const key = opening ? rows.find((row) => row.item.state === "failed")?.item.key : reveal?.key;
    if (key !== undefined) revealRow(rowElement(key));
  });

  const leave = (key: UpdateItemKey, act: (key: UpdateItemKey) => void) => {
    if (holdsFocus(key)) {
      const index = rows.findIndex((row) => row.item.key === key);
      const neighbor = (rows[index - 1] ?? rows[index + 1])?.item.key;
      if (neighbor === undefined) focusWithoutUpdates();
      else pending.current = { kind: "dismiss", key: neighbor };
    }
    act(key);
  };

  return (
    <ul className="update-rows" id={props.id} ref={listRef}>
      {rows.map((row) => (
        <UpdateRowView
          key={row.item.key}
          row={row}
          lone={props.lone}
          onAction={(action) => {
            if (STARTS_WORK.has(action.kind) && holdsFocus(row.item.key)) {
              pending.current = { kind: "row", key: row.item.key };
            }
            store.press(row.item.key, action);
          }}
          onDismiss={() => leave(row.item.key, store.dismiss)}
          onSnooze={() => leave(row.item.key, store.snooze)}
        />
      ))}
    </ul>
  );
}

/** Best first. One selector list would match in document order instead. */
const FOCUS_WITHOUT_UPDATES = [
  ".thread-row__open[aria-current='true']",
  ".thread-row__open",
  ".composer [contenteditable='true']",
  // Where the shell rests focus. Thread search has no composer, and a hidden
  // sidebar no thread rows.
  ".app-main",
];

/** Somewhere useful, so a keyboard user is not left on `<body>`. */
function focusWithoutUpdates(): void {
  for (const selector of FOCUS_WITHOUT_UPDATES) {
    const target = document.querySelector<HTMLElement>(selector);
    target?.focus();
    // Focus does not land on a control in a hidden sidebar.
    if (target && document.activeElement === target) return;
  }
}

function UpdateRowView(props: {
  row: UpdateRow;
  lone: boolean;
  onAction: (action: UpdateItemAction) => void;
  onDismiss: () => void;
  onSnooze: () => void;
}) {
  const { item, withdrawn } = props.row;
  const shared = {
    "aria-label": `${item.product} update`,
    "data-state": item.state,
    "data-update-item": item.key,
    // Takes focus when its button is replaced by a run, never by Tab.
    tabIndex: -1,
  };
  if (item.strip) {
    const actions = (
      <StripActions item={item} withdrawn={withdrawn} lone={props.lone} onAction={props.onAction} onDismiss={props.onDismiss} />
    );
    return (
      <li {...shared} className={`update-row update-row--strip${props.lone ? " update-row--lone" : ""}`}>
        <ProgressStrip {...item.strip} flat={!props.lone} testId={`update-strip-${item.key}`}>
          {actions}
        </ProgressStrip>
      </li>
    );
  }
  const { action } = item;
  return (
    <li {...shared} className="update-row">
      <UpdateMark tone={item.warning ? "warning" : "offer"} />
      <div className="update-row__text">
        <span className="update-row__title tooltip-target" data-tooltip={item.title} data-tooltip-clip="" data-tooltip-if-clipped="">
          {item.title}
        </span>
        {item.fact || item.link ? (
          <span className="update-row__fact">
            {item.fact}
            {item.fact && item.link ? " · " : null}
            {item.link ? <RowLink item={item} link={item.link} onSnooze={props.onSnooze} /> : null}
          </span>
        ) : null}
      </div>
      {action ? (
        <button
          className={`update-row__action tooltip-target${props.lone ? " is-accent" : ""}`}
          type="button"
          aria-label={action.name}
          data-tooltip={action.detail}
          disabled={action.disabled}
          // Its offer is gone, but the row holds still under the pointer.
          aria-disabled={withdrawn || undefined}
          onClick={() => {
            if (!withdrawn) props.onAction(action);
          }}
        >
          {action.label}
        </button>
      ) : null}
      {/* The last column is Dismiss or nothing, in every state: a second click
          in the same spot can never start an update or restart the app. */}
      {item.dismiss ? (
        <button
          className="update-row__dismiss"
          type="button"
          aria-label={`Dismiss ${item.product} update`}
          data-update-dismiss=""
          onClick={props.onDismiss}
        >
          <CloseIcon size={12} aria-hidden="true" />
        </button>
      ) : <span aria-hidden="true" className="update-row__dismiss-space" />}
    </li>
  );
}

function RowLink(props: { item: UpdateItem; link: UpdateItemLink; onSnooze: () => void }) {
  const { item, link } = props;
  if (link.kind === "release-notes") {
    return (
      <ReleaseNotesLink
        ariaLabel={`Release notes for ${item.product}`}
        className="update-row__link"
        url={link.url}
      />
    );
  }
  return (
    <button
      className="update-row__link"
      type="button"
      aria-label={link.kind === "snooze" ? link.name : `Settings for ${item.product}`}
      onClick={link.kind === "snooze" ? props.onSnooze : link.run}
    >
      {link.kind === "snooze" ? link.label : "Settings"}
    </button>
  );
}

/**
 * Under the strip, with the way out last. A run holds Dismiss's space, so its
 * result does not move the row.
 */
function StripActions(props: {
  item: UpdateItem;
  withdrawn: boolean;
  lone: boolean;
  onAction: (action: UpdateItemAction) => void;
  onDismiss: () => void;
}) {
  const { action, cancel, dismiss, link, product } = props.item;
  return (
    <div className="update-row__strip-actions">
      {link?.kind === "release-notes" ? (
        <ReleaseNotesLink
          ariaLabel={`Release notes for ${product}`}
          className="update-row__link update-row__notes"
          url={link.url}
        />
      ) : null}
      {action ? (
        <button
          className={`update-row__action tooltip-target${props.lone ? " is-accent" : ""}`}
          type="button"
          aria-label={action.name}
          data-tooltip={action.detail}
          aria-disabled={props.withdrawn || undefined}
          onClick={() => {
            if (!props.withdrawn) props.onAction(action);
          }}
        >
          {action.label}
        </button>
      ) : null}
      {cancel ? (
        <button className="update-row__action" type="button" disabled={cancel.disabled} onClick={cancel.run}>
          {cancel.label}
        </button>
      ) : (
        <button
          className={`update-row__action${dismiss ? "" : " update-row__action--reserved"}`}
          type="button"
          aria-hidden={dismiss ? undefined : true}
          aria-label={`Dismiss ${product} update`}
          data-update-dismiss=""
          disabled={!dismiss}
          tabIndex={dismiss ? undefined : -1}
          onClick={props.onDismiss}
        >
          Dismiss
        </button>
      )}
    </div>
  );
}

export function UpdateMark(props: { tone: "offer" | "warning" | "error" }) {
  return (
    <span aria-hidden="true" className="update-row__mark">
      <span className={`update-row__dot is-${props.tone}`} />
    </span>
  );
}
