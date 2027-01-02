import type { AppNoticeToastNotice } from "./AppNoticeToast";

export const AUTO_ACCESS_UPGRADE_NOTICE_ID = "auto-access-upgrade";

/**
 * Shown once to an existing profile with saved launchpad state after new
 * threads default to Full Access. Saved projects keep their existing access
 * level unless the operator explicitly chooses to apply Full Access
 * everywhere or keep Auto. Every way out closes the notice for good.
 */
export function buildAutoAccessUpgradeNotice(params: {
  onDismiss: () => void;
  onKeepAuto?: () => void;
  onUseFullAccessEverywhere?: () => void;
  onReviewAccess?: () => void;
}): AppNoticeToastNotice {
  return {
    actions: [
      {
        label: "Keep Auto",
        onClick: params.onKeepAuto ?? params.onDismiss,
        tone: "secondary",
      },
      {
        label: "Use Full Access everywhere",
        onClick: params.onUseFullAccessEverywhere ?? params.onReviewAccess ?? params.onDismiss,
        tone: "primary",
      },
    ],
    autoDismiss: false,
    detail:
      "You can change each provider's default access at any time in Settings → Models.",
    id: AUTO_ACCESS_UPGRADE_NOTICE_ID,
    message:
      "Agents run without the workspace sandbox or permission prompts. Projects with a saved access level keep it.",
    onDismiss: params.onDismiss,
    title: "New threads start with Full Access",
    tone: "neutral",
  };
}
