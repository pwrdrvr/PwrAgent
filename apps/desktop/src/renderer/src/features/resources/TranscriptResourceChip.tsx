import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { AppServerBackendKind, AppServerThreadMessageEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { TranscriptResourceCheckout } from "@pwragent/shared/contracts/thread-system-messages";
import type { ResourceAllocation, ResourceAuthority, ResourceDomain } from "@pwragent/shared/contracts/resource-checkouts";
import type { DesktopApi } from "../../lib/desktop-api";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useDismissOnOutsidePointer } from "../../lib/useDismissOnOutsidePointer";
import { CheckIcon, CopyIcon, PopoutIcon } from "../../icons";
import { copyText } from "../../lib/copy-text";
import { useTodoFactMenuPlacement } from "../thread-todos/TodoFactMenu";
import { formatTranscriptTime } from "../../lib/transcript-time";
import { useTranscriptResourceSnapshot } from "./transcript-resource-context";
import { effectiveCondition, formatDeadline, formatDuration, presentCondition } from "./resource-view-model";
import "./transcript-resource-chip.css";

type CheckoutApi = Pick<DesktopApi, "readResourceCheckouts" | "openResourceCheckoutsWindow">;

type ChipProps = {
  checkout: TranscriptResourceCheckout;
  failed: boolean;
  message?: AppServerThreadMessageEntry;
  /** Omitted when the thread's owner is a peer: Resources shows only this machine. */
  api?: CheckoutApi;
  /** The peer that owns the thread, when it is remote. */
  ownerLabel?: string;
  threadId: string;
  backend?: AppServerBackendKind;
};

type Mark = "held" | "releasing" | "released" | "failed" | "unknown";

/** What the live snapshot says about the recorded grant. Never read the message for this. */
type LiveGrant =
  | { kind: "remote" }
  | { kind: "unrecorded" }
  | { kind: "unwired" }
  | { kind: "loading" }
  | { kind: "unreadable" }
  | { kind: "unlisted" }
  | { kind: "unavailable"; label: string }
  | { kind: "held"; allocation: ResourceAllocation; relation: "recorded" | "newer" | "other"; observedAt: number }
  | { kind: "releasing"; allocation: ResourceAllocation }
  | { kind: "recovery"; allocation: ResourceAllocation }
  | { kind: "ended"; label: string; available: boolean; queued: number };

const COPIED_MS = 1500;

function middle(value: string, max: number): string {
  if (value.length <= max) return value;
  const tail = Math.floor((max - 1) / 2);
  return `${value.slice(0, max - 1 - tail)}…${value.slice(-tail)}`;
}

const MACHINE_DISPLAY_NAME = "This machine";

/**
 * The name to show. A message's own name wins; older (1.6.9) messages carry
 * only the canonical id, so a resolved resource names them instead. The
 * built-in machine CPU pool is called "This machine" in Resources, which
 * reads wrongly in a transcript, so it names the machine.
 */
function resourceName(checkout: TranscriptResourceCheckout, resource: ResourceDomain | undefined, instanceLabel: string | undefined) {
  const generic = checkout.name === checkout.resourceId || checkout.name === MACHINE_DISPLAY_NAME;
  if (!generic || !resource) return checkout.name;
  const machineCpu = resource.displayName === MACHINE_DISPLAY_NAME
    && resource.canonicalKey.startsWith("machine:") && resource.canonicalKey.endsWith(":cpu");
  if (!machineCpu) return resource.displayName;
  return instanceLabel ? `Machine CPU · ${instanceLabel}` : "Machine CPU";
}

