import type { AcpAgentSettingsEntry, BackendSummary } from "@pwragent/shared/contracts/backend";
import type { DesktopSettingsSnapshot } from "@pwragent/shared/contracts/settings";
import { acpSignInGuidance, acpSignInRequired } from "../settings/acp-agent-copy";

/**
 * Get started's reading of each agent on this computer. One state per row,
 * and one action per state, so a row never offers two competing next steps.
 */
export type GetStartedAgentState =
  | { kind: "checking" }
  | { kind: "not-installed" }
  /** Installed, but switched off in this profile. */
  | { kind: "off" }
  | { kind: "needs-sign-in"; detail?: string }
  | { kind: "ready"; detail?: string }
  | { kind: "error"; detail: string };

export type GetStartedAgentAction =
  | "install"
  | "turn-on"
  | "sign-in"
  | "check-again"
  | "none";

/** The single next step a row offers. Ready and checking rows offer none. */
export function getStartedAgentAction(state: GetStartedAgentState): GetStartedAgentAction {
  switch (state.kind) {
    case "not-installed":
      return "install";
    case "off":
      return "turn-on";
    case "needs-sign-in":
      return "sign-in";
    case "error":
      return "check-again";
    case "checking":
    case "ready":
      return "none";
  }
}

/** Start waits for one ready agent. Every other state is a reason to wait. */
export function canStartWithAgents(states: readonly GetStartedAgentState[]): boolean {
  return states.some((state) => state.kind === "ready");
}

/**
 * Get started's main headline. While the initial check is running and nothing
 * is ready yet, stay neutral instead of flashing a failure headline.
 */
export function getStartedHeadline(params: {
  readyCount: number;
  refreshing: boolean;
}): string {
  if (params.readyCount === 1) return "Your agent is ready.";
  if (params.readyCount > 1) return "Your agents are ready.";
  if (params.refreshing) return "Welcome to PwrAgent";
  return "Set up an agent to start.";
}

/** Why the Start button is disabled, or `undefined` once an agent is ready. */
export function getStartedStartHint(params: {
  readyCount: number;
  refreshing: boolean;
}): string | undefined {
  if (params.readyCount > 0) return undefined;
  return params.refreshing ? "Checking your agents…" : "Set up one agent to start.";
}

export type BootstrapProvisionPlan = {
  profileName: string;
  /**
   * Written to `general.codexProfileModel` before graduating. Omitted when
   * starting without an agent on a plain first run so bootstrap never opts
   * the profile into a shared Codex connection.
   */
  codexProfileModel?: "isolated" | "shared";
  /** Pair the new PwrAgent profile with its own Codex login profile. */
  pairCodexProfile: boolean;
  /** How to close Get started if the new profile window never takes over. */
  fallbackCompletion: "complete" | "dismiss-without-agent";
};

/**
 * What a bootstrap Start (or Start without an agent) writes and opens.
 * Starting without an agent never writes `codexProfileModel: "shared"` and
 * falls back to `onDismiss(true)` (`connect: false`) instead of `onComplete()`.
 */
export function planBootstrapProvision(params: {
  profileName: string;
  separateLogin: boolean;
  withoutAgent: boolean;
}): BootstrapProvisionPlan {
  if (params.withoutAgent) {
    return {
      profileName: params.profileName,
      ...(params.separateLogin ? { codexProfileModel: "isolated" as const } : {}),
      pairCodexProfile: params.separateLogin,
      fallbackCompletion: "dismiss-without-agent",
    };
  }
  return {
    profileName: params.profileName,
    codexProfileModel: params.separateLogin ? "isolated" : "shared",
    pairCodexProfile: params.separateLogin,
    fallbackCompletion: "complete",
  };
}

/** Codex sign-in, as the auth status check last reported it. */
export type CodexSignInState =
  | { kind: "unknown" }
  | { kind: "checking" }
  | { kind: "starting" }
  | { kind: "waiting"; url?: string }
  | { kind: "signed-in"; email?: string; planType?: string }
  /** `cancelled`: the user stopped a sign-in this page started. */
  | { kind: "signed-out"; detail?: string; cancelled?: boolean }
  | { kind: "error"; detail: string; url?: string };

export function selectedCodexCandidate(snapshot: DesktopSettingsSnapshot | undefined) {
  return snapshot?.models?.codex?.discovery?.candidates?.find(
    (candidate) =>
      candidate.selected
      && candidate.executable
      && Boolean(candidate.version)
      && !candidate.failureReason
      && !candidate.versionFailureReason,
  );
}

/**
 * Codex's row. A separate login is made after setup, in the new profile, so
 * an installed Codex is ready for that choice whatever this computer's own
 * login says.
 */
export function codexAgentState(params: {
  snapshot: DesktopSettingsSnapshot | undefined;
  discovering: boolean;
  signIn: CodexSignInState;
  separateLogin: boolean;
}): GetStartedAgentState {
  const candidate = selectedCodexCandidate(params.snapshot);
  if (!candidate) {
    return params.discovering ? { kind: "checking" } : { kind: "not-installed" };
  }
  if (params.separateLogin) {
    return { kind: "ready", detail: "Sign in after setup, in the new profile" };
  }
  switch (params.signIn.kind) {
    case "signed-in": {
      const bits = [params.signIn.email, params.signIn.planType].filter(Boolean);
      return { kind: "ready", detail: bits.length > 0 ? bits.join(" · ") : "Signed in" };
    }
    case "unknown":
    case "checking":
      return { kind: "checking" };
    case "starting":
    case "waiting":
      return { kind: "needs-sign-in", detail: "Finish signing in in your browser" };
    case "signed-out":
      return { kind: "needs-sign-in", detail: params.signIn.detail };
    case "error":
      return { kind: "error", detail: params.signIn.detail };
  }
}

