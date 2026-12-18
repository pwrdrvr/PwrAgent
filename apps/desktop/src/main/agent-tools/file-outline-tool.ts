import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { resolveReadableLocalFilePath } from "@pwragent/agent-tools/local-file-access";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { canonicalFilePathParts } from "../canonical-file-path";
import type { OutlinePage } from "../file-outline/file-outline";
import { outlineLanguage } from "../file-outline/file-outline-language";
import { nativeRelayPath } from "../native-relay-path";
import { resolveMainEntryPath } from "../runtime-resources";
import { agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition } from "./agent-tool-definition";
import { FILE_OUTLINE } from "./pwragent-capability-orientation";

type OutlineInput = { file: string; source: Uint8Array; digest: string; query?: string; offset?: number };

const runReader = promisify(execFile);
const maxConcurrent = 2;
const maxWaiting = 16;
// Definitions are rebuilt per catalog/transport. Slots belong to the owner.
// Each cached page is at most 4 KiB. Fingerprints are checked after each
// authorized native read, including for requests from rebuilt catalogs.
const cachedPages = new Map<string, string>();
const maxCachedPages = 128;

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

async function runOutlineWorker(input: OutlineInput, signal?: AbortSignal): Promise<OutlinePage[]> {
  const timeout = AbortSignal.timeout(15_000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  stop.throwIfAborted();
  const worker = new Worker(resolveMainEntryPath("file-outline-worker.js", __dirname), {
    workerData: input,
    resourceLimits: { maxOldGenerationSizeMb: 192 },
  });
  const response = Promise.withResolvers<OutlinePage[]>();
  const abort = () => response.reject(stop.reason);
  try {
    stop.addEventListener("abort", abort, { once: true });
    worker.once("message", (value: OutlinePage[] | { error: string }) => {
      if (Array.isArray(value)) response.resolve(value);
      else response.reject(new Error(value.error));
    });
    worker.once("error", response.reject);
    worker.once("exit", () => response.reject(new Error("File outline worker exited before replying.")));
    return await response.promise;
  } finally {
    stop.removeEventListener("abort", abort);
    await worker.terminate();
  }
}

async function readOutlinePage(
  file: string, source: Uint8Array, query: string, offset: number,
  run: typeof runOutlineWorker, signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  const digest = createHash("sha256").update(source).digest("hex");
  const key = createHash("sha256").update(JSON.stringify([file, digest, query.toLowerCase()])).digest("hex");
  const pageKey = key + ":" + offset;
  const cached = cachedPages.get(pageKey);
  if (cached !== undefined) {
    cachedPages.delete(pageKey);
    cachedPages.set(pageKey, cached);
    return cached;
  }
  const pages = await run({ file, source, digest, query, offset }, signal);
  signal?.throwIfAborted();
  // Insert from farthest page to requested page so immediate follow-up pages
  // stay newest in LRU order and distant prefetched pages evict first.
  for (let index = pages.length - 1; index >= 0; index--) {
    const page = pages[index];
    const entryKey = key + ":" + page.offset;
    cachedPages.delete(entryKey);
    cachedPages.set(entryKey, page.text);
    if (cachedPages.size > maxCachedPages) cachedPages.delete(cachedPages.keys().next().value!);
  }
  return pages[0].text;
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
        const absolute = path.isAbsolute(args.path);
        const cwd = absolute ? undefined : await options.workspace(context);
        if (!absolute && (!cwd || !path.isAbsolute(cwd))) throw new Error("This thread has no local working directory.");
        const target = absolute ? args.path : path.resolve(cwd!, args.path);
        const authorize = (roots: readonly string[]) => resolveReadableLocalFilePath(target, {
          allowedRoots: [...new Set(roots.filter((root) => path.isAbsolute(root)))],
          privateStorageRoots: options.privateStorageRoots,
        });
        // The active directory ordinarily suffices for relative reads. Looking
        // up every linked root can require walking the provider's thread list.
        let allowed = await authorize(cwd ? [cwd] : await options.roots(context));
        if (!allowed.ok && allowed.reason === "forbidden") {
          const otherRoots = cwd ? await options.roots(context) : [await options.workspace(context) ?? ""];
          allowed = await authorize(otherRoots);
        }
        if (!allowed.ok) throw new Error("Source file unavailable in this thread’s workspace.");
        outlineLanguage(allowed.path);
        const source = await readOutlineSource(allowed.path, context.signal);
        const outline = await readOutlinePage(
          allowed.path, source, args.query ?? "", args.offset ?? 0, options.run ?? runOutlineWorker, context.signal,
        );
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
