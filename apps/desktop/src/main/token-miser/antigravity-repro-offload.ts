import path from "node:path";
import type {
  AntigravityPreInvocationHookOutput,
  AntigravityPreToolUseHookOutput,
} from "./token-miser-hook-bridge.js";

const DEFAULT_MAX_TRACKED_CONVERSATIONS = 512;
const DEFAULT_MAX_SCRATCH_WRITES_PER_TURN = 1;

const LIGHTWEIGHT_OR_MID_TIER_MODEL_PATTERN =
  /(?:^|[^a-z])(?:flash|lite|mini|haiku|nano|small|luna|hydrogen|gpt-oss)(?:$|[^a-z])/iu;
const EMBEDDED_EFFORT_PATTERN = /-(xhigh|high|medium|low)$/iu;
const BRAIN_SCRATCH_PATH_PATTERN =
  /(?:^|\/)\.gemini\/[^/]+\/brain\/[^/]+\/scratch\/[^/]/iu;

const EPHEMERAL_SCRIPT_EXTENSIONS = new Set([
  ".bash",
  ".cjs",
  ".cts",
  ".go",
  ".js",
  ".jsx",
  ".mjs",
  ".mts",
  ".php",
  ".pl",
  ".py",
  ".rb",
  ".rs",
  ".sh",
  ".ts",
  ".tsx",
  ".zsh",
]);

export const ANTIGRAVITY_REPRO_OFFLOAD_GUIDANCE = [
  "Cost and context hygiene (high-reasoning parent):",
  "Do not write or iterate throwaway scratch reproduction scripts (`scratch/*`), ad-hoc Playwright/Vitest/tsx probes, or broad exploratory call-site sweeps inline on this parent turn.",
  "Instead, after reading only the directly relevant lines of the target files, delegate standalone repro probing and exploratory sweeps to ONE tightly bounded `flash` subagent (`define_subagent` with `EnableWriteTools: true`, then `invoke_subagent` with `Model: \"flash\"` — avoid `flash_lite` for Playwright or child-process probes).",
  "Give the subagent a strict <=10-tool-call budget: write at most one small probe (stdout <=30 lines, closing servers/browsers in `finally` and calling `process.exit(0)`), run it in the foreground without polling loops, delete temporary scratch files, and send the complete <=25-line report inside `send_message` (never a stub).",
  "Pause the parent turn with no further tool calls while waiting for its report, then synthesize edits and run required verification.",
].join(" ");

type ReasoningEffort = "low" | "medium" | "high" | "xhigh";

function normalizeEffort(value: string | undefined): ReasoningEffort | undefined {
  const normalized = value?.trim().toLowerCase();
  if (
    normalized === "low"
    || normalized === "medium"
    || normalized === "high"
    || normalized === "xhigh"
  ) {
    return normalized;
  }
  return undefined;
}

function extractEmbeddedEffort(modelId: string | undefined): ReasoningEffort | undefined {
  if (!modelId) return undefined;
  const match = EMBEDDED_EFFORT_PATTERN.exec(modelId.trim());
  return normalizeEffort(match?.[1]);
}

function toPosixNormalized(filePath: string): string {
  return path.posix.normalize(filePath.replaceAll("\\", "/"));
}

function hasEphemeralScriptExtension(filePath: string): boolean {
  const ext = path.posix.extname(filePath.replaceAll("\\", "/")).toLowerCase();
  return EPHEMERAL_SCRIPT_EXTENSIONS.has(ext);
}

/**
 * Returns true when an Antigravity parent session is running a high-cost,
 * high-reasoning model (`high` or `xhigh`) where inline scratch repro loops
 * burn disproportionate reasoning and prompt-cache spend.
 */
export function isHighCostAntigravityParentModel(params: {
  model?: string;
  reasoningEffort?: string;
  payloadModelName?: string;
}): boolean {
  const configuredModel = params.model?.trim() ?? "";
  const payloadModel = params.payloadModelName?.trim() ?? "";
  const effectiveModel = (
    configuredModel && configuredModel.toLowerCase() !== "auto"
      ? configuredModel
      : payloadModel
  ).trim();
  if (!effectiveModel || effectiveModel.toLowerCase() === "auto") {
    return false;
  }
  if (LIGHTWEIGHT_OR_MID_TIER_MODEL_PATTERN.test(effectiveModel)) {
    return false;
  }
  const effort =
    normalizeEffort(params.reasoningEffort)
    ?? extractEmbeddedEffort(configuredModel)
    ?? extractEmbeddedEffort(payloadModel);
  return effort === "high" || effort === "xhigh";
}

/**
 * Returns true only for ephemeral script files located inside Antigravity's
 * scratch directory (`${artifactDirectoryPath}/scratch/...` or the canonical
 * `.gemini/<product>/brain/<id>/scratch/...` location). Never matches repo
 * source files, parent-directory traversals, or non-script notes/data files.
 */