/**
 * Why Get started should offer to install OpenAI's Codex, if it should.
 *
 * T3 Code and similar apps install Codex for the user instead of leaving them
 * at a terminal. PwrAgent installs OpenAI's release under its own root and
 * keeps it current, so the three dead ends a new user can hit all lead to the
 * same one-click install:
 * - `missing`: no Codex at all;
 * - `broken`: a Codex was found but does not start;
 * - `outdated`: a working Codex too old for the newest models.
 * An environment-forced path is the operator's decision, so it gets no offer.
 */
export type CodexInstallOffer =
  | { reason: "missing" }
  | { reason: "broken"; command: string }
  | { reason: "outdated"; version: string; minimumVersion: string };

export function codexInstallOffer(params: {
  snapshot: DesktopSettingsSnapshot | undefined;
  discovering: boolean;
  /** The Codex discovery found but could not start, if any. */
  launchFailure?: { command: string };
}): CodexInstallOffer | undefined {
  const codex = params.snapshot?.models?.codex;
  if (!codex?.discovery || codex.path?.source === "env") return undefined;
  const selected = selectedCodexCandidate(params.snapshot);
  if (!selected) {
    if (params.discovering) return undefined;
    return params.launchFailure
      ? { reason: "broken", command: params.launchFailure.command }
      : { reason: "missing" };
  }
  const advisory = codex.versionAdvisory;
  const managedOn = codex.managedBuildsRequiredBy !== undefined || codex.managedBuilds?.value === true;
  // A path the operator chose keeps winning over the install (main's
  // `applyOpenAiCodexFallback`), so installing would change nothing.
  if (advisory && advisory.installer !== "pwragent" && !managedOn && selected.source !== "config") {
    return { reason: "outdated", version: advisory.version, minimumVersion: advisory.minimumVersion };
  }
  return undefined;
}

const ANTIGRAVITY_SIGN_IN_RE = /(?:sign-in|authentication required)/i;

/** An ACP agent's row, from its discovery entry and its enabled setting. */
export function acpAgentState(params: {
  entry: AcpAgentSettingsEntry | undefined;
  entriesLoaded: boolean;
  enabled: boolean;
  platform?: "darwin" | "win32" | "linux";
}): GetStartedAgentState {
  const { entry } = params;
  if (!entry) {
    return params.entriesLoaded ? { kind: "not-installed" } : { kind: "checking" };
  }
  if (!entry.installed) return { kind: "not-installed" };
  if (!params.enabled) return { kind: "off" };

  if (acpSignInRequired(entry)) {
    const guidance = acpSignInGuidance(entry);
    if (guidance?.kind === "terminal-command") {
      const command = guidance.command(entry.activeCommand, params.platform === "win32");
      return {
        kind: "needs-sign-in",
        detail: `Run ${command} in a terminal, then check again.`,
      };
    }
    if (guidance?.kind === "tui") {
      return {
        kind: "needs-sign-in",
        detail: guidance.detail(entry.name),
      };
    }
  }

  if (
    entry.registryId === "antigravity"
    && (entry.authStatus === "required"
      || ANTIGRAVITY_SIGN_IN_RE.test(entry.unavailableReason ?? entry.lastDiscoveryError ?? ""))
  ) {
    return {
      kind: "needs-sign-in",
      detail: entry.unavailableReason ?? "Sign in with Google to use Antigravity.",
    };
  }

  if (entry.unavailableReason) {
    return { kind: "error", detail: entry.unavailableReason };
  }
  if (entry.lastDiscoveryError) {
    return { kind: "error", detail: entry.lastDiscoveryError };
  }
  if (entry.authStatus === "required") {
    return { kind: "needs-sign-in", detail: "Sign in to use this agent, then check again." };
  }

  return {
    kind: "ready",
    ...(entry.version ? { detail: `Version ${entry.version}` } : {}),
  };
}

/**
 * Claude Code's row, from the owner's backend summary. `loaded` says the
 * summaries have been read, so a missing summary means no Claude Code.
 */
export function claudeAgentState(
  backend: BackendSummary | undefined,
  loaded: boolean,
): GetStartedAgentState {
  const claude = backend?.claude;
  if (!backend || !claude) return loaded ? { kind: "not-installed" } : { kind: "checking" };
  if (backend.discoveryPending) return { kind: "checking" };
  if (!claude.executable) return { kind: "not-installed" };
  switch (claude.authStatus) {
    case "signed-in":
      return {
        kind: "ready",
        detail: claude.source === "bundled" ? "Bundled with PwrAgent" : "Signed in",
      };
    case "sign-in-required":
      return { kind: "needs-sign-in" };
    case "session-expired":
      return { kind: "needs-sign-in", detail: "Your sign-in expired" };
    case "unknown":
      return { kind: "error", detail: claude.message ?? "PwrAgent couldn't check Claude Code's sign-in." };
  }
}
