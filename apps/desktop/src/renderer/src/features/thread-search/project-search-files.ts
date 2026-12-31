import { isRemoteFederationTarget, type FederationTarget } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApplicationDiscoveryCandidate, DesktopApplicationsSnapshot } from "@pwragent/shared/contracts/settings";
import { resolvePreferredEditor } from "../../lib/preferred-application";
import type { ProjectSearchThread } from "./ProjectSearchPanel";

/** What the Search screen needs to search files, or nothing in a window onto another machine. */
export type ProjectSearchFiles = { thread?: ProjectSearchThread; editorApplication?: DesktopApplicationDiscoveryCandidate };

export function projectSearchFiles(
  windowTarget: FederationTarget | undefined,
  thread: Pick<NavigationThreadSummary, "id" | "source" | "title" | "federation"> | undefined,
  applications: DesktopApplicationsSnapshot | undefined,
): ProjectSearchFiles | undefined {
  if (windowTarget) return undefined;
  const target = thread?.federation?.ref.target;
  // The files of a peer's thread are on the peer.
  const local = thread && !(target && isRemoteFederationTarget(target));
  return {
    thread: local ? { backend: thread.source, threadId: thread.id, title: thread.title } : undefined,
    editorApplication: resolvePreferredEditor(applications),
  };
}
