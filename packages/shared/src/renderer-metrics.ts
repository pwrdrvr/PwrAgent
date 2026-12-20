// This fixed field list is also the IPC input allowlist. Never forward arbitrary keys.
export const rendererFields = [
  "commits", "commit_ms", "paints", "paint_ms", "long_tasks", "long_task_ms",
  "transcripts", "items", "retained_bytes",
] as const;
export type RendererBatch = Record<typeof rendererFields[number], number>;

export function isRendererBatch(input: unknown): input is RendererBatch {
  if (!input || typeof input !== "object") return false;
  return Object.keys(input).length === rendererFields.length && rendererFields.every(key => {
    const value = (input as RendererBatch)[key];
    return Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
  });
}
