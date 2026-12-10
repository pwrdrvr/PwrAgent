import { spawn } from "node:child_process";
import { stripParentPwrAgentDevAndElectronEnv } from "./child-process-env";
import { openUriThroughPortal, type PortalOpenUri, type PortalOpenUriResult } from "./linux-portal-open-uri";

/**
 * Opens links on Linux without Electron's `shell.openExternal`.
 *
 * Electron runs `xdg-open` in PwrAgent's own process environment and never
 * waits for it, so a launch that fails after `xdg-open` starts resolves as a
 * success and the operator sees nothing. On Ubuntu, Firefox is a snap and
 * starts under `snap-confine`. The new process inherits PwrAgent's
 * environment, AppArmor label and display backend. When any of those is
 * wrong for the running browser, the link is dropped and nothing reports it.
 *
 * The desktop portal (`org.freedesktop.portal.OpenURI`) is the session's own
 * service. It starts the default browser in the session's environment, so
 * PwrAgent's process state cannot reach the browser. Its answer arrives
 * after the call returns, as a `Response` signal, so PwrAgent waits for that
 * answer rather than trusting the call. `xdg-open` is the fallback for
 * desktops without a portal and for links the portal did not open. It gets
 * the operator's desktop environment back and PwrAgent waits for its result. A link that no
 * launcher accepted rejects, so callers can report it.
 */

export type LinuxLauncherResult =
  | { kind: "exited"; code: number | null; signal: string | null; stderr: string }
  | { kind: "spawn-failed"; message: string }
  /** Still running at the settle deadline, so it has taken the link. */
  | { kind: "running" };

export interface LinuxLauncherRequest {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  /** How long to wait for an exit before treating the launcher as running. */
  settleAfterMs: number;
}

export type LinuxLauncherRun = (request: LinuxLauncherRequest) => Promise<LinuxLauncherResult>;

export type LinuxLinkAttempt =
  | { launcher: "portal"; result: PortalOpenUriResult }
  | { launcher: "xdg-open"; result: LinuxLauncherResult };

export interface OpenExternalOnLinuxOptions {
  env: NodeJS.ProcessEnv;
  /** PwrAgent's environment before Chromium changed it. */
  startup: StartupEnvironment;
  /** Asks the desktop portal; the session bus by default. */
  portal?: PortalOpenUri;
  /** Starts `xdg-open`; a detached child process by default. */
  run?: LinuxLauncherRun;
  /** Receives every launcher that did not take the link, in order. */
  onAttemptFailed?: (attempt: LinuxLinkAttempt) => void;
}

/**
 * `xdg-open` returns once the desktop has launched the handler. Without a
 * recognised desktop it runs `$BROWSER` in the foreground, so a launcher
 * still running after this long has the link.
 */
const XDG_OPEN_SETTLE_MS = 5000;
const STDERR_LIMIT = 2048;
const STDERR_DRAIN_MS = 200;

export class LinuxLinkOpenError extends Error {
  readonly attempts: readonly LinuxLinkAttempt[];

  constructor(attempts: readonly LinuxLinkAttempt[], message = "PwrAgent could not open the link in your browser.") {
    super(message);
    this.name = "LinuxLinkOpenError";
    this.attempts = attempts;
  }
}

/**
 * The link as launchers receive it, or undefined for text that is not an
 * absolute URL. Electron passed `xdg-open` the parsed URL's spec, which is
 * empty for anything else; a path given as typed would open a local file, and
 * text starting with `-` would be read as an option.
 */
export function launchableLink(text: string): string | undefined {
  try {
    return new URL(text).href;
  } catch {
    return undefined;
  }
}

export async function openExternalOnLinux(
  url: string,
  options: OpenExternalOnLinuxOptions,
): Promise<void> {
  const link = launchableLink(url);
  if (link === undefined) {
    throw new LinuxLinkOpenError([], "PwrAgent could not open that link because it is not a web address.");
  }
  const portal = options.portal ?? openUriThroughPortal;
  const run = options.run ?? runLinuxLauncher;
  const env = desktopLaunchEnvironment(options.env, options.startup);
  const attempts: LinuxLinkAttempt[] = [];
  const fail = (attempt: LinuxLinkAttempt) => {
    attempts.push(attempt);
    options.onAttemptFailed?.(attempt);
  };

  // Only an answer of 0 means the portal started a handler for the link. A
  // cancelled chooser, a link it rejected or could not launch, or no answer
  // at all falls through to xdg-open. The portal withdraws a request it did
  // not answer when the connection closes, so the link is not opened twice.
  const portalResult = await portal(link, env);
  if (portalResult.kind === "responded" && portalResult.response === 0) return;
  fail({ launcher: "portal", result: portalResult });

  const xdgOpen = await run({
    command: "xdg-open",
    args: [link],
    env,
    settleAfterMs: XDG_OPEN_SETTLE_MS,
  });
  if (xdgOpen.kind === "running" || (xdgOpen.kind === "exited" && xdgOpen.code === 0)) return;
  fail({ launcher: "xdg-open", result: xdgOpen });

  throw new LinuxLinkOpenError(attempts);
}

/**
 * Variables Chromium sets in PwrAgent's own process after the main script
 * starts. `GtkUi::Initialize` (ui/gtk/gtk_ui.cc) sets `NO_AT_BRIDGE=1` on
 * every Linux start, X11 or Wayland, overwriting any value, so GTK leaves
 * the AT-SPI bridge to Chromium's own accessibility code. A browser that
 * inherits it never loads the bridge, and screen readers cannot read it.
 */
