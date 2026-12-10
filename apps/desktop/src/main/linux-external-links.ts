import { spawn } from "node:child_process";
import { stripParentPwrAgentDevAndElectronEnv } from "./child-process-env";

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
 * PwrAgent's process state cannot reach the browser. `xdg-open` remains the
 * fallback for desktops without a portal. It gets the operator's desktop
 * environment back and PwrAgent waits for its result. A link that no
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

export interface LinuxLinkAttempt {
  launcher: "portal" | "xdg-open";
  result: LinuxLauncherResult;
}

export interface OpenExternalOnLinuxOptions {
  env: NodeJS.ProcessEnv;
  run?: LinuxLauncherRun;
  /** Receives every launcher that did not take the link, in order. */
  onAttemptFailed?: (attempt: LinuxLinkAttempt) => void;
}

const PORTAL_DESTINATION = "org.freedesktop.portal.Desktop";
const PORTAL_OBJECT_PATH = "/org/freedesktop/portal/desktop";
const PORTAL_METHOD = "org.freedesktop.portal.OpenURI.OpenURI";
/** gdbus's own reply timeout, in seconds. */
const PORTAL_REPLY_TIMEOUT_SECONDS = 5;
const PORTAL_SETTLE_MS = (PORTAL_REPLY_TIMEOUT_SECONDS + 2) * 1000;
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
  const run = options.run ?? runLinuxLauncher;
  const env = desktopLaunchEnvironment(options.env);
  const attempts: LinuxLinkAttempt[] = [];
  const fail = (attempt: LinuxLinkAttempt) => {
    attempts.push(attempt);
    options.onAttemptFailed?.(attempt);
  };

  const portal = await run({
    command: "gdbus",
    args: portalOpenUriArgs(link),
    env,
    settleAfterMs: PORTAL_SETTLE_MS,
  });
  if (portal.kind === "exited" && portal.code === 0) return;
  // A portal call still waiting past gdbus's own timeout has not been
  // accepted; trying xdg-open risks a second tab, not a lost link.
  fail({ launcher: "portal", result: portal });

  const xdgOpen = await runXdgOpen(link, env, run);
  if (xdgOpenAccepted(xdgOpen)) return;
  fail({ launcher: "xdg-open", result: xdgOpen });

  throw new LinuxLinkOpenError(attempts);
}

export function runXdgOpen(
  target: string,
  env: NodeJS.ProcessEnv,
  run: LinuxLauncherRun = runLinuxLauncher,
): Promise<LinuxLauncherResult> {
  return run({ command: "xdg-open", args: [target], env, settleAfterMs: XDG_OPEN_SETTLE_MS });
}

export function xdgOpenAccepted(result: LinuxLauncherResult): boolean {
  return result.kind === "running" || (result.kind === "exited" && result.code === 0);
}

/** `gdbus call` arguments for the portal's OpenURI method. */
export function portalOpenUriArgs(url: string): string[] {
  return [
    "call",
    "--session",
    "--timeout",
    String(PORTAL_REPLY_TIMEOUT_SECONDS),
    "--dest",
    PORTAL_DESTINATION,
    "--object-path",
    PORTAL_OBJECT_PATH,
    "--method",
    PORTAL_METHOD,
    // No parent window: PwrAgent has no portal window handle to give.
    "''",
    gvariantStringLiteral(url),
    // Typed, so the call parses even where the portal is not introspectable.
    "@a{sv} {}",
  ];
}

/**
 * A GVariant text-format string literal. `gdbus call` parses each argument
 * as GVariant text, so an unquoted URL with a quote or backslash in it would
 * be misread or refused.
 */
export function gvariantStringLiteral(value: string): string {
  let literal = "'";
  for (const char of value) {
    const codePoint = char.codePointAt(0)!;
    if (char === "\\" || char === "'") {
      literal += `\\${char}`;
    } else if (codePoint < 0x20 || codePoint === 0x7f) {
      literal += `\\u${codePoint.toString(16).padStart(4, "0")}`;
    } else {
      literal += char;
    }
  }
  return `${literal}'`;
}

/**
 * The operator's desktop environment, without the state PwrAgent's Electron
 * runtime added to its own process. A browser started with
 * `XDG_CURRENT_DESKTOP` rewritten or `CHROME_DESKTOP` naming PwrAgent
 * applies the wrong desktop settings, and `ELECTRON_RUN_AS_NODE` would turn
 * any Electron-based handler into a bare Node process.
 */
export function desktopLaunchEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const launchEnv = stripParentPwrAgentDevAndElectronEnv(env);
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
