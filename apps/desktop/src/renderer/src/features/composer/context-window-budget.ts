import {
  measureContextWindowBudget,
  type ContextWindowBudgetSummary,
  type DesktopAutoCompactionRule,
  type EffectiveAutoCompactionRule,
} from "@pwragent/shared/auto-compaction";
import type { ThreadAutoCompactionStatus } from "../../lib/thread-session-transitions";
import type { ThreadContextWindowState } from "../../lib/useThreadSessionState";

/** What the moon and its card add when a rule sets a context budget. */
export type ContextWindowBudget = ContextWindowBudgetSummary;

/**
 * Measures the fill against the thread's auto-compaction budget. The moon,
 * its percent and the card all read the effective window, so a Gemini 4 Neon
 * thread at 400k of a 1M report reads 78% of its 512k budget. Without a
 * matching rule the reading is unchanged and no budget is returned.
 */
export function applyContextWindowBudget(params: {
  contextWindow: ThreadContextWindowState;
  effectiveRules?: readonly EffectiveAutoCompactionRule[];
  savedRules?: readonly DesktopAutoCompactionRule[] | undefined;
  backend?: string;
  model?: string;
  /**
   * Another instance owns the thread and compacts it by its own rules, which
   * this window cannot read, so the reported window stands.
   */
  ownedElsewhere?: boolean;
}): { contextWindow: ThreadContextWindowState; budget?: ContextWindowBudget } {
  const { contextWindow } = params;
  const measured = measureContextWindowBudget({
    usedTokens: contextWindow.totalTokens,
    reportedContextWindow: contextWindow.modelContextWindow,
    effectiveRules: params.effectiveRules,
    savedRules: params.savedRules,
    backend: params.backend,
    model: params.model,
    ownedElsewhere: params.ownedElsewhere,
  });
  if (!measured.budget) return { contextWindow };
  return {
    contextWindow: {
      ...contextWindow,
      modelContextWindow: measured.effectiveContextWindow,
      usedPercent: measured.usedPercent,
      remainingTokens: measured.remainingTokens,
      remainingPercent: measured.remainingPercent,
    },
    budget: measured.budget,
  };
}

/** The status line the card shows for the owner's compaction phase, if any. */
export function autoCompactionStatusLine(
  status: ThreadAutoCompactionStatus | undefined,
  formatTokens: (value: number) => string,
): string | undefined {
  if (!status) return undefined;
  const at = status.dispatchedAtTokens !== undefined ? ` at ${formatTokens(status.dispatchedAtTokens)}` : "";
  switch (status.phase) {
    case "steering":
    case "compacting":
      return status.via === "steer"
        ? `Compacting. PwrAgent steered /compact into this turn${at}.`
        : `Compacting. PwrAgent sent /compact${at}.`;
    case "starting":
      return `Compacting. PwrAgent is sending /compact${at}.`;
    case "due":
      return "Past the compaction point. PwrAgent compacts when this turn ends.";
    case "resume":
      return "Compacted. PwrAgent asks the agent to continue when this turn ends.";
    case "verifying":
      return "Compacted. The context size updates on the next model call.";
    case "held":
      if (status.heldReason === "unsupported") return "This agent has no /compact command, so PwrAgent cannot compact it.";
      if (status.heldReason === "refused") return "The agent refused /compact. PwrAgent will not try again until the context drops.";
      return status.triggerTokens !== undefined
        ? `Compaction ran but the context stayed above ${formatTokens(status.triggerTokens)}. PwrAgent will not compact again until it drops.`
        : "Compaction ran but the context stayed high. PwrAgent will not compact again until it drops.";
    default:
      return undefined;
  }
}