const CHROMIUM_STARTUP_ENV_KEYS = ["NO_AT_BRIDGE"] as const;

/** The operator's value of each Chromium startup variable; absent when unset. */
export type StartupEnvironment = Readonly<
  Partial<Record<(typeof CHROMIUM_STARTUP_ENV_KEYS)[number], string>>
>;

/**
 * Records the Chromium startup variables. Call it while the main script is
 * first evaluated: Electron runs that before it initializes GTK.
 */
export function captureStartupEnvironment(env: NodeJS.ProcessEnv): StartupEnvironment {
  const startup: Partial<Record<(typeof CHROMIUM_STARTUP_ENV_KEYS)[number], string>> = {};
  for (const key of CHROMIUM_STARTUP_ENV_KEYS) {
    const value = env[key];
    if (value !== undefined) startup[key] = value;
  }
  return startup;
}

/** Puts the Chromium startup variables back to the operator's values. */
export function restoreStartupEnvironment(
  env: NodeJS.ProcessEnv,
  startup: StartupEnvironment,
): void {
  for (const key of CHROMIUM_STARTUP_ENV_KEYS) {
    const value = startup[key];
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
}

/**
 * The operator's desktop environment, without the state PwrAgent's Electron
 * runtime added to its own process. A browser started with
 * `XDG_CURRENT_DESKTOP` rewritten or `CHROME_DESKTOP` naming PwrAgent
 * applies the wrong desktop settings, `NO_AT_BRIDGE` from Chromium hides it
 * from screen readers, and `ELECTRON_RUN_AS_NODE` would turn any
 * Electron-based handler into a bare Node process.
 */
export function desktopLaunchEnvironment(
  env: NodeJS.ProcessEnv,
  startup: StartupEnvironment,
): NodeJS.ProcessEnv {
  const launchEnv = stripParentPwrAgentDevAndElectronEnv(env);
  restoreStartupEnvironment(launchEnv, startup);
  const originalDesktop = launchEnv.ORIGINAL_XDG_CURRENT_DESKTOP;
  if (originalDesktop !== undefined) {
    launchEnv.XDG_CURRENT_DESKTOP = originalDesktop;
  }
  delete launchEnv.ORIGINAL_XDG_CURRENT_DESKTOP;
  delete launchEnv.CHROME_DESKTOP;
  // As Electron does: a mailcap fallback must not expect PwrAgent's terminal.
  launchEnv.MM_NOTTTY = "1";
  return launchEnv;
}

/** Describes a failed attempt for the log, without the link itself. */
export function describeLinuxLinkAttempt(attempt: LinuxLinkAttempt, url: string): string {
  if (attempt.launcher === "portal") {
    const { result } = attempt;
    switch (result.kind) {
      case "responded":
        return `portal: ${PORTAL_RESPONSES[result.response] ?? `response ${result.response}`}`;
      case "no-response":
        return "portal: no answer";
      case "failed":
        return `portal: ${redactUrl(result.message, url)}`;
    }
  }
  const { result } = attempt;
  switch (result.kind) {
    case "spawn-failed":
      return `${attempt.launcher}: could not start (${redactUrl(result.message, url)})`;
    case "running":
      return `${attempt.launcher}: no answer`;
    case "exited": {
      const status = result.signal ? `signal ${result.signal}` : `exit ${result.code}`;
      const stderr = redactUrl(result.stderr.trim(), url);
      return stderr ? `${attempt.launcher}: ${status}: ${stderr}` : `${attempt.launcher}: ${status}`;
    }
  }
}

const PORTAL_RESPONSES: Record<number, string> = {
  1: "cancelled",
  2: "could not open the link",
};

function redactUrl(text: string, url: string): string {
  // Launchers saw the normalized link, which can differ from what was asked.
  for (const form of [launchableLink(url), url]) {
    if (form) text = text.split(form).join("<link>");
  }
  return text;
}

/** Starts a launcher detached from PwrAgent and reports how it ended. */
export function runLinuxLauncher(request: LinuxLauncherRequest): Promise<LinuxLauncherResult> {
  return new Promise((resolve) => {
    let settled = false;
    let stderr = "";
    const settle = (result: LinuxLauncherResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const child = spawn(request.command, request.args, {
      env: request.env,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const timer = setTimeout(() => {
      // The launcher keeps running on its own; keep draining its stderr so a
      // late write cannot block it on a full pipe.
      child.stderr?.removeAllListeners("data");
      child.stderr?.resume();
      child.unref();
      settle({ kind: "running" });
    }, request.settleAfterMs);

    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < STDERR_LIMIT) stderr = (stderr + chunk).slice(0, STDERR_LIMIT);
    });
    child.once("error", (error) => {
      settle({ kind: "spawn-failed", message: error.message });
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      // stderr can still hold the launcher's last words. A browser it started
      // may inherit the pipe and keep it open, so wait only briefly for it.
      const report = () => settle({ kind: "exited", code, signal, stderr });
      if (!child.stderr || child.stderr.readableEnded) {
        report();
        return;
      }
      child.stderr.once("end", report);
      setTimeout(report, STDERR_DRAIN_MS);
    });
  });
}
