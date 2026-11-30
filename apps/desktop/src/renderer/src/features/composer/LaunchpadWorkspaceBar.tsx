import { useCallback, useRef, type ReactElement, type ReactNode } from "react";
import type {
  CodexEnvironmentOption,
  NavigationLaunchpadDraft,
} from "@pwragent/shared/contracts/navigation";
import type { NavigationDirectoryView as NavigationDirectorySummary } from "../../lib/navigation-loaded-rows";
import { FileCodeIcon, FolderIcon, WorktreeIcon } from "../../icons";
import { SCRATCH_WORKSPACE_LABEL } from "../../lib/scratch-workspace-labels";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import { BranchPicker, type LaunchpadBranchOption } from "./BranchPicker";
import { ComposerDropdown } from "./ComposerDropdown";
import { ProjectPicker } from "./ProjectPicker";

export type LaunchpadWorkspaceBarProps = {
  launchpad: NavigationLaunchpadDraft;
  directory?: NavigationDirectorySummary;
  directories: NavigationDirectorySummary[];
  disabled: boolean;
  canUpdateLaunchpad: boolean;
  isSameWorktreeSubthread: boolean;
  workspaceValue: NavigationLaunchpadDraft["workMode"];
  workspaceOptions: Array<{ value: NavigationLaunchpadDraft["workMode"]; label: string }>;
  worktreeUnavailableReason?: string;
  onRefreshWorktreeAvailability?: () => void;
  onChangeWorkMode: (mode: NavigationLaunchpadDraft["workMode"]) => void;
  branchValue: string;
  branchOptions: LaunchpadBranchOption[];
  onChangeBranch: (branchName: string | undefined) => void;
  environmentOptions: CodexEnvironmentOption[];
  environmentBusy: boolean;
  environmentMenuAction?: { label: string; onSelect: () => void };
  onChangeEnvironment: (environmentId: string) => void;
  hasProjectPicker: boolean;
  nativePickingDisabled: boolean;
  pickDirectoryError?: string;
  pickingDirectory?: boolean;
  onSelectDirectory?: (directory: NavigationDirectorySummary) => void;
  onSelectNoDirectory?: () => void;
  onPickDirectoryFromDisk?: () => void;
  machineChip?: ReactNode;
};

/**
 * Compact, visible workspace bar at the top of a new-thread launchpad composer.
 * Exposes Project selection and the explicit Local / New worktree toggle in one
 * glance (with Base branch and Environment inline when relevant) instead of
 * nesting them behind an icon-only Where popover.
 */
const WORKTREE_HOVER_REFRESH_COOLDOWN_MS = 5_000;

