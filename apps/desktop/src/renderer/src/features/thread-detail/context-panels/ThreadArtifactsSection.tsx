import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  httpsArtifactUrl,
  type ThreadArtifactRecord,
} from "@pwragent/shared/thread-artifacts";
import {
  ArtifactPageIcon,
  CheckIcon,
  CopyIcon,
  PopoutIcon,
  ScrollToTurnIcon,
} from "../../../icons";
import { copyText } from "../../../lib/copy-text";
import type { DesktopApi } from "../../../lib/desktop-api";
import { openExternalUrl } from "../../../lib/open-external-url";

const COPIED_RESET_MS = 1_500;

const timeOnlyFormatter = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});

const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

function startOfLocalDay(ms: number): number {
  const date = new Date(ms);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function formatArtifactTime(
  timestampMs: number | undefined,
  nowMs = Date.now(),
): string | undefined {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs)) {
    return undefined;
  }
  const todayStart = startOfLocalDay(nowMs);
  const itemDayStart = startOfLocalDay(timestampMs);
  const dayDiff = Math.round((todayStart - itemDayStart) / 86_400_000);
  if (dayDiff === 0) {
    return timeOnlyFormatter.format(timestampMs);
  }
  if (dayDiff === 1) {
    return `Yesterday ${timeOnlyFormatter.format(timestampMs)}`;
  }
  return dateTimeFormatter.format(timestampMs);
}

export function formatDetailsArtifactMeta(
  artifact: ThreadArtifactRecord,
  nowMs?: number,
): string {
  const statusText =
    artifact.state === "published"
      ? "Published"
      : artifact.state === "updated"
        ? artifact.version
          ? `Updated to ${artifact.version}`
          : "Updated"
        : artifact.state === "read"
          ? "Read"
          : "Deleted";
  const timeText = formatArtifactTime(artifact.touchedAt, nowMs);
  return timeText ? `${statusText} · ${timeText}` : statusText;
}

export type ThreadArtifactsSectionProps = {
  artifacts: readonly ThreadArtifactRecord[];
  desktopApi?: Pick<DesktopApi, "copyText">;
  onScrollToTurn?: (turnId: string, turnTimeMs?: number) => void;
};

/**
 * Details › Changes › Artifacts section, placed above edited files.
 * Renders nothing when the thread has no artifacts.
 */
export const ThreadArtifactsSection = memo(function ThreadArtifactsSection(
  props: ThreadArtifactsSectionProps,
) {
  const [copiedKey, setCopiedKey] = useState<string>();
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    return () => {
      clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleCopy = useCallback(
    (key: string, url: string) => {
      const safe = httpsArtifactUrl(url);
      if (!safe) {
        return;
      }
      void copyText(safe, props.desktopApi).then(() => {
        setCopiedKey(key);
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          setCopiedKey((current) => (current === key ? undefined : current));
        }, COPIED_RESET_MS);
      }, () => undefined);
    },
    [props.desktopApi],
  );

  if (props.artifacts.length === 0) {
    return null;
  }

  return (
    <section
      className="details-artifacts"
      data-details-section="artifacts"
      aria-label="Artifacts"
    >
      <div className="details-artifacts__header">
        <h4 className="details-artifacts__heading">Artifacts</h4>
        <span className="details-artifacts__count">{props.artifacts.length}</span>
      </div>
      <ul className="details-artifacts__list">
        {props.artifacts.map((artifact) => {
          const isRead = artifact.state === "read";
          const isDeleted = artifact.state === "deleted";
          const safeUrl = isDeleted ? undefined : httpsArtifactUrl(artifact.url);
          const copied = copiedKey === artifact.key;
          const tooltip = safeUrl ? `${artifact.title}\n${safeUrl}` : artifact.title;
          const canJump = Boolean(artifact.lastTurnId && props.onScrollToTurn);
          const rowClass = [
            "details-artifacts__item",
            isRead ? "details-artifacts__item--read" : "",
            isDeleted ? "details-artifacts__item--deleted" : "",
          ]
            .filter(Boolean)
            .join(" ");

          return (
            <li key={artifact.key} className={rowClass}>
              <span className="details-artifacts__glyph" aria-hidden="true">
                <ArtifactPageIcon size={12} />
              </span>
              <span
                className="details-artifacts__text tooltip-target"
                data-tooltip={tooltip}
              >
                <span className="details-artifacts__title">{artifact.title}</span>
                <span className="details-artifacts__meta">
                  {formatDetailsArtifactMeta(artifact)}
                </span>
              </span>
              {safeUrl || canJump ? (
                <span className="details-artifacts__acts">
                  {safeUrl ? (
                    <>
                      <button
                        type="button"
                        className="details-artifacts__icon-btn tooltip-target"
                        aria-label={`Open ${artifact.title}`}
                        data-tooltip="Open"
                        onClick={() => openExternalUrl(safeUrl)}
                      >
                        <PopoutIcon size={12} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="details-artifacts__icon-btn tooltip-target"
                        aria-label={copied ? `Copied link for ${artifact.title}` : `Copy link for ${artifact.title}`}
                        data-tooltip={copied ? "Copied" : "Copy link"}
                        onClick={() => handleCopy(artifact.key, safeUrl)}
                      >
                        {copied ? <CheckIcon size={12} aria-hidden="true" /> : <CopyIcon size={12} aria-hidden="true" />}
                      </button>
                    </>
                  ) : null}
                  {canJump ? (
                    <button
                      type="button"
                      className="details-artifacts__icon-btn tooltip-target"
                      aria-label={`Show ${artifact.title} in transcript`}
                      data-tooltip="Show in transcript"
                      onClick={() =>
                        props.onScrollToTurn?.(artifact.lastTurnId!, artifact.lastTurnTimeMs)
                      }
                    >
                      <ScrollToTurnIcon size={12} aria-hidden="true" />
                    </button>
                  ) : null}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
});

ThreadArtifactsSection.displayName = "ThreadArtifactsSection";
