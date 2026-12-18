import type { ReactElement } from "react";
import { FolderPlusIcon, NewThreadIcon } from "../../icons";

export type DayOneLaunchpadHeroProps = {
  pickingDirectory?: boolean;
  pickDirectoryError?: string;
  onOpenProjectFolder?: () => void;
  onTryScratchThread: () => void;
};

/**
 * Intentional Day-1 launchpad choice shown above the composer when a fresh
 * profile has no registered project folders yet. The real composer stays live
 * directly underneath so the operator can also type immediately.
 */
export function DayOneLaunchpadHero(props: DayOneLaunchpadHeroProps): ReactElement {
  return (
    <section
      aria-label="Start your first thread"
      className="launchpad-empty-hero"
    >
      <div className="launchpad-empty-hero__inner">
        <p className="launchpad-empty-hero__eyebrow">First thread</p>
        <h2 className="launchpad-empty-hero__title">Start your first thread</h2>
        <p className="launchpad-empty-hero__description">
          Open a project folder for Git branch and worktree tools, or write directly in a scratch thread.
        </p>
        <div className="launchpad-empty-hero__actions">
          {props.onOpenProjectFolder ? (
            <button
              type="button"
              className="launchpad-empty-hero__button launchpad-empty-hero__button--primary"
              aria-busy={props.pickingDirectory || undefined}
              disabled={props.pickingDirectory}
              onClick={props.onOpenProjectFolder}
            >
              <FolderPlusIcon size={14} aria-hidden="true" />
              <span>{props.pickingDirectory ? "Opening folder…" : "Open a project folder"}</span>
            </button>
          ) : null}
          <button
            type="button"
            className="launchpad-empty-hero__button launchpad-empty-hero__button--secondary"
            onClick={props.onTryScratchThread}
          >
            <NewThreadIcon size={14} aria-hidden="true" />
            <span>Try in a scratch thread</span>
          </button>
        </div>
        {props.pickDirectoryError ? (
          <p className="launchpad-empty-hero__error" role="alert">
            {props.pickDirectoryError}
          </p>
        ) : null}
      </div>
    </section>
  );
}
