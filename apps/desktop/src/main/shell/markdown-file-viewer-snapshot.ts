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
  const { file, files: extraFiles, artifactReview, editorApplication } = request;
  const byPath = new Map<string, MarkdownFileViewerSnapshot["files"][number]>();
  for (const existing of current?.files ?? []) {
    byPath.set(existing.path, existing);
  }
  for (const incoming of extraFiles ?? []) {
    byPath.set(incoming.path, incoming);
  }
  byPath.set(file.path, file);

  const nextArtifactReview = artifactReview ?? current?.artifactReview;
  return {
    ...current,
    context: request.context,
    files: [...byPath.values()],
    selectedPath: file.path,
    ...(nextArtifactReview !== undefined ? { artifactReview: nextArtifactReview } : {}),
    openSequence: (current?.openSequence ?? 0) + 1,
    ...(editorApplication ? { editorApplication } : {}),
  };
}
