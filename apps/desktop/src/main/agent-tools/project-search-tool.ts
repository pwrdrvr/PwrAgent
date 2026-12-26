import { realpath } from "node:fs/promises";
import path from "node:path";
import type { EmbeddingService } from "@pwragent/owner-core/embeddings";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import {
  PROJECT_SEARCH_LIMITS,
  PROJECT_SEARCH_TOOL,
  type ProjectSearchMatch,
  type ProjectSearchResponse,
} from "@pwragent/shared/contracts/project-search";
import { ProjectSearchError } from "../project-search/project-search-git";
import type { ProjectSearchService } from "../project-search/project-search-service";
import { agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition } from "./agent-tool-definition";

function provenance({ score }: ProjectSearchMatch): string {
  return [
    ...(score.exactSymbol ? ["exact symbol"] : []),
    ...(score.lexical ? [`text #${score.lexical.rank}`] : []),
    ...(score.vector ? [`meaning #${score.vector.rank} (${score.vector.similarity.toFixed(2)})`] : []),
  ].join(", ");
}

/** One citation per result, then the quoted lines with their real line numbers. */
export function formatProjectSearch(response: ProjectSearchResponse): string {
  const { coverage, matches, semantic } = response;
  const notes = [
    `${matches.length} ${matches.length === 1 ? "result" : "results"} in ${response.root}${response.truncated ? " (more matched)" : ""}`,
    semantic.status === "used"
      ? `Compared ${semantic.passages} passages by meaning with ${semantic.model}${semantic.complete ? "" : ". The project holds more"}.`
      : semantic.message,
    ...(coverage.scannedFiles < coverage.eligibleFiles
      ? [`Searched ${coverage.scannedFiles} of ${coverage.eligibleFiles} files. Name a subdirectory to search the rest.`] : []),
  ];
  return [notes.join("\n"), ...matches.map((match) => {
    const symbol = match.symbol ? ` ${match.symbol.kind} ${match.symbol.name}` : "";
    const copies = match.alsoIn?.map((copy) => `${copy.path}:${copy.startLine}-${copy.endLine}`).join(", ");
    return [
      `${match.path}:${match.startLine}-${match.endLine}${symbol} [${provenance(match)}] sha256 ${match.revision}`,
      ...(copies ? [`same text in ${copies}`] : []),
      ...match.excerpt.text.split("\n").map((line, index) => `${match.excerpt.startLine + index}\t${line}`),
    ].join("\n");
  })].join("\n\n");
}

/** The directory to search: the thread's own, or one it is linked to. */
async function authorizedRoot(
  requested: string | undefined, cwd: string | undefined, roots: readonly string[],
): Promise<string> {
  const canonical = async (directory: string) => await realpath(directory).catch(() => undefined);
  const allowed = (await Promise.all([...new Set([cwd, ...roots])]
    .filter((root): root is string => Boolean(root && path.isAbsolute(root))).map(canonical)))
    .filter((root): root is string => Boolean(root));
  if (!requested) {
    if (cwd && allowed[0]) return allowed[0];
    throw new ProjectSearchError("scope_unavailable", "This thread has no local project folder.");
  }
  const target = path.isAbsolute(requested) ? requested : cwd && path.resolve(cwd, requested);
  const resolved = target && await canonical(target);
  const inside = resolved && allowed.some((root) => {
    const relative = path.relative(root, resolved);
    return relative === "" || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
  });
  if (!resolved || !inside) {
    throw new ProjectSearchError("scope_unavailable", "Choose a directory inside this thread's workspace.");
  }
  return resolved;
}

export function buildProjectSearchTool(options: {
  service: ProjectSearchService;
  /** The encoder agents may use. It describes nothing while agent access is off. */
  embeddings: EmbeddingService;
  workspace: (context: AgentToolCallContext) => Promise<string | undefined>;
  roots: (context: AgentToolCallContext) => Promise<readonly string[]>;
}): AgentToolDefinition {
  return {
    namespace: PWRAGENT_TOOL_NAMESPACE,
    name: PROJECT_SEARCH_TOOL,
    description: "Search this thread's project for code, symbols and docs by name, text or meaning. Returns ranked citations with path, line range, excerpt and why each matched. Use it when the exact wording or file is unknown.",
    annotations: { readOnlyHint: true },
    deferLoading: true,
    scriptAvailable: false,
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string", minLength: 1, maxLength: PROJECT_SEARCH_LIMITS.maxQueryChars,
          description: "An identifier such as Queue.drain, a file name, or a question in plain words.",
        },
        directory: { type: "string", description: "Directory inside this thread's workspace. Defaults to the working directory." },
        limit: { type: "integer", minimum: 1, maximum: PROJECT_SEARCH_LIMITS.maxResults, description: `Default ${PROJECT_SEARCH_LIMITS.defaultResults}.` },
        semantic: { type: "boolean", description: "Pass false to match names and text only, which is faster." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async dispatch(args, context) {
      const { query, directory, limit, semantic } = args;
      if (typeof query !== "string" || (directory !== undefined && (typeof directory !== "string" || !directory.trim()))
        || (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > PROJECT_SEARCH_LIMITS.maxResults))
        || (semantic !== undefined && typeof semantic !== "boolean")
        || Object.keys(args).some((key) => !["query", "directory", "limit", "semantic"].includes(key))) {
        return agentToolFailure({ code: "invalid_arguments", message: "Provide query, and optionally directory, limit and semantic." });
      }
      if (!context.threadId) return agentToolFailure({ code: "forbidden", message: "Project search needs a thread." });
      try {
        const [cwd, roots] = await Promise.all([options.workspace(context), options.roots(context)]);
        const response = await options.service.search({
          root: await authorizedRoot(directory, cwd, roots), query, limit, semantic, embeddings: options.embeddings,
        }, context.signal);
        const text = formatProjectSearch(response);
        return agentToolSuccess(response, {
          contentItems: [{ type: "inputText", text }],
          mcpContentItems: [{ type: "text", text }],
        });
      } catch (error) {
        return agentToolFailure(error instanceof ProjectSearchError
          ? { code: error.code, message: error.message }
          : { code: "failed", message: "The project could not be searched." });
      }
    },
  };
}
