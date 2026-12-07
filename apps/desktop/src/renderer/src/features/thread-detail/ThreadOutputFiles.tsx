import { useEffect, useRef, useState } from "react";
import type { AppServerThreadOutputFile } from "@pwragent/shared/contracts/normalized-app-server";
import { httpsArtifactUrl } from "@pwragent/shared/thread-artifacts";
import { CheckIcon, CopyIcon, FileIcon, PopoutIcon } from "../../icons";
import { copyText } from "../../lib/copy-text";
import type { DesktopApi } from "../../lib/desktop-api";
import type { ChangesRevealSection } from "./context-panels/context-tab";
import { openExternalUrl } from "../../lib/open-external-url";
import { TranscriptCopyButton } from "./TranscriptCopyButton";
import { MAX_TURN_ARTIFACT_ROWS } from "./TranscriptTurnArtifacts";
import { outputFileKey } from "./thread-output-files";

const COPIED_RESET_MS = 1_500;

/**
 * Where a returned file lives, as the row shows it. Two files can share a name,
 * so the row needs more than the name to tell them apart. Credentials in a URI
 * are left out.
 */
export function formatOutputFileLocation(uri: string): string {
  try {
    const url = new URL(uri);
    if (url.protocol === "file:") {
      // Keep a remote host: two hosts can hold the same path.
      const path = decodeURIComponent(url.pathname);
      return url.host ? `//${url.host}${path}` : path;
    }
    url.username = "";
    url.password = "";
    return url.protocol === "https:" ? url.href.slice("https://".length) : url.href;
  } catch {
    return uri;
  }
}

function outputFileRow(file: AppServerThreadOutputFile) {
  const resource = file.kind === "resource" ? file : undefined;
  const location = resource ? formatOutputFileLocation(resource.uri) : undefined;
  return {
    resource,
    location,
    url: httpsArtifactUrl(resource?.uri),
    meta: [resource?.server ?? "Claude Projects", resource?.environmentId, resource?.title, location].filter(Boolean).join(" · "),
  };
}

/** A file URI belongs to the MCP server. Only web links have a browser action. */
export function ThreadOutputFiles({ files }: { files: readonly AppServerThreadOutputFile[] }) {
  // Newest first, as Artifacts lists its pages.
  const rows = files.slice().reverse();
  return (
    <section className="details-artifacts" aria-label="Output files" data-details-section="output-files">
      <div className="details-artifacts__header">
        <h4 className="details-artifacts__heading">Output files</h4>
        <span className="details-artifacts__count">{files.length}</span>
      </div>
      <ul className="details-artifacts__list">
        {rows.map((file) => {
          const { resource, location, url, meta } = outputFileRow(file);
          return (
            <li key={outputFileKey(file)} className="details-artifacts__item">
              <span className="details-artifacts__glyph" aria-hidden="true"><FileIcon size={13} /></span>
              <span className="details-artifacts__text tooltip-target" data-tooltip={location ?? file.name}>
                <span className="details-artifacts__title">{file.name}</span>
                <span className="details-artifacts__meta">{meta}</span>
              </span>
              {resource ? (
                <span className="details-artifacts__acts">
                  {url ? (
                    <button
                      type="button"
                      className="details-artifacts__icon-btn tooltip-target"
                      aria-label={`Open ${file.name}`}
                      data-tooltip={`Open ${file.name}`}
                      onClick={() => openExternalUrl(url)}
                    >
                      <PopoutIcon size={12} aria-hidden="true" />
                    </button>
                  ) : null}
                  <TranscriptCopyButton className="details-artifacts__icon-btn" label={`Copy URI for ${file.name}`} text={resource.uri}>
                    <CopyIcon size={12} aria-hidden="true" />
                  </TranscriptCopyButton>
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * The files a turn returned, at its end beside the artifact card: up to three
 * rows with their actions in view, and the rest in Details.
 */
export function TranscriptTurnOutputFiles({ files, desktopApi, onOpenInDetails }: {
  files: readonly AppServerThreadOutputFile[];
  desktopApi?: Pick<DesktopApi, "copyText">;
  onOpenInDetails?: (section: ChangesRevealSection) => void;
}) {
  const [copiedKey, setCopiedKey] = useState<string>();
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copyTimerRef.current), []);
  if (files.length === 0) return null;
  const copy = (key: string, uri: string) => {
    void copyText(uri, desktopApi).then(() => {
      setCopiedKey(key);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedKey((current) => (current === key ? undefined : current));
      }, COPIED_RESET_MS);
    }, () => undefined);
  };
  const visible = files.slice(0, MAX_TURN_ARTIFACT_ROWS);
  const more = `${files.length - visible.length} more in Details`;
  return (
    <aside className="transcript-artifact-card" aria-label="Output files">
      {visible.map((file) => {
        const key = outputFileKey(file);
        const copied = copiedKey === key;
        const { resource, location, url, meta } = outputFileRow(file);
        return (
          <div key={key} className="transcript-artifact-card__row">
            <span className="transcript-artifact-card__glyph" aria-hidden="true">
              <FileIcon size={13} />
            </span>
            <span className="transcript-artifact-card__text tooltip-target" data-tooltip={location ?? file.name}>
              <span className="transcript-artifact-card__title">{file.name}</span>
              <span className="transcript-artifact-card__meta">{meta}</span>
            </span>
            {resource ? (
              <span className="transcript-artifact-card__acts">
                {url ? (
                  <button
                    type="button"
                    className="transcript-artifact-card__open tooltip-target"
                    aria-label={`Open ${file.name}`}
                    data-tooltip={`Open ${file.name}`}
                    onClick={() => openExternalUrl(url)}
                  >
                    <PopoutIcon size={12} aria-hidden="true" />
                    <span className="transcript-artifact-card__open-label">Open</span>
                  </button>
                ) : null}
                <button
                  type="button"
                  className="transcript-artifact-card__icon-btn tooltip-target"
                  aria-label={copied ? `Copied URI for ${file.name}` : `Copy URI for ${file.name}`}
                  data-tooltip={copied ? "Copied" : "Copy URI"}
                  onClick={() => copy(key, resource.uri)}
                >
                  {copied ? <CheckIcon size={12} aria-hidden="true" /> : <CopyIcon size={12} aria-hidden="true" />}
                </button>
              </span>
            ) : null}
          </div>
        );
      })}
      {files.length > visible.length ? (
        onOpenInDetails ? (
          <button
            type="button"
            className="transcript-artifact-card__more"
            onClick={() => onOpenInDetails("output-files")}
          >
            {more}
          </button>
        ) : (
          <span className="transcript-artifact-card__more transcript-artifact-card__more--static">{more}</span>
        )
      ) : null}
    </aside>
  );
}
