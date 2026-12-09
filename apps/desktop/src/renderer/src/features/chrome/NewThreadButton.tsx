import {
  useId,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { NewThreadIcon } from "../../icons";
import { NEW_SCRATCH_THREAD_LABEL } from "../../lib/scratch-workspace-labels";
import { useMenuNavigation } from "../../lib/useMenuNavigation";
import { useHoverTransitionGrace } from "../../lib/useHoverTransitionGrace";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import { FederationTargetMenuSection } from "./FederationTargetMenuSection";
import type { FederationThreadTarget } from "./federation-thread-targets";

/**
 * The masthead "New thread" button with a hover/focus flyout.
 *
 * Clicking the button keeps its original behavior: start a new thread in the
 * directory the navigation context resolves to (`onCreateThread`). Hovering or
 * focusing the button reveals a flyout that makes the available outcomes
 * explicit:
 *
 *   1. New chat in <directory>     → `onCreateThread` (context default)
 *   2. New chat without a directory → `onCreateThreadWithoutDirectory`
 *   3. Add a Project Directory…     → open its new-thread composer
 *   4. New chat on → <instance>     → open that owner's launchpad
 *
 * The flyout renders when any one of those exists — a meaningful directory
 * choice, a reachable instance, or the project-registration action. That last
 * disjunct keeps "Add a Project Directory…" reachable even when the current
 * context is already directory-less and no peer is enrolled.
 *
 * Shared by the sidebar masthead and the relocated thread-header / Windows
 * title-bar placements so every surface reads identically.
 */
export type NewThreadButtonProps = {
  addingProjectDirectory?: boolean;
  creatingThread?: boolean;
  /**
   * Label of the directory the default action resolves to, or undefined when
   * that's the directory-less workspace (no meaningful flyout to show).
   */
  directoryLabel?: string;
  onAddProjectDirectory?: () => void | Promise<void>;
  onCreateThread: () => void | Promise<void>;
  onCreateThreadWithoutDirectory?: () => void | Promise<void>;
  onCreateThreadOnTarget?: (instanceId: string) => void | Promise<void>;
  remoteTargets?: readonly FederationThreadTarget[];
  remoteProjectActions?: RemoteProjectMenuActions;
};

export type RemoteProjectMenuActions = {
  targets: readonly Pick<FederationThreadTarget, "instanceId" | "label" | "shortLabel">[];
  open: (target: RemoteProjectMenuActions["targets"][number], trigger: HTMLButtonElement | null) => void;
};

export function NewThreadButton(props: NewThreadButtonProps): ReactElement {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLSpanElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const restoreFromProjectDialog = useRef(false);
  const menuId = useId();
  const tooltip = useViewportTooltip({ className: "viewport-tooltip" });
  const {
    cancelHoverDismiss,
    dismissAfterGrace,
    dismissImmediately,
  } = useHoverTransitionGrace(() => {
    setOpen(false);
    tooltip.hide();
  });

  const hasDirectoryChoice = Boolean(
    props.directoryLabel && props.onCreateThreadWithoutDirectory,
  );
  const hasRemoteTargets = Boolean(
    props.onCreateThreadOnTarget && props.remoteTargets?.length,
  );
  const projectTargets = props.remoteProjectActions?.targets ?? [];
  const standaloneProjectTargets = projectTargets.filter((project) => !hasRemoteTargets
    || !props.remoteTargets?.some((target) => target.instanceId === project.instanceId && target.availability === "available"));
  const openRemoteProject = (target: RemoteProjectMenuActions["targets"][number]) => {
    dismissImmediately();
    restoreFromProjectDialog.current = true;
    props.remoteProjectActions?.open(target, buttonRef.current);
  };
  const hasFlyout =
    hasDirectoryChoice
    || hasRemoteTargets
    || Boolean(props.remoteProjectActions?.targets.length)
    || Boolean(props.onAddProjectDirectory);
  const menuOpen = open && hasFlyout && !props.creatingThread;

  // With no flyout to reveal, keep a plain "New thread" tooltip so the button
  // has the same hover/focus affordance as its (tooltip-bearing) siblings.
  const showTooltip = (): void => {
    if (!hasFlyout && buttonRef.current) {
      tooltip.show(buttonRef.current, "New thread");
    }
  };

  useMenuNavigation({
    open: menuOpen, menuRef, triggerRef: buttonRef,
    onClose: dismissImmediately, includeAriaDisabled: true, focusOnOpen: false,
  });

  return (
    <span
      ref={wrapperRef}
      className="new-thread-button"
      data-state={menuOpen ? "open" : "closed"}
      onMouseEnter={() => {
        cancelHoverDismiss();
        setOpen(true);
        showTooltip();
      }}
      onMouseLeave={dismissAfterGrace}
      onFocus={(event) => {
        // Only react to focus entering the wrapper from outside. Focus moving
        // within the wrapper (e.g. Escape refocusing the trigger from a menu
        // item) must not re-open the menu or re-trigger the tooltip.
        if (wrapperRef.current?.contains(event.relatedTarget as Node)) {
          return;
        }
        if (restoreFromProjectDialog.current) {
          restoreFromProjectDialog.current = false;
          return;
        }
        cancelHoverDismiss();
        setOpen(true);
        showTooltip();
      }}
      onBlur={(event) => {
        if (!wrapperRef.current?.contains(event.relatedTarget as Node)) {
          dismissImmediately();
        }
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        aria-label="New thread"
        aria-haspopup={hasFlyout ? "menu" : undefined}
        aria-expanded={hasFlyout ? menuOpen : undefined}
        aria-controls={menuOpen ? menuId : undefined}
        className="sidebar__icon-button"
        disabled={Boolean(props.creatingThread)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" && hasFlyout && !menuOpen) {
            event.preventDefault();
            setOpen(true);
          }
        }}
        onClick={() => {
          dismissImmediately();
          void props.onCreateThread();
        }}
      >
        <NewThreadIcon size={16} strokeWidth={1.5} aria-hidden="true" />
      </button>

      {menuOpen ? (
        <div
          className="new-thread-menu"
          onMouseEnter={cancelHoverDismiss}
        >
          <div
            ref={menuRef}
            className="new-thread-menu__card"
            id={menuId}
            role="menu"
            aria-label="New thread options"
          >
            {hasDirectoryChoice ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="new-thread-menu__item"
                  onClick={() => {
                    dismissImmediately();
                    void props.onCreateThread();
                  }}
                >
                  New chat in {props.directoryLabel}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="new-thread-menu__item"
                  onClick={() => {
                    dismissImmediately();
                    void props.onCreateThreadWithoutDirectory?.();
                  }}
                >
                  {NEW_SCRATCH_THREAD_LABEL}
                </button>
              </>
            ) : (
              <button
                type="button"
                role="menuitem"
                className="new-thread-menu__item"
                onClick={() => {
                  dismissImmediately();
                  void props.onCreateThread();
                }}
              >
                {NEW_SCRATCH_THREAD_LABEL}
              </button>
            )}
            {/* Fixed actions stay above the scrollable list of machines. */}
            {props.onAddProjectDirectory ? (
              <>
                <div className="new-thread-menu__separator" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="new-thread-menu__item"
                  // Keep the in-progress state available to keyboard users.
                  aria-disabled={props.addingProjectDirectory || undefined}
                  onClick={() => {
                    if (props.addingProjectDirectory) {
                      return;
                    }
                    dismissImmediately();
                    void props.onAddProjectDirectory?.();
                  }}
                >
                  {props.addingProjectDirectory
                    ? "Adding Project Directory…"
                    : "Add a Project Directory…"}
                </button>
              </>
            ) : null}
            {standaloneProjectTargets.length ? (
              <>
                <div className="new-thread-menu__separator" role="separator" />
                {standaloneProjectTargets.map((target) => (
                  <button className="new-thread-menu__item" key={target.instanceId} role="menuitem" type="button"
                    title={target.label} onClick={() => openRemoteProject(target)}>
                    Add project on {target.shortLabel ?? target.label}…
                  </button>
                ))}
              </>
            ) : null}
            {hasRemoteTargets && props.remoteTargets ? (
              <>
                <div className="new-thread-menu__separator" role="separator" />
                <FederationTargetMenuSection
                  targets={props.remoteTargets}
                  onSelect={(instanceId) => {
                    dismissImmediately();
                    void props.onCreateThreadOnTarget?.(instanceId);
                  }}
                  onAddProject={openRemoteProject}
                  canAddProject={(instanceId) => projectTargets.some((target) => target.instanceId === instanceId)}
                />
              </>
            ) : null}
          </div>
        </div>
      ) : null}
      {tooltip.tooltipNode}
    </span>
  );
}
