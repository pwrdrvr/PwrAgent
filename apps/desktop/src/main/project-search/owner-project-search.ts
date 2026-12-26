import type { EmbeddingService } from "@pwragent/owner-core/embeddings";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import {
  PROJECT_SEARCH_LIMITS,
  type ProjectSearchRequest,
  type ProjectSearchResponse,
} from "@pwragent/shared/contracts/project-search";
import { ProjectSearchError } from "./project-search-git";
import type { ProjectSearchService } from "./project-search-service";

/** The operator's search. The renderer names a scope and never sends a path. */
export function createOwnerProjectSearch(options: {
  service: ProjectSearchService;
  embeddings: EmbeddingService;
  projectDirectory: (directoryKey: string) => string | undefined;
  threadDirectory: (backend: AppServerBackendKind, threadId: string) => Promise<string | undefined>;
}) {
  return async (request: ProjectSearchRequest, signal?: AbortSignal): Promise<ProjectSearchResponse> => {
    const { scope, query, limit, semantic } = request;
    if (typeof query !== "string" || query.length > PROJECT_SEARCH_LIMITS.maxQueryChars) {
      throw new ProjectSearchError("invalid_query", `Search for at most ${PROJECT_SEARCH_LIMITS.maxQueryChars} characters.`);
    }
    const root = scope.kind === "project"
      ? options.projectDirectory(scope.directoryKey)
      : await options.threadDirectory(scope.backend, scope.threadId);
    if (!root) throw new ProjectSearchError("scope_unavailable", "This project has no folder on this machine.");
    return await options.service.search({ root, query, limit, semantic, embeddings: options.embeddings }, signal);
  };
}
