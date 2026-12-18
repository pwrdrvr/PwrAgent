import type {
  MarkdownFileViewerSnapshot,
  OpenMarkdownFileViewerRequest,
} from "@pwragent/shared/contracts/settings";

/**
 * The Files window's state after the app opens a file in it. The file is
 * listed once, by path, and selected. The context is the latest opener's, so
 * a renamed thread or a moved project shows its current name and paths. The
 * open sequence counts opens, so reopening a file reads it again.
 */
export function upsertMarkdownFileViewerSnapshot(
  current: MarkdownFileViewerSnapshot | undefined,
  request: OpenMarkdownFileViewerRequest,
): MarkdownFileViewerSnapshot {
  const { file, editorApplication } = request;
  const listed = current?.files ?? [];
  const files = listed.some((candidate) => candidate.path === file.path)
    ? listed.map((candidate) => candidate.path === file.path ? file : candidate)
    : [...listed, file];

  return {
    ...current,
    context: request.context,
    files,
    selectedPath: file.path,
    openSequence: (current?.openSequence ?? 0) + 1,
    ...(editorApplication ? { editorApplication } : {}),
  };
}
