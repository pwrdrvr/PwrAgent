export const correctionTargets = [
  "agent_instructions", "prompt_template", "personal_skill", "claude_skill", "repo_guidance", "repo_doc", "repo_skill",
] as const;
export type CorrectionTarget = typeof correctionTargets[number];

/** Presentation only. Never include the rule following the title in a redacted feed. */
export function isRepeatedCorrection(title: string, detail: string) {
  return /^Review repeated correction\b|repeated after adoption/iu.test(title)
    || /^Repeated after adoption\b/iu.test(detail);
}

export type CorrectionRule = {
  policy: "require" | "forbid";
  action: string;
  subject: string;
};
export type CorrectionCluster = {
  source: "correction";
  key: string;
  rule: CorrectionRule;
  runs: number;
  reruns: number;
  declined: number;
  citations: { backend: string; threadId: string }[];
  /** Present only on a profile rule corroborated across registered projects. */
  projectCount?: number;
  /** Up to six largest counts, without persistent project identities. */
  projectRuns?: number[];
  repo: boolean;
};
export type CorrectionOutcome = {
  previousAt?: number;
  todoId: string;
  key: string;
  status: "drafted" | "adopted" | "dismissed";
  at: number;
};
