import { useId, useMemo, useState, type ReactNode } from "react";
import type {
  FactoryDeliveryLoopConfig,
  FactoryDeliveryLoopIssueInput,
  FactoryDeliveryLoopStageWipCaps,
  FactoryDeliveryLoopWipStage,
  FactoryExecutionLease,
  FactoryExecutionTarget,
  FactoryItemPlacementOverride,
  FactoryLeaseReclaimEntry,
  FactoryPlacementBlockReason,
  FactoryPlacementExplanation,
  FactoryPlacementHolder,
  FactoryPlacementHostSummary,
  FactoryPlacementPolicy,
} from "@pwragent/shared/factory-delivery-loop";
import { isUntrustedExternalWorkItem } from "@pwragent/shared/factory-external-work";
import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { Select, type SelectOption } from "../../components/Select";
import {
  GlobeIcon,
  HourglassIcon,
  LockIcon,
  ServerIcon,
  ShieldIcon,
  TerminalIcon,
  UserIcon,
} from "../../icons";

export type PlacementHostUiState = "online" | "busy" | "offline" | "error";

export interface PlacementHostUiOption {
  instanceId: string;
  label: string;
  kind: "local" | "peer" | "outpost";
  state: PlacementHostUiState;
  slotsFree: number;
  slotsTotal: number;
  lastSeenLabel?: string;
  /** Why the host gets no new work although it may be connected. */
  note?: string;
}

export type LeaseUiState = "fresh" | "late" | "expired" | "would-reclaim";

export type StageCapKey = FactoryDeliveryLoopWipStage | "reservedReviewSlots";

export function HostDot(props: { state: PlacementHostUiState }) {
  return <span className="factory-host-dot" data-state={props.state} aria-hidden="true" />;
}

const TARGET_ICON: Record<FactoryExecutionTarget, ReactNode> = {
  any: <GlobeIcon size={12} />,
  local: <TerminalIcon size={12} />,
  peer: <ServerIcon size={12} />,
  outpost_contained: <ShieldIcon size={12} />,
};

export function HostPill(props: {
  label: string;
  kind: "local" | "peer" | "outpost";
}) {
  const { label, kind } = props;
  const contained = kind === "outpost";
  return (
    <span
      className="factory-host-pill tooltip-target"
      data-kind={kind}
      data-tooltip={contained ? `Contained Outpost · ${label}` : label}
    >
      {kind === "outpost"
        ? <ShieldIcon size={12} />
        : kind === "local"
          ? <TerminalIcon size={12} />
          : <ServerIcon size={12} />}
      <span className="factory-host-pill__name">{kind === "local" ? "This machine" : label}</span>
      {contained ? <span className="factory-host-pill__tag">Contained</span> : null}
    </span>
  );
}

export function LeaseIndicator(props: {
  state: LeaseUiState;
  remainingLabel?: string;
  lateLabel?: string;
  tooltip: string;
}) {
  const { state, remainingLabel, lateLabel, tooltip } = props;
  const text = state === "fresh"
    ? `Lease ${remainingLabel ?? "active"}`
    : state === "late"
      ? `Renewal late · ${lateLabel ?? "grace"}`
      : state === "expired"
        ? "Lease expired"
        : "Would reclaim";
  return (
    <span className="factory-lease factory-num tooltip-target" data-state={state} data-tooltip={tooltip}>
      {text}
    </span>
  );
}

export function PlacementBadge(props: {
  kind: "external" | "blocked";
  targetLabel?: string;
}) {
  if (props.kind === "external") {
    return (
      <span className="factory-place-badge" data-state="external">
        <UserIcon size={12} />
        External
      </span>
    );
  }
  return (
    <span className="factory-place-badge" data-state="blocked">
      <HourglassIcon size={12} />
      Waiting for {props.targetLabel ?? "Contained Outpost"}
    </span>
  );
}

