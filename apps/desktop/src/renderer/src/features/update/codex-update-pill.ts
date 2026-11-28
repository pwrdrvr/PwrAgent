import {
  CODEX_USER_UPDATE_ACTIVE_PHASES,
  codexInstallerLabel,
  type CodexUserUpdateOffer,
  type CodexUserUpdatePhase,
  type CodexUserUpdateRun,
  type CodexUserUpdateState,
} from "../../../../shared/codex-user-update";
import type {
  ProgressStripStep,
  ProgressStripTone,
} from "../../components/ProgressStrip";

export type CodexUpdatePillTone = "available" | "loading" | "success" | "warning" | "error";

export type CodexUpdatePillAction =
  | { kind: "update"; label: string }
  | { kind: "copy"; label: string; command: string }
  | { kind: "releases"; label: string }
  | { kind: "retry"; label: string };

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

type CodexUpdatePillCommon = {
  /** Changes whenever the pill means something new, so a dismissal is per meaning. */
  key: string;
  tone: CodexUpdatePillTone;
  action?: CodexUpdatePillAction;
  /** Dismissal keys this pill retires. An in-flight run has none. */
  dismissKeys: string[];
  /** A finished success clears itself after this long. */
  autoDismissMs?: number;
};

/**
 * An offer is a one-line pill. A run, from the Update click to its outcome,
 * is the shared progress strip every other download card draws.
 */
export type CodexUpdatePillView =
  | (CodexUpdatePillCommon & { kind: "offer"; title: string; description: string })
  | (CodexUpdatePillCommon & { kind: "run"; strip: CodexUpdateStrip });

export const CODEX_UPDATE_SUCCESS_VISIBLE_MS = 8_000;

export function codexUpdateOfferDismissKey(latestVersion: string): string {
  return `offer:${latestVersion}`;
}

export function codexUpdateRunDismissKey(runId: number): string {
  return `run:${runId}`;
}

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

const RUN_TONE: Record<CodexUserUpdatePhase, CodexUpdatePillTone> = {
  updating: "loading",
  verifying: "loading",
  restarting: "loading",
  succeeded: "success",
  unchanged: "warning",
  failed: "error",
};

/** The strip from the Update click until main reports the run. */
function startingView(offer: CodexUserUpdateOffer): CodexUpdatePillView {
  return {
    kind: "run",
    key: "starting",
    tone: "loading",
    strip: buildCodexUpdateStrip({
      phase: "updating",
      installer: offer.installer,
      fromVersion: offer.installedVersion,
      targetVersion: offer.latestVersion,
    }),
    dismissKeys: [],
  };
}

/**
 * What the sidebar's Codex update status shows, or nothing. A run in progress
 * always shows and cannot be dismissed; a finished run shows until dismissed
 * and, when dismissed, also retires the offer it was trying to satisfy so the
 * pill does not immediately ask again for the same release.
 *
 * `starting` is this window's Update press before main answers, so the strip
 * replaces the pill on the click rather than a moment later.
 */
export function buildCodexUpdatePillView(
  state: CodexUserUpdateState | undefined,
  dismissed: ReadonlySet<string>,
  options?: { starting?: boolean },
): CodexUpdatePillView | undefined {
  const run = state?.run;
  if (run && CODEX_USER_UPDATE_ACTIVE_PHASES.has(run.phase)) {
    return {
      kind: "run",
      key: `${codexUpdateRunDismissKey(run.id)}:${run.phase}`,
      tone: "loading",
      strip: buildCodexUpdateStrip(run),
      dismissKeys: [],
    };
  }
  const offer = state?.offer;
  if (options?.starting && offer?.canRunUpdate) return startingView(offer);
  if (run && !dismissed.has(codexUpdateRunDismissKey(run.id))) {
    return {
      kind: "run",
      key: `${codexUpdateRunDismissKey(run.id)}:${run.phase}`,
      tone: RUN_TONE[run.phase],
      strip: buildCodexUpdateStrip(run),
      ...(run.phase === "failed" ? { action: { kind: "retry" as const, label: "Try again" } } : {}),
      dismissKeys: [
        codexUpdateRunDismissKey(run.id),
        codexUpdateOfferDismissKey(run.targetVersion),
      ],
      ...(run.phase === "succeeded" ? { autoDismissMs: CODEX_UPDATE_SUCCESS_VISIBLE_MS } : {}),
    };
  }
  if (!offer || dismissed.has(codexUpdateOfferDismissKey(offer.latestVersion))) {
    return undefined;
  }
  const base = {
    kind: "offer" as const,
    key: codexUpdateOfferDismissKey(offer.latestVersion),
    tone: "available" as const,
    title: `Codex ${offer.latestVersion} available`,
    dismissKeys: [codexUpdateOfferDismissKey(offer.latestVersion)],
  };
  if (offer.canRunUpdate) {
    return {
      ...base,
      description: `You have ${offer.installedVersion}. Updates with ${codexInstallerLabel(offer.installer)}.`,
      action: { kind: "update", label: "Update" },
    };
  }
  if (offer.upgradeCommand) {
    return {
      ...base,
      description: `You have ${offer.installedVersion}. Run the command in a terminal.`,
      action: { kind: "copy", label: "Copy command", command: offer.upgradeCommand },
    };
  }
  if (offer.installer === "application") {
    return {
      ...base,
      description: `You have ${offer.installedVersion}. Update the ChatGPT or Codex app.`,
    };
  }
  return {
    ...base,
    description: `You have ${offer.installedVersion}. Update it the way you installed it.`,
    action: { kind: "releases", label: "Releases" },
  };
}