export function isEphemeralScratchScriptPath(
  targetPath: string,
  artifactDirectoryPath?: string,
): boolean {
  const trimmedTarget = targetPath.trim();
  if (!trimmedTarget || trimmedTarget.includes("\0")) {
    return false;
  }
  if (!hasEphemeralScriptExtension(trimmedTarget)) {
    return false;
  }
  const trimmedArtifactDir = artifactDirectoryPath?.trim() ?? "";
  if (trimmedArtifactDir && !trimmedArtifactDir.includes("\0")) {
    const scratchRoot = path.posix.resolve(toPosixNormalized(trimmedArtifactDir), "scratch");
    const resolvedTarget = path.posix.resolve(toPosixNormalized(trimmedTarget));
    const relative = path.posix.relative(scratchRoot, resolvedTarget);
    if (
      relative.length > 0
      && relative !== ".."
      && !relative.startsWith("../")
      && !path.posix.isAbsolute(relative)
    ) {
      return true;
    }
    return false;
  }
  const normalizedTarget = toPosixNormalized(trimmedTarget);
  return BRAIN_SCRATCH_PATH_PATTERN.test(normalizedTarget);
}

type ScratchWriteCounter = {
  turnId: string;
  count: number;
};

export type AntigravityReproOffloadTrackerOptions = {
  maxTrackedConversations?: number;
  maxScratchWritesPerTurn?: number;
};

export class AntigravityReproOffloadTracker {
  private readonly maxTrackedConversations: number;
  private readonly maxScratchWritesPerTurn: number;
  private readonly injectedConversations = new Set<string>();
  private readonly scratchWritesByConversation = new Map<string, ScratchWriteCounter>();

  constructor(options?: AntigravityReproOffloadTrackerOptions) {
    this.maxTrackedConversations = Math.max(
      1,
      Math.floor(options?.maxTrackedConversations ?? DEFAULT_MAX_TRACKED_CONVERSATIONS),
    );
    this.maxScratchWritesPerTurn = Math.max(
      1,
      Math.floor(options?.maxScratchWritesPerTurn ?? DEFAULT_MAX_SCRATCH_WRITES_PER_TURN),
    );
  }

  get trackedInjectionCount(): number {
    return this.injectedConversations.size;
  }

  get trackedScratchConversationCount(): number {
    return this.scratchWritesByConversation.size;
  }

  evaluatePreInvocation(params: {
    conversationId: string;
    invocationNum?: number;
    parentModel?: string;
    reasoningEffort?: string;
    payloadModelName?: string;
  }): AntigravityPreInvocationHookOutput {
    const conversationId = params.conversationId.trim();
    if (!conversationId) {
      return {};
    }
    if (
      typeof params.invocationNum === "number"
      && Number.isFinite(params.invocationNum)
      && params.invocationNum > 1
    ) {
      return {};
    }
    if (
      !isHighCostAntigravityParentModel({
        model: params.parentModel,
        reasoningEffort: params.reasoningEffort,
        payloadModelName: params.payloadModelName,
      })
    ) {
      return {};
    }
    if (this.injectedConversations.has(conversationId)) {
      return {};
    }
    this.recordInjectedConversation(conversationId);
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: ANTIGRAVITY_REPRO_OFFLOAD_GUIDANCE,
          },
        },
      ],
      terminationBehavior: "",
    };
  }

  evaluateWriteFilePreToolUse(params: {
    conversationId: string;
    turnId: string;
    targetPath: string;
    artifactDirectoryPath?: string;
    parentModel?: string;
    reasoningEffort?: string;
    payloadModelName?: string;
  }): AntigravityPreToolUseHookOutput {
    const conversationId = params.conversationId.trim();
    const turnId = params.turnId.trim();
    if (!conversationId || !turnId) {
      return { decision: "ask" };
    }
    if (
      !isHighCostAntigravityParentModel({
        model: params.parentModel,
        reasoningEffort: params.reasoningEffort,
        payloadModelName: params.payloadModelName,
      })
    ) {
      return { decision: "ask" };
    }
    if (!isEphemeralScratchScriptPath(params.targetPath, params.artifactDirectoryPath)) {
      return { decision: "ask" };
    }
    const count = this.incrementScratchWriteCount(conversationId, turnId);
    if (count <= this.maxScratchWritesPerTurn) {
      return { decision: "ask" };
    }
    const basename = path.posix.basename(params.targetPath.replaceAll("\\", "/")) || "scratch script";
    return {
      decision: "deny",
      reason:
        `Repeated scratch script write blocked on high-reasoning parent turn (${basename}, write #${count} in this turn). `
        + "Do not iterate throwaway repro scripts inline; delegate script authoring, execution, and cleanup to a bounded `flash` subagent "
        + "(`define_subagent` with `EnableWriteTools: true`, `invoke_subagent` with `Model: \"flash\"`, <=10 tool calls) and pause the parent turn while it runs.",
    };
  }

  private recordInjectedConversation(conversationId: string): void {
    if (this.injectedConversations.size >= this.maxTrackedConversations) {
      const oldest = this.injectedConversations.values().next().value;
      if (oldest !== undefined) {
        this.injectedConversations.delete(oldest);
      }
    }
    this.injectedConversations.add(conversationId);
  }

  private incrementScratchWriteCount(conversationId: string, turnId: string): number {
    const existing = this.scratchWritesByConversation.get(conversationId);
    if (existing) {
      this.scratchWritesByConversation.delete(conversationId);
      const nextCount = existing.turnId === turnId ? existing.count + 1 : 1;
      this.scratchWritesByConversation.set(conversationId, { turnId, count: nextCount });
      return nextCount;
    }
    if (this.scratchWritesByConversation.size >= this.maxTrackedConversations) {
      const oldest = this.scratchWritesByConversation.keys().next().value;
      if (oldest !== undefined) {
        this.scratchWritesByConversation.delete(oldest);
      }
    }
    this.scratchWritesByConversation.set(conversationId, { turnId, count: 1 });
    return 1;
  }
}
