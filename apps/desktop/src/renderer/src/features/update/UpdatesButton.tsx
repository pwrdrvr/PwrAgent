import { useEffect, useId, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { PackageIcon } from "../../icons";
import { useAnchoredPopover } from "../../lib/useAnchoredPopover";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import { UpdateRows, useUpdatesHold, useUpdatesView } from "./UpdateRows";
import { UpdateAllButton } from "./UpdatesTray";
import { updatesSummary, type UpdatesStore } from "./updates-store";

/**
 * The Updates tray's rows, for a window whose sidebar is hidden. It shows only
 * while there is something to update; the app shell mounts it only while the
 * tray cannot be seen, so an update never has two homes.
 */
export function UpdatesButton(props: { store: UpdatesStore }): ReactElement | null {
  const { store } = props;
  const { rows } = useUpdatesView(store);
  const headingId = useId();
  const tooltip = useViewportTooltip({ className: "viewport-tooltip" });
  const { open, setOpen, triggerRef, surfaceRef, position } = useAnchoredPopover(rows.length > 0);
  if (rows.length === 0) return null;
  const summary = updatesSummary(rows);
  const offers = rows.every((row) => row.item.state === "offer");
  const failed = summary.tone === "error";
  const running = rows.some((row) => row.item.state === "running");
  // Both say the count the badge shows (WCAG 2.5.3).
  const label = offers
    ? `Updates, ${rows.length} available`
    : `Updates, ${rows.length} listed${failed || running ? `, ${summary.title}` : ""}`;
  return (
    <span className="agent-notifications">
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={`sidebar__icon-button agent-notifications-button${open ? " is-active" : ""}`}
        data-testid="updates-button"
        onBlur={tooltip.hide}
        onClick={() => {
          tooltip.hide();
          setOpen((current) => !current);
        }}
        onFocus={(event) => tooltip.show(event.currentTarget, label)}
        onMouseEnter={(event) => tooltip.show(event.currentTarget, label)}
        onMouseLeave={tooltip.hide}
      >
        <PackageIcon size={16} strokeWidth={1.5} aria-hidden="true" />
        <span aria-hidden="true" className={`agent-notifications__count${failed ? " is-error" : ""}`}>
          {rows.length}
        </span>
      </button>
      {tooltip.tooltipNode}
      {open ? createPortal(
        <UpdatesPopover headingId={headingId} position={position} store={store} surfaceRef={surfaceRef} />,
        document.body,
      ) : null}
    </span>
  );
}

function UpdatesPopover(props: {
  headingId: string;
  position: React.CSSProperties | undefined;
  store: UpdatesStore;
  surfaceRef: React.RefObject<HTMLDivElement | null>;
}) {
  const { store } = props;
  const { reveal, rows } = useUpdatesView(store);
  const hold = useUpdatesHold(store, props.surfaceRef);
  // The toast stack may still sit where it cleared the tray, over this list.
  useEffect(() => store.opened(), [store]);
  return (
    <div
      ref={props.surfaceRef}
      role="dialog"
      aria-labelledby={props.headingId}
      className="agent-notifications__popover updates-popover"
      data-testid="updates-popover"
      style={props.position}
      tabIndex={-1}
      {...hold}
    >
      <div className="agent-notifications__head">
        <h2 id={props.headingId}>Updates</h2>
        <UpdateAllButton rows={rows} store={store} />
      </div>
      <UpdateRows lone={false} reveal={reveal} rows={rows} store={store} />
    </div>
  );
}
