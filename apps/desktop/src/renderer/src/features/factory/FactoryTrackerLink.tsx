import type { MouseEvent, ReactNode } from "react";
import { PopoutIcon } from "../../icons";
import { openExternalUrl } from "../../lib/open-external-url";
import {
  buildFactoryTrackerLinkLabel,
  parseSafeFactoryExternalUrl,
  type SafeFactoryExternalUrl,
} from "./factory-external-url";

export interface FactoryTrackerLinkProps {
  /** Raw external URL (validated via `parseSafeFactoryExternalUrl`). */
  url?: string | null;
  /** Pre-validated safe URL produced by `parseSafeFactoryExternalUrl` to avoid reparsing per render. */
  safeUrl?: SafeFactoryExternalUrl;
  /** Visible identifier text (e.g. "Linear PWR-733", "Issue #123", "Jira PROJ-45", "PWR-418"). */
  label: string;
  /** Optional tracker name for accessible label and tooltip (e.g. "Linear", "Jira", "GitHub"). */
  trackerName?: string;
  /** Optional leading icon rendered inside both the clickable button and the static fallback. */
  icon?: ReactNode;
  /** Optional inline prefix rendered before the label (e.g. status indicator dot). */
  prefix?: ReactNode;
  /** Optional status detail appended to the accessible label / tooltip (kept out of visible text). */
  statusDetail?: string;
  /** Base surface class applied in both interactive and fallback modes (e.g. "factory-brow__origin"). */
  className?: string;
  /** Tooltip text used when the link falls back to non-interactive text. */
  fallbackTitle?: string;
  /** Stop click event propagation when rendered inside a selectable card or row. */
  stopPropagation?: boolean;
  /** Element tag used for the static non-clickable fallback (defaults to `"span"`). */
  fallbackAs?: "span" | "code";
}

/**
 * Shared one-click external tracker/CI link for Factory surfaces (Backlog rows,
 * Delivery loop pipeline, Dry-run plan, Go-live confirm, External threads,
 * Decision drawer, and Kanban cards).
 *
 * Uses a `<button type="button">` that opens via `openExternalUrl(safeUrl)` so
 * keyboard Tab + Enter + Space work identically across every surface and
 * Electron never attempts an in-window navigation. When the URL is absent or
 * fails strict `http:`/`https:` validation, it fails closed to static text.
 */
export function FactoryTrackerLink(props: FactoryTrackerLinkProps) {
  const {
    url,
    safeUrl,
    label,
    trackerName,
    icon,
    prefix,
    statusDetail,
    className,
    fallbackTitle,
    stopPropagation,
    fallbackAs = "span",
  } = props;

  const resolvedUrl = safeUrl ?? (url ? parseSafeFactoryExternalUrl(url) : undefined);
  if (!resolvedUrl) {
    const FallbackTag = fallbackAs;
    return (
      <FallbackTag className={className} title={fallbackTitle ?? statusDetail}>
        {icon}
        {prefix}
        {label}
        {statusDetail ? <span className="factory-sr"> {statusDetail}</span> : null}
      </FallbackTag>
    );
  }

  const accessibleLabel = buildFactoryTrackerLinkLabel(label, trackerName, statusDetail);
  const tooltip = `${accessibleLabel} · ${resolvedUrl}`;
  const buttonClass = className ? `${className} factory-tracker-link` : "factory-tracker-link";

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (stopPropagation) event.stopPropagation();
    openExternalUrl(resolvedUrl);
  };

  return (
    <button
      type="button"
      className={buttonClass}
      aria-label={accessibleLabel}
      title={tooltip}
      data-factory-tracker-link=""
      onClick={handleClick}
    >
      {icon}
      {prefix}
      <span className="factory-tracker-link__label">{label}</span>
      <PopoutIcon size={10} strokeWidth={2} className="factory-tracker-link__ext" aria-hidden="true" />
    </button>
  );
}