function formatShortDuration(ms: number): string {
  const absSec = Math.max(1, Math.round(Math.abs(ms) / 1000));
  if (absSec < 60) return `${absSec}s`;
  const mins = Math.round(absSec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.round(mins / 60);
  return `${hours}h`;
}

export function deriveIssueLeaseIndicator(
  lease: FactoryExecutionLease,
  options: { now: number; dryRun?: boolean; wouldReclaim?: boolean; graceMs?: number },
): {
  state: LeaseUiState;
  remainingLabel?: string;
  lateLabel?: string;
  tooltip: string;
} {
  const graceMs = options.graceMs ?? 2 * 60_000;
  const remaining = lease.leaseExpiresAt - options.now;
  const hostName = lease.hostLabel ?? lease.hostInstanceId;
  const renewedAgo = formatShortDuration(Math.max(0, options.now - lease.lastHeartbeatAt));
  if (options.dryRun && options.wouldReclaim) {
    return {
      state: "would-reclaim",
      tooltip: `Gen ${lease.generation} on ${hostName} · last renewal ${renewedAgo} ago · would reclaim in Live mode`,
    };
  }
  if (remaining > 0) {
    const remainingLabel = formatShortDuration(remaining);
    return {
      state: "fresh",
      remainingLabel,
      tooltip: `Lease gen ${lease.generation} on ${hostName} · renewed ${renewedAgo} ago · expires in ${remainingLabel}`,
    };
  }
  const overdueMs = -remaining;
  if (overdueMs < graceMs) {
    const lateLabel = formatShortDuration(overdueMs);
    return {
      state: "late",
      lateLabel,
      tooltip: `Lease gen ${lease.generation} on ${hostName} · renewal late by ${lateLabel} (in grace window)`,
    };
  }
  return {
    state: "expired",
    tooltip: `Lease gen ${lease.generation} on ${hostName} · expired ${formatShortDuration(overdueMs)} ago`,
  };
}

export function formatPlacementBlockDisplay(
  reason: FactoryPlacementBlockReason,
  detail?: string,
): { targetLabel: string; message: string } {
  switch (reason) {
    case "external_pr_requires_contained_outpost":
      return {
        targetLabel: "Contained Outpost",
        message: detail
          ?? "External contributor. This project runs external work only in a Contained Outpost, and none is online. It won't run on a trusted machine.",
      };
    case "no_contained_outpost_available":
      return {
        targetLabel: "Contained Outpost",
        message: detail
          ?? "This item requires a Contained Outpost, and none is online with free capacity. It won't run on a trusted machine.",
      };
    case "pinned_host_unavailable":
      return {
        targetLabel: "pinned host",
        message: detail ?? "Pinned host is offline or has no free slots. Work waits for that host.",
      };
    case "refinery_not_authorized":
      return {
        targetLabel: "Singleton Refinery",
        message: detail ?? "Waiting for the authorized Singleton Refinery host to admit work.",
      };
    case "refinery_handoff_reconciling":
      return {
        targetLabel: "Refinery handoff",
        message: detail ?? "Singleton Refinery handoff is reconciling active leases before admitting new work.",
      };
    case "no_eligible_host_with_capacity":
      return {
        targetLabel: "eligible host",
        message: detail ?? "No eligible connected host currently has free CPU capacity.",
      };
    case "hosts_not_accepting_work":
      return {
        targetLabel: "available host",
        message: detail ?? "Every host that could run this item is declining new work. It starts when one accepts work again.",
      };
    case "owning_host_unavailable":
      return {
        targetLabel: "owning host",
        message: detail ?? "The host that owns this item's thread can't be reached. Work waits for it so nothing runs twice.",
      };
    case "dispatch_unconfirmed":
      return {
        targetLabel: "dispatch confirmation",
        message: detail ?? "The last dispatch was sent but not confirmed. Work waits for that host to answer so nothing runs twice.",
      };
  }
}

export function toPlacementHostUiOptions(
  hosts: readonly FactoryPlacementHostSummary[] | undefined,
): PlacementHostUiOption[] {
  if (!hosts || hosts.length === 0) return [];
  return hosts.map((host) => {
    const kind: PlacementHostUiOption["kind"] = host.isContainedOutpost
      ? "outpost"
      : host.isLocal
        ? "local"
        : "peer";
    const online = host.isLocal || host.status === "connected";
    const active = host.activeLeaseCount ?? 0;
    const total = Math.max(active + (host.cpuAvailable === false ? 0 : 1), 2);
    const free = !online || host.cpuAvailable === false ? 0 : Math.max(0, total - active);
    const state: PlacementHostUiState = !online
      ? "offline"
      : free === 0
        ? "busy"
        : "online";
    return {
      instanceId: host.instanceId,
      label: host.instanceLabel,
      kind,
      state,
      slotsFree: free,
      slotsTotal: total,
      ...placementHostNote(host),
    };
  });
}

function placementHostNote(host: FactoryPlacementHostSummary): { note?: string } {
  if (host.reach && host.reach !== "ready" && host.reachDetail) return { note: host.reachDetail };
  const { availability } = host;
  return availability && (availability.state !== "accepting" || availability.avoid)
    ? { note: availability.detail }
    : {};
}

// ---------------------------------------------------------------------------
// Surface 1 — Placement & isolation section (FactoryLocalAutopilotPanel)
// ---------------------------------------------------------------------------

const TARGET_OPTIONS: readonly SelectOption<FactoryExecutionTarget>[] = [
  {
    value: "any",
    label: "Any eligible host",
    description: "Each stage goes to a connected host with a free slot.",
    leading: TARGET_ICON.any,
  },
  {
    value: "local",
    label: "This machine only",
    description: "Work never leaves this machine.",
    leading: TARGET_ICON.local,
  },
  {
    value: "peer",
    label: "Connected peer",
    description: "Pin work to one peer you choose.",
    leading: TARGET_ICON.peer,
  },
  {
    value: "outpost_contained",
    label: "Contained Outpost only",
    description: "Run in an isolated Outpost; wait if none is online.",
    leading: TARGET_ICON.outpost_contained,
  },
];

const TARGET_HELP: Record<FactoryExecutionTarget, string> = {
  any: "Factory places each stage on a connected host with a free slot and holds a lease while it works. A host that stops renewing loses the lease, and the work returns to the queue.",
  local: "Every stage runs here. Connected peers and Outposts are not used.",
  peer: "Every stage runs on the pinned peer. If it goes offline, work waits for it.",
  outpost_contained: "Every stage runs in a Contained Outpost. If none is online, work waits; it never falls back to a trusted machine.",
};

function hostDescription(host: PlacementHostUiOption): string {
  if (host.note) return host.note;
  if (host.state === "offline") {
    return host.lastSeenLabel ? `Offline · last seen ${host.lastSeenLabel}` : "Offline";
  }
  if (host.slotsFree === 0) return `Online · all ${host.slotsTotal} slots busy`;
  return `Online · ${host.slotsFree} of ${host.slotsTotal} slots free`;
}

const STAGE_ROWS: ReadonlyArray<{
  key: StageCapKey;
  name: string;
  desc: string;
  reserved?: boolean;
}> = [
  { key: "implement", name: "Builders", desc: "New work from Backlog" },
  { key: "fix", name: "Fixers", desc: "CI failures and review feedback" },
  { key: "review", name: "Reviewers", desc: "Independent review passes" },
  { key: "preflight", name: "Preflight", desc: "Checks before Ready to land" },
  { key: "reservedReviewSlots", name: "Reserved review slots", desc: "Subset of Reviewer slots held from builds", reserved: true },
];

export function StageCapsTable(props: {
  caps: FactoryDeliveryLoopStageWipCaps;
  ceilings: {
    implement: number;
    fix: number;
    review: number;
    preflight: number;
    reservedReviewSlots: number;
    total: number;
  };
  repoRequestedCaps?: Partial<Record<StageCapKey, number>>;
  disabled?: boolean;
  onCapChange: (key: StageCapKey, nextValue: number) => void;
}) {
  const { caps, ceilings, repoRequestedCaps, disabled, onCapChange } = props;
  const headingId = useId();
  // reservedReviewSlots is carved out of maxTotalConcurrent (and capped by review),
  // not additive on top of stage caps.
  const total = caps.implement + caps.fix + caps.review + caps.preflight;
  const clamped = STAGE_ROWS.filter((stage) => (repoRequestedCaps?.[stage.key] ?? 0) > ceilings[stage.key]);

  return (
    <div id="factory-ap-sec-capacity" className="factory-ap-field" data-testid="factory-stage-caps-section">
      <div className="factory-ap-field__head">
        <span className="factory-ap-field__label" id={headingId}>Stage capacity</span>
        <span className="factory-ap-source-pill">Profile ceiling {ceilings.total}</span>
      </div>
      <div className="factory-ap-caps" role="group" aria-labelledby={headingId}>
        {STAGE_ROWS.map((stage) => {
          const value = caps[stage.key] ?? 0;
          const max = ceilings[stage.key];
          const min = stage.reserved ? 0 : 1;
          return (
            <div key={stage.key} className="factory-ap-caps__row" data-reserved={stage.reserved ? "true" : undefined}>
              <div className="factory-ap-caps__stage">
                <span className="factory-ap-caps__name">{stage.name}</span>
                <span className="factory-ap-caps__desc">{stage.desc}</span>
              </div>
              <div className="factory-stepper" role="group" aria-label={`${stage.name} cap`}>
                <button
                  type="button"
                  aria-label={`Lower ${stage.name} cap`}
                  disabled={disabled || value <= min}
                  onClick={() => onCapChange(stage.key, value - 1)}
                >
                  −
                </button>
                <span className="factory-num" aria-live="polite">{value}</span>
                <button
                  type="button"
                  aria-label={`Raise ${stage.name} cap`}
                  disabled={disabled || value >= max}
                  onClick={() => onCapChange(stage.key, value + 1)}
                >
                  +
                </button>
              </div>
              <span className="factory-ap-caps__ceiling" data-at-ceiling={value >= max ? "true" : undefined}>
                max {max}
              </span>
            </div>
          );
        })}
        <div className="factory-ap-caps__foot">
          <span className="factory-num">{total} of {ceilings.total} slots</span>
          {clamped.map((stage) => (
            <span
              key={stage.key}
              className="factory-ap-clamp-chip tooltip-target"
              data-tooltip={`FACTORY.md sets ${stage.key}: ${repoRequestedCaps?.[stage.key]}. This profile allows at most ${ceilings[stage.key]}.`}
            >
              FACTORY.md asked for {repoRequestedCaps?.[stage.key]} {stage.name} · capped at {ceilings[stage.key]}
            </span>
          ))}
        </div>
      </div>
      <div className="factory-ap-help">
        Caps count work across every host. Reserved review slots stay held out of total concurrency for Reviewers, so a burst of new builds never stalls PR reviews.
      </div>
    </div>
  );
}

export function PlacementIsolationSection(props: {
  policy: FactoryPlacementPolicy;
  hosts: readonly PlacementHostUiOption[];
  /** `shared`: several machines work on this project, so the rule is always on. */
  requirementSource: "profile" | "repo" | "shared";
  waitingCount: number;
  waitingExternalCount: number;
  caps: FactoryDeliveryLoopStageWipCaps;
  ceilings: {
    implement: number;
    fix: number;
    review: number;
    preflight: number;
    reservedReviewSlots: number;
    total: number;
  };
  repoRequestedCaps?: Partial<Record<StageCapKey, number>>;
  disabled?: boolean;
  onUpdatePlacement: (next: FactoryPlacementPolicy) => void;
  onUpdateStageCaps: (next: FactoryDeliveryLoopStageWipCaps) => void;
  onShowWaiting?: () => void;
  worktreePool?: ReactNode;
}) {
  const {
    policy,
    hosts,
    requirementSource,
    waitingCount,
    waitingExternalCount,
    caps,
    ceilings,
    repoRequestedCaps,
    disabled,
    onUpdatePlacement,
    onUpdateStageCaps,
    onShowWaiting,
  } = props;
  const targetLabelId = useId();
  const pinLabelId = useId();
  const helpId = useId();

  const target: FactoryExecutionTarget = policy.executionTarget ?? "any";
  const pinnedInstanceId = policy.pinnedInstanceId ?? "";
  const requireOutpostForExternalPrs = policy.requireOutpostForExternalPrs === true;
  const peers = useMemo(() => hosts.filter((h) => h.kind === "peer"), [hosts]);
  const outposts = useMemo(() => hosts.filter((h) => h.kind === "outpost"), [hosts]);
  const onlineOutposts = useMemo(() => outposts.filter((h) => h.state !== "offline"), [outposts]);
  const isolationNeeded = target === "outpost_contained" || requireOutpostForExternalPrs;
  const locked = requirementSource !== "profile";
  const pinHosts = target === "peer" ? peers : target === "outpost_contained" ? outposts : null;

  const pinOptions = useMemo<SelectOption<string>[]>(() => {
    if (!pinHosts) return [];
    const opts: SelectOption<string>[] = [
      ...(target === "outpost_contained" ? [{ value: "", label: "Any Contained Outpost" }] : []),
      ...pinHosts.map((host) => ({
        value: host.instanceId,
        label: host.label,
        description: hostDescription(host),
        leading: <HostDot state={host.state} />,
      })),
    ];
    if (pinnedInstanceId && !opts.some((opt) => opt.value === pinnedInstanceId)) {
      opts.push({
        value: pinnedInstanceId,
        label: policy.pinnedHostLabel ?? pinnedInstanceId,
        description: "Offline",
        leading: <HostDot state="offline" />,
      });
    }
    return opts;
  }, [pinHosts, pinnedInstanceId, policy.pinnedHostLabel, target]);

  return (
    <div data-testid="factory-placement-isolation-section" className="factory-ap-local">
      <div className="factory-ap-section-head">
        <h3>Placement &amp; isolation</h3>
        <span className="factory-ap-source-pill" data-source={requirementSource === "repo" ? "repo" : "local"}>
          {requirementSource === "repo" ? "Repo .pwragent/FACTORY.md" : requirementSource === "shared" ? "Shared project" : "Profile"}
        </span>
      </div>

      <div className="factory-ap-field">
        <label id={targetLabelId}>Run work on</label>
        <Select
          aria-labelledby={targetLabelId}
          value={target}
          options={TARGET_OPTIONS}
          disabled={disabled}
          onChange={(nextTarget) => {
            const keepPin = nextTarget === target ? policy.pinnedInstanceId : undefined;
            const keepLabel = nextTarget === target ? policy.pinnedHostLabel : undefined;
            onUpdatePlacement({
              ...policy,
              executionTarget: nextTarget,
              ...(keepPin ? { pinnedInstanceId: keepPin } : { pinnedInstanceId: undefined }),
              ...(keepLabel ? { pinnedHostLabel: keepLabel } : { pinnedHostLabel: undefined }),
            });
          }}
        />
        {pinHosts ? (
          <div className="factory-ap-placement-pin">
            <label id={pinLabelId}>{target === "peer" ? "Peer" : "Outpost"}</label>
            <Select
              aria-labelledby={pinLabelId}
              value={pinnedInstanceId}
              placeholder={target === "peer" ? "Choose a peer" : undefined}
              options={pinOptions}
              disabled={disabled || pinOptions.length === 0}
              onChange={(nextPin) => {
                const matched = pinHosts.find((h) => h.instanceId === nextPin);
                onUpdatePlacement({
                  ...policy,
                  pinnedInstanceId: nextPin || undefined,
                  pinnedHostLabel: matched?.label,
                });
              }}
            />
          </div>
        ) : null}
        <div className="factory-ap-help">{TARGET_HELP[target]}</div>
      </div>

      <div className="factory-ap-field">
        <div className="factory-ap-toggle">
          <button
            type="button"
            className="factory-switch"
            role="switch"
            aria-checked={requireOutpostForExternalPrs}
            aria-label="Require Contained Outpost for external PRs"
            aria-describedby={helpId}
            data-testid="factory-require-outpost-external-toggle"
            disabled={disabled || locked}
            onClick={() => onUpdatePlacement({
              ...policy,
              requireOutpostForExternalPrs: !requireOutpostForExternalPrs,
            })}
          />
          <div>
            <div className="factory-ap-toggle__title">Require Contained Outpost for external PRs</div>
            <div className="factory-ap-help" id={helpId}>
              PRs and issues from contributors outside this repository run only in a Contained Outpost.
              If none is online they wait; they never fall back to a trusted machine.
              {locked ? null : <> <code>.pwragent/FACTORY.md</code> can turn this on, never off.</>}
            </div>
          </div>
        </div>

        {locked ? (
          <div className="factory-ap-lock-note" data-testid="factory-placement-repo-lock">
            <LockIcon size={12} />
            <span>
              {requirementSource === "shared"
                ? "Always on while several machines share this project."
                : <>Required by <code>.pwragent/FACTORY.md</code>. Repository policy can tighten isolation but never loosen it.</>}
            </span>
          </div>
        ) : null}

        {isolationNeeded && onlineOutposts.length === 0 ? (
          <div className="factory-ap-alert" role="status" data-testid="factory-outpost-fail-closed-alert">
            <span className="factory-ap-alert__icon"><HourglassIcon size={14} /></span>
            <span className="factory-ap-alert__title">No Contained Outpost online</span>
            <span className="factory-ap-alert__body">
              {waitingCount === 0
                ? "Work that needs isolation will wait until an Outpost connects. It won't run on a trusted machine."
                : `${waitingCount} ${waitingCount === 1 ? "item is" : "items are"} waiting${waitingExternalCount > 0 ? `, ${waitingExternalCount} of them external PRs` : ""}. Start or reconnect an Outpost to resume them. They won't run on a trusted machine.`}
            </span>
            {waitingCount > 0 && onShowWaiting ? (
              <span className="factory-ap-alert__actions">
                <button type="button" className="button button--ghost factory-btn--sm" onClick={onShowWaiting}>
                  Show waiting items
                </button>
              </span>
            ) : null}
          </div>
        ) : isolationNeeded ? (
          <div className="factory-ap-placement-status" role="status" data-testid="factory-outpost-online-status">
            <HostDot state="online" />
            <span>
              {onlineOutposts.length} Contained {onlineOutposts.length === 1 ? "Outpost" : "Outposts"} online
            </span>
            <span className="factory-ap-placement-status__hosts">
              {onlineOutposts.map((host) => host.label).join(" · ")}
            </span>
          </div>
        ) : null}
      </div>

      <StageCapsTable
        caps={caps}
        ceilings={ceilings}
        repoRequestedCaps={repoRequestedCaps}
        disabled={disabled}
        onCapChange={(key, nextValue) => {
          onUpdateStageCaps({
            ...caps,
            [key]: nextValue,
          });
        }}
      />
      {props.worktreePool}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Surface 2a — Backlog row placement select (beside Dispatch)
// ---------------------------------------------------------------------------

export function BacklogPlacementSelect(props: {
  rowId: string;
  rowTitle: string;
  override?: FactoryItemPlacementOverride;
  projectTarget: FactoryExecutionTarget;
  hosts: readonly PlacementHostUiOption[];
  lockedReason?: string;
  disabled?: boolean;
  onChange: (override: FactoryItemPlacementOverride | null) => void;
}) {
  const { rowId, rowTitle, override, projectTarget, hosts, lockedReason, disabled, onChange } = props;

  const value = useMemo(() => {
    if (lockedReason) return "outpost_contained";
    if (!override) return "default";
    if (override.pinnedInstanceId) return `host:${override.pinnedInstanceId}`;
    return override.executionTarget;
  }, [lockedReason, override]);

  const projectLabel = TARGET_OPTIONS.find((opt) => opt.value === projectTarget)?.label ?? "Any eligible host";

  const options = useMemo<SelectOption<string>[]>(() => {
    if (lockedReason) {
      return [{ value: "outpost_contained", label: "Outpost", leading: <LockIcon size={12} /> }];
    }
    const base: SelectOption<string>[] = [
      {
        value: "default",
        label: "Default",
        description: `Project setting · ${projectLabel}`,
        leading: TARGET_ICON[projectTarget],
      },
      { value: "any", label: "Any host", leading: TARGET_ICON.any },
      { value: "local", label: "This machine", leading: TARGET_ICON.local },
      {
        value: "outpost_contained",
        label: "Outpost",
        description: "Contained Outpost · waits if none is online",
        leading: TARGET_ICON.outpost_contained,
      },
      ...hosts
        .filter((host) => host.kind !== "local")
        .map((host) => ({
          value: `host:${host.instanceId}`,
          label: host.label,
          group: "Pin to host",
          description: host.note ?? (host.state === "offline"
            ? (host.lastSeenLabel ? `Offline · last seen ${host.lastSeenLabel}` : "Offline")
            : `${host.kind === "outpost" ? "Contained · " : ""}${host.slotsFree} of ${host.slotsTotal} slots free`),
          leading: <HostDot state={host.state} />,
        })),
    ];
    if (override?.pinnedInstanceId && !base.some((opt) => opt.value === `host:${override.pinnedInstanceId}`)) {
      base.push({
        value: `host:${override.pinnedInstanceId}`,
        label: override.pinnedHostLabel ?? override.pinnedInstanceId,
        group: "Pin to host",
        description: "Offline",
        leading: <HostDot state="offline" />,
      });
    }
    return base;
  }, [hosts, lockedReason, override?.pinnedHostLabel, override?.pinnedInstanceId, projectLabel, projectTarget]);

  const selected = options.find((opt) => opt.value === value);
  const spoken = value === "default"
    ? `Project default, ${projectLabel}`
    : value === "outpost_contained"
      ? "Contained Outpost"
      : value === "any"
        ? "Any eligible host"
        : (selected?.label ?? value);

  const className = [
    "factory-brow__placement",
    value !== "default" && !lockedReason ? "factory-brow__placement--overridden" : "",
    lockedReason ? "factory-brow__placement--locked" : "",
  ].filter(Boolean).join(" ");

  return (
    <span
      className="factory-brow__placement-tip tooltip-target"
      data-tooltip={lockedReason ?? `Run on: ${spoken}`}
    >
      <Select
        className={className}
        aria-label={`Run ${rowTitle} on`}
        aria-describedby={lockedReason ? `${rowId}-placement-reason` : undefined}
        value={value}
        options={options}
        disabled={Boolean(disabled || lockedReason)}
        onChange={(nextVal) => {
          if (nextVal === "default") {
            onChange(null);
            return;
          }
          // Choosing a host does not withdraw a takeover or "Run anyway".
          const kept = {
            ...(override?.takeoverFromInstanceId ? { takeoverFromInstanceId: override.takeoverFromInstanceId } : {}),
            ...(override?.ignoreSoftAvailability ? { ignoreSoftAvailability: true } : {}),
          };
          if (nextVal.startsWith("host:")) {
            const instanceId = nextVal.slice("host:".length);
            const matched = hosts.find((h) => h.instanceId === instanceId);
            onChange({
              executionTarget: matched?.kind === "outpost" ? "outpost_contained" : "peer",
              pinnedInstanceId: instanceId,
              ...(matched ? { pinnedHostLabel: matched.label } : {}),
              ...kept,
            });
            return;
          }
          if (
            nextVal === "any"
            || nextVal === "local"
            || nextVal === "peer"
            || nextVal === "outpost_contained"
          ) {
            onChange({ executionTarget: nextVal, ...kept });
          }
        }}
      />
    </span>
  );
}

export function BacklogBlockedReason(props: { rowId: string; children: string }) {
  return (
    <div className="factory-brow__reason" id={`${props.rowId}-placement-reason`}>
      <LockIcon size={12} />
      <span>{props.children}</span>
    </div>
  );
}

export type BacklogBlockRemedy =
  | { kind: "take_over"; instanceId: string; label: string }
  | { kind: "run_anyway" };

/**
 * What the operator may do about a held item. Isolation holds have no remedy
 * here: untrusted work waits for a Contained Outpost.
 */
export function backlogBlockRemedy(params: {
  issue: FactoryDeliveryLoopIssueInput;
  /** Who the last tick was waiting for. */
  heldBy?: FactoryPlacementHolder;
  hosts?: readonly FactoryPlacementHostSummary[];
}): BacklogBlockRemedy | undefined {
  const { issue, hosts } = params;
  switch (issue.placementBlockedReason) {
    case "owning_host_unavailable":
    case "dispatch_unconfirmed": {
      const instanceId = params.heldBy?.instanceId
        ?? issue.executionLease?.hostInstanceId
        ?? (issue.owningThreadId ? parseThreadUrl(issue.owningThreadId)?.instanceId : undefined);
      if (!instanceId || issue.placementOverride?.takeoverFromInstanceId === instanceId) return undefined;
      const label = params.heldBy?.label
        ?? hosts?.find((host) => host.instanceId === instanceId)?.instanceLabel
        ?? instanceId;
      return { kind: "take_over", instanceId, label };
    }
    case "hosts_not_accepting_work":
      return !issue.placementOverride?.ignoreSoftAvailability
        && hosts?.some(({ availability }) => (
          availability && availability.state !== "accepting" && availability.overridable
        ))
        ? { kind: "run_anyway" }
        : undefined;
    default:
      return undefined;
  }
}

export function BacklogBlockActions(props: {
  rowTitle: string;
  remedy: BacklogBlockRemedy;
  override?: FactoryItemPlacementOverride;
  /** The project's own target, kept when the item had no override. */
  projectPlacement?: FactoryPlacementPolicy;
  disabled?: boolean;
  onChange: (override: FactoryItemPlacementOverride) => void;
}) {
  const { remedy, projectPlacement } = props;
  // False only after the operator backed out, so focus returns to the first button.
  const [confirming, setConfirming] = useState<boolean>();
  const base: FactoryItemPlacementOverride = props.override ?? {
    executionTarget: projectPlacement?.executionTarget ?? "any",
    ...(projectPlacement?.pinnedInstanceId ? { pinnedInstanceId: projectPlacement.pinnedInstanceId } : {}),
    ...(projectPlacement?.pinnedHostLabel ? { pinnedHostLabel: projectPlacement.pinnedHostLabel } : {}),
  };
  if (remedy.kind === "run_anyway") {
    return (
      <div className="factory-brow__remedy">
        <button
          type="button"
          className="button button--secondary factory-btn--sm"
          aria-label={`Run anyway: ${props.rowTitle}`}
          disabled={props.disabled}
          onClick={() => props.onChange({ ...base, ignoreSoftAvailability: true })}
        >
          Run anyway
        </button>
      </div>
    );
  }
  if (!confirming) {
    return (
      <div className="factory-brow__remedy">
        <button
          type="button"
          className="button button--secondary factory-btn--sm"
          aria-label={`Take over from ${remedy.label}: ${props.rowTitle}`}
          autoFocus={confirming === false}
          disabled={props.disabled}
          onClick={() => setConfirming(true)}
        >
          Take over from {remedy.label}
        </button>
      </div>
    );
  }
  return (
    <div className="factory-brow__remedy" role="group" aria-label={`Take ${props.rowTitle} over`}>
      <span>
        {remedy.label} may still be working on this. Taking over starts new work elsewhere, and both could push.
      </span>
      <button
        type="button"
        className="button button--secondary factory-btn--sm"
        autoFocus
        disabled={props.disabled}
        onClick={() => {
          setConfirming(false);
          props.onChange({ ...base, takeoverFromInstanceId: remedy.instanceId });
        }}
      >
        Take over
      </button>
      <button type="button" className="button button--ghost factory-btn--sm" onClick={() => setConfirming(false)}>
        Keep waiting
      </button>
    </div>
  );
}

const OUTCOME_LABELS: Record<FactoryPlacementExplanation["outcome"], string> = {
  selected: "Chosen",
  eligible: "Could run it",
  excluded: "Not used",
};

/** Why each machine was or was not chosen on the last pass. */
export function BacklogPlacementExplanation(props: { explanations: readonly FactoryPlacementExplanation[] }) {
  return (
    <details className="factory-brow__why">
      <summary>How the machines compared</summary>
      <ul>
        {props.explanations.map((entry) => (
          <li key={entry.instanceId}>
            <strong>{entry.instanceLabel}</strong> · {OUTCOME_LABELS[entry.outcome]}: {entry.detail}
          </li>
        ))}
      </ul>
    </details>
  );
}

// ---------------------------------------------------------------------------
// Surface 2b — Delivery loop card capacity strip & dry-run reclaim disclosure
// ---------------------------------------------------------------------------

function StageMeter(props: {
  name: string;
  busy: number;
  cap: number;
  reserved?: number;
}) {
  const { name, busy, cap, reserved = 0 } = props;
  const visibleCap = Math.min(cap, 12);
  // Reserved review slots are a subset of the stage cap (not additive extra boxes).
  const effectiveReserved = Math.min(visibleCap, Math.max(0, reserved));
  const sharedCap = Math.max(0, visibleCap - effectiveReserved);
  const sharedBusy = Math.min(busy, sharedCap);
  const reservedBusy = Math.min(effectiveReserved, Math.max(0, busy - sharedCap));
  const slots = [
    ...Array.from({ length: sharedCap }, (_, i) => (i < sharedBusy ? "busy" : undefined)),
    ...Array.from({ length: effectiveReserved }, (_, i) => (i < reservedBusy ? "reserved-busy" : "reserved")),
  ];
  const freeReserved = Math.max(0, effectiveReserved - reservedBusy);
  const label = `${name}: ${busy} of ${cap} busy${effectiveReserved > 0 ? ` (${effectiveReserved} reserved, ${freeReserved} free)` : ""}`;
  return (
    <span className="factory-stage-meter" data-full={busy >= cap && cap > 0 ? "true" : "false"} aria-label={label}>
      {name}
      <span className="factory-stage-meter__slots" aria-hidden="true">
        {slots.map((state, idx) => <span key={idx} className="factory-stage-slot" data-state={state} />)}
      </span>
      <span className="factory-stage-meter__count factory-num">{busy}/{cap}</span>
      {effectiveReserved > 0 ? <span className="factory-stage-meter__reserved">({effectiveReserved} reserved)</span> : null}
    </span>
  );
}

export function DeliveryLoopCapacityStrip(props: {
  occupancy: Record<FactoryDeliveryLoopWipStage, number>;
  caps: FactoryDeliveryLoopStageWipCaps;
  hostCount: number;
  containedCount: number;
}) {
  const { occupancy, caps, hostCount, containedCount } = props;
  return (
    <div className="factory-loop-card__stages" role="group" aria-label="Stage capacity" data-testid="factory-loop-capacity-strip">
      <span className="factory-loop-card__stages-lbl">Capacity</span>
      <StageMeter name="Builders" busy={occupancy.implement} cap={caps.implement} />
      <StageMeter name="Fixers" busy={occupancy.fix} cap={caps.fix} />
      <StageMeter
        name="Reviewers"
        busy={occupancy.review}
        cap={caps.review}
        reserved={caps.reservedReviewSlots}
      />
      <StageMeter name="Preflight" busy={occupancy.preflight} cap={caps.preflight} />
      <span className="factory-loop-card__hosts">
        <HostDot state={hostCount > 0 ? "online" : "offline"} />
        {hostCount} {hostCount === 1 ? "host" : "hosts"}
        {containedCount > 0 ? ` · ${containedCount} Contained` : ""}
      </span>
    </div>
  );
}

export function ReclaimDisclosure(props: {
  entries: readonly FactoryLeaseReclaimEntry[];
  expanded: boolean;
  onToggle: () => void;
}) {
  const { entries, expanded, onToggle } = props;
  const candidates = entries.filter((entry) => entry.disposition === "would_reclaim");
  if (candidates.length === 0) return null;
  return (
    <div className="factory-loop-card__reclaim" data-testid="factory-reclaim-disclosure">
      <div className="factory-loop-card__reclaim-head">
        <span className="factory-lease" data-state="would-reclaim">
          Would reclaim {candidates.length} {candidates.length === 1 ? "lease" : "leases"}
        </span>
        <span>Dry run · nothing is reclaimed until the loop is Live.</span>
        <button
          type="button"
          className="button button--ghost factory-btn--sm"
          aria-expanded={expanded}
          onClick={onToggle}
        >
          {expanded ? "Hide" : "Details"}
        </button>
      </div>
      {expanded ? (
        <ul className="factory-loop-card__reclaim-list">
          {candidates.map((entry) => (
            <li key={`${entry.issueId}:${entry.leaseGeneration}`}>
              <b className="factory-mono">{entry.issueKey}</b>
              {" · "}
              {entry.hostLabel ?? entry.hostInstanceId}
              {" · expired "}
              {formatShortDuration(entry.expiredMs)}
              {" ago · returns to Backlog"}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function issueRequiresLockedOutpost(
  issue: FactoryDeliveryLoopIssueInput,
  config: Pick<FactoryDeliveryLoopConfig, "placement" | "ownerLogins"> | undefined,
): boolean {
  if (!config?.placement?.requireOutpostForExternalPrs) return false;
  return isUntrustedExternalWorkItem(issue, config)
    || issue.placementBlockedReason === "external_pr_requires_contained_outpost";
}
