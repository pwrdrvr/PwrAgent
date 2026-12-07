import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { resolveReadableLocalFilePath } from "@pwragent/agent-tools/local-file-access";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { resolveMainEntryPath } from "../runtime-resources";
import { agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition } from "./agent-tool-definition";
import { FILE_OUTLINE } from "./pwragent-capability-orientation";

type OutlineInput = { file: string; source: string; query?: string; offset?: number };

async function runOutlineWorker(input: OutlineInput, signal?: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(15_000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  stop.throwIfAborted();
  const worker = new Worker(resolveMainEntryPath("file-outline-worker.js", __dirname), {
    workerData: input,
    resourceLimits: { maxOldGenerationSizeMb: 192 },
  });
  try {
    return await new Promise<string>((resolve, reject) => {
      stop.addEventListener("abort", () => reject(stop.reason), { once: true });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("File outline worker exited before replying.")));
    });
  } finally {
    await worker.terminate();
  }
}

export function buildFileOutlineTool(options: {
  enabled: () => boolean;
  workspace: (context: AgentToolCallContext) => Promise<string | undefined>;
  privateStorageRoots: readonly string[];
  run?: typeof runOutlineWorker;
}): AgentToolDefinition {
  return {
    namespace: PWRAGENT_TOOL_NAMESPACE,
    name: FILE_OUTLINE,
    description: "Map a JS/TS, Python, Go, or Rust file to qualified symbol names and inclusive line ranges. Optionally filter by a name substring, then use Read for selected bodies.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", minLength: 1, description: "Source file in this thread’s workspace." },
        query: { type: "string" },
        offset: { type: "integer", minimum: 0 },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async dispatch(args, context) {
      if (!options.enabled()) return agentToolFailure({ code: "disabled", message: "File outlines are disabled." });
      if (typeof args.path !== "string" || !args.path.trim() || (args.query !== undefined && typeof args.query !== "string")
        || (args.offset !== undefined && (typeof args.offset !== "number" || !Number.isSafeInteger(args.offset) || args.offset < 0))
        || Object.keys(args).some((key) => !["path", "query", "offset"].includes(key))) {
        return agentToolFailure({ code: "invalid_arguments", message: "Provide path, optional query text, and an optional nonnegative integer offset." });
      }
      try {
        const root = await options.workspace(context);
        if (!root || !path.isAbsolute(root)) throw new Error("This thread has no local workspace.");
        const access = { allowedRoots: [root], privateStorageRoots: options.privateStorageRoots };
        const allowed = await resolveReadableLocalFilePath(path.resolve(root, args.path), access);
        if (!allowed.ok) throw new Error("Source file unavailable in this thread’s workspace.");
        const handle = await open(allowed.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        let source: string;
        try {
          const file = await handle.stat();
          if (!file.isFile() || file.size > 4 * 1024 * 1024) throw new Error("Expected a regular file of at most 4 MiB.");
          const checked = await resolveReadableLocalFilePath(allowed.path, access);
          const current = checked.ok && await stat(checked.path);
          if (!current || current.dev !== file.dev || current.ino !== file.ino) throw new Error("Source file changed while opening.");
          const buffer = Buffer.alloc(file.size + 1);
          let used = 0;
          while (used < buffer.length) {
            const { bytesRead } = await handle.read(buffer, used, buffer.length - used);
            if (!bytesRead) break;
            used += bytesRead;
          }
          if (used !== file.size) throw new Error("Source file changed while reading. Retry the outline.");
          source = buffer.toString("utf8", 0, used);
        } finally {
          await handle.close();
        }
        const outline = await (options.run ?? runOutlineWorker)({
          file: allowed.path, source, query: args.query, offset: args.offset,
        }, context.signal);
        return agentToolSuccess(outline, {
          contentItems: [{ type: "inputText", text: outline }],
          mcpContentItems: [{ type: "text", text: outline }],
        });
      } catch (error) {
        return agentToolFailure({ code: "file_outline_failed", message: error instanceof Error ? error.message : "Unable to outline this file." });
      }
    },
  };
}
