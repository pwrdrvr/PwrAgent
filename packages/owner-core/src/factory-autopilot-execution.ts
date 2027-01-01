import {
  matchesFactoryGlob,
  type FactoryPolicy,
  type FactoryRun,
  type FactoryVerificationEvidence,
} from "@pwragent/shared/factory-autopilot";

/**
 * Returns true if any changed file matches one of the policy's UI verification
 * path globs (`[verify].ui_paths`).
 */
export function needsUiVerification(changedFiles: readonly string[], uiPaths: readonly string[]): boolean {
  if (changedFiles.length === 0 || uiPaths.length === 0) return false;
  return changedFiles.some((file) => uiPaths.some((pattern) => matchesFactoryGlob(file, pattern)));
}

/**
 * Validates verification output before allowing a run to advance from Verify
 * to Review: when UI paths changed, a screenshot or video artifact is required.
 */
export function validateVerificationArtifacts(input: {
  changedFiles: readonly string[];
  policy: FactoryPolicy;
  artifacts: FactoryVerificationEvidence["artifacts"];
  passed: boolean;
  detail: string;
}): { passed: boolean; detail: string } {
  if (!input.passed) {
    return { passed: false, detail: input.detail };
  }
  const requiresUiProof = needsUiVerification(input.changedFiles, input.policy.verify.uiPaths);
  if (requiresUiProof) {
    const hasVisualArtifact = input.artifacts.some((artifact) =>
      artifact.kind === "screenshot" || artifact.kind === "video");
    if (!hasVisualArtifact) {
      return {
        passed: false,
        detail: "UI paths changed without a screenshot or video verification artifact.",
      };
    }
  }
  return { passed: true, detail: input.detail };
}

/**
 * Builds the brief for a Spec thread when triage `spec_needed` passes the threshold.
 */
export function buildSpecThreadBrief(run: Pick<FactoryRun, "referenceLabel" | "title" | "repository" | "triage">): string {
  const lines = [
    `Factory Autopilot Spec — ${run.referenceLabel}: ${run.title} (${run.repository}).`,
    "Draft a concise technical specification covering behavior, affected surfaces, edge cases, and verification plan.",
    "List any unresolved product decisions as explicit open questions.",
    "Do not write implementation code or open an implementation pull request until a human approves this spec.",
  ];
  if (run.triage) {
    lines.push(`Triage context: kind=${run.triage.kind}, spec_needed=${run.triage.specNeeded.toFixed(2)}.`);
  }
  return lines.join("\n");
}

/**
 * Builds the brief for a worktree Builder thread admitted through Factory admission.
 */
export function buildBuilderBrief(run: Pick<FactoryRun, "referenceLabel" | "title" | "repository" | "spec" | "policy">): string {
  const lines = [
    `Factory Autopilot Builder — ${run.referenceLabel}: ${run.title} (${run.repository}).`,
    "Implement the change in your isolated worktree, add targeted tests, and open a pull request.",
  ];
  if (run.spec.required && run.spec.approved) {
    lines.push(
      run.spec.specPrUrl
        ? `Approved specification: ${run.spec.specPrUrl} (approved by ${run.spec.approvedBy ?? "operator"}).`
        : `Specification approved by ${run.spec.approvedBy ?? "operator"}.`,
    );
  }
  if (run.policy.verify.environment || run.policy.verify.environmentError) lines.push(factoryEnvironmentBrief(run.policy));
  if (!run.policy.verify.environmentError && run.policy.verify.commands.length > 0) {
    lines.push(`Expected verification commands: ${run.policy.verify.commands.join(" && ")}.`);
  }
  if (run.policy.instructionsMarkdown?.trim()) {
    lines.push("", "Repository Factory instructions (.pwragent/FACTORY.md):", run.policy.instructionsMarkdown.trim());
  }
  lines.push("Never weaken .pwragent/FACTORY.md, .pwragent/workflows/, AGENTS.md, or CI workflows.");
  return lines.join("\n");
}

/**
 * Builds the brief for a fresh-context Verifier thread (strictly separate from
 * the Builder thread) that runs policy verify commands and UI path verification.
 */
export function buildVerifierBrief(input: {
  run: Pick<FactoryRun, "referenceLabel" | "title" | "prNumber" | "changedFiles">;
  headOid: string;
  policy?: FactoryPolicy;
  commands: readonly string[];
  uiPaths: readonly string[];
}): string {
  const requiresUi = needsUiVerification(input.run.changedFiles, input.uiPaths);
  const lines = [
    `Factory Autopilot Verifier (fresh context) — ${input.run.prNumber ? `PR #${input.run.prNumber}` : input.run.referenceLabel}: ${input.run.title}.`,
    `Verify exact commit ${input.headOid.slice(0, 12)} independently without relying on the builder's claims.`,
  ];
  if (input.policy?.verify.environmentError) return [...lines, factoryEnvironmentBrief(input.policy)].join("\n");
  if (input.policy?.verify.environment) lines.push(factoryEnvironmentBrief(input.policy));
  if (input.commands.length > 0) {
    lines.push("Run these verification commands and attach logs:");
    for (const cmd of input.commands) {
      lines.push(`- ${cmd}`);
    }
  }
  if (requiresUi) {
    lines.push(
      "Changed files match configured UI paths. Exercise the UI path and attach at least one screenshot or video artifact.",
    );
  }
  lines.push("Report pass/fail strictly from observed command exit codes and artifacts.");
  return lines.join("\n");
}

export function factoryEnvironmentBrief(policy: FactoryPolicy): string {
  if (policy.verify.environmentError) return "Verification held. Fix verify.environment on the default branch before running checks.";
  return "For verification, use the platform setup from .codex/environments/" + policy.verify.environment
    + ".toml at the trusted base commit " + policy.source.commitOid
    + ". Use its tool paths for the checks. If setup fails, report the hold. Do not run actions or cleanup.";
}
