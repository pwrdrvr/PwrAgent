import {
  CODEX_USER_UPDATE_ACTIVE_PHASES,
  codexInstallerLabel,
  type CodexUserUpdateOffer,
  type CodexUserUpdatePhase,
  type CodexUserUpdateRun,
} from "../../../../shared/codex-user-update";
import type {
  ProgressStripStep,
  ProgressStripTone,
} from "../../components/ProgressStrip";

/** What the shared `ProgressStrip` draws for an update run. */
export type CodexUpdateStrip = {
  tone: ProgressStripTone;
  eyebrow: string;
  tag: string;
  line: string;
  /** Every line this run can show, so the status line never grows. */
  reservedLines: string[];
  /** Omitted once the run settles without a new Codex. */
  track?: { full?: boolean; label: string };
  steps: ProgressStripStep[];
};

function firstLine(text: string | undefined): string | undefined {
  return text?.split("\n").map((line) => line.trim()).find(Boolean);
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const STEPS: Array<{ phase: CodexUserUpdatePhase; label: string }> = [
  { phase: "updating", label: "Install" },
  { phase: "verifying", label: "Verify" },
  { phase: "restarting", label: "Restart" },
];

type RunFacts = Pick<
  CodexUserUpdateRun,
  "phase" | "installer" | "fromVersion" | "targetVersion" | "toVersion" | "error" | "failedPhase"
>;

/** Every status line a run can show except a failure's own error. */
function runLines(run: RunFacts): Record<"updating" | "verifying" | "restarting" | "succeeded" | "unchanged", string> {
  const installer = codexInstallerLabel(run.installer);
  return {
    updating: `Installing with ${installer}…`,
    verifying: "Checking the installed version…",
    restarting: "Starting the new Codex…",
    succeeded: "New turns use it. Running turns finish first.",
    // No found version: every line is known when the run starts, so the
    // status line is reserved at its final height.
    unchanged: `${capitalize(installer)} has no Codex ${run.targetVersion} yet. Try again later.`,
  };
}

function runSteps(run: RunFacts): ProgressStripStep[] {
  // The step that is running, or the one the run stopped at.
  const stoppedAt = run.phase === "failed"
    ? run.failedPhase ?? "updating"
    : run.phase === "unchanged"
      ? "verifying"
      : run.phase;
  const at = run.phase === "succeeded"
    ? STEPS.length
    : Math.max(0, STEPS.findIndex((step) => step.phase === stoppedAt));
  const stopped = run.phase === "failed" || run.phase === "unchanged";
  return STEPS.map((step, index) => ({
    key: step.phase,
    label: step.label,
    state: index < at ? "done" : index > at ? "todo" : stopped ? "failed" : "now",
  }));
}

/** The strip for a run, in progress or settled. */
export function buildCodexUpdateStrip(run: RunFacts): CodexUpdateStrip {
  const lines = runLines(run);
  const base = {
    reservedLines: Object.values(lines),
    steps: runSteps(run),
  };
  if (CODEX_USER_UPDATE_ACTIVE_PHASES.has(run.phase)) {
    const phase = run.phase as "updating" | "verifying" | "restarting";
    return {
      ...base,
      tone: "busy",
      eyebrow: "Updating Codex",
      tag: phase === "restarting" ? run.toVersion ?? run.targetVersion : run.targetVersion,
      line: lines[phase],
      track: { label: "Updating Codex" },
    };
  }
  if (run.phase === "succeeded") {
    return {
      ...base,
      tone: "ok",
      eyebrow: "Codex updated",
      tag: run.toVersion ?? run.targetVersion,
      line: lines.succeeded,
      track: { full: true, label: "Codex updated" },
    };
  }
  if (run.phase === "unchanged") {
    return {
      ...base,
      tone: "notice",
      eyebrow: "Codex not updated",
      tag: run.targetVersion,
      line: lines.unchanged,
    };
  }
  return {
    ...base,
    tone: "error",
    eyebrow: "Codex update failed",
    tag: run.targetVersion,
    line: firstLine(run.error) ?? "The update did not finish.",
  };
}

/** The strip from the Update click until main reports the run. */
export function buildCodexStartingStrip(offer: CodexUserUpdateOffer): CodexUpdateStrip {
  return buildCodexUpdateStrip({
    phase: "updating",
    installer: offer.installer,
    fromVersion: offer.installedVersion,
    targetVersion: offer.latestVersion,
  });
}
