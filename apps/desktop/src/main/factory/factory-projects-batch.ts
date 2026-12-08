import { isFactoryProjectKey } from "@pwragent/shared/factory-federation";
import {
  FACTORY_PROJECTS_BATCH_LIMIT,
  type FactoryProjectsBatchRequest,
  type FactoryProjectsBatchResult,
} from "@pwragent/shared/factory-proof";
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
  read: (
    project: FactoryProjectsBatchRequest["projects"][number],
    waitForReviewCoverage: boolean,
    refresh: boolean,
    scope: { includeBots: boolean; includeOtherAuthors: boolean },
  ) => Promise<FactoryProjectProjection>,
): Promise<FactoryProjectsBatchResult> {
  if (!Array.isArray(request?.projects) || request.projects.length > FACTORY_PROJECTS_BATCH_LIMIT
    || (request.refresh !== undefined && typeof request.refresh !== "boolean")
    || (request.waitForReviewCoverage !== undefined && typeof request.waitForReviewCoverage !== "boolean")
    || (request.includeBots !== undefined && typeof request.includeBots !== "boolean")
    || (request.includeOtherAuthors !== undefined && typeof request.includeOtherAuthors !== "boolean")) {
    throw new Error(`Expected a Factory batch of up to ${FACTORY_PROJECTS_BATCH_LIMIT} projects.`);
  }
  const scope = {
    includeBots: request.includeBots === true,
    includeOtherAuthors: request.includeOtherAuthors === true,
  };
  const results: FactoryProjectsBatchResult = [];
  let next = 0;
  async function worker() {
    while (next < request.projects.length) {
      const index = next++;
      const project = request.projects[index]!;
      const projectKey = typeof project?.projectKey === "string" ? project.projectKey : "";
      try {
        if (!isFactoryProjectKey(projectKey)) throw new Error("Invalid project key.");
        const projection = await withProjectSlot(() => read(
          project,
          request.waitForReviewCoverage !== false,
          request.refresh === true,
          scope,
        ));
        results[index] = { ok: true, projectKey, projection };
      } catch (error) {
        results[index] = { ok: false, projectKey, message: error instanceof Error ? error.message : String(error) };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(request.projects.length, capacity) }, worker));
  return results;
}
