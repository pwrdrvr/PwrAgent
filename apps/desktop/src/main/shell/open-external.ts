import { shell } from "electron";
import { getMainLogger } from "../log";
import {
  describeLinuxLinkAttempt,
  openExternalOnLinux,
  type LinuxLinkAttempt,
} from "../linux-external-links";
import { startupEnvironment } from "./startup-environment";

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
