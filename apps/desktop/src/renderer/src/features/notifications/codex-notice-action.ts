import type {
  DesktopCodexInstaller,
} from "@pwragent/shared/contracts/settings";
import type { CodexInstallOffer } from "../onboarding/get-started-agents";

/**
 * The one way out the Codex version notice offers for an old Codex:
 * - `user-update`: run the Codex's own installer, as the sidebar's Update does;
 * - `openai-install`: install OpenAI's Codex under the PwrAgent root;
 * - `none`: neither, so the notice keeps its manual guidance.
 */
export type CodexNoticeAction = "user-update" | "openai-install" | "none";

/**
 * Which action the notice offers. Never both, so the notice and the sidebar
 * pill never put two competing fixes in front of the operator.
 *
 * Until the owner's update state has been read, it is unknown whether the
 * installer can run, so the OpenAI install waits too: offering it first and
 * swapping it for Update a moment later invites a click on the wrong one.
 */
export function codexNoticeAction(input: {
  /** The advisory's installer, when the Codex PwrAgent launches is too old. */
  installer: DesktopCodexInstaller | undefined;
  /** Get started's offer for the same snapshot (`codexInstallOffer`). */
  installOffer: CodexInstallOffer["reason"] | undefined;
  /** The window can ask main to install OpenAI's Codex. */
  canInstallOpenAi: boolean;
  /** The window can ask main to run the Codex's own installer. */
  canStartUserUpdate: boolean;
  userUpdate: {
    /** The owner's update state has been read, or this window cannot read it. */
    loaded: boolean;
    /** The owner can run this Codex's installer. */
    canRunUpdate: boolean;
    /** An installer run is starting or under way. */
    running: boolean;
  };
}): CodexNoticeAction {
  if (input.installer === undefined) return "none";
  if (!input.userUpdate.loaded) return "none";
  if (input.canStartUserUpdate && input.userUpdate.canRunUpdate) return "user-update";
  if (input.userUpdate.running) return "none";
  if (
    input.canInstallOpenAi
    && input.installer !== "pwragent-openai"
    && input.installOffer === "outdated"
  ) {
    return "openai-install";
  }
  return "none";
}
