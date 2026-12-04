import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { DesktopApi } from "../../lib/desktop-api";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  FitToWindowIcon,
  SearchIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "../../icons";
import type { PdfRuntime } from "./pdf/pdf-runtime";

/** pdf.js clamps every zoom to this range. */
const MIN_SCALE = 0.1;
const MAX_SCALE = 25;
/** Fits the page width, but never enlarges a page past its own size. */
const DEFAULT_SCALE_VALUE = "auto";
const PRESET_SCALE_VALUES = new Set(["auto", "page-width", "page-fit", "page-actual"]);
/** pdf.js FindState values. */
const FIND_STATE_NOT_FOUND = 1;
const FIND_STATE_PENDING = 3;

type LoadState =
  | { status: "loading" }
  | { status: "ready"; pageCount: number }
  | { status: "error"; error: string };

type FindMatches = { current: number; total: number };

type ViewerHandles = {
  eventBus: InstanceType<PdfRuntime["viewer"]["EventBus"]>;
  viewer: InstanceType<PdfRuntime["viewer"]["PDFViewer"]>;
};

export type PdfFilePreviewApi = Pick<DesktopApi, "readTranscriptPdf">;

function loadDefaultPdfRuntime(): Promise<PdfRuntime> {
  return import("./pdf/pdf-runtime").then((module) => module.loadPdfRuntime());
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  // Electron prefixes a rejected IPC handler with its channel name.
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "")
    || "This PDF could not be opened.";
}

function isPrimaryModifier(event: globalThis.KeyboardEvent): boolean {
  const mac = /Mac|iPhone|iPad|iPod/.test(window.navigator.platform);
  return mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
}

/**
 * A PDF the thread retained when it was sent, in the Files window: every page
 * in one scrolling column, with selectable text, find, and zoom. The bytes
 * come from the owner over IPC; the window never loads a file URL.
 */