export function LaunchpadWorkspaceBar(
  props: LaunchpadWorkspaceBarProps,
): ReactElement | null {
  const lastWorktreeHoverRefreshRef = useRef<{ directoryKey: string; at: number } | undefined>(
    undefined,
  );
  const handleWorktreeHoverRefresh = useCallback(() => {
    if (!props.onRefreshWorktreeAvailability) {
      return;
    }
    const now = Date.now();
    const last = lastWorktreeHoverRefreshRef.current;
    if (
      last
      && last.directoryKey === props.launchpad.directoryKey
      && now - last.at < WORKTREE_HOVER_REFRESH_COOLDOWN_MS
    ) {
      return;
    }
    lastWorktreeHoverRefreshRef.current = {
      directoryKey: props.launchpad.directoryKey,
      at: now,
    };
    props.onRefreshWorktreeAvailability();
  }, [props.launchpad.directoryKey, props.onRefreshWorktreeAvailability]);
  const getTooltipHorizontalBounds = useCallback((target: HTMLElement) => {
    const bar = target.closest<HTMLElement>(
      ".composer__launchpad-bar, .composer__setup",
    );
    if (!bar) {
      return undefined;
    }
    const { left, right } = bar.getBoundingClientRect();
    return { left, right };
  }, []);
  const { tooltipId, showAfterDelay, hide, visible, tooltipNode } =
    useViewportTooltip({
      className: "viewport-tooltip",
      getHorizontalBounds: getTooltipHorizontalBounds,
    });

  const showCheckoutToggle = props.launchpad.directoryKind === "directory";
  const showEnvironment = props.environmentOptions.length > 0;
  const showMachine = Boolean(props.machineChip);

  if (!props.hasProjectPicker && !showCheckoutToggle && !showEnvironment && !showMachine) {
    return null;
  }

  const localOption = props.workspaceOptions.find((option) => option.value === "local");
  const worktreeOption = props.workspaceOptions.find((option) => option.value === "worktree");
  const localLabel = localOption?.label ?? "Local";
  const worktreeAvailable = Boolean(worktreeOption);
  const worktreeTooltip = !worktreeAvailable ? props.worktreeUnavailableReason : undefined;

  return (
    <div
      aria-label="New thread workspace"
      className="composer__launchpad-bar"
      role="group"
    >
      {props.hasProjectPicker ? (
        <ProjectPicker
          value={
            props.directory && props.directory.kind === "directory"
              ? props.directory
              : undefined
          }
          directories={props.directories}
          disabled={props.disabled}
          emptyLabel={SCRATCH_WORKSPACE_LABEL}
          nativePickingDisabled={props.nativePickingDisabled}
          pickError={props.pickDirectoryError}
          picking={props.pickingDirectory}
          onSelect={(directory) => {
            props.onSelectDirectory?.(directory);
          }}
          onSelectNoDirectory={props.onSelectNoDirectory}
          onPickFromDisk={props.onPickDirectoryFromDisk}
        />
      ) : null}

      {showCheckoutToggle ? (
        <div
          aria-label="Workspace mode"
          className="composer__checkout-toggle"
          data-value={props.workspaceValue}
          role="group"
          onMouseEnter={(event) => {
            if (worktreeTooltip) {
              showAfterDelay(event.currentTarget, worktreeTooltip);
            }
          }}
          onMouseLeave={hide}
          onPointerEnter={props.onRefreshWorktreeAvailability ? handleWorktreeHoverRefresh : undefined}
        >
          {props.isSameWorktreeSubthread ? (
            <button
              type="button"
              aria-pressed="true"
              className="composer__checkout-option composer__checkout-option--worktree is-active"
              disabled
            >
              <WorktreeIcon size={12} aria-hidden="true" />
              <span>{localLabel}</span>
            </button>
          ) : (
            <>
              <button
                type="button"
                aria-pressed={props.workspaceValue === "local"}
                className={`composer__checkout-option${
                  props.workspaceValue === "local" ? " is-active" : ""
                }`}
                data-work-mode="local"
                disabled={props.disabled || !props.canUpdateLaunchpad}
                onClick={() => {
                  if (props.workspaceValue !== "local") {
                    props.onChangeWorkMode("local");
                  }
                }}
              >
                <FolderIcon size={12} aria-hidden="true" />
                <span>{localLabel}</span>
              </button>
              <button
                type="button"
                aria-describedby={visible && worktreeTooltip ? tooltipId : undefined}
                aria-description={worktreeTooltip}
                aria-pressed={props.workspaceValue === "worktree"}
                className={`composer__checkout-option composer__checkout-option--worktree${
                  props.workspaceValue === "worktree" ? " is-active" : ""
                }`}
                data-work-mode="worktree"
                disabled={props.disabled || !props.canUpdateLaunchpad || !worktreeAvailable}
                onClick={() => {
                  if (props.workspaceValue !== "worktree") {
                    props.onChangeWorkMode("worktree");
                  }
                }}
              >
                <WorktreeIcon size={12} aria-hidden="true" />
                <span>New worktree</span>
              </button>
            </>
          )}
          {tooltipNode}
        </div>
      ) : null}

      {showCheckoutToggle
        && props.workspaceValue === "worktree"
        && props.branchOptions.length > 0 ? (
          <BranchPicker
            ariaLabel="Base branch"
            id="launchpad-branch"
            disabled={props.disabled}
            projectLabel={props.directory?.label}
            value={props.branchValue}
            options={props.branchOptions}
            onChange={(value) => {
              props.onChangeBranch(value || undefined);
            }}
          />
        ) : null}

      {showEnvironment ? (
        <ComposerDropdown
          ariaLabel="Environment"
          busy={props.environmentBusy}
          compact
          disabled={props.disabled}
          menuAction={props.environmentMenuAction}
          icon={FileCodeIcon}
          value={props.launchpad.codexEnvironmentId ?? ""}
          options={[
            { label: "No environment", value: "" },
            ...props.environmentOptions.map((environment) => ({
              label: environment.name,
              value: environment.id,
            })),
          ]}
          onChange={props.onChangeEnvironment}
        />
      ) : null}

      {props.machineChip}
    </div>
  );
}
