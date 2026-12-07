import { memo, useCallback, useEffect, useRef, useState } from "react";
import {
  formatArtifactHost,
  formatShortArtifactUrl,
  httpsArtifactUrl,
  type TurnArtifactItem,
} from "@pwragent/shared/thread-artifacts";
import { ArtifactPageIcon, CheckIcon, CopyIcon, PopoutIcon } from "../../icons";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import type { ChangesRevealSection } from "./context-panels/context-tab";
import { openExternalUrl } from "../../lib/open-external-url";

/** At most three rows render inline at the end of a turn; the rest open in Details. */
export const MAX_TURN_ARTIFACT_ROWS = 3;

const COPIED_RESET_MS = 1_500;

export type TranscriptTurnArtifactsProps = {
  artifacts: readonly TurnArtifactItem[];
  desktopApi?: Pick<DesktopApi, "copyText">;
  onOpenInDetails?: (section: ChangesRevealSection) => void;
};

function openSafeArtifactUrl(url: string): void {
  const safe = httpsArtifactUrl(url);
  if (safe) {
    openExternalUrl(safe);
  }
}

function renderArtifactMeta(artifact: TurnArtifactItem) {
  if (artifact.verb === "updated") {
    const host = formatArtifactHost(artifact.url);
    const hasLeading = Boolean(artifact.pageName || artifact.version);
    return (
      <>
        {artifact.pageName ? (
          <span className="transcript-artifact-card__page">{artifact.pageName}</span>
        ) : null}
        {artifact.pageName && artifact.version ? " · " : null}
        {artifact.version ? artifact.version : null}
        {hasLeading ? (
          <span className="transcript-artifact-card__meta-host">{` · ${host}`}</span>
        ) : (
          host
        )}
      </>
    );
  }

  const shortUrl = formatShortArtifactUrl(artifact.url);
  if (artifact.verb === "new" && artifact.pageName) {
    return (
      <>
        <span className="transcript-artifact-card__page">{artifact.pageName}</span>
        {` · ${shortUrl}`}
      </>
    );
  }

  return shortUrl;
}

/**
 * Post-answer turn-end card listing artifacts this turn published, updated,
 * or opened (up to three rows, with an overflow link to Details › Changes ›
 * Artifacts).
 */
export const TranscriptTurnArtifacts = memo(function TranscriptTurnArtifacts(
  props: TranscriptTurnArtifactsProps,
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

  const visible = props.artifacts.slice(0, MAX_TURN_ARTIFACT_ROWS);
  const overflowCount = props.artifacts.length - visible.length;

  return (
    <aside className="transcript-artifact-card" aria-label="Published artifacts">
      {visible.map((artifact) => {
        const copied = copiedKey === artifact.key;
        const tooltip = `${artifact.title}\n${artifact.url}`;
        return (
          <div key={artifact.key} className="transcript-artifact-card__row">
            <span className="transcript-artifact-card__glyph" aria-hidden="true">
              <ArtifactPageIcon size={13} />
            </span>
            <span
              className="transcript-artifact-card__text tooltip-target"
              data-tooltip={tooltip}
            >
              <span className="transcript-artifact-card__title">{artifact.title}</span>
              <span className="transcript-artifact-card__meta">
                {renderArtifactMeta(artifact)}
              </span>
            </span>
            {artifact.verb ? (
              <span
                className={`transcript-artifact-card__verb transcript-artifact-card__verb--${artifact.verb}`}
              >
                {artifact.verb === "new" ? "New" : "Updated"}
              </span>
            ) : null}
            <span className="transcript-artifact-card__acts">
              <button
                type="button"
                className="transcript-artifact-card__open tooltip-target"
                aria-label={`Open ${artifact.title}`}
                data-tooltip={`Open ${artifact.title}`}
                onClick={() => openSafeArtifactUrl(artifact.url)}
              >
                <PopoutIcon size={12} aria-hidden="true" />
                <span className="transcript-artifact-card__open-label">Open</span>
              </button>
              <button
                type="button"
                className="transcript-artifact-card__icon-btn tooltip-target"
                aria-label={copied ? `Copied link for ${artifact.title}` : `Copy link for ${artifact.title}`}
                data-tooltip={copied ? "Copied" : "Copy link"}
                onClick={() => handleCopy(artifact.key, artifact.url)}
              >
                {copied ? <CheckIcon size={12} aria-hidden="true" /> : <CopyIcon size={12} aria-hidden="true" />}
              </button>
            </span>
          </div>
        );
      })}
      {overflowCount > 0 ? (
        props.onOpenInDetails ? (
          <button
            type="button"
            className="transcript-artifact-card__more"
            onClick={() => props.onOpenInDetails?.("artifacts")}
          >
            {`${overflowCount} more in Details`}
          </button>
        ) : (
          <span className="transcript-artifact-card__more transcript-artifact-card__more--static">
            {`${overflowCount} more in Details`}
          </span>
        )
      ) : null}
    </aside>
  );
});

TranscriptTurnArtifacts.displayName = "TranscriptTurnArtifacts";
