import { createContext, useContext, useId, useRef, useState } from "react";
import type { CelestialIconId } from "@pwragent/shared/contracts/celestial";
import type { NavigationMachineFilter } from "@pwragent/shared/contracts/navigation";
import type { ConsolidatedProjectMember } from "@pwragent/shared/federation-project-consolidation";
import { AllMachinesIcon, CelestialIcon, CheckIcon, ChevronDownIcon } from "../../icons";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { InstanceGlyph } from "./InstanceGlyph";

export type AllMachinesPeerDescriptor = {
  instanceId: string;
  label: string;
  shortLabel?: string;
  isLocal: boolean;
  status: "online" | "stale" | "offline";
  celestialIcon?: CelestialIconId;
  /** Elapsed ms since last answer when stale, or last-seen epoch ms when offline. */
  staleSinceMs?: number;
  lastSeenAt?: number;
  /** Last known thread total (shown in offline footer note when available). */
  lastKnownThreadCount?: number;
  /** True if the peer lacks `navigation_thread_filter_v2`. */
  olderFilterVersion?: boolean;
};

function formatCompactDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

/**
 * Neutral chrome tag rendered next to `BrandLockup` in the All Machines window.
 * Keeps the brand row's one accent on `BrandLockup` per UI-THEME.
 */
export function AllMachinesTag() {
  return (
    <span className="all-machines-tag" data-testid="all-machines-tag" title="All Machines">
      <AllMachinesIcon size={11} />
      <span className="all-machines-tag__label">All Machines</span>
    </span>
  );
}

/**
 * Masthead Machines control in the All Machines window: celestial stack,
 * active machine summary (`All machines · 4 of 5 online`), and `role="menu"`
 * checklist popover.
 */
