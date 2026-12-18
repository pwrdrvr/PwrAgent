import type { ReactElement } from "react";
import { CloseIcon, WorktreeIcon } from "../../icons";

export type SecondThreadWorktreePromptProps = {
  projectLabel: string;
  busy?: boolean;
  onStartNewWorktree: () => void;
  onDismiss: () => void;
};

/**
 * Dismissible contextual action surfaced after a fresh profile completes its
 * first response in a Git repository. Opens the project's launchpad with
 * New worktree pre-selected so Thread 2 stays isolated from Thread 1.
 */
export function SecondThreadWorktreePrompt(
  props: SecondThreadWorktreePromptProps,
): ReactElement {
  return (
    <aside
      aria-label="Start a second thread in a new worktree"
      className="second-thread-worktree-cta"
    >
      <div className="second-thread-worktree-cta__body">
        <WorktreeIcon
          size={14}
          className="second-thread-worktree-cta__icon"
          aria-hidden="true"
        />
        <div className="second-thread-worktree-cta__copy">
          <span className="second-thread-worktree-cta__title">
            Run a second task in parallel
          </span>
          <span className="second-thread-worktree-cta__detail">
            Open a separate thread in {props.projectLabel} inside its own Git worktree.
          </span>
        </div>
      </div>
      <div className="second-thread-worktree-cta__actions">
        <button
          type="button"
          className="second-thread-worktree-cta__button"
          disabled={props.busy}
          onClick={props.onStartNewWorktree}
        >
          Start in new worktree
        </button>
        <button
          type="button"
          className="second-thread-worktree-cta__dismiss"
          aria-label="Dismiss new worktree suggestion"
          onClick={props.onDismiss}
        >
          <CloseIcon size={13} aria-hidden="true" />
        </button>
      </div>
    </aside>
  );
}
