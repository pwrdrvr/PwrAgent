import type { AcpAgentSettingsEntry } from "@pwragent/shared/contracts/backend";
import type { DesktopUpdateChannel } from "@pwragent/shared/contracts/settings";

const AUTH_REQUIRED_RE = /(?:^|:\s*)Authentication required\b/i;
const GEMINI_API_KEY_MISSING_RE =
  /(?:^|:\s*)Gemini API key is missing or not configured\b/i;

function acpAuthDiagnostic(entry: AcpAgentSettingsEntry): string {
  return (
    entry.lastDiscoveryError ?? entry.lastError ?? entry.unavailableReason ?? ""
  );
}

/** Quote a selected executable for a POSIX shell or Windows PowerShell so a
 * bundled/custom build signs in through that exact build. */
function quoteShellExecutable(command: string, windows: boolean): string {
  const quoted = "'" + command.replaceAll("'", windows ? "''" : "'\"'\"'") + "'";
  return `${windows ? "& " : ""}${quoted}`;
}

export type AcpSignInGuidance =
  | {
      kind: "terminal-command";
      /** Short state text shown after the Account step title. */
      stepLabel: string;
      /** One sentence telling the operator how to run the command. */
      detail: (agentName: string) => string;
      /** Build the copyable login command for the selected executable. */
      command: (activeCommand: string | undefined, windows: boolean) => string;
    }
  | {
      kind: "tui";
      /** Short state text shown after the Account step title. */
      stepLabel: string;
      /** One sentence explaining how to sign in inside the CLI's own TUI. */
      detail: (agentName: string) => string;
    };

/** Local discovery can mark Grok as not requiring auth even when opening a
 * session returned an authentication rejection. The session is authoritative. */
function grokSignInRequired(entry: AcpAgentSettingsEntry): boolean {
  if (entry.registryId !== "grok" || !entry.installed) return false;
  return entry.authStatus === "required"
    || AUTH_REQUIRED_RE.test(acpAuthDiagnostic(entry));
}

/** Kimi Code 2.1.0 returns JSON-RPC -32000 "Authentication required" on
 * `session/new` when no provider or Moonshot sign-in is configured. */
function kimiSignInRequired(entry: AcpAgentSettingsEntry): boolean {
  if (entry.registryId !== "kimi" || !entry.installed) return false;
  return entry.authStatus === "required"
    || AUTH_REQUIRED_RE.test(acpAuthDiagnostic(entry));
}

/** Gemini CLI 0.70.0 defaults to `gemini-api-key` when unconfigured and returns
 * JSON-RPC -32000 "Gemini API key is missing or not configured." on
 * `session/new`, or "Authentication required." from `RequestError.authRequired`.
 * Consumer-account refusals stay on their own `unavailableReason` copy. */
function geminiSignInRequired(entry: AcpAgentSettingsEntry): boolean {
  if (entry.registryId !== "gemini" || !entry.installed) return false;
  const detail = acpAuthDiagnostic(entry);
  return entry.authStatus === "required"
    || AUTH_REQUIRED_RE.test(detail)
    || GEMINI_API_KEY_MISSING_RE.test(detail);
}

/** Qwen Code 0.26.1 returns JSON-RPC -32000 "Authentication required: Use Qwen
 * Code CLI to authenticate first." on `session/new` when unauthenticated. */
function qwenSignInRequired(entry: AcpAgentSettingsEntry): boolean {
  if (entry.registryId !== "qwen" || !entry.installed) return false;
  return entry.authStatus === "required"
    || AUTH_REQUIRED_RE.test(acpAuthDiagnostic(entry));
}

/** A command to paste into a POSIX shell or Windows PowerShell. Use the
 * selected executable so a bundled/custom build signs in through that build. */
function grokSignInCommand(command: string, windows: boolean): string {
  return `${quoteShellExecutable(command, windows)} login`;
}

/** Kimi Code signs in via `kimi login` (device-code flow). */
function kimiSignInCommand(command: string, windows: boolean): string {
  return `${quoteShellExecutable(command, windows)} login`;
}

const ACP_SIGN_IN_HANDLERS: Record<
  string,
  { detect: (entry: AcpAgentSettingsEntry) => boolean; guidance: AcpSignInGuidance }
> = {
  grok: {
    detect: grokSignInRequired,
    guidance: {
      kind: "terminal-command",
      stepLabel: "Sign in from a terminal",
      detail: (name) =>
        `${name} signs in to your xAI account from its own CLI. Run this in a terminal, finish in the browser it opens, then check again. It is separate from PwrAgent.`,
      command: (activeCommand, windows) =>
        grokSignInCommand(activeCommand || "grok", windows),
    },
  },
  kimi: {
    detect: kimiSignInRequired,
    guidance: {
      kind: "terminal-command",
      stepLabel: "Sign in from a terminal",
      detail: (name) =>
        `${name} signs in to your Moonshot account from its own CLI. Run this in a terminal, finish the device-code sign-in, then check again. It is separate from PwrAgent.`,
      command: (activeCommand, windows) =>
        kimiSignInCommand(activeCommand || "kimi", windows),
    },
  },
  gemini: {
    detect: geminiSignInRequired,
    guidance: {
      kind: "tui",
      stepLabel: "Sign in inside its terminal UI",
      detail: (name) =>
        `${name} signs in to your Google account only inside its own terminal UI — it has no standalone login command. Open ${name} in a terminal, run /auth, then check again. It is separate from PwrAgent.`,
    },
  },
  qwen: {
    detect: qwenSignInRequired,
    guidance: {
      kind: "tui",
      stepLabel: "Sign in inside its terminal UI",
      detail: (name) =>
        `${name} signs in to your Alibaba Cloud account only inside its own terminal UI — it has no standalone login command. Open ${name} in a terminal, run /auth, then check again. It is separate from PwrAgent.`,
    },
  },
};

