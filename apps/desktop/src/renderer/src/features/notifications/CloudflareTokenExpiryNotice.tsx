import { useEffect, useMemo, useState } from "react";
import type { CloudflareExpiringToken, FederationHealthStatus } from "@pwragent/shared/contracts/federation";
import type { AppNoticeToastNotice } from "./AppNoticeToast";

export const CLOUDFLARE_TOKEN_EXPIRY_NOTICE_ID = "cloudflare-token-expiry";
const LISTED = 3;

export function CloudflareTokenExpiryNotice(props: {
  health?: FederationHealthStatus;
  onNoticeChanged: (notice: AppNoticeToastNotice | undefined) => void;
  onOpenSettings: () => void;
}) {
  const { onNoticeChanged, onOpenSettings } = props;
  // Fresh health objects, a gateway restart, or renewing one of several tokens
  // must not bring back a dismissed notice. Another token coming due, or a
  // dismissed one lapsing, is news and does.
  const incident = JSON.stringify(props.health?.enabled ? props.health.cloudflareTokensExpiring ?? [] : []);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());

  const notice = useMemo<AppNoticeToastNotice | undefined>(() => {
    const due = JSON.parse(incident) as CloudflareExpiringToken[];
    const keys = due.map(token => JSON.stringify(token));
    // Only new warnings should pick the title or take one of the three rows.
    const tokens = due.filter((_, index) => !dismissed.has(keys[index]));
    if (!tokens.length) return undefined;
    const dismiss = () => setDismissed(new Set(keys));
    // Health knows the saved date. A gateway renewed in Cloudflare can
    // still pass every live check long after that date.
    const checkGateway = tokens.some(token => token.expired && !token.label);
    const expired = tokens.some(token => token.expired && token.label);
    return {
      id: CLOUDFLARE_TOKEN_EXPIRY_NOTICE_ID,
      title: expired ? "Cloudflare token expired" : checkGateway ? "Check Cloudflare token" : "Cloudflare token expires soon",
      message: expired
        ? "Cloudflare refuses new connections that use an expired token. Renew it in Settings."
        : checkGateway
          ? "The saved expiry date has passed. Check with Cloudflare in Settings to see if this gateway needs a renewal."
          : "Renew it in Settings before then to keep connections working.",
      facts: [
        ...tokens.slice(0, LISTED).map(token => ({
          label: token.label ?? "This gateway",
          value: `${token.expired ? token.label ? "Expired" : "Saved expiry" : "Expires"} ${new Date(token.expiresAt).toLocaleDateString()}`,
        })),
        ...(tokens.length > LISTED ? [{ label: "Also", value: `${tokens.length - LISTED} more` }] : []),
      ],
      autoDismiss: false,
      tone: "warning",
      actions: [{ label: "Open Settings", tone: "primary", onClick: () => { dismiss(); onOpenSettings(); } }],
      onDismiss: dismiss,
    };
  }, [dismissed, incident, onOpenSettings]);

  useEffect(() => {
    onNoticeChanged(notice);
  }, [notice, onNoticeChanged]);

  return null;
}
