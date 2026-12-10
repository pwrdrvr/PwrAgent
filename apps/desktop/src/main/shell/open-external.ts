import { shell } from "electron";
import { getMainLogger } from "../log";
import { describeLinuxLinkAttempt, openExternalOnLinux } from "../linux-external-links";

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
  try {
    await openExternalOnLinux(url, {
      env: process.env,
      onAttemptFailed: (attempt) => {
        logger.warn("link-launcher-failed", { detail: describeLinuxLinkAttempt(attempt, url) });
      },
    });
  } catch (error) {
    logger.error("link-open-failed", {});
    throw error;
  }
}