export function PdfFilePreview(props: {
  desktopApi?: PdfFilePreviewApi;
  label: string;
  path: string;
  /** Reopening the card after a failed read retries without re-fetching ready PDFs. */
  openSequence?: number;
  /** Test seam: the pdf.js runtime, which jsdom cannot run. */
  loadRuntime?: () => Promise<PdfRuntime>;
}) {
  const { label, openSequence, path } = props;
  const read = props.desktopApi?.readTranscriptPdf;
  const loadRuntime = props.loadRuntime ?? loadDefaultPdfRuntime;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pagesRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const handlesRef = useRef<ViewerHandles | undefined>(undefined);
  const lastOpenSequenceRef = useRef(openSequence);
  const [retryNonce, setRetryNonce] = useState(0);
  const [load, setLoad] = useState<LoadState>({ status: "loading" });
  const [pageNumber, setPageNumber] = useState(1);
  const [scale, setScale] = useState<number>();
  const [scalePreset, setScalePreset] = useState<string | undefined>(DEFAULT_SCALE_VALUE);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<FindMatches>({ current: 0, total: 0 });
  const [findPending, setFindPending] = useState(false);

  useEffect(() => {
    if (openSequence === lastOpenSequenceRef.current) return;
    lastOpenSequenceRef.current = openSequence;
    if (load.status === "error") {
      setRetryNonce((current) => current + 1);
    }
  }, [load.status, openSequence]);

  useEffect(() => {
    const container = containerRef.current;
    const pages = pagesRef.current;
    if (!container || !pages) return undefined;
    if (!read) {
      setLoad({
        status: "error",
        error: "This PDF can be shown only on the instance that retained it.",
      });
      return undefined;
    }
    let disposed = false;
    let destroyLoading: (() => Promise<void>) | undefined;
    let resetViewer: (() => void) | undefined;
    let resizeObserver: ResizeObserver | undefined;
    setLoad({ status: "loading" });

    void (async () => {
      const [{ data }, runtime] = await Promise.all([read({ path }), loadRuntime()]);
      if (disposed) return;
      const { lib, viewer: components } = runtime;
      const eventBus = new components.EventBus();
      const linkService = new components.PDFLinkService({
        eventBus,
        // Opened through the window's open handler, which hands only safe
        // schemes to the OS browser.
        externalLinkTarget: components.LinkTarget.BLANK,
        externalLinkRel: "noopener noreferrer nofollow",
      });
      const findController = new components.PDFFindController({ eventBus, linkService });
      const viewer = new components.PDFViewer({
        container,
        viewer: pages,
        eventBus,
        linkService,
        findController,
        // Links only: no form fields, no annotation editing, no scripts.
        annotationMode: lib.AnnotationMode.ENABLE,
        annotationEditorMode: lib.AnnotationEditorType.DISABLE,
      });
      linkService.setViewer(viewer);
      handlesRef.current = { eventBus, viewer };
      // A re-run reuses this DOM: drop this viewer's pages and render tasks
      // before its document is destroyed, so it never renders a dead document.
      resetViewer = () => {
        viewer.setDocument(null);
        linkService.setDocument(null, null);
      };

      eventBus.on("pagesinit", () => {
        viewer.currentScaleValue = DEFAULT_SCALE_VALUE;
      });
      eventBus.on("pagechanging", (event: { pageNumber: number }) => {
        setPageNumber(event.pageNumber);
      });
      eventBus.on("scalechanging", (event: { scale: number; presetValue?: string }) => {
        setScale(event.scale);
        setScalePreset(event.presetValue);
      });
      eventBus.on("updatefindmatchescount", (event: { matchesCount: FindMatches }) => {
        setMatches(event.matchesCount);
      });
      eventBus.on("updatefindcontrolstate", (event: {
        matchesCount: FindMatches;
        state: number;
      }) => {
        setFindPending(event.state === FIND_STATE_PENDING);
        setMatches(event.state === FIND_STATE_NOT_FOUND
          ? { current: 0, total: 0 }
          : event.matchesCount);
      });
      // A fitted zoom follows the window; pdf.js leaves that to its host.
      resizeObserver = new ResizeObserver(() => {
        const preset = viewer.currentScaleValue;
        if (PRESET_SCALE_VALUES.has(preset)) {
          viewer.currentScaleValue = preset;
        }
      });
      resizeObserver.observe(container);

      const loading = lib.getDocument({
        data,
        enableXfa: false,
        verbosity: lib.VerbosityLevel.ERRORS,
      });
      destroyLoading = () => loading.destroy();
      const pdfDocument = await loading.promise;
      if (disposed) return;
      viewer.setDocument(pdfDocument);
      linkService.setDocument(pdfDocument, null);
      setPageNumber(1);
      setLoad({ status: "ready", pageCount: pdfDocument.numPages });
    })().catch((error: unknown) => {
      if (!disposed) {
        setLoad({ status: "error", error: errorMessage(error) });
      }
    });

    return () => {
      disposed = true;
      resizeObserver?.disconnect();
      handlesRef.current = undefined;
      resetViewer?.();
      void destroyLoading?.().catch(() => undefined);
    };
  }, [loadRuntime, path, read, retryNonce]);

  const find = useCallback((
    nextQuery: string,
    type: "" | "again",
    findPrevious = false,
  ) => {
    const handles = handlesRef.current;
    if (!handles) return;
    if (!nextQuery) {
      handles.eventBus.dispatch("findbarclose", { source: null });
      setMatches({ current: 0, total: 0 });
      setFindPending(false);
      return;
    }
    handles.eventBus.dispatch("find", {
      source: null,
      type,
      query: nextQuery,
      caseSensitive: false,
      entireWord: false,
      highlightAll: true,
      findPrevious,
      matchDiacritics: false,
    });
  }, []);

  const ready = load.status === "ready";
  useEffect(() => {
    if (openSequence === lastOpenSequenceRef.current) return;
    lastOpenSequenceRef.current = openSequence;
    if (load.status === "error") {
      setRetryNonce((current) => current + 1);
    }
  }, [load.status, openSequence]);

  useEffect(() => {
    if (!ready) return undefined;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (!isPrimaryModifier(event) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "f") return;
      event.preventDefault();
      searchRef.current?.focus();
      searchRef.current?.select();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [ready]);

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    find(query, "again", event.shiftKey);
  };

  const zoom = (steps: number) => {
    const viewer = handlesRef.current?.viewer;
    if (!viewer) return;
    if (steps > 0) viewer.increaseScale();
    else viewer.decreaseScale();
  };
  const fitWidth = () => {
    const viewer = handlesRef.current?.viewer;
    if (viewer) viewer.currentScaleValue = "page-width";
  };

  const hasQuery = query.length > 0;
  const countLabel = !hasQuery || findPending
    ? ""
    : matches.total > 0
      ? `${Math.max(matches.current, 1)} of ${matches.total}`
      : "No matches";
  const percent = scale === undefined ? undefined : Math.round(scale * 100);
  const atMinScale = scale !== undefined && scale <= MIN_SCALE;
  const atMaxScale = scale !== undefined && scale >= MAX_SCALE;
  const fittedWidth = scalePreset === "page-width";

  return (
    <div className="pdf-preview" data-status={load.status}>
      <div className="pdf-preview__toolbar">
        <div className="pdf-preview__find" role="search" aria-label="Find in PDF">
          <SearchIcon size={13} aria-hidden="true" className="pdf-preview__find-icon" />
          <input
            ref={searchRef}
            type="text"
            className="pdf-preview__find-input"
            aria-label="Find in PDF"
            placeholder="Find in PDF…"
            value={query}
            disabled={!ready}
            onChange={(event) => {
              setQuery(event.target.value);
              find(event.target.value, "");
            }}
            onKeyDown={onSearchKeyDown}
          />
          <span
            className={hasQuery && !findPending && matches.total === 0
              ? "pdf-preview__find-count pdf-preview__find-count--empty"
              : "pdf-preview__find-count"}
            aria-live="polite"
          >
            {countLabel}
          </span>
          <button
            type="button"
            className="pdf-preview__tool tooltip-target"
            aria-label="Previous match"
            data-tooltip="Previous match (Shift+Enter)"
            aria-disabled={!hasQuery || matches.total === 0}
            onClick={() => {
              if (hasQuery && matches.total > 0) find(query, "again", true);
            }}
          >
            <ChevronUpIcon size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="pdf-preview__tool tooltip-target"
            aria-label="Next match"
            data-tooltip="Next match (Enter)"
            aria-disabled={!hasQuery || matches.total === 0}
            onClick={() => {
              if (hasQuery && matches.total > 0) find(query, "again");
            }}
          >
            <ChevronDownIcon size={14} aria-hidden="true" />
          </button>
        </div>
        <span className="pdf-preview__spring" />
        {load.status === "ready" ? (
          <span className="pdf-preview__pages">
            {`Page ${Math.min(pageNumber, load.pageCount)} of ${load.pageCount}`}
          </span>
        ) : null}
        <span className="pdf-preview__divider" aria-hidden="true" />
        <button
          type="button"
          className="pdf-preview__tool tooltip-target"
          aria-label="Zoom out"
          data-tooltip="Zoom out"
          aria-disabled={!ready || atMinScale}
          onClick={() => {
            if (ready && !atMinScale) zoom(-1);
          }}
        >
          <ZoomOutIcon size={16} aria-hidden="true" />
        </button>
        <span className="pdf-preview__zoom">
          {percent === undefined ? "—" : `${percent}%`}
        </span>
        <button
          type="button"
          className="pdf-preview__tool tooltip-target"
          aria-label="Zoom in"
          data-tooltip="Zoom in"
          aria-disabled={!ready || atMaxScale}
          onClick={() => {
            if (ready && !atMaxScale) zoom(1);
          }}
        >
          <ZoomInIcon size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="pdf-preview__tool tooltip-target"
          aria-label="Fit to width"
          data-tooltip="Fit the page width to the window"
          aria-pressed={fittedWidth}
          aria-disabled={!ready}
          onClick={() => {
            if (ready) fitWidth();
          }}
        >
          <FitToWindowIcon size={16} aria-hidden="true" />
        </button>
      </div>
      <div className="pdf-preview__viewport">
        {load.status === "loading" ? (
          <p className="pdf-preview__status">Loading PDF…</p>
        ) : null}
        {load.status === "error" ? (
          <p className="pdf-preview__status pdf-preview__status--error" role="alert">
            {load.error}
          </p>
        ) : null}
        <div
          ref={containerRef}
          className="pdf-preview__scroll"
          hidden={load.status === "error"}
          role="region"
          tabIndex={0}
          aria-label={label}
        >
          <div ref={pagesRef} className="pdfViewer" />
        </div>
      </div>
    </div>
  );
}
