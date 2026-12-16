import type { BundledGitLfsAdvisoryEvent } from "../../../../shared/bundled-git-lfs";
import type { AppNoticeToastNotice } from "./AppNoticeToast";

export function buildBundledGitLfsNotice(params: {
  event: BundledGitLfsAdvisoryEvent;
  onDismiss: () => void;
  onOpenGitSettings: () => void;
}): AppNoticeToastNotice {
  return {
    actions: [
      {
        label: "Open Git settings",
        onClick: params.onOpenGitSettings,
        tone: "primary",
      },
    ],
    autoDismiss: false,
    facts: [{ label: "Repository", value: params.event.repositoryPath }],
    id: "bundled-git-lfs-advisory",
    message:
      "PwrAgent's bundled Git LFS set this repository up. PwrAgent found no git-lfs on your own PATH, so `git push` from your own terminal may fail there until Git LFS is installed.",
    onDismiss: params.onDismiss,
    title: "Git LFS set up in this repository",
    tone: "warning",
  };
}
