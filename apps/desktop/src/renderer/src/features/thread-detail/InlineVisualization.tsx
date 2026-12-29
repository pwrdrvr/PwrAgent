import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { MarkdownFileViewerContext, ReadMarkdownFileRequest } from "@pwragent/shared/contracts/settings";
import { CloseIcon, ExpandIcon, RefreshIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { useModalDialog } from "../../lib/useModalDialog";
import { useTranscriptDisclosure } from "./transcript-disclosure-state";
import { useFilePreviewRead } from "./useFilePreviewRead";
import { useMarkdownFileSource } from "./useMarkdownFileSource";
import { visualizationDocument, visualizationTheme } from "./visualization-document";
import type { VisualizationReference } from "./visualization-reference";

const LOADING_HEIGHT = 320;
const MIN_HEIGHT = 96;
const MAX_HEIGHT = 1200;
// A page as tall as its frame plus a margin grows by the same step each time
// the frame follows it. An opening section changes step as it eases.
const MAX_EQUAL_GROWTH = 8;

type Props = {
  reference: VisualizationReference;
  context?: MarkdownFileViewerContext;
  reader: DesktopApi["readMarkdownFile"];
};

export function InlineVisualization({ reference, context, reader }: Props) {
  const source = useMarkdownFileSource(context);
  if (reference.kind === "pending") return null;
  if (reference.kind !== "file" || !source.thread) {
    return <p className="visualization__status">{reference.kind === "limit"
      ? "Too many visualizations in this reply."
      : "Can’t read this visualization."}</p>;
  }
  // Never carry Run consent or a prepared document across owners or files.
  return (
    <VisualizationCard
      key={JSON.stringify([source, reference.path])}
      reference={reference}
      reader={reader}
      {...source}
    />
  );
}

function VisualizationCard({
  reference, reader, thread, federationTarget,
}: Pick<Props, "reader"> & ReturnType<typeof useMarkdownFileSource> & {
  reference: Extract<VisualizationReference, { kind: "file" }>;
}) {
  const titleId = useId();
  const card = useRef<HTMLElement>(null);
  const [near, setNear] = useState(typeof IntersectionObserver === "undefined");
  // The transcript unmounts rows that scroll away. Consent covers this file,
  // from this owner, until the thread's window closes.
  const [approved, setApproved] = useTranscriptDisclosure(
    `visualization:${JSON.stringify([thread, federationTarget, reference.path])}`,
  );
  const run = federationTarget?.scope !== "remote" || approved;
  const [revision, setRevision] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const read = useMemo(() => reader
    ? (request: ReadMarkdownFileRequest) => reader({ ...request, inlineVisualization: true })
    : undefined, [reader]);
  useEffect(() => {
    if (near || !card.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) setNear(true);
    }, {
      // A margin on the viewport does not reach past the transcript's scroller.
      root: card.current.closest(".transcript-list__items"),
      rootMargin: "600px 0px",
    });
    observer.observe(card.current);
    return () => observer.disconnect();
  }, [near]);

  const file = useFilePreviewRead(
    read, run && near ? reference.path : undefined, thread, federationTarget, undefined, String(revision),
  );
  const content = file.status === "loaded" ? file.content : undefined;
  const page = useMemo(() => content ? visualizationDocument(content) : undefined, [content]);
  const reload = () => setRevision((previous) => previous + 1);
  // The button that was pressed leaves with the message it sits in.
  const focusCard = () => card.current?.focus({ preventScroll: true });
  const { title } = reference;

  return (
    <figure ref={card} className="visualization" data-wide={reference.wide} aria-labelledby={titleId} tabIndex={-1}>
      <div className="visualization__header">
        <span id={titleId}>{title}</span>
        {page ? (
          <>
            <button type="button" aria-label={`Reload visualization: ${title}`} onClick={reload}>
              <RefreshIcon size={15} />
            </button>
            <button type="button" aria-label={`Expand visualization: ${title}`} onClick={() => setExpanded(true)}>
              <ExpandIcon size={15} />
            </button>
          </>
        ) : null}
      </div>
      {!run ? (
        <div className="visualization__status">
          <span>This file is on another machine. Its scripts run in isolation without network access.</span>
          <button type="button" onClick={() => {
            setApproved(true);
            focusCard();
          }}>Run</button>
        </div>
      ) : file.status === "error" ? (
        <div className="visualization__status" role="status">
          <span>{file.error}</span>
          <button type="button" onClick={() => {
            reload();
            focusCard();
          }}>Try again</button>
        </div>
      ) : page ? (
        <>
          {file.status === "loaded" && file.refreshError ? (
            <div className="visualization__status" role="status">
              Couldn’t reload this visualization. Showing the last version.
            </div>
          ) : null}
          {/* A reload starts the page over even when its file is unchanged. */}
          <VisualizationFrame key={`${revision}:${page.id}`} page={page} title={title} />
          {expanded ? <ExpandedVisualization title={title} page={page} close={() => setExpanded(false)} /> : null}
        </>
      ) : <div className="visualization__loading" role="status">Loading visualization…</div>}
    </figure>
  );
}

