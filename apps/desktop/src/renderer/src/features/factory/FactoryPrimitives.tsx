import { useRef, type KeyboardEvent, type ReactNode } from "react";
import type { FederationConnectionState } from "@pwragent/shared/contracts/federation";
import { isRawFactoryIdentifier } from "@pwragent/shared/factory-projection";
import { BanIcon, CheckIcon, ClockIcon, CloseIcon } from "../../icons";
import { ThinkingScanner } from "../thread-detail/ThinkingScanner";

export type FactoryChipTone = "success" | "danger" | "warning" | "info" | "accent" | "quiet";
export type FactoryGlyphStatus = "pass" | "fail" | "run" | "skip" | "wait";

const GLYPH_LABELS: Record<FactoryGlyphStatus, string> = {
  pass: "Passed",
  fail: "Failed",
  run: "Running",
  skip: "Skipped",
  wait: "Waiting",
};

export interface FactoryHostBadgeProps {
  /** Absent when the thread/work lives on this machine. */
  instanceId?: string;
  /** Human-readable host name. */
  instanceLabel?: string;
  /** Connection status when hosted by a Federation peer. */
  peerStatus?: FederationConnectionState;
  /** Optional trailing content (e.g. a role or separator). */
  suffix?: ReactNode;
  className?: string;
}

/** Resolves a human-readable host label ("Local", host name, or "Peer" for opaque remote IDs). */
export function formatFactoryHostLabel(params: {
  instanceId?: string;
  instanceLabel?: string;
}): string {
  const cleanLabel = params.instanceLabel?.trim();
  if (cleanLabel && !isRawFactoryIdentifier(cleanLabel)) return cleanLabel;
  if (!params.instanceId) return "Local";
  return !isRawFactoryIdentifier(params.instanceId) ? params.instanceId : "Peer";
}

/**
 * Host identity badge shared across Factory v2 surfaces.
 * Accent dot = this machine; muted dot = online peer; hollow ring + `· offline` = offline peer.
 */
export function FactoryHostBadge(props: FactoryHostBadgeProps) {
  const local = !props.instanceId;
  const online = local || !props.peerStatus || props.peerStatus === "connected";
  const label = formatFactoryHostLabel({
    instanceId: props.instanceId,
    instanceLabel: props.instanceLabel,
  });

  return (
    <span
      className={props.className ? `factory-host ${props.className}` : "factory-host"}
      data-local={local ? "true" : "false"}
      data-online={online ? "true" : "false"}
    >
      <span className="factory-host__dot" aria-hidden="true" />
      <span className="factory-host__label">
        {label}
        {local ? <span className="factory-sr"> (this machine)</span> : null}
      </span>
      {!online ? <span className="factory-host__offline">· offline</span> : null}
      {props.suffix}
    </span>
  );
}

export interface FactoryHarnessLabelProps {
  label?: string;
  className?: string;
}

/** Monospace harness/model label (e.g. `Codex · gpt-5.5-codex`). Omitted when unknown or raw ID. */
export function FactoryHarnessLabel(props: FactoryHarnessLabelProps) {
  const trimmed = props.label?.trim();
  if (!trimmed || isRawFactoryIdentifier(trimmed)) return null;
  return (
    <span className={props.className ? `factory-harness ${props.className}` : "factory-harness"}>
      {trimmed}
    </span>
  );
}

export interface FactoryScannerProps {
  /** True when work runs on a remote Federation peer (neutral tint vs local accent). */
  remote?: boolean;
  label?: string;
  className?: string;
}

/** Live work scanner reusing `ThinkingScanner` mini with local accent vs remote neutral tint. */
export function FactoryScanner(props: FactoryScannerProps) {
  const remote = Boolean(props.remote);
  return (
    <span
      className={props.className ? `factory-scanner ${props.className}` : "factory-scanner"}
      data-remote={remote ? "true" : "false"}
      role="img"
      aria-label={props.label ?? (remote ? "Running on a peer" : "Running here")}
    >
      <ThinkingScanner compact />
    </span>
  );
}