export function AllMachinesSelector(props: {
  machines: readonly AllMachinesPeerDescriptor[];
  filter?: NavigationMachineFilter;
  onChange: (filter: NavigationMachineFilter | undefined) => void;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const menuId = useId();

  useMenuNavigation({
    open,
    menuRef,
    triggerRef,
    onClose: () => setOpen(false),
  });

  const onlineMachines = props.machines.filter((m) => m.status !== "offline");
  const offlineMachines = props.machines.filter((m) => m.status === "offline");
  const totalCount = props.machines.length;
  const onlineCount = onlineMachines.length;
  const included = props.filter?.include ?? [];
  const allSelected = included.length === 0;

  let primaryLabel = "All machines";
  if (included.length === 1) {
    const match = props.machines.find((m) => m.instanceId === included[0]);
    primaryLabel = match?.shortLabel ?? match?.label ?? "1 machine";
  } else if (included.length > 1) {
    primaryLabel = `${included.length} machines`;
  }

  const stackMachines = (allSelected
    ? onlineMachines
    : onlineMachines.filter((m) => included.includes(m.instanceId))
  ).slice(0, 5);

  const toggleMachine = (instanceId: string) => {
    if (allSelected) {
      props.onChange({ include: [instanceId] });
      return;
    }
    const next = included.includes(instanceId)
      ? included.filter((id) => id !== instanceId)
      : [...included, instanceId];
    // Unchecking the last checked machine returns to All machines.
    props.onChange(next.length > 0 && next.length < onlineMachines.length ? { include: next } : undefined);
  };

  return (
    <div className="all-machines-selector">
      <button
        ref={triggerRef}
        type="button"
        className="all-machines-selector__trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-testid="all-machines-selector"
        onClick={() => setOpen((value) => !value)}
      >
        <span className="all-machines-selector__stack" aria-hidden="true">
          {stackMachines.map((machine) => (
            <span key={machine.instanceId} className="all-machines-selector__disc">
              {machine.celestialIcon ? (
                <CelestialIcon icon={machine.celestialIcon} size={13} />
              ) : (
                <InstanceGlyph instanceId={machine.instanceId} size={13} />
              )}
            </span>
          ))}
        </span>
        <span className="all-machines-selector__label">
          <strong className="all-machines-selector__name">{primaryLabel}</strong>
          <span className="all-machines-selector__meta">
            {" · "}
            {onlineCount} of {totalCount} online
          </span>
        </span>
        <ChevronDownIcon size={12} className="all-machines-selector__caret" />
      </button>

      {open ? (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          tabIndex={-1}
          aria-label="Filter machines"
          className="all-machines-selector__menu"
          data-testid="all-machines-menu"
        >
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={allSelected}
            className={`all-machines-selector__row${allSelected ? " is-checked" : ""}`}
            onClick={() => props.onChange(undefined)}
          >
            <span className="all-machines-selector__check" aria-hidden="true">
              {allSelected ? <CheckIcon size={11} /> : null}
            </span>
            <span className="all-machines-selector__glyph" aria-hidden="true">
              <AllMachinesIcon size={12} />
            </span>
            <span className="all-machines-selector__row-label">All machines</span>
            <span className="all-machines-selector__row-meta">
              {onlineCount} online
            </span>
          </button>

          <div className="all-machines-selector__sep" role="separator" />

          {props.machines.map((machine) => {
            const offline = machine.status === "offline";
            const checked = !offline && !allSelected && included.includes(machine.instanceId);
            const metaText = machine.isLocal
              ? "this Mac"
              : machine.status === "stale"
                ? `no answer · ${formatCompactDuration(machine.staleSinceMs ?? 60_000)}`
                : offline
                  ? `offline${machine.lastSeenAt ? ` · ${formatCompactDuration(Date.now() - machine.lastSeenAt)} ago` : ""}`
                  : "online";
            return (
              <button
                key={machine.instanceId}
                type="button"
                role="menuitemcheckbox"
                aria-checked={checked}
                aria-disabled={offline ? "true" : undefined}
                className={`all-machines-selector__row${checked ? " is-checked" : ""}${offline ? " is-offline" : ""}`}
                onClick={() => {
                  if (offline) return;
                  toggleMachine(machine.instanceId);
                }}
              >
                <span className="all-machines-selector__check" aria-hidden="true">
                  {checked ? <CheckIcon size={11} /> : null}
                </span>
                <span className="all-machines-selector__glyph" aria-hidden="true">
                  {machine.celestialIcon ? (
                    <CelestialIcon icon={machine.celestialIcon} size={13} />
                  ) : (
                    <InstanceGlyph instanceId={machine.instanceId} size={13} />
                  )}
                </span>
                <span className="all-machines-selector__row-label">
                  {machine.shortLabel ?? machine.label}
                </span>
                <span className={`all-machines-selector__dot all-machines-selector__dot--${machine.status}`} aria-hidden="true" />
                <span className="all-machines-selector__row-meta">{metaText}</span>
              </button>
            );
          })}

          {offlineMachines.length > 0 ? (
            <>
              <div className="all-machines-selector__sep" role="separator" />
              <div className="all-machines-selector__note">
                {offlineMachines
                  .map((m) =>
                    m.lastKnownThreadCount !== undefined
                      ? `${m.shortLabel ?? m.label}'s ${m.lastKnownThreadCount} threads return when it reconnects.`
                      : `${m.shortLabel ?? m.label}'s threads return when it reconnects.`,
                  )
                  .join(" ")}
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Dashed subtle footer at the bottom of the All Machines sidebar list when one
 * or more paired peers are offline.
 */
export function AllMachinesOfflineFooter(props: {
  offlineMachines: readonly AllMachinesPeerDescriptor[];
}) {
  if (!props.offlineMachines.length) return null;
  return (
    <div className="all-machines-offline-footer" data-testid="all-machines-offline-footer">
      {props.offlineMachines.map((machine) => {
        const name = machine.shortLabel ?? machine.label;
        const countPart = machine.lastKnownThreadCount !== undefined
          ? ` · ${machine.lastKnownThreadCount} ${machine.lastKnownThreadCount === 1 ? "thread" : "threads"} not shown`
          : "";
        const seenPart = machine.lastSeenAt
          ? ` · last seen ${formatCompactDuration(Date.now() - machine.lastSeenAt)} ago`
          : "";
        return (
          <div key={machine.instanceId} className="all-machines-offline-footer__line">
            {name} is offline{countPart}{seenPart}
          </div>
        );
      })}
    </div>
  );
}

/**
 * `role="status"` banner shown in the thread view when the open thread's owning
 * peer is connected but has not answered within the navigation timeout.
 */
export function AllMachinesStaleBanner(props: {
  machineLabel: string;
  staleSinceMs?: number;
}) {
  const duration = formatCompactDuration(props.staleSinceMs ?? 60_000);
  return (
    <div role="status" className="all-machines-stale-banner" data-testid="all-machines-stale-banner">
      {props.machineLabel} hasn't answered for {duration}. Showing its last known state; a reply waits for it to accept.
    </div>
  );
}

/**
 * Celestial icon stack shown on consolidated project headers in All Machines.
 */
export function ConsolidatedProjectMachineStack(props: {
  members: readonly ConsolidatedProjectMember[];
  machinesById: ReadonlyMap<string, AllMachinesPeerDescriptor>;
}) {
  const uniqueIds = [...new Set(props.members.map((m) => m.instanceId))];
  if (!uniqueIds.length) return null;
  const names = uniqueIds
    .map((id) => props.machinesById.get(id)?.shortLabel ?? props.machinesById.get(id)?.label ?? id)
    .join(", ");
  return (
    <span className="consolidated-project-stack" title={`On ${names}`} aria-label={`On ${names}`}>
      {uniqueIds.slice(0, 5).map((instanceId) => {
        const machine = props.machinesById.get(instanceId);
        return (
          <span key={instanceId} className="consolidated-project-stack__disc" aria-hidden="true">
            {machine?.celestialIcon ? (
              <CelestialIcon icon={machine.celestialIcon} size={11} />
            ) : (
              <InstanceGlyph instanceId={instanceId} size={11} />
            )}
          </span>
        );
      })}
    </span>
  );
}

export type AllMachinesViewContextValue = {
  machinesById: ReadonlyMap<string, AllMachinesPeerDescriptor>;
  localMachine?: {
    instanceId?: string;
    icon?: CelestialIconId;
    label: string;
  };
};

export const AllMachinesViewContext = createContext<AllMachinesViewContextValue | undefined>(undefined);

export function useAllMachinesViewContext(): AllMachinesViewContextValue | undefined {
  return useContext(AllMachinesViewContext);
}

/**
 * Checkout list rendered inside `ProjectHeaderCard` for consolidated projects in
 * the All Machines viewer window (SPEC §1.8).
 */
export function ConsolidatedProjectCheckouts(props: {
  members: readonly ConsolidatedProjectMember[];
  machinesById: ReadonlyMap<string, AllMachinesPeerDescriptor>;
}) {
  if (!props.members.length) return null;
  return (
    <div className="project-card__checkouts" data-testid="consolidated-project-checkouts">
      {props.members.map((member) => {
        const machine = props.machinesById.get(member.instanceId);
        const label = machine?.shortLabel ?? machine?.label ?? member.instanceId;
        const reason = formatConsolidatedMatchReason(member);
        return (
          <div key={`${member.instanceId}:${member.directoryKey}`} className="project-card__checkout-row">
            <span className="project-card__checkout-machine">
              <span aria-hidden="true" className="project-card__checkout-glyph">
                {machine?.celestialIcon ? (
                  <CelestialIcon icon={machine.celestialIcon} size={11} />
                ) : (
                  <InstanceGlyph instanceId={member.instanceId} size={11} />
                )}
              </span>
              <span>{label}</span>
            </span>
            {member.path ? (
              <span className="project-card__checkout-path" title={member.path}>
                {member.path}
              </span>
            ) : null}
            {reason ? (
              <span className="project-card__checkout-reason">{reason}</span>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export function formatConsolidatedMatchReason(member: ConsolidatedProjectMember): string {
  switch (member.matchReason) {
    case "origin":
      return "same origin";
    case "remote":
      return member.matchedRemote ? `fork of ${member.matchedRemote}` : "shared fetch remote";
    case "name":
      return "same name, no remote";
    case "workspace":
      return "Workspaces";
    case "unlinked":
      return "No linked directory";
    default:
      return member.repositoryKey ?? "primary checkout";
  }
}
