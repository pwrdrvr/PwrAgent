import { useCallback, useId, useRef, useState, type ReactNode } from "react";
import type { DesktopApi } from "../../lib/desktop-api";
import { copyText } from "../../lib/copy-text";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useDismissOnOutsidePointer } from "../../lib/useDismissOnOutsidePointer";
import {
  ArrowLeftToLineIcon,
  ArrowRightToLineIcon,
  ChevronRightIcon,
  PlugIcon,
  PopoutIcon,
  ServerIcon,
} from "../../icons";
import { DetailsRowMenu, type DetailsRowMenuEntry } from "../thread-detail/context-panels/DetailsRowMenu";
import { DetailsSection } from "../thread-detail/context-panels/DetailsSection";
import {
  summarizeThreadPorts,
  useThreadPortsSnapshot,
  type ThreadPortEntry,
  type ThreadPortRow,
  type ThreadPortsStore,
  type ThreadPortsSummary,
} from "./thread-ports";
import "./thread-ports.css";

export const THREAD_PORTS_BUTTON_ID = "thread-ports-button";
export const MOVE_PORTS_TO_SIDEBAR_LABEL = "Move to sidebar";
export const SHOW_PORTS_IN_HEADER_LABEL = "Show in header";
const LIFETIME_NOTE = "Forwarding stops when you choose Stop Forwarding or close this window.";

export type ThreadPortsView = {
  store: ThreadPortsStore;
  /** The machine that runs the thread, when it is not this one. */
  ownerLabel?: string;
  desktopApi?: Pick<DesktopApi, "copyText">;
  onOpenFederationSettings?: () => void;
};

/** "2 servers, forwarding", for the control's name and its tooltip. */
export function describeThreadPorts({ rows, live }: ThreadPortsSummary): string {
  const count = rows.length === 0 ? "no servers running" : `${rows.length} server${rows.length === 1 ? "" : "s"}`;
  return live ? `${count}, forwarding` : count;
}

