import type { MarkdownFileViewerContext } from "@pwragent/shared/contracts/settings";

type DirectoryIndex = {
  linked: ReadonlySet<string>;
  viewerPaths?: readonly string[];
  projectPath?: string;
  markdownPaths?: string[];
};

// TranscriptList shares one immutable path array across the visible rows,
// replacing it when the directory list changes. Keep only the last viewer's
// union per list. Viewer-only paths must never count as linked workspaces.
const byDirectoryList = new WeakMap<readonly string[], DirectoryIndex>();

export function transcriptDirectories(
  paths: readonly string[] | undefined,
  viewer: MarkdownFileViewerContext | undefined,
): DirectoryIndex {
  const viewerPaths = viewer?.directoryPaths;
  const projectPath = viewer?.projectPath;
  const cached = paths && byDirectoryList.get(paths);
  if (cached && cached.viewerPaths === viewerPaths && cached.projectPath === projectPath) return cached;

  const linked = cached?.linked ?? new Set(paths);
  const combined = [...linked, ...(viewerPaths ?? []), projectPath ?? ""]
    .map((path) => path.trim())
    .filter(Boolean);
  const index = {
    linked,
    viewerPaths,
    projectPath,
    markdownPaths: combined.length ? [...new Set(combined)] : undefined,
  };
  if (paths) byDirectoryList.set(paths, index);
  return index;
}
