import { releaseNotesUrl } from "@pwragent/shared/release-notes";
import type { AppUpdateInstallProgress } from "../../../../shared/app-metadata";
import { updateInstallProgressCopy } from "./update-progress";
import { failedStrip } from "./update-strips";
import type { UpdateItem } from "./updates-store";

const PRODUCT = "PwrAgent";

export type PwrAgentUpdateInput = {
  /** The downloaded version a background check found. */
  version: string;
  /** Moving back onto the channel the operator picked. */
  switchingBack: boolean;
  dismissed: boolean;
  restarting: boolean;
  /** A Linux package install of this version, whichever surface started it. */
  install?: AppUpdateInstallProgress;
  cancelingInstall: boolean;
  error?: string;
  /** The command that finishes an update PwrAgent could not install. */
  manualCommand?: string;
  /** Not an error: the package is installed and still needs the restart. */
  note?: string;
  onRestart: () => void;
  onCancelInstall: () => void;
  onCopyCommand: (command: string) => void;
  onDismiss: () => void;
};

/**
 * PwrAgent's own row in the Updates tray: a finished download waiting for
 * Restart. There is no Cancel for a download here, so the menu check card's
 * Cancel-to-Dismiss race cannot happen; the last button is still always the
 * way out.
 */
export function buildPwrAgentUpdateItem(input: PwrAgentUpdateInput): UpdateItem | undefined {
  const { install, version } = input;
  const url = releaseNotesUrl(version);
  // In every state: whether to try again is when the notes matter most.
  const base = {
    key: "pwragent",
    product: PRODUCT,
    title: `${PRODUCT} ${version} ready`,
    ...(url ? { link: { kind: "release-notes" as const, url } } : {}),
  } as const;
  if (install) {
    const copy = updateInstallProgressCopy(install);
    return {
      ...base,
      state: "running",
      strip: {
        tone: "busy",
        eyebrow: `Updating ${PRODUCT}`,
        tag: version,
        line: copy.message,
        reservedLines: [],
        track: { label: `Updating ${PRODUCT}` },
      },
      ...(install.cancelable
        ? {
            cancel: {
              label: input.cancelingInstall ? "Canceling..." : "Cancel",
              disabled: input.cancelingInstall,
              run: input.onCancelInstall,
            },
          }
        : {}),
    };
  }
  if (input.dismissed) return undefined;
  if (input.error !== undefined) {
    const { manualCommand } = input;
    return {
      ...base,
      state: "failed",
      strip: failedStrip({ product: PRODUCT, version, line: input.error }),
      action: manualCommand
        ? {
            kind: "copy",
            label: "Copy command",
            name: `Copy command to update ${PRODUCT}`,
            detail: manualCommand,
            run: () => input.onCopyCommand(manualCommand),
          }
        : {
            kind: "restart",
            label: "Restart",
            name: `Restart to update ${PRODUCT} to ${version}`,
            run: input.onRestart,
          },
      dismiss: input.onDismiss,
      announcement: `${PRODUCT} update failed`,
    };
  }
  return {
    ...base,
    state: "offer",
    fact: input.note ?? (input.switchingBack ? "Switches channel" : undefined),
    action: {
      kind: "restart",
      label: input.restarting ? "Restarting..." : "Restart",
      name: input.restarting
        ? `Restarting... to update ${PRODUCT} to ${version}`
        : `Restart to update ${PRODUCT} to ${version}`,
      detail: input.switchingBack
        ? `Restart to switch to v${version}`
        : `Restart to update to v${version}`,
      disabled: input.restarting,
      run: input.onRestart,
    },
    ...(input.restarting ? {} : { dismiss: input.onDismiss }),
    announcement: `${PRODUCT} ${version} is ready. Restart to update.`,
  };
}