/** The header's Ports button and its popover. Nothing until the thread has a server. */
export function ThreadPortsControl(props: ThreadPortsView & { onMoveToSidebar: () => void }) {
  const summary = summarizeThreadPorts(useThreadPortsSnapshot(props.store));
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popover = useRef<HTMLDivElement>(null);
  // A row's menu is portaled out of the popover, so a press in it is not a press outside.
  const rowMenuOpen = useRef(false);
  const id = useId();
  const close = useCallback(() => setOpen(false), []);
  const dismiss = useCallback(() => { if (!rowMenuOpen.current) setOpen(false); }, []);
  useDismissableLayer({ open, onDismiss: close, surfaceRef: popover, triggerRef: trigger });
  useDismissOnOutsidePointer(open, root, dismiss);
  if (!summary.visible) return null;
  const count = summary.rows.length;
  return (
    <div ref={root} className="thread-ports-control">
      <button
        ref={trigger}
        id={THREAD_PORTS_BUTTON_ID}
        type="button"
        className={`thread-ports-control__button tooltip-target${open ? " is-open" : ""}${summary.live ? " is-live" : ""}`}
        aria-label={count ? `${describeThreadPorts(summary)}, Ports` : "Ports, no servers running"}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        data-tooltip={open ? undefined : `Ports: ${describeThreadPorts(summary)}`}
        onClick={() => setOpen(!open)}
      >
        <PlugIcon size={14} aria-hidden="true" />
        {count ? <span>{count}</span> : null}
      </button>
      {open ? (
        <div ref={popover} id={id} className="thread-ports-control__popover" role="dialog" aria-label="Ports">
          <div className="thread-ports-control__body">
            <ThreadPortsList {...props} onRowMenuOpenChange={(value) => { rowMenuOpen.current = value; }} />
          </div>
          <button
            type="button"
            className="thread-ports-control__move"
            onClick={() => {
              close();
              props.onMoveToSidebar();
            }}
          >
            <ArrowRightToLineIcon size={13} aria-hidden="true" />
            {MOVE_PORTS_TO_SIDEBAR_LABEL}
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** The rail's Ports tab. */
export function ThreadPortsPanel(props: ThreadPortsView & {
  onShowInHeader: () => void;
  onRowMenuOpenChange?: (open: boolean) => void;
}) {
  return (
    <ThreadPortsList
      {...props}
      action={(
        <button
          type="button"
          className="edits-panel__dock-toggle tooltip-target"
          aria-label={SHOW_PORTS_IN_HEADER_LABEL}
          data-tooltip={SHOW_PORTS_IN_HEADER_LABEL}
          onClick={props.onShowInHeader}
        >
          <ArrowLeftToLineIcon size={14} aria-hidden="true" />
        </button>
      )}
    />
  );
}

function ThreadPortsList(props: ThreadPortsView & {
  action?: ReactNode;
  onRowMenuOpenChange?: (open: boolean) => void;
}) {
  const { store } = props;
  const snapshot = useThreadPortsSnapshot(store);
  const { rows, shortLived } = summarizeThreadPorts(snapshot);
  const [showShortLived, setShowShortLived] = useState(false);
  const foldId = useId();
  const owner = props.ownerLabel ?? snapshot.services[0]?.ownerInstanceId ?? "the owning machine";
  const blocked = snapshot.forwarding === "blocked";
  const { actionError } = snapshot;
  const failedRow = actionError
    ? [...rows, ...(showShortLived ? shortLived : [])].find((row) => row.ports.some(({ port }) => port === actionError.port))
    : undefined;
  const renderRow = (row: ThreadPortRow) => (
    <PortRow
      key={row.key}
      row={row}
      store={store}
      owner={owner}
      readOnly={store.remote && blocked}
      busy={snapshot.busy}
      error={row === failedRow ? actionError?.message : undefined}
      desktopApi={props.desktopApi}
      onMenuOpenChange={props.onRowMenuOpenChange}
    />
  );
  return (
    <div className="thread-ports">
      <DetailsSection title={store.remote ? `Ports on ${owner}` : "Ports"} action={props.action}>
        <div className="thread-ports__content">
          {snapshot.error ? <p className="thread-ports__alert" role="alert">{snapshot.error}</p> : null}
          {actionError && !failedRow ? <p className="thread-ports__alert" role="alert">{actionError.message}</p> : null}
          {store.remote && blocked ? (
            <p className="thread-ports__notice">{owner} doesn’t allow port forwarding.</p>
          ) : null}
          {!store.remote && blocked && snapshot.services.length ? (
            <p className="thread-ports__notice">
              Other machines can see these ports but can’t forward them.
              {props.onOpenFederationSettings ? (
                <button type="button" onClick={props.onOpenFederationSettings}>Federation Settings</button>
              ) : null}
            </p>
          ) : null}
          {rows.length ? <ul className="details-rows">{rows.map(renderRow)}</ul> : null}
          {!rows.length && !snapshot.error ? <p className="thread-ports__empty">No servers running.</p> : null}
          {shortLived.length ? (
            <>
              <button
                type="button"
                className="thread-ports__fold"
                aria-expanded={showShortLived}
                aria-controls={showShortLived ? foldId : undefined}
                onClick={() => setShowShortLived(!showShortLived)}
              >
                <ChevronRightIcon size={12} aria-hidden="true" className={showShortLived ? "is-open" : undefined} />
                <span>Short-lived</span>
                <span className="details-row__meta">{shortLived.length}</span>
              </button>
              {showShortLived ? <ul id={foldId} className="details-rows">{shortLived.map(renderRow)}</ul> : null}
            </>
          ) : null}
        </div>
      </DetailsSection>
    </div>
  );
}

const isWeb = ({ protocol }: ThreadPortEntry): boolean => protocol !== "tcp";

/** Opens a port where this machine can reach it, forwarding it first when another machine runs it. */
function openPort(store: ThreadPortsStore, { port, protocol, service, forward }: ThreadPortEntry): void {
  if (service && forward?.url) {
    void store.act(port, { action: "open", serviceId: service.serviceId, forwardId: forward.forwardId });
  } else if (protocol !== "tcp") {
    void store.act(port, { action: "open_link", url: `${protocol}://localhost:${port}/` });
  }
}

function PortRow({ row, store, owner, readOnly, busy, error, desktopApi, onMenuOpenChange }: {
  row: ThreadPortRow;
  store: ThreadPortsStore;
  owner: string;
  readOnly: boolean;
  busy: boolean;
  error?: string;
  desktopApi?: Pick<DesktopApi, "copyText">;
  onMenuOpenChange?: (open: boolean) => void;
}) {
  const [copyFailed, setCopyFailed] = useState(false);
  const forwards = row.ports.flatMap(({ forward }) => forward ? [forward] : []);
  const peers = [...new Set(row.ports.flatMap(({ inUseBy }) => inUseBy))];
  const problem = error ?? forwards.find((forward) => forward.error)?.error ?? (copyFailed ? "Could not copy the address." : undefined);
  const copy = (address: string): void => {
    setCopyFailed(false);
    copyText(address, desktopApi).catch(() => setCopyFailed(true));
  };
  return (
    <li className="details-row thread-ports__row">
      <ServerIcon className="details-row__icon" size={14} aria-hidden="true" />
      <span className="details-row__text thread-ports__text">
        <span className="details-row__title">{row.name}</span>
        {forwards.length ? (
          <span className="thread-ports__subtitle is-live tooltip-target" data-tooltip={LIFETIME_NOTE}>
            Forwarded to {forwards.map(({ localPort }) => `127.0.0.1:${localPort}`).join(", ")}
          </span>
        ) : peers.length ? (
          <span className="thread-ports__subtitle is-live">In use by {peers.join(", ")}</span>
        ) : row.description ? (
          <span className="thread-ports__subtitle">{row.description}</span>
        ) : null}
        {problem ? <span className="thread-ports__alert" role="alert">{problem}</span> : null}
      </span>
      <span className="thread-ports__ports">
        {row.ports.map((entry) => (
          <PortButton key={entry.port} entry={entry} store={store} owner={owner} readOnly={readOnly} busy={busy} />
        ))}
      </span>
      {readOnly ? null : (
        <DetailsRowMenu
          label={`More actions for ${row.name}`}
          entries={portRowMenu(row, store, busy, copy)}
          onOpenChange={onMenuOpenChange}
        />
      )}
    </li>
  );
}

function PortButton({ entry, store, owner, readOnly, busy }: {
  entry: ThreadPortEntry;
  store: ThreadPortsStore;
  owner: string;
  readOnly: boolean;
  busy: boolean;
}) {
  const { port, service, forward } = entry;
  const forwards = store.remote && service !== undefined && !forward;
  // A TCP port has nothing to open. Another machine's can still be brought here.
  const action = isWeb(entry) ? "Open in Browser" : forwards ? "Forward Port" : undefined;
  const className = `thread-ports__port${forward || entry.inUseBy.length ? " is-live" : ""}`;
  if (readOnly || !action) return <span className={className}>:{port}</span>;
  return (
    <button
      type="button"
      className={`${className} tooltip-target`}
      aria-label={`:${port} ${action}`}
      data-tooltip={store.remote && !forward
        ? `Forward from ${owner} to this machine${isWeb(entry) ? " and open in browser" : ""}`
        : `Open ${addressOf(entry)} in browser`}
      aria-disabled={busy || undefined}
      onClick={() => {
        if (isWeb(entry)) openPort(store, entry);
        else if (service) void store.act(port, { action: "connect", serviceId: service.serviceId });
      }}
    >
      :{port}
      {isWeb(entry) ? <PopoutIcon size={11} aria-hidden="true" /> : null}
    </button>
  );
}

/** Where this machine reaches the port. */
function addressOf({ port, forward }: ThreadPortEntry): string {
  return forward ? `127.0.0.1:${forward.localPort}` : `localhost:${port}`;
}

function portRowMenu(
  row: ThreadPortRow,
  store: ThreadPortsStore,
  busy: boolean,
  copy: (address: string) => void,
): DetailsRowMenuEntry[] {
  const entries: DetailsRowMenuEntry[] = [];
  for (const entry of row.ports) {
    const { port, service, forward } = entry;
    const item = (name: string, label: string, onSelect: () => void, detail?: string, needsOwner = true): void => {
      entries.push({ kind: "item", key: `${name}:${port}`, label, detail, disabled: needsOwner && busy, onSelect });
    };
    if (row.ports.length > 1) entries.push({ kind: "heading", key: `port:${port}`, label: `Port ${port}` });
    if (isWeb(entry)) item("open", "Open in Browser", () => openPort(store, entry));
    if (store.remote && service && !forward) {
      item("forward", "Forward Port", () => { void store.act(port, { action: "connect", serviceId: service.serviceId }); });
    }
    // Another machine's localhost is no address here until the port is forwarded.
    if (!store.remote || forward) {
      const address = addressOf(entry);
      item("copy", "Copy Address", () => copy(address), address, false);
    }
    if (service && forward) {
      item("disconnect", "Stop Forwarding", () => {
        void store.act(port, { action: "disconnect", serviceId: service.serviceId, forwardId: forward.forwardId });
      });
    }
    if (service) {
      item("remove", "Remove Advertisement", () => { void store.act(port, { action: "remove", serviceId: service.serviceId }); });
    }
  }
  const { server } = row;
  if (server) {
    entries.push({ kind: "separator", key: "separator" }, {
      kind: "item",
      key: "stop",
      label: "Stop Server",
      danger: true,
      disabled: busy,
      onSelect: () => { void store.act(server.port, { action: "stop_server", serverId: server.serverId, port: server.port }); },
    });
  }
  return entries;
}
