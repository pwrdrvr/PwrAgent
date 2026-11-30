import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../../lib/desktop-api";
import { ComposerPrMenu } from "../../composer/ComposerPrMenu";
import { deriveThreadAutoFix, type ThreadAutoFixSettings } from "../../composer/thread-auto-fix";
import {
  getPrimaryWorkspaceRepository,
  primaryWorkspacePullRequests,
} from "../../composer/thread-workspace";

/** The Settings and callbacks the PR row's Auto-fix control reads. */
export type DetailsAutoFixSettings = ThreadAutoFixSettings;

/**
 * The PR row's Auto-fix control: the composer's PR automation menu, from the
 * same `deriveThreadAutoFix`, labelled in words. The row beside it already
 * names the PR.
 */
export function DetailsAutoFixButton(props: {
  thread: NavigationThreadSummary;
  desktopApi?: DesktopApi;
  settings: DetailsAutoFixSettings;
  onOpenChange?: (open: boolean) => void;
}) {
  const { thread } = props;
  if (!getPrimaryWorkspaceRepository(thread)) return null;
  const autoFix = deriveThreadAutoFix(thread, props.settings);
  return (
    <ComposerPrMenu
      thread={thread}
      desktopApi={props.desktopApi}
      watchMergeBuildsDefault={autoFix.watchMergeBuildsDefault}
      primaryPrs={primaryWorkspacePullRequests(thread)}
      className={`details-row__badge details-row__badge-button${autoFix.stateClassName}`}
      ariaDescription={autoFix.ariaDescription}
      tooltip={autoFix.tooltip}
      triggerText={thread.prAutoDispatchEnabled ? "Auto-fix" : "Auto-fix off"}
      testId="details-pr-auto-fix"
      onOpenChange={props.onOpenChange}
      autoFix={autoFix.toggle}
    />
  );
}