export interface FactoryStatusGlyphProps {
  status: FactoryGlyphStatus;
  label?: string;
  className?: string;
}

/** Accessible 14px status glyph (`role="img"` + `aria-label`). */
export function FactoryStatusGlyph(props: FactoryStatusGlyphProps) {
  const { status } = props;
  return (
    <span
      className={props.className ? `factory-status-glyph ${props.className}` : "factory-status-glyph"}
      data-status={status}
      role="img"
      aria-label={props.label ?? GLYPH_LABELS[status]}
    >
      {status === "pass" ? (
        <CheckIcon size={14} />
      ) : status === "fail" ? (
        <CloseIcon size={14} />
      ) : status === "run" ? (
        <span className="factory-status-glyph__ring" aria-hidden="true" />
      ) : status === "wait" ? (
        <ClockIcon size={13} />
      ) : (
        <BanIcon size={13} />
      )}
    </span>
  );
}

export interface FactoryChipProps {
  tone?: FactoryChipTone;
  mono?: boolean;
  icon?: ReactNode;
  title?: string;
  children: ReactNode;
  className?: string;
}

/** 20px status/metadata chip using semantic token triples. */
export function FactoryChip(props: FactoryChipProps) {
  const classes = [
    "factory-chip",
    props.mono ? "factory-chip--mono" : "",
    props.className ?? "",
  ].filter(Boolean).join(" ");
  return (
    <span className={classes} data-tone={props.tone ?? "quiet"} title={props.title}>
      {props.icon ? <span className="factory-chip__icon" aria-hidden="true">{props.icon}</span> : null}
      <span className="factory-chip__ellipsis">{props.children}</span>
    </span>
  );
}

export interface FactoryTabItem<T extends string> {
  value: T;
  label: string;
  count?: number | null;
  countTone?: "danger" | "neutral";
  countLabel?: string;
}

export interface FactoryTabsProps<T extends string> {
  idPrefix: string;
  ariaLabel: string;
  tabs: readonly FactoryTabItem<T>[];
  value: T;
  onChange: (value: T) => void;
  className?: string;
}

/** WAI-ARIA tablist with roving `tabIndex` (ArrowLeft/ArrowRight/Home/End). */
export function FactoryTabs<T extends string>(props: FactoryTabsProps<T>) {
  const tabRefs = useRef<Partial<Record<T, HTMLButtonElement | null>>>({});

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const { tabs, value, onChange } = props;
    const index = tabs.findIndex((tab) => tab.value === value);
    if (index < 0 || tabs.length === 0) return;
    let next: FactoryTabItem<T> | undefined;
    if (event.key === "ArrowRight") next = tabs[(index + 1) % tabs.length];
    else if (event.key === "ArrowLeft") next = tabs[(index - 1 + tabs.length) % tabs.length];
    else if (event.key === "Home") next = tabs[0];
    else if (event.key === "End") next = tabs[tabs.length - 1];
    if (next) {
      event.preventDefault();
      onChange(next.value);
      tabRefs.current[next.value]?.focus();
    }
  }

  return (
    <div
      className={props.className ? `factory-tabs ${props.className}` : "factory-tabs"}
      role="tablist"
      aria-label={props.ariaLabel}
      onKeyDown={handleKeyDown}
    >
      {props.tabs.map((tab) => {
        const selected = tab.value === props.value;
        return (
          <button
            key={tab.value}
            ref={(element) => { tabRefs.current[tab.value] = element; }}
            id={`${props.idPrefix}-tab-${tab.value}`}
            className="factory-tab"
            role="tab"
            type="button"
            aria-selected={selected}
            aria-controls={`${props.idPrefix}-panel-${tab.value}`}
            tabIndex={selected ? 0 : -1}
            onClick={() => props.onChange(tab.value)}
          >
            <span>{tab.label}</span>
            {tab.count != null && tab.count > 0 ? (
              <span className="factory-tab__count" data-tone={tab.countTone}>
                {tab.count}
                {tab.countLabel ? <span className="factory-sr"> {tab.countLabel}</span> : null}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}
