import { useCallback, useId, useSyncExternalStore } from "react";
import { ChevronUpIcon } from "../../icons";
import { UpdateMark, UpdateRows, useUpdatesHold, useUpdatesView } from "./UpdateRows";
import { updateAllCopy, updatesSummary, type UpdateRow, type UpdatesStore } from "./updates-store";

/**
 * The sidebar's foot: every update nobody asked for, and every run and result.
 * One item is one row. Two or more sit behind a summary row pinned at the
 * bottom, and open above it, so the control just clicked never moves.
 */
export function UpdatesTray(props: { store: UpdatesStore }) {
  const { rows } = useUpdatesView(props.store);
  // Mounted only with rows, so its hold ends with it.
  return rows.length > 0 ? <Tray store={props.store} /> : null;
}

function Tray(props: { store: UpdatesStore }) {
  const { store } = props;
  const { reveal, rows, summary, open } = useUpdatesView(store);
  const listId = useId();
  const trayRef = useCallback((element: HTMLDivElement | null) => {
    store.trayRef.current = element;
  }, [store]);
  const hold = useUpdatesHold(store, store.trayRef);
  const lone = !summary;
  return (
    <div
      ref={trayRef}
      aria-label="Updates"
      className={`updates-tray${lone && rows[0]?.item.strip ? " updates-tray--strip" : ""}`}
      data-testid="updates-tray"
      role="group"
      {...hold}
    >
      {lone || open ? (
        <div className="updates-tray__rows">
          <UpdateRows id={listId} lone={lone} reveal={reveal} rows={rows} store={store} />
        </div>
      ) : null}
      {summary ? (
        <SummaryRow
          listId={listId}
          open={open}
          rows={rows}
          store={store}
        />
      ) : null}
    </div>
  );
}

function SummaryRow(props: {
  listId: string;
  open: boolean;
  rows: readonly UpdateRow[];
  store: UpdatesStore;
}) {
  const { open, rows, store } = props;
  const summary = updatesSummary(rows);
  const textId = useId();
  return (
    <div className="updates-tray__summary">
      {/* The whole row toggles. The text is drawn over it, and Update all is a
          button of its own above both. */}
      <button
        className="updates-tray__toggle"
        type="button"
        aria-controls={open ? props.listId : undefined}
        aria-expanded={open}
        aria-labelledby={textId}
        onClick={store.toggle}
      />
      <UpdateMark tone={summary.tone} />
      <div className="update-row__text" id={textId}>
        <span className="update-row__title">{summary.title}</span>{" "}
        <span className="updates-tray__names">{summary.names}</span>
      </div>
      <UpdateAllButton rows={rows} store={store} />
      <span aria-hidden="true" className={`updates-tray__chevron${open ? " is-open" : ""}`}>
        <ChevronUpIcon size={14} />
      </span>
    </div>
  );
}

export function UpdateAllButton(props: { rows: readonly UpdateRow[]; store: UpdatesStore }) {
  const copy = updateAllCopy(props.rows);
  if (!copy) return null;
  return (
    <button
      className="update-row__action is-accent tooltip-target"
      type="button"
      aria-label={copy.name}
      data-tooltip={copy.detail}
      onClick={props.store.updateAll}
    >
      Update all
    </button>
  );
}

/**
 * Says each arrival, success and failure once. It lives in the app shell, not
 * the tray, so it speaks with the sidebar hidden or covered by Settings.
 */
export function UpdatesAnnouncer(props: { store: UpdatesStore }) {
  const announcements = useSyncExternalStore(props.store.subscribe, props.store.getAnnouncements);
  return (
    <div aria-live="polite" className="updates-announcer">
      {announcements.map((announcement) => (
        <p key={announcement.id}>{announcement.text}</p>
      ))}
    </div>
  );
}
