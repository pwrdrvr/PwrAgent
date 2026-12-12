import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import {
  MAX_FACTORY_WORKTREE_POOL_SIZE,
  type FactoryWorktreePoolSlotState,
  type FactoryWorktreePoolSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import { MoreHorizontalIcon } from "../../icons";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useDismissOnOutsidePointer } from "../../lib/useDismissOnOutsidePointer";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import "./factory-warm-worktree-pool.css";

const labels: Record<FactoryWorktreePoolSlotState | "empty", string> = {
  idle: "Idle",
  leased: "Leased",
  resetting: "Resetting",
  dirty_quarantined: "Quarantined",
  empty: "Not warmed",
};

export function WorktreePoolSizeStepper({ size, disabled, onChange }: {
  size: number;
  disabled?: boolean;
  onChange: (size: number) => void;
}) {
  return (
    <div className="factory-stepper" role="group" aria-label="Warm worktree pool size">
      <button type="button" aria-label="Fewer warm worktrees" disabled={disabled || size === 0}
        onClick={() => onChange(size - 1)}>−</button>
      <span className="factory-num" aria-live="polite" data-off={size === 0 ? "true" : undefined}>
        {size === 0 ? "Off" : size}
      </span>
      <button type="button" aria-label="More warm worktrees" disabled={disabled || size >= MAX_FACTORY_WORKTREE_POOL_SIZE}
        onClick={() => onChange(size + 1)}>+</button>
    </div>
  );
}