export function acpSignInGuidance(
  entry: AcpAgentSettingsEntry,
): AcpSignInGuidance | undefined {
  const handler = ACP_SIGN_IN_HANDLERS[entry.registryId];
  return handler?.detect(entry) ? handler.guidance : undefined;
}

export function acpSignInRequired(entry: AcpAgentSettingsEntry): boolean {
  return acpSignInGuidance(entry) !== undefined;
}

export function acpSignInCommand(
  registryId: string,
  activeCommand: string | undefined,
  windows: boolean,
): string | undefined {
  const guidance = ACP_SIGN_IN_HANDLERS[registryId]?.guidance;
  return guidance?.kind === "terminal-command"
    ? guidance.command(activeCommand, windows)
    : undefined;
}

/**
 * The terminal command that reaches Antigravity's own Select plan screen for
 * the selected executable. Choosing a plan the first time needs only
 * `agy login`; changing it signs out first, because Antigravity keeps the
 * chosen plan with its saved sign-in.
 */
export function antigravityPlanCommand(
  activeCommand: string | undefined,
  windows: boolean,
  signOutFirst: boolean,
  /** PwrAgent's managed install: PwrAgent always runs it with auto-update
   *  off, so the CLI never replaces the release PwrAgent verified. */
  managed = false,
): string {
  const agy = quoteShellExecutable(activeCommand || "agy", windows);
  const run = (subcommand: string) => windows || !managed
    ? `${agy} ${subcommand}`
    : `${ANTIGRAVITY_NO_AUTO_UPDATE}=true ${agy} ${subcommand}`;
  const commands = signOutFirst
    ? `${run("logout")}${windows ? ";" : " &&"} ${run("login")}`
    : run("login");
  return windows && managed ? `$env:${ANTIGRAVITY_NO_AUTO_UPDATE}='true'; ${commands}` : commands;
}

const ANTIGRAVITY_NO_AUTO_UPDATE = "AGY_CLI_DISABLE_AUTO_UPDATE";

/**
 * "2h ago" for a settings status line. Timestamps here report when PwrAgent
 * last did something on the operator's behalf (a release check), and the exact
 * clock time is never the question being asked.
 */
export function acpRelativeTime(timestamp: number, now = Date.now()): string {
  const deltaSeconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (deltaSeconds < 60) return "just now";
  const deltaMinutes = Math.round(deltaSeconds / 60);
  if (deltaMinutes < 60) return `${deltaMinutes}m ago`;
  const deltaHours = Math.round(deltaMinutes / 60);
  if (deltaHours < 24) return `${deltaHours}h ago`;
  return `${Math.round(deltaHours / 24)}d ago`;
}

/**
 * The version inside a PwrAgent build tag: `pwragent-v1.0.12-pwragent.2` reads
 * as `1.0.12-pwragent.2`. grok-build and pwrdrvr/codex share the prefix, and it
 * is the same on every tag, so in a control that shows two of them side by side
 * it is noise.
 */
export function managedBuildVersion(tag: string): string {
  return tag.startsWith("pwragent-v") ? tag.slice("pwragent-v".length) : tag;
}

/**
 * The Build track row, shared by every provider with a PwrAgent build so the
 * tracks read the same wherever an operator meets them.
 */
export const MANAGED_BUILD_TRACK_SUB =
  "Latest installs promoted builds only. Prerelease installs the newest build whether or not it has been promoted — and stays selectable while both tracks name the same version, which is where a build sits between publication and promotion.";

const MANAGED_BUILD_CHANNEL_OPTIONS: Array<{
  label: string;
  value: DesktopUpdateChannel;
}> = [
  { label: "Latest", value: "latest" },
  { label: "Prerelease", value: "prerelease" },
];

/**
 * Both tracks, each labelled with the version it resolves to as of the last
 * release check.
 *
 * "Unavailable" is not "there is no such build": a check that fell back to the
 * public Atom feed can only speak for one track, and no check has run at all
 * before the first install.
 */
export function managedBuildTrackOptions(tags: {
  latestTag?: string;
  prereleaseTag?: string;
}): Array<{ label: string; meta: string; value: DesktopUpdateChannel }> {
  return MANAGED_BUILD_CHANNEL_OPTIONS.map((option) => {
    const tag =
      option.value === "latest" ? tags.latestTag : tags.prereleaseTag;
    return { ...option, meta: tag ? managedBuildVersion(tag) : "Unavailable" };
  });
}
