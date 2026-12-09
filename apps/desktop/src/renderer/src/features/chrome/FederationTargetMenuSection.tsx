import { useId, type ReactElement } from "react";
import { FolderPlusIcon } from "../../icons";
import {
  describeFederationThreadTargetAvailability,
  FEDERATION_PROJECT_STATE_LABEL,
  FEDERATION_TARGET_AVAILABILITY_LABEL,
  listedFederationPeerTargets,
  type FederationThreadTarget,
} from "./federation-thread-targets";

/**
 * Whether a peer has the project a directory row's menu was opened from.
 * `checking` stays clickable: the open itself resolves the project and
 * reports a miss, so a slow peer never holds the row hostage.
 */
export type FederationTargetProjectState = "checking" | "present" | "missing";

/**
 * The "New chat on <machine>" group shared by the New Thread flyout and the
 * per-directory launchpad split button, so both surfaces read identically.
 *
 * The verb lives in the group label rather than on each row. Rows are
 * `text-overflow: ellipsis` inside a card capped at 320px, and repeating
 * "New chat on " per row spent about a quarter of that budget pushing the
 * machine label — including the ` / <profile>` suffix that exists precisely
 * to tell two entries apart — toward the clip.
 *
 * The label is a real `role="group"` with `aria-labelledby` rather than a
 * presentational div: without it a screen reader hears one undifferentiated
 * run of menu items and never learns that these ones start work on another
 * machine.
 */
export function FederationTargetMenuSection(props: {
  onSelect: (instanceId: string) => void;
  targets: readonly FederationThreadTarget[];
  /** Project the rows start a thread in, when the menu is project-scoped. */
  projectLabel?: string;
  projectStates?: Readonly<Record<string, FederationTargetProjectState>>;
  canAddProject?: (instanceId: string) => boolean;
  onAddProject?: (target: FederationThreadTarget) => void;
}): ReactElement {
  const labelId = useId();
  return (
    <div role="group" aria-labelledby={labelId}>
      <div className="new-thread-menu__section-label" id={labelId}>
        New chat on
      </div>
      {/* Connected machines only. Callers pass the listed set already; this
          keeps a caller that forgets from bringing the offline rows back. */}
      {listedFederationPeerTargets(props.targets).map((target) => {
        const projectState = target.availability === "available"
          ? props.projectStates?.[target.instanceId]
          : undefined;
        // A connected peer without the project is listed, not dropped: it
        // is up, so leaving it out would read as a bug, and the reason is
        // about this project, not the machine.
        const missingProject = projectState === "missing";
        const stateLabel = missingProject
          ? FEDERATION_PROJECT_STATE_LABEL.missing
          : projectState === "checking"
            ? FEDERATION_PROJECT_STATE_LABEL.checking
            : FEDERATION_TARGET_AVAILABILITY_LABEL[target.availability];
        const unavailable = target.availability !== "available" || missingProject;
        const title = missingProject
          ? `${target.label} has no project named ${props.projectLabel ?? "this"}`
          : [
              target.shortLabel ? target.label : undefined,
              describeFederationThreadTargetAvailability(target.availability),
            ].filter(Boolean).join(" · ") || undefined;
        const create = (
          <button
            key={target.instanceId}
            type="button"
            role="menuitem"
            className="new-thread-menu__item new-thread-menu__item--target"
            // Keep unavailable machines and their reasons in the menu's keyboard walk.
            aria-disabled={unavailable || undefined}
            title={title}
            onClick={() => {
              if (unavailable) {
                return;
              }
              props.onSelect(target.instanceId);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowRight" && props.canAddProject?.(target.instanceId)) {
                (event.currentTarget.nextElementSibling as HTMLElement | null)?.focus();
                event.preventDefault();
              }
            }}
          >
            <span
              aria-hidden="true"
              className="new-thread-menu__target-dot"
              data-availability={missingProject ? "no-project" : target.availability}
            />
            <span className="new-thread-menu__target-name">{target.shortLabel ?? target.label}</span>
            {stateLabel ? (
              <span className="new-thread-menu__target-state">{stateLabel}</span>
            ) : null}
          </button>
        );
        if (unavailable || !props.canAddProject?.(target.instanceId) || !props.onAddProject) return create;
        const addLabel = `Add project on ${target.shortLabel ?? target.label}…`;
        return (
          <div key={target.instanceId} className="new-thread-menu__project-split">
            {create}
            <button type="button" role="menuitem" className="new-thread-menu__item new-thread-menu__project-add tooltip-target"
              aria-label={addLabel} data-tooltip={addLabel} onClick={() => props.onAddProject?.(target)}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft") {
                  (event.currentTarget.previousElementSibling as HTMLElement | null)?.focus();
                  event.preventDefault();
                }
              }}>
              <FolderPlusIcon size={15} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