function formatBytes(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

export function FactoryWarmWorktreePool({ size, slots, cleanupWarning, busy, repoDefault, onChange, onMeasure, onPurge }: {
  size: number;
  slots: FactoryWorktreePoolSnapshot["slots"];
  cleanupWarning?: string;
  busy?: boolean;
  repoDefault?: boolean;
  onChange: (size: number) => Promise<unknown> | void;
  onMeasure: () => Promise<unknown> | void;
  onPurge: () => Promise<unknown> | void;
}) {
  const labelId = useId();
  const confirmTitleId = useId();
  const [confirming, setConfirming] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [running, setRunning] = useState(false);
  const disabled = busy || running;

  async function run(action: () => Promise<unknown> | void, message: string): Promise<boolean> {
    setFailure(undefined);
    setRunning(true);
    try {
      const result = await action();
      if (result === false || (result && typeof result === "object" && "ok" in result && result.ok === false)) {
        setFailure(result && typeof result === "object" && "error" in result && typeof result.error === "string"
          ? result.error : message);
        return false;
      }
      return true;
    } catch (error) {
      setFailure(error instanceof Error ? error.message : message);
      return false;
    } finally {
      setRunning(false);
    }
  }
  // Purge lives in the pool's actions menu; its confirmation hands focus back
  // to the menu's trigger, the control the operator started from.
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const closeMenu = () => setMenuOpen(false);
  useMenuNavigation({ open: menuOpen, menuRef: menu, triggerRef: menuTrigger, onClose: closeMenu });
  useDismissOnOutsidePointer(menuOpen, menu, closeMenu, menuTrigger);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const confirmation = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (confirming) cancelButton.current?.focus();
  }, [confirming]);
  function cancelPurge() {
    setConfirming(false);
    requestAnimationFrame(() => menuTrigger.current?.focus());
  }
  useDismissableLayer({ open: confirming, surfaceRef: confirmation, triggerRef: menuTrigger, onDismiss: cancelPurge });
  const tiles = Array.from({ length: Math.max(size, Math.min(slots.length, MAX_FACTORY_WORKTREE_POOL_SIZE)) }, (_, index) => (
    slots[index]?.state ?? "empty"
  ));
  // Purge removes every slot not leased to an item: idle and quarantined
  // ones, and a resetting one once its reset finishes.
  const purgeable = slots.flatMap((slot, index) => (slot.state === "leased" ? [] : [{ slot, number: index + 1 }]));
  const purgeableCount = purgeable.length;
  const purgeableBytes = purgeable.every(({ slot }) => slot.bytes !== undefined)
    ? purgeable.reduce((total, { slot }) => total + (slot.bytes ?? 0), 0)
    : undefined;
  const leasedCount = slots.length - purgeableCount;
  const bytes = slots.every((slot) => slot.bytes !== undefined)
    ? slots.reduce((total, slot) => total + (slot.bytes ?? 0), 0)
    : undefined;

  return (
    <div className="factory-ap-field" data-testid="factory-worktree-pool-section">
      <div className="factory-ap-field__head">
        <span className="factory-ap-field__label" id={labelId}>Warm worktrees</span>
        <span className="factory-ap-source-pill" data-source={repoDefault ? "repo" : "local"}>
          {repoDefault ? "Repo .pwragent/FACTORY.md" : "Profile"}
        </span>
      </div>
      <div className="factory-ap-pool" role="group" aria-labelledby={labelId}>
        <div className="factory-ap-pool__size">
          <div className="factory-ap-caps__stage">
            <span className="factory-ap-caps__name">Pool size</span>
            <span className="factory-ap-caps__desc">
              {size === 0 ? "Every item starts in a fresh worktree" : "Kept warm on this machine between items"}
            </span>
          </div>
          <WorktreePoolSizeStepper size={size} disabled={disabled}
            onChange={(next) => void run(() => onChange(next), "Could not change the worktree pool size.")} />
          <span className="factory-ap-caps__ceiling" data-at-ceiling={size === MAX_FACTORY_WORKTREE_POOL_SIZE ? "true" : undefined}>max {MAX_FACTORY_WORKTREE_POOL_SIZE}</span>
        </div>
        {tiles.length > 0 ? (
          <div className="factory-ap-pool__strip" style={{ "--pool-cols": Math.max(4, tiles.length) } as CSSProperties}
            data-dense={tiles.length > 4 ? "true" : undefined} aria-hidden="true">
            {tiles.map((state, index) => (
              <span key={index} className="factory-ap-pool__tile" data-state={state}>
                <span>{index + 1}</span><span className="factory-ap-pool__tile-word">{labels[state]}</span>
                <span className="factory-ap-pool__mark" data-state={state} />
              </span>
            ))}
          </div>
        ) : null}
        {!slots.length && size > 0 ? <div className="factory-ap-pool__empty">Slots warm up as items finish here.</div> : null}
        {slots.length > 0 ? (
          <ul className="factory-ap-pool__list" aria-label="Warm worktree slots">
            {slots.map((slot, index) => (
              <li key={slot.path} className="factory-ap-pool__slot" data-state={slot.state}>
                <span className="factory-ap-pool__mark" data-state={slot.state} aria-hidden="true" />
                <div className="factory-ap-pool__slot-main">
                  <span className="factory-ap-pool__slot-name">
                    <b>Slot {index + 1}</b><span className="factory-ap-pool__slot-state">{labels[slot.state]}</span>
                  </span>
                  <code className="factory-ap-pool__slot-detail" title={slot.path}>{slot.path}</code>
                </div>
                <span className="factory-ap-pool__bytes">{slot.bytes === undefined ? "—" : formatBytes(slot.bytes)}</span>
              </li>
            ))}
          </ul>
        ) : null}
        {confirming ? (
          <div className="factory-ap-pool__confirm" role="group" aria-labelledby={confirmTitleId} ref={confirmation}>
            <b className="factory-ap-pool__confirm-title" id={confirmTitleId} data-testid="factory-pool-purge-summary">
              Purge deletes {purgeableCount} idle checkout{purgeableCount === 1 ? "" : "s"}
              {" · "}
              {purgeableBytes === undefined ? "size not measured" : formatBytes(purgeableBytes)}
            </b>
            <ul className="factory-ap-pool__confirm-slots" aria-label="Checkouts Purge deletes">
              {purgeable.map(({ slot, number }) => (
                <li key={slot.path}>
                  <span className="factory-ap-pool__confirm-slot">
                    Slot {number} · {labels[slot.state]}{slot.bytes === undefined ? "" : ` · ${formatBytes(slot.bytes)}`}
                  </span>
                  <code
                    className="factory-ap-pool__slot-detail tooltip-target"
                    data-tooltip={slot.path}
                    data-tooltip-format="identifier"
                    data-tooltip-if-clipped=""
                    data-tooltip-clip=""
                  >
                    {slot.path}
                  </code>
                </li>
              ))}
            </ul>
            <p className="factory-ap-pool__confirm-body">
              The build caches inside them go too.
              {leasedCount > 0
                ? ` ${leasedCount} leased checkout${leasedCount === 1 ? " keeps its" : "s keep their"} work.`
                : null}
            </p>
            <div className="factory-ap-pool__confirm-actions">
              <button type="button" className="button button--secondary factory-btn--sm"
                ref={cancelButton}
                onClick={cancelPurge}>Cancel</button>
              <button type="button" className="button button--danger factory-btn--sm" disabled={disabled || !purgeableCount}
                onClick={(event) => {
                  // Move focus before the pending request disables the focused button.
                  if (event.currentTarget === document.activeElement) cancelButton.current?.focus();
                  void run(onPurge, "Could not purge worktrees.").then((purged) => {
                    if (purged) {
                      setConfirming(false);
                      requestAnimationFrame(() => menuTrigger.current?.focus());
                    }
                  });
                }}>Purge worktrees</button>
            </div>
          </div>
        ) : slots.length > 0 ? (
          <div className="factory-ap-pool__foot">
            <span className="factory-ap-pool__totals">
              <span><b>{slots.length}</b> checkout{slots.length === 1 ? "" : "s"}</span>
              {bytes === undefined ? (
                <button type="button" className="button button--ghost factory-btn--sm" disabled={disabled} onClick={() => void run(onMeasure, "Could not measure disk usage.")}>Measure disk</button>
              ) : <span><b>{formatBytes(bytes)}</b> on disk</span>}
            </span>
            <div className="factory-ap-pool__menu-wrap">
              <button
                ref={menuTrigger}
                type="button"
                className="factory-icon-btn"
                aria-label="Worktree pool actions"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                data-testid="factory-pool-menu"
                disabled={disabled}
                onClick={() => setMenuOpen((open) => !open)}
              >
                <MoreHorizontalIcon size={14} />
              </button>
              {menuOpen ? (
                <div ref={menu} className="factory-method-menu factory-ap-pool__menu" data-align="end"
                  role="menu" aria-label="Worktree pool actions" tabIndex={-1}>
                  <button type="button" role="menuitem" disabled={disabled}
                    onClick={() => {
                      setMenuOpen(false);
                      void run(onMeasure, "Could not measure disk usage.");
                    }}>
                    {bytes === undefined ? "Measure disk" : "Measure disk again"}
                  </button>
                  <button type="button" role="menuitem" disabled={disabled || !purgeableCount}
                    onClick={() => {
                      setMenuOpen(false);
                      setConfirming(true);
                    }}>
                    Purge…
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
      {failure ? <div className="factory-ap-help" role="alert">{failure}</div> : null}
      {cleanupWarning ? <div className="factory-ap-help" role="status">Pool size saved. {cleanupWarning}</div> : null}
      <div className="factory-ap-help">
        {repoDefault ? <>The repository sets <code>placement.worktree_pool_size</code> in <code>.pwragent/FACTORY.md</code>. </> : null}
        Finished worktrees reset to the base branch and keep ignored build caches like <code>target/</code> and <code>node_modules/</code>.
        Each slot is a separate checkout on this machine. Factory skips quarantined slots.
      </div>
    </div>
  );
}
