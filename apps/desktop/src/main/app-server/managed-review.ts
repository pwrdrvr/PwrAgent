import { findAcpMirroredModeConfigOption } from "@pwragent/shared/acp-permission-mode";
import type {
  BackendAcpRuntimeCapabilities,
  BackendAcpSessionRuntimeState,
} from "@pwragent/shared/contracts/backend";
import type {
  AcpBackendId,
  AppServerReviewTarget,
} from "@pwragent/shared/contracts/normalized-app-server";
import { reviewTargetInstructions } from "../../shared/review-command";
import {
  REVIEW_OUTPUT_INSTRUCTIONS,
  REVIEW_OUTPUT_TOOL_INSTRUCTIONS,
} from "../../shared/review-output";
import managedReviewLedgerGuidanceMarkdown from "./managed-review-guidance-ledger.md?raw";
import managedReviewStaticGuidanceMarkdown from "./managed-review-guidance-static.md?raw";

function normalizeGuidanceMarkdown(markdown: string): string {
  return markdown.replace(/\r\n/gu, "\n").trim();
}

const MANAGED_REVIEW_LEDGER_GUIDANCE = normalizeGuidanceMarkdown(
  managedReviewLedgerGuidanceMarkdown,
);

const MANAGED_REVIEW_STATIC_GUIDANCE = normalizeGuidanceMarkdown(
  managedReviewStaticGuidanceMarkdown,
);

export type BuildManagedReviewPromptOptions = {
  /**
   * Include the two-pass in-memory candidate ledger workflow when the review
   * child has `record_review_candidate`, `list_review_candidates`,
   * `dispose_review_candidate`, and `submit_review_output` attached.
   */
  candidateLedger?: boolean;
  pinnedPatchFile?: string;
  /**
   * How an Antigravity reviewer's shell commands run in its session's mode.
   * `sandboxed`: native Auto runs them in the terminal sandbox, which can stop
   * Git on a global config include it cannot read. `unavailable`: Default and
   * Plan ask for every command, and a review declines the request.
   */
  antigravityCommands?: "sandboxed" | "unavailable";
};

const ANTIGRAVITY_SANDBOX_GIT_GUIDANCE = "Shell commands run inside Antigravity's terminal sandbox. Never request a sandbox bypass; it is declined and the command does not run. If git stops with `fatal: unable to access '<file>': Operation not permitted` for a Git config file, rerun the same read-only git command as `GIT_CONFIG_GLOBAL=/dev/null git ...`.";
const ANTIGRAVITY_NO_COMMANDS_GUIDANCE = "Shell commands are unavailable in this review: this session's mode asks permission for every command, and the review declines it. Do not run git or any other shell command. Inspect the repository using file-reading and file-search tools only.";

export function buildManagedReviewPrompt(
  target: AppServerReviewTarget,
  options?: BuildManagedReviewPromptOptions,
): string {
  const useLedgerTools = options?.candidateLedger === true;
  const pinnedPatch = options?.pinnedPatchFile && target.type === "pullRequest" && target.snapshot
    ? `Review the pinned change from ${target.snapshot.mergeBaseCommit} to ${target.snapshot.headCommit}. Open ${JSON.stringify(options.pinnedPatchFile)} in the review workspace with a file-reading tool and use it as the complete diff. Terminal and shell commands are unavailable in this read-only review mode and will abort the review if requested; do not run git or any other shell commands. Inspect the staged patch and repository files using file-reading and file-search tools only.`
    : undefined;
  const instructions = pinnedPatch ?? reviewTargetInstructions(target);
  return [
    "Perform a code review. Do not modify files or mutate git state. Do not run commands that require elevated permissions; approval requests during a review are declined.",
    instructions,
    ...(pinnedPatch ? [] : options?.antigravityCommands === "sandboxed"
      ? [ANTIGRAVITY_SANDBOX_GIT_GUIDANCE]
      : options?.antigravityCommands === "unavailable" ? [ANTIGRAVITY_NO_COMMANDS_GUIDANCE] : []),
    useLedgerTools
      ? MANAGED_REVIEW_LEDGER_GUIDANCE
      : MANAGED_REVIEW_STATIC_GUIDANCE,
    useLedgerTools
      ? REVIEW_OUTPUT_TOOL_INSTRUCTIONS
      : REVIEW_OUTPUT_INSTRUCTIONS,
  ].join("\n\n");
}

/**
 * How an Antigravity review child's shell commands run in the mode its
 * session actually applied. A session without native Auto falls back to a
 * mode that asks for every command, which a review declines. The start seeds
 * `auto` before the reply arrives, so every mode field present must agree.
 */
export function antigravityReviewCommands(
  runtime: BackendAcpSessionRuntimeState | undefined,
): "sandboxed" | "unavailable" {
  const current = runtime?.currentModeId;
  const configured = runtime?.configValues?.mode;
  return (current ?? configured) === "auto" && (configured ?? current) === "auto" ? "sandboxed" : "unavailable";
}

/**
 * Runtime state for a managed review child session on an ACP backend.
 *
 * Antigravity has no built-in code review command, and its `default` and
 * `plan` modes ask for approval on every terminal command including read-only
 * `git log` and `git diff` inspection. A review declines every approval
 * request, so every review, operator- or agent-requested, selects native
 * `auto`, with the usual session start fallback if it is unavailable. That
 * matches a Codex review, which pins approvals to never inside its sandbox.
 */
export function managedReviewAcpRuntime(params: {
  backend: AcpBackendId;
  parentRuntime?: BackendAcpSessionRuntimeState;
  runtimeCapabilities?: BackendAcpRuntimeCapabilities;
  now?: number;
}): BackendAcpSessionRuntimeState | undefined {
  if (params.backend !== "acp:antigravity") {
    return params.parentRuntime;
  }
  const modeOptionIds = new Set(
    params.runtimeCapabilities?.configOptions
      ?.filter((option) => option.category === "mode")
      .map((option) => option.id),
  );
  modeOptionIds.add("mode");
  const preservedConfigValues = params.parentRuntime?.configValues
    ? Object.fromEntries(
        Object.entries(params.parentRuntime.configValues).filter(
          ([optionId]) => !modeOptionIds.has(optionId),
        ),
      )
    : undefined;
  const mirroredModeOption = findAcpMirroredModeConfigOption(
    params.runtimeCapabilities,
  );
  const modeConfigOption = mirroredModeOption?.values.some(
    (value) => value.value === "auto",
  )
    ? mirroredModeOption
    : undefined;
  const configValues = modeConfigOption
    ? { ...preservedConfigValues, [modeConfigOption.id]: "auto" }
    : preservedConfigValues && Object.keys(preservedConfigValues).length > 0
      ? preservedConfigValues
      : undefined;
  const {
    configValues: _ignoredConfigValues,
    currentModeId: _ignoredModeId,
    ...rest
  } = params.parentRuntime ?? {};
  return {
    ...rest,
    ...(configValues ? { configValues } : {}),
    currentModeId: "auto",
    updatedAt: params.now ?? Date.now(),
  };
}