type FrameProps = { title: string; page: ReturnType<typeof visualizationDocument> };

function VisualizationFrame({ title, page, onEscape }: FrameProps & { onEscape?: () => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(LOADING_HEIGHT);
  const [failed, setFailed] = useState(false);
  const escape = useRef(onEscape);
  useLayoutEffect(() => {
    escape.current = onEscape;
  });
  const applyTheme = useCallback(() => {
    frame.current?.contentWindow?.postMessage({ visualizationTheme: visualizationTheme() }, "*");
  }, []);
  useLayoutEffect(() => {
    let last = 0;
    let step = 0;
    let equalSteps = 0;
    function receive(event: MessageEvent) {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const value: unknown = event.data?.visualization;
      if (value === "error") setFailed(true);
      if (value === "escape") escape.current?.();
      if (typeof value !== "number" || !Number.isFinite(value) || value === last) return;
      equalSteps = value > last && value - last === step ? equalSteps + 1 : 0;
      step = value - last;
      last = value;
      if (equalSteps < MAX_EQUAL_GROWTH) {
        setHeight(Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, Math.ceil(value))));
      }
    }
    const observer = new MutationObserver(applyTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    window.addEventListener("message", receive);
    return () => {
      observer.disconnect();
      window.removeEventListener("message", receive);
    };
  }, [applyTheme]);

  return (
    <>
      {failed || page.incomplete
        ? <div className="visualization__status" role="status">Some parts of this visualization didn’t load.</div>
        : null}
      <iframe
        ref={frame}
        title={title}
        height={height}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={page.srcDoc}
        onLoad={applyTheme}
      />
    </>
  );
}

function ExpandedVisualization({ title, page, close }: FrameProps & { close: () => void }) {
  const dialog = useModalDialog({ onClose: close });
  const closeButton = useRef<HTMLButtonElement>(null);
  return createPortal(
    <div className="markdown-document-modal" role="dialog" aria-modal="true" aria-label={title} onClick={close}>
      <div ref={dialog} className="markdown-document-modal__content visualization visualization--expanded"
        onClick={(event) => event.stopPropagation()}>
        <div className="visualization__header">
          <span>{title}</span>
          <button ref={closeButton} type="button" aria-label="Close visualization" onClick={close}><CloseIcon size={16} /></button>
        </div>
        <VisualizationFrame title={title} page={page} onEscape={close} />
        {/* Keys pressed in the frame never reach the dialog's focus trap. This
            stop catches Tab as it leaves the page. */}
        <span tabIndex={0} onFocus={(event) => {
          if (event.relatedTarget === closeButton.current) {
            dialog.current?.querySelector("iframe")?.focus();
          } else {
            closeButton.current?.focus();
          }
        }} />
      </div>
    </div>,
    document.body,
  );
}
