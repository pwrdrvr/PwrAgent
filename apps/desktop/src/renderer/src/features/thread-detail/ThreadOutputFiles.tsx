import type { AppServerThreadOutputFile } from "@pwragent/shared/contracts/normalized-app-server";
import { httpsArtifactUrl } from "@pwragent/shared/thread-artifacts";
import { ArtifactPageIcon, CopyIcon, PopoutIcon } from "../../icons";
import { openExternalUrl } from "../../lib/open-external-url";
import { TranscriptCopyButton } from "./TranscriptCopyButton";
import { outputFileKey } from "./thread-output-files";

/** A file URI belongs to the MCP server. Only web links have a browser action. */
export function ThreadOutputFiles({ files }: { files: readonly AppServerThreadOutputFile[] }) {
  return (
    <section className="details-artifacts" aria-label="Output files">
      <div className="details-artifacts__header">
        <h4 className="details-artifacts__heading">Output files</h4>
        <span className="details-artifacts__count">{files.length}</span>
      </div>
      <ul className="details-artifacts__list">
        {files.map((file) => {
          const resource = file.kind === "resource" ? file : undefined;
          const url = httpsArtifactUrl(resource?.uri);
          const owner = resource?.connectionId ?? resource?.server ?? "Claude Projects";
          return (
            <li key={outputFileKey(file)} className="details-artifacts__item">
              <span className="details-artifacts__glyph" aria-hidden="true"><ArtifactPageIcon size={13} /></span>
              <span className="details-artifacts__text tooltip-target" data-tooltip={resource?.uri ?? file.name}>
                <span className="details-artifacts__title">{file.name}</span>
                <span className="details-artifacts__meta">{[owner, resource?.title].filter(Boolean).join(" · ")}</span>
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
