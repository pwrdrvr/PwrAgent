import { shell } from "electron";
import { getMainLogger } from "../log";
import {
  describeLinuxLinkAttempt,
  desktopLaunchEnvironment,
  openExternalOnLinux,
  runXdgOpen,
  xdgOpenAccepted,
  type LinuxLinkAttempt,
} from "../linux-external-links";
import { startupEnvironment } from "./startup-environment";

/** Opens a local path and resolves to an empty string on success. */
export async function openPath(path: string): Promise<string> {
  if (process.platform !== "linux") return shell.openPath(path);
  if (!path || path.includes("\0")) return "Invalid file path.";

  // OpenURI excludes file URIs, and OpenFile needs a file descriptor that
  // gdbus call cannot send. Prefix relative paths so xdg-open reads them as
  // filenames even when they start with a dash or resemble a URI.
  const target = path.startsWith("/") ? path : `./${path}`;
  const result = await runXdgOpen(target, desktopLaunchEnvironment(process.env, startupEnvironment));
  if (xdgOpenAccepted(result)) return "";

  getMainLogger("pwragent:external-links").warn("path-open-failed", {
    // Launcher diagnostics may include the path in multiple encodings.
    outcome: result.kind,
    ...(result.kind === "exited" ? { exitCode: result.code, signal: result.signal } : {}),
  });
  return "PwrAgent could not open the path with the default application.";
}

/**
 * Opens a link in the operator's browser. Every main-process link open goes
 * through here: on Linux `shell.openExternal` drops links that the browser
 * refuses after `xdg-open` starts, without reporting it.
 */
export async function openExternal(url: string): Promise<void> {
  if (process.platform !== "linux") {
    await shell.openExternal(url);
    return;
  }
  const logger = getMainLogger("pwragent:external-links");
  const failed: LinuxLinkAttempt[] = [];
  try {
    await openExternalOnLinux(url, {
      env: process.env,
      startup: startupEnvironment,
      onAttemptFailed: (attempt) => failed.push(attempt),
    });
  } catch (error) {
    // A desktop without a portal misses on every link, so a launcher that
    // failed is worth a warning only when no other launcher took the link.
    for (const attempt of failed) {
      logger.warn("link-launcher-failed", { detail: describeLinuxLinkAttempt(attempt, url) });
    }
    logger.error("link-open-failed", {});
    throw error;
  }
}
