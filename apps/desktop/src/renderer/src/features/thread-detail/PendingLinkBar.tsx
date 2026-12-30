import { useId, useLayoutEffect, useRef } from "react";
import { isFilePreviewPath } from "@pwragent/shared/file-preview";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { isLoopbackHost } from "../../lib/loopback-host";
import { splitFilePath } from "./FileViewerHeader";
import { htmlPreviewLocalLinkPath } from "./html-preview-document";

export type PendingLink =
  | { kind: "web"; url: string }
  | { kind: "file"; path: string }
  | { kind: "unsupported"; target: string };

export function PendingLinkBar(props: {
  link: PendingLink;
  onDismiss: () => void;
  onOpen: () => void;
}) {
  const { link } = props;
  const surfaceRef = useRef<HTMLDivElement>(null);
  useDismissableLayer({ open: true, surfaceRef, onDismiss: props.onDismiss });
  const dismiss = useRef<HTMLButtonElement>(null);
  const textId = useId();
  useLayoutEffect(() => dismiss.current?.focus({ preventScroll: true }), [link]);
  const question = link.kind === "web"
    ? "Open this link in your browser?"
    : link.kind === "file"
      ? `Open ${splitFilePath(link.path).name} here?`
      : "This link cannot be opened from a preview.";
  const target = link.kind === "web" ? link.url : link.kind === "file" ? link.path : link.target;
  return (
    <div ref={surfaceRef} className="html-preview__link" role="group" aria-label="Link from the page">
      <div id={textId} className="html-preview__link-text">
        <p className="html-preview__link-question">{question}</p>
        <p className="html-preview__link-target" title={target}>{target}</p>
      </div>
      <div className="html-preview__link-actions">
        <button
          type="button"
          className="button button--secondary html-preview__button"
          ref={dismiss}
          // Focus lands here, so the question and address are read with it.
          aria-describedby={textId}
          onClick={props.onDismiss}
        >
          {link.kind === "unsupported" ? "Dismiss" : "Cancel"}
        </button>
        {link.kind === "unsupported" ? null : (
          <button
            type="button"
            className="button button--primary html-preview__button"
            onClick={props.onOpen}
          >
            Open
          </button>
        )}
      </div>
    </div>
  );
}

export function classifyLink(url: string, canOpenFiles: boolean): PendingLink {
  const localPath = htmlPreviewLocalLinkPath(url);
  if (localPath !== undefined) {
    return canOpenFiles && isFilePreviewPath(localPath)
      ? { kind: "file", path: localPath }
      : { kind: "unsupported", target: localPath };
  }
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) return { kind: "unsupported", target: url };
    // The app opens plain http only on this machine (main's external-url-policy.ts).
    if (
      parsed.protocol === "https:"
      || parsed.protocol === "mailto:"
      || (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))
    ) {
      return { kind: "web", url: parsed.href };
    }
  } catch {
    // Not a URL at all: show it as written.
  }
  return { kind: "unsupported", target: url };
}