function liveGrant(params: {
  checkout: TranscriptResourceCheckout;
  remote: boolean;
  readable: boolean;
  recordedAllocation?: ResourceAllocation;
  threadAllocation?: ResourceAllocation;
  status: string;
  observedAt?: number;
  resource?: ResourceDomain;
  authority?: ResourceAuthority;
}): LiveGrant {
  const { checkout, resource } = params;
  if (params.remote) return { kind: "remote" };
  if (!checkout.resourceId) return { kind: "unrecorded" };
  if (!params.readable) return { kind: "unwired" };
  if (params.observedAt === undefined) return params.status === "error" ? { kind: "unreadable" } : { kind: "loading" };
  if (!resource) return { kind: "unlisted" };
  const condition = effectiveCondition(resource, params.authority);
  const label = presentCondition(condition).label;
  if (
    params.authority?.status !== "reachable"
    || condition === "ownership_unresolved"
    || condition === "unreachable"
    || condition === "pending_registration"
  ) {
    return { kind: "unavailable", label };
  }
  const recorded = checkout.allocation;
  const candidate = params.recordedAllocation;
  const same = candidate && recorded && candidate.generation === recorded.generation && candidate.authorityEpoch === recorded.epoch
    ? candidate : undefined;
  const mine = same ?? params.threadAllocation;
  if (mine?.lastKnown) return { kind: "unavailable", label };
  if (mine) {
    switch (mine.state) {
      case "draining":
        if (same) return { kind: "releasing", allocation: same };
        break;
      case "recovery_required":
        if (same) return { kind: "recovery", allocation: same };
        break;
      default:
        return {
          kind: "held", allocation: mine, observedAt: params.observedAt,
          relation: same ? "recorded" : recorded && (mine.authorityEpoch > recorded.epoch
            || mine.authorityEpoch === recorded.epoch && mine.generation > recorded.generation) ? "newer" : "other",
        };
    }
  }
  return { kind: "ended", label, available: condition === "available", queued: resource.queue.length };
}

function markOf(live: LiveGrant, failed: boolean): Mark {
  // A lost checkout keeps its diamond: the chip records what happened.
  if (failed) return "failed";
  switch (live.kind) {
    case "held": return live.relation === "recorded" ? "held" : "released";
    case "releasing": return "releasing";
    case "recovery": return "failed";
    case "ended": return "released";
    default: return "unknown";
  }
}

const MARK_WORDS: Record<Mark, string> = {
  held: "held",
  releasing: "releasing",
  released: "released",
  failed: "failed",
  unknown: "status unknown",
};

export function TranscriptResourceChip(props: ChipProps) {
  const { checkout, failed } = props;
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  // A peer owns the thread only when it names one; a local window without the
  // checkout API is a different state and says so.
  const remote = props.ownerLabel !== undefined;
  const readable = Boolean(props.api?.readResourceCheckouts);
  const state = useTranscriptResourceSnapshot(checkout, open, remote || !readable, props.message);
  const snapshot = state.status === "ready" ? state.snapshot : undefined;
  const live = liveGrant({
    checkout,
    remote,
    readable,
    recordedAllocation: checkout.allocation && state.grants?.byId.get(checkout.allocation.id),
    threadAllocation: state.grants?.forThread(props.backend, props.threadId),
    status: state.status,
    observedAt: snapshot?.observedAt,
    resource: state.resource,
    authority: state.authority,
  });
  const name = resourceName(checkout, state.resource, snapshot?.viewer.instanceLabel);
  const staleAt = state.status === "ready" && state.failedRevision !== undefined ? state.snapshot.observedAt : undefined;
  const mark = staleAt !== undefined && !failed ? "unknown" : markOf(live, failed);
  const close = useCallback(() => setOpen(false), []);
  const dismiss = useCallback(() => { setOpen(false); trigger.current?.focus(); }, []);
  useDismissableLayer({ open, surfaceRef: surface, triggerRef: trigger, onDismiss: dismiss, tabThrough: true });
  useDismissOnOutsidePointer(open, surface, dismiss, trigger);
  const position = useTodoFactMenuPlacement({ open, triggerRef: trigger, menuRef: surface, width: 340, boundarySelector: ".transcript-list" });
  useLayoutEffect(() => {
    // Introduce the labelled details before Tab reaches the first copy button.
    if (open) surface.current?.focus({ preventScroll: true });
  }, [open]);
  const isId = name === checkout.resourceId;

  return <>
    <button type="button" ref={trigger} className="transcript-resource-chip tooltip-target"
      // Visible text leads the name (label in name); the state follows it.
      aria-label={`${name}, resource ${MARK_WORDS[mark]}`}
      data-tooltip={isId ? name : undefined}
      aria-haspopup="dialog" aria-expanded={open} aria-controls={open ? id : undefined}
      onClick={() => setOpen(!open)}>
      <span aria-hidden="true" className={`trc-mark trc-mark--${mark}`} />
      <span aria-hidden="true" className={`transcript-resource-chip__label${isId ? " transcript-resource-chip__label--id" : ""}`}>
        {isId ? middle(name, 24) : name}
      </span>
      <span aria-hidden="true" className="transcript-resource-chip__caret" />
    </button>
    {open ? createPortal(
      <div ref={surface} id={id} role="dialog" aria-labelledby={`${id}-name`} tabIndex={-1}
        className="transcript-resource-popover" style={position}
        onBlur={(event) => {
          if (event.relatedTarget && event.relatedTarget !== trigger.current && !surface.current?.contains(event.relatedTarget)) close();
        }}>
        <CheckoutDetails {...props} name={name} live={live} staleAt={staleAt} resource={state.resource} headingId={`${id}-name`} onOpened={dismiss} />
      </div>, document.body,
    ) : null}
  </>;
}

