import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { resolveReadableLocalFilePath } from "@pwragent/agent-tools/local-file-access";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { canonicalFilePathParts } from "../canonical-file-path";
import { outlineLanguage } from "../file-outline/file-outline-language";
import { nativeRelayPath } from "../native-relay-path";
import { resolveMainEntryPath } from "../runtime-resources";
import { agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition } from "./agent-tool-definition";
import { FILE_OUTLINE } from "./pwragent-capability-orientation";

type OutlineInput = { file: string; source: Uint8Array; query?: string; offset?: number };

const runReader = promisify(execFile);
const maxConcurrent = 2;
const maxWaiting = 16;
// Definitions are rebuilt per catalog/transport. Slots belong to the owner.
let active = 0;
const waiting = new Set<() => void>();

async function acquireOutlineSlot(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (active < maxConcurrent) {
    active++;
    return;
  }
  if (waiting.size >= maxWaiting) throw new Error("The file outline queue is full. Retry after current outlines finish.");
  await new Promise<void>((resolve, reject) => {
    const admit = () => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    };
    const cancel = () => {
      waiting.delete(admit);
      reject(signal?.reason);
    };
    waiting.add(admit);
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

function releaseOutlineSlot(): void {
  const next = waiting.values().next().value;
  if (next) {
    waiting.delete(next);
    next();
  } else {
    active--;
  }
}

async function readOutlineSource(file: string, signal?: AbortSignal): Promise<Buffer> {
  try {
    const { stdout } = await runReader(nativeRelayPath(), ["--outline-source", ...canonicalFilePathParts(file)], {
      env: process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {},
      encoding: "buffer", maxBuffer: 4 * 1024 * 1024, timeout: 10_000, windowsHide: true, signal,
    });
    return stdout;
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as { code?: number | string }).code === 4) throw new Error("Expected a stable, regular file of at most 4 MiB.", { cause: error });
    throw new Error("Unable to open the authorized source path safely.", { cause: error });
  }
}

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
  roots: (context: AgentToolCallContext) => Promise<readonly string[]>;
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
      let admitted = false;
      try {
        await acquireOutlineSlot(context.signal);
        admitted = true;
        context.signal?.throwIfAborted();
        if (!options.enabled()) throw new Error("File outlines are disabled.");
        const [cwd, roots] = await Promise.all([options.workspace(context), options.roots(context)]);
        if (!path.isAbsolute(args.path) && (!cwd || !path.isAbsolute(cwd))) throw new Error("This thread has no local working directory.");
        const allowedRoots = [...new Set([...roots, ...(cwd ? [cwd] : [])].filter((root) => path.isAbsolute(root)))];
        const target = path.isAbsolute(args.path) ? args.path : path.resolve(cwd!, args.path);
        const allowed = await resolveReadableLocalFilePath(target, { allowedRoots, privateStorageRoots: options.privateStorageRoots });
        if (!allowed.ok) throw new Error("Source file unavailable in this thread’s workspace.");
        outlineLanguage(allowed.path);
        const source = await readOutlineSource(allowed.path, context.signal);
        const outline = await (options.run ?? runOutlineWorker)({
          file: allowed.path, source, query: args.query, offset: args.offset,
        }, context.signal);
        return agentToolSuccess(outline, {
          contentItems: [{ type: "inputText", text: outline }],
          mcpContentItems: [{ type: "text", text: outline }],
        });
      } catch (error) {
        return agentToolFailure({ code: "file_outline_failed", message: error instanceof Error ? error.message : "Unable to outline this file." });
      } finally {
        if (admitted) releaseOutlineSlot();
      }
    },
  };
}
