import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { navigationWorkingStatePath } from "@pwragent/shared/navigation-query-events";
import { isWindowsFilesystemPath, threadDirectoryPaths } from "@pwragent/shared/path-display";

// Match the owner's transcriptThreadDirectories order for relative images,
// including when a later linked directory owns the active worktree.
export function transcriptDirectoryPaths(
  thread: Pick<NavigationThreadSummary, "projectKey" | "linkedDirectories">,
): string[] {
  const paths = threadDirectoryPaths(thread).filter((path) => path.startsWith("/") || isWindowsFilesystemPath(path));
  const workingPath = navigationWorkingStatePath(thread);
  const index = workingPath ? paths.indexOf(workingPath) : -1;
  if (index > 0) {
    paths.unshift(...paths.splice(index, 1));
  }
  return paths;
}