function CheckoutFact({ label, value, onCopied }: { label: string; value: string; onCopied: (text: string) => void }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return <>
    <dt>{label}</dt>
    <dd>
      <span className="transcript-resource-popover__value" title={value}>{middle(value, 28)}</span>
      <button className="transcript-resource-popover__copy tooltip-target" data-tooltip={value} type="button" data-copied={copied}
        aria-label={`Copy ${label.toLowerCase()}`}
        onClick={() => void copyText(value).then(
          () => { setCopied(true); onCopied(`Copied ${label.toLowerCase()}`); },
          () => { setCopied(false); onCopied(`Couldn’t copy ${label.toLowerCase()}`); },
        )}>
        {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
      </button>
    </dd>
  </>;
}

function LiveState({ live, resource, failed }: { live: LiveGrant; resource?: ResourceDomain; failed: boolean }) {
  const note = (text: string, error = false) =>
    <p className={`transcript-resource-popover__note${error ? " transcript-resource-popover__note--error" : ""}`}>{text}</p>;
  const units = (allocation: ResourceAllocation) => allocation.units !== undefined && resource?.sharing.mode === "counted"
    ? <small>· {allocation.units} {resource.sharing.unitLabel}</small> : null;
  const heading = (mark: Mark, text: string, extra?: ReactNode) =>
    <div className="transcript-resource-popover__state"><span className={`trc-mark trc-mark--${mark}`} aria-hidden="true" />{text}{extra}</div>;
  switch (live.kind) {
    case "remote":
      return note("Live status for a remote thread stays on its owner.");
    case "unrecorded":
      return note("This message didn’t record which resource it was. Its grant details are below.");
    case "unwired":
      return note("This window can’t read checkouts. What was recorded is below.");
    case "loading":
      return note("Reading current status…");
    case "unreadable":
      return <>{heading("unknown", "Current status unavailable")}
        <p className="transcript-resource-popover__sub">Couldn’t read checkouts. What was recorded is below.</p></>;
    case "unlisted":
      return note("Not in this window’s resource list.");
    case "unavailable":
      return <>{heading("unknown", "Current status unavailable")}
        <p className="transcript-resource-popover__sub">{live.label}</p></>;
    case "held": {
      const { allocation, observedAt } = live;
      const elapsed = formatDuration(Math.max(0, observedAt - allocation.grantedAt));
      const expected = formatDuration(Math.max(0, allocation.deadlineAt - allocation.grantedAt));
      const timing = `Held ${elapsed} of ${expected} expected · ${formatDeadline(allocation.deadlineAt, observedAt)}`;
      return live.relation !== "recorded"
        ? <>{heading("held", live.relation === "newer" ? "Held again" : "Another grant held", <small>· generation {allocation.generation}</small>)}
          <p className="transcript-resource-popover__sub">This thread holds a different grant. {timing}</p></>
        : <>{heading("held", "Held by this thread", units(allocation))}
          <p className="transcript-resource-popover__sub">{timing}</p></>;
    }
    case "releasing":
      return <>{heading("releasing", "Releasing", units(live.allocation))}
        <p className="transcript-resource-popover__sub">Cleanup is running before the resource returns to the pool.</p></>;
    case "recovery":
      return <>{heading("failed", "Needs recovery")}
        <p className="transcript-resource-popover__sub">Open Resources to verify cleanup or release it.</p></>;
    case "ended": {
      const queue = live.queued ? ` · ${live.queued} in queue` : "";
      return failed
        ? <>{heading("released", "Not held by this thread")}
          <p className="transcript-resource-popover__sub">{live.label}{queue}</p></>
        : <>{heading("released", "Released")}
          <p className="transcript-resource-popover__sub">{live.available && !live.queued
            ? "This grant ended. The resource is available now." : `This grant ended. ${live.label}${queue}`}</p></>;
    }
  }
}

function CheckoutDetails({ checkout, name, failed, message, api, ownerLabel, live, staleAt, resource, headingId, onOpened }: ChipProps & {
  name: string;
  live: LiveGrant;
  resource?: ResourceDomain;
  staleAt?: number;
  headingId: string;
  onOpened: () => void;
}) {
  const [openError, setOpenError] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const onCopied = useCallback((text: string) => setAnnouncement(text), []);
  // Clear it so copying the same value again is announced again.
  useEffect(() => {
    if (!announcement) return;
    const timer = window.setTimeout(() => setAnnouncement(""), COPIED_MS);
    return () => window.clearTimeout(timer);
  }, [announcement]);
  const openWindow = api?.openResourceCheckoutsWindow;
  const grant = checkout.allocation;
  const machine = resource?.advertisements.find((ad) => ad.isViewer)?.instanceLabel
    ?? resource?.advertisements[0]?.instanceLabel;
  const kind = resource && [resource.kindLabel, machine].filter(Boolean).join(" · ");
  // A recorded id is always the focus: Resources shows its own empty state
  // for an id it doesn't list. Only a message with no id opens it unfocused.
  const resourceId = checkout.resourceId;
  return <>
    <div className="transcript-resource-popover__head">
      <h3 id={headingId} className="transcript-resource-popover__name">{name}</h3>
      {kind ? <div className="transcript-resource-popover__kind">{kind}</div> : null}
    </div>
    <div className="transcript-resource-popover__section">
      <div className="transcript-resource-popover__kicker">
        {staleAt === undefined ? "Now" : `Last confirmed · ${formatTranscriptTime(staleAt)}`}
      </div>
      {staleAt !== undefined ? <p className="transcript-resource-popover__note">Couldn’t refresh checkout status.</p> : null}
      <LiveState live={live} resource={resource} failed={failed} />
    </div>
    <div className="transcript-resource-popover__section">
      <div className="transcript-resource-popover__kicker">
        At checkout
        {message?.createdAt !== undefined ? <span className="transcript-resource-popover__aside">recorded {formatTranscriptTime(message.createdAt)}</span> : null}
      </div>
      <dl className="transcript-resource-popover__facts">
        {grant ? <>
          <CheckoutFact label="Allocation ID" value={grant.id} onCopied={onCopied} />
          <dt>Generation</dt><dd>{grant.generation} · epoch {grant.epoch}</dd>
        </> : null}
        {checkout.requestKey ? <CheckoutFact label="Request key" value={checkout.requestKey} onCopied={onCopied} /> : null}
        {checkout.resourceId ? <CheckoutFact label="Resource ID" value={checkout.resourceId} onCopied={onCopied} /> : null}
        {!grant && checkout.detail ? <><dt>Reason</dt><dd className="transcript-resource-popover__reason">{checkout.detail}</dd></> : null}
      </dl>
      <span className="transcript-resource-popover__live" role="status" aria-live="polite">{announcement}</span>
    </div>
    {ownerLabel !== undefined ? <div className="transcript-resource-popover__foot">
      {/* No disabled button: a plain line says why there is nothing to open. */}
      <span className="transcript-resource-popover__foot-note">
        On {ownerLabel}, the thread’s owner. Resources opens checkouts on this machine only.
      </span>
    </div> : openWindow ? <div className="transcript-resource-popover__foot">
      <button type="button" className="button button--secondary"
        onClick={() => {
          setOpenError(false);
          void openWindow(resourceId ? { resourceId } : undefined).then(onOpened, () => setOpenError(true));
        }}>
        {resourceId ? "Open in Resources" : "Open Resources"} <PopoutIcon size={13} />
      </button>
      {openError ? <span className="transcript-resource-popover__foot-note transcript-resource-popover__note--error" role="alert">
        Couldn’t open Resources.
      </span> : null}
    </div> : null}
  </>;
}
