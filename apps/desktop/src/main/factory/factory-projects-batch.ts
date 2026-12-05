import type { FactoryProjectsBatchRequest, FactoryProjectsBatchResult } from "@pwragent/shared/factory-proof";
import type { FactoryProjectProjection } from "@pwragent/shared/factory-projection";

// All windows on this owner share four project reads. Transfer a released slot
// directly to the oldest waiting worker so overlapping batches cannot oversubscribe.
const capacity = 4;
let available = capacity;
const waiting = new Set<() => void>();

async function withProjectSlot<T>(read: () => Promise<T>): Promise<T> {
  if (available > 0) available--;
  else await new Promise<void>((resolve) => waiting.add(resolve));
  try {
    return await read();
  } finally {
    const next = waiting.values().next().value;
    if (next) {
      waiting.delete(next);
      next();
    } else available++;
  }
}

export async function readFactoryProjectsBatch(
  request: FactoryProjectsBatchRequest,
  read: (project: FactoryProjectsBatchRequest["projects"][number], waitForReviewCoverage: boolean) => Promise<FactoryProjectProjection>,
): Promise<FactoryProjectsBatchResult> {
  if (!Array.isArray(request?.projects) || request.projects.length > 64
    || (request.waitForReviewCoverage !== undefined && typeof request.waitForReviewCoverage !== "boolean")) {
    throw new Error("Expected a Factory batch of up to 64 projects.");
  }
  const results: FactoryProjectsBatchResult = [];
  let next = 0;
  async function worker() {
    while (next < request.projects.length) {
      const index = next++;
      const project = request.projects[index]!;
      const projectKey = typeof project?.projectKey === "string" ? project.projectKey : "";
      try {
        if (!projectKey.startsWith("directory:")) throw new Error("Invalid project key.");
        const projection = await withProjectSlot(() => read(project, request.waitForReviewCoverage !== false));
        results[index] = { ok: true, projectKey, projection };
      } catch (error) {
        results[index] = { ok: false, projectKey, message: error instanceof Error ? error.message : String(error) };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(request.projects.length, capacity) }, worker));
  return results;
}
