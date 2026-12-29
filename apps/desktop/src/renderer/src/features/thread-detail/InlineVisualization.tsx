import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MarkdownFileViewerContext, ReadMarkdownFileRequest } from "@pwragent/shared/contracts/settings";
import { CloseIcon, ExpandIcon, RefreshIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { useOpenThreadLink } from "../federation/thread-links";
import { classifyLink, PendingLinkBar, type PendingLink } from "./PendingLinkBar";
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
  messageId?: string;
  turnId?: string;
  streaming?: boolean;
  reader: DesktopApi["readMarkdownFile"];
};

export function InlineVisualization({ reference, context, reader, messageId, turnId, streaming }: Props) {
  const source = useMarkdownFileSource(context);
  if (reference.kind === "pending") return null;
  if (reference.kind !== "file" || !source.thread) {
    return <p className="visualization__status">{reference.kind === "limit"
      ? "Too many visualizations in this reply."
      : "Can’t read this visualization."}</p>;
  }
  // Never carry Run consent or a prepared document across owners, files or
  // messages. A turn ID can arrive late, and must not restart a live chart.
  return (
    <VisualizationCard
      key={JSON.stringify([source, reference.path, messageId])}
      messageId={messageId}
      turnId={turnId}
      streaming={streaming}
      reference={reference}
      reader={reader}
      {...source}
    />
  );
}

function VisualizationCard({
  reference, reader, thread, federationTarget, messageId, turnId, streaming,
}: Pick<Props, "reader" | "messageId" | "turnId" | "streaming"> & ReturnType<typeof useMarkdownFileSource> & {
  reference: Extract<VisualizationReference, { kind: "file" }>;
}) {
  const titleId = useId();
  const card = useRef<HTMLElement>(null);
  const [near, setNear] = useState(typeof IntersectionObserver === "undefined");
  // The transcript unmounts rows that scroll away. Consent covers this chart
  // in this message, from this owner, until the thread's window closes.
  const [approved, setApproved] = useTranscriptDisclosure(
    `visualization:${JSON.stringify([thread, federationTarget, reference.path, messageId, turnId])}`,
  );
  const run = federationTarget?.scope !== "remote" || approved;
  const [revision, setRevision] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const [offer, setOffer] = useState<PendingLink>();
  const [expanded, setExpanded] = useState(false);
  // A modal dialog enters the browser's top layer without moving its DOM
  // subtree. Reparenting an iframe would reset the chart's JS and controls.
  const collapse = () => {
    const panel = dialog.current;
    if (!panel || !expanded) return;
    panel.close();
    panel.show();
    card.current?.style.removeProperty("height");
    setExpanded(false);
    toggle.current?.focus({ preventScroll: true });
  };
  const expand = () => {
    const panel = dialog.current;
    if (!panel || !card.current) return;
    card.current.style.height = card.current.offsetHeight + "px";
    panel.close();
    panel.showModal();
    setExpanded(true);
    toggle.current?.focus({ preventScroll: true });
  };
  const read = useMemo(() => reader
    ? (request: ReadMarkdownFileRequest) => reader({
        ...request, inlineVisualization: true, visualizationMessageId: messageId, visualizationTurnId: turnId,
      })
    : undefined, [reader, messageId, turnId]);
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
    read, run && near && !streaming ? reference.path : undefined, thread, federationTarget, undefined, String(revision),
  );
  const content = file.status === "loaded" ? file.content : undefined;
  const page = useMemo(() => content ? visualizationDocument(content) : undefined, [content]);
  const reload = () => {
    setOffer(undefined);
    setRevision((previous) => previous + 1);
  };
  const dismiss = () => {
    setOffer(undefined);
    dialog.current?.querySelector("iframe")?.focus({ preventScroll: true });
  };
  const escape = () => offer ? dismiss() : collapse();
  // The button that was pressed leaves with the message it sits in.
  const focusCard = () => card.current?.focus({ preventScroll: true });
  const { title } = reference;

  return (
    <figure ref={card} className="visualization-slot" data-wide={reference.wide} aria-labelledby={titleId} tabIndex={-1}>
      <dialog
        ref={dialog}
        className="visualization"
        aria-labelledby={expanded ? titleId : undefined}
        role={expanded ? "dialog" : "presentation"}
        open
        onCancel={(event) => {
          event.preventDefault();
          escape();
        }}
        onKeyDown={(event) => {
          if (offer && event.key === "Escape") {
            event.preventDefault();
            dismiss();
          }
        }}
        onClick={(event) => {
          if (expanded && event.target === event.currentTarget) collapse();
        }}
      >
        <div className="visualization__header">
          <span id={titleId}>{title}</span>
          {page ? (
            <>
              <button type="button" aria-label={`Reload visualization: ${title}`} onClick={reload}>
                <RefreshIcon size={15} />
              </button>
              <button
                ref={toggle}
                type="button"
                aria-label={expanded ? "Close visualization" : `Expand visualization: ${title}`}
                onClick={expanded ? collapse : expand}
              >
                {expanded ? <CloseIcon size={16} /> : <ExpandIcon size={15} />}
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
        ) : page && file.status === "loaded" ? (
          <>
            {file.refreshError ? (
              <div className="visualization__status" role="status">
                Couldn’t reload this visualization. Showing the last version.
              </div>
            ) : null}
            {file.visualizationSource === "current" ? (
              <div className="visualization__status" role="status">
                This is the current file. It may have changed since this reply.
              </div>
            ) : null}
            {/* A reload starts the page over even when its file is unchanged. */}
            <VisualizationFrame key={file.loadedRevision} page={page} title={title} onEscape={escape}
              offer={offer} onOffer={setOffer} onDismiss={dismiss} />
          </>
        ) : <div className="visualization__loading" role="status">Loading visualization…</div>}
      </dialog>
    </figure>
  );
}

type FrameProps = { title: string; page: ReturnType<typeof visualizationDocument> };

function VisualizationFrame({ title, page, onEscape, offer, onOffer, onDismiss }: FrameProps & {
  onEscape: () => void;
  offer?: PendingLink;
  onOffer: React.Dispatch<React.SetStateAction<PendingLink | undefined>>;
  onDismiss: () => void;
}) {
  const open = useOpenThreadLink();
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
      // A page may only propose a destination. Never allow an untrusted
      // message to swap the target underneath an existing Open button.
      if (value && typeof value === "object" && "link" in value && typeof value.link === "string"
        && value.link.length <= 8192 && frame.current === document.activeElement
        && navigator.userActivation?.isActive) {
        const proposed = classifyLink(value.link, false);
        // A second click keeps the shown address and returns focus to the bar.
        onOffer((current) => current ? { ...current } : proposed);
      }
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
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-transcript-text"] });
    window.addEventListener("message", receive);
    return () => {
      observer.disconnect();
      window.removeEventListener("message", receive);
    };
  }, [applyTheme, onOffer]);

  return (
    <>
      {page.unsupported
        ? <div className="visualization__status" role="status">This chart uses a library PwrAgent doesn’t support.</div>
        : failed || page.incomplete
        ? <div className="visualization__status" role="status">Some parts of this visualization didn’t load.</div>
        : null}
      <iframe
        ref={frame}
        title={title}
        height={page.controls ? Math.max(height, LOADING_HEIGHT) : height}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={page.srcDoc}
        onLoad={applyTheme}
      />
      {offer ? (
        <PendingLinkBar link={offer} onDismiss={onDismiss} onOpen={() => {
          onDismiss();
          if (offer.kind === "web") open(offer.url);
        }} />
      ) : null}
    </>
  );
}
