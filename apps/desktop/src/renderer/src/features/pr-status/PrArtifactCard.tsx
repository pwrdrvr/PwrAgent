import {
  sanitizePullRequestArtifactUrl,
  type ParsedPullRequestArtifactLink,
  type PullRequestArtifactListItem,
} from "@pwragent/shared/contracts/pull-request-artifacts";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { ChevronLeftIcon, ChevronRightIcon, CopyIcon, PopoutIcon } from "../../icons";
import { copyText } from "../../lib/copy-text";
import {
  resolvePullRequestArtifactItem,
  type PullRequestArtifactsListSnapshot,
} from "../../lib/pull-request-artifacts-store";
import type { TooltipKeep } from "../../lib/useViewportTooltip";
import type { PrChipWatch } from "../pr-watches/useThreadPrWatchIndicators";
import { PrCardActions, type PrCardMerge } from "./PrCardActions";
import type { PrBranchDrift } from "./pr-branch-drift";
import {
  describeArtifactFormat,
  describeArtifactFreshness,
  formatArtifactAge,
  resolveArtifactOpenUrl,
} from "./pr-artifact-format";
import { renderArtifactMark } from "./PrArtifactChipFace";
import { PrStatusCardBody } from "./PrStatusCard";

const TAB_LIST_MAX_ITEMS = 4;
const WHEEL_COMMIT_PX = 40;
const WHEEL_IDLE_RESET_MS = 160;
const DRAG_ACTIVATION_PX = 6;
const DRAG_COMMIT_RATIO = 0.25;
const DRAG_COMMIT_VELOCITY = 0.35;
const DRAG_EDGE_RESISTANCE = 0.3;

export type PrArtifactCardProps = {
  link: ParsedPullRequestArtifactLink;
  authoredLabel?: string;
  listSnapshot: PullRequestArtifactsListSnapshot;
  pr: PrSummary;
  branchDrift?: PrBranchDrift;
  watch?: PrChipWatch;
  merge?: PrCardMerge;
  onOpen: (url: string) => void;
  onDismiss: (options?: { returnFocusToChip?: boolean }) => void;
  onRetry: () => void;
  onLayoutChange: (keep?: TooltipKeep) => void;
  onBlurOutside?: (event: FocusEvent<HTMLDivElement>) => void;
  /** Initial page (defaults to 0; tests and visual fixtures may inspect page 1 directly). */
  initialPage?: 0 | 1;
  /** Injected by tests so relative timestamps are deterministic. */
  now?: number;
};

type DragSession = {
  startX: number;
  startY: number;
  startTime: number;
  width: number;
  active: boolean;
  dx: number;
  lastTime: number;
};

/**
 * 2-page hover card for a GitHub PR Artifact chip:
 * - Page 1 (always opened first): Artifact metadata (or tab list)
 * - Page 2: Parent Pull Request (`PrStatusCardBody` + `PrCardActions`)
 *
 * Metadata only — never renders artifact HTML or Markdown bodies.
 */
export function PrArtifactCard(props: PrArtifactCardProps) {
  const {
    link,
    authoredLabel,
    listSnapshot,
    pr,
    branchDrift,
    watch,
    merge,
    onOpen,
    onDismiss,
    onRetry,
    onLayoutChange,
    onBlurOutside,
    now,
  } = props;

  const cardId = useId();
  const [page, setPage] = useState<0 | 1>(props.initialPage ?? 0);
  const [dragging, setDragging] = useState(false);
  const [viewportHeight, setViewportHeight] = useState<number | undefined>(undefined);

  const pageRef = useRef<0 | 1>(page);
  pageRef.current = page;

  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const page0Ref = useRef<HTMLElement>(null);
  const page1Ref = useRef<HTMLElement>(null);
  const dot0Ref = useRef<HTMLButtonElement>(null);
  const dot1Ref = useRef<HTMLButtonElement>(null);
  const prevHintRef = useRef<HTMLButtonElement>(null);
  const nextHintRef = useRef<HTMLButtonElement>(null);
  const dragRef = useRef<DragSession | null>(null);

  const goToPage = useCallback((next: number, options?: { focusDot?: boolean }): void => {
    const clamped: 0 | 1 = next <= 0 ? 0 : 1;
    const current = pageRef.current;
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const outgoingPageEl = clamped === 1 ? page0Ref.current : page1Ref.current;
    const outgoingHintEl = clamped === 1 ? nextHintRef.current : prevHintRef.current;
    const focusHidden = Boolean(
      activeEl
      && (outgoingPageEl?.contains(activeEl) || outgoingHintEl === activeEl),
    );
    if (options?.focusDot || (clamped !== current && focusHidden)) {
      const targetDot = clamped === 0 ? dot0Ref.current : dot1Ref.current;
      targetDot?.focus({ preventScroll: true });
    }
    if (clamped !== current) {
      pageRef.current = clamped;
      setPage(clamped);
    }
  }, []);

  // Measure the active page height so the viewport animates cleanly between pages
  // and keeps the card inside the viewport bounds.
  const measureActivePage = useCallback((): void => {
    const activePageEl = pageRef.current === 0 ? page0Ref.current : page1Ref.current;
    if (!activePageEl) return;
    const measured = activePageEl.offsetHeight;
    if (measured > 0) {
      setViewportHeight((previous) => (previous === measured ? previous : measured));
    }
  }, []);

  useLayoutEffect(() => {
    measureActivePage();
    onLayoutChange();
  }, [page, listSnapshot, pr, measureActivePage, onLayoutChange]);

  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const activePageEl = page === 0 ? page0Ref.current : page1Ref.current;
    if (!activePageEl) return;
    const observer = new ResizeObserver(() => {
      measureActivePage();
      onLayoutChange();
    });
    observer.observe(activePageEl);
    return () => observer.disconnect();
  }, [page, measureActivePage, onLayoutChange]);

  // Trackpad horizontal fling: claim horizontal wheel (also stops Chromium
  // history navigation), turn at most one page per gesture, never claim vertical.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    let accumulatedX = 0;
    let locked = false;
    let idleTimer: number | undefined;
    const onWheel = (event: WheelEvent): void => {
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY)) {
        return;
      }
      event.preventDefault();
      if (idleTimer !== undefined) {
        window.clearTimeout(idleTimer);
      }
      idleTimer = window.setTimeout(() => {
        accumulatedX = 0;
        locked = false;
        idleTimer = undefined;
      }, WHEEL_IDLE_RESET_MS);
      if (locked) return;
      accumulatedX += event.deltaX;
      if (Math.abs(accumulatedX) >= WHEEL_COMMIT_PX) {
        const direction = accumulatedX > 0 ? 1 : -1;
        goToPage(pageRef.current + direction);
        locked = true;
        accumulatedX = 0;
      }
    };
    root.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      root.removeEventListener("wheel", onWheel);
      if (idleTimer !== undefined) {
        window.clearTimeout(idleTimer);
      }
    };
  }, [goToPage]);

  // Pointer drag on the viewport.
  const handlePointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    const target = event.target as Element | null;
    if (target?.closest("button, a, input")) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    dragRef.current = {
      startX: event.clientX,
      startY: event.clientY,
      startTime: event.timeStamp,
      width: viewport.offsetWidth || 272,
      active: false,
      dx: 0,
      lastTime: event.timeStamp,
    };
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.active) {
      if (Math.abs(dx) < DRAG_ACTIVATION_PX || Math.abs(dx) < Math.abs(dy)) {
        return;
      }
      drag.active = true;
      // A mouse drag over the card's text began a selection before the drag
      // claimed the gesture; the swipe should not leave text highlighted.
      window.getSelection()?.removeAllRanges();
      try {
        viewportRef.current?.setPointerCapture?.(event.pointerId);
      } catch {
        // Synthetic pointer events in tests may not have an active pointer id.
      }
      setDragging(true);
    }
    const base = -pageRef.current * drag.width;
    let offset = base + dx;
    if (offset > 0) {
      offset *= DRAG_EDGE_RESISTANCE;
    } else if (offset < -drag.width) {
      offset = -drag.width + (offset + drag.width) * DRAG_EDGE_RESISTANCE;
    }
    if (trackRef.current) {
      trackRef.current.style.transform = `translateX(${offset}px)`;
    }
    drag.dx = dx;
    drag.lastTime = event.timeStamp;
  };

  const finishDrag = (event: PointerEvent<HTMLDivElement>): void => {
    const drag = dragRef.current;
    if (!drag) return;
    dragRef.current = null;
    if (!drag.active) return;
    setDragging(false);
    const cancelled = event.type === "pointercancel";
    const elapsed = Math.max(1, (drag.lastTime || event.timeStamp) - drag.startTime);
    const velocity = Math.abs(drag.dx) / elapsed;
    const commit = !cancelled
      && (Math.abs(drag.dx) > drag.width * DRAG_COMMIT_RATIO || velocity > DRAG_COMMIT_VELOCITY);
    const nextPage = commit
      ? pageRef.current + (drag.dx < 0 ? 1 : -1)
      : pageRef.current;
    const clamped: 0 | 1 = nextPage <= 0 ? 0 : 1;
    if (trackRef.current) {
      trackRef.current.style.transform = `translateX(${-50 * clamped}%)`;
    }
    goToPage(clamped);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onDismiss({ returnFocusToChip: true });
      return;
    }
    if (event.key === "ArrowRight") {
      event.preventDefault();
      goToPage(pageRef.current + 1, { focusDot: true });
      return;
    }
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      goToPage(pageRef.current - 1, { focusDot: true });
      return;
    }
    if (
      (event.key === "Home" || event.key === "End")
      && (event.target === dot0Ref.current || event.target === dot1Ref.current)
    ) {
      event.preventDefault();
      goToPage(event.key === "Home" ? 0 : 1, { focusDot: true });
    }
  };

  const page1TabIndex = page === 0 ? 0 : -1;
  const page1ShortName = link.kind === "tab" ? "Artifacts" : "Artifact";
  const page1TabLabel = link.kind === "tab" ? "Artifacts list" : "Artifact details";
  const page2TabLabel = `Pull request #${link.pr.number}`;

  return (
    <div
      ref={rootRef}
      className={`pr-artifact-card__inner${dragging ? " is-dragging" : ""}`}
      data-page={page}
      onKeyDown={handleKeyDown}
      onBlur={onBlurOutside}
    >
      <div
        ref={viewportRef}
        className="pr-artifact-card__viewport"
        style={viewportHeight !== undefined ? { height: `${viewportHeight}px` } : undefined}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
      >
        <div
          ref={trackRef}
          className="pr-artifact-card__track"
          // Always the page's resting position. React writes the style only
          // when this value changes, so the drag's own inline transform
          // survives the `dragging` re-render; an `undefined` style here
          // cleared it and flashed page 1 for a frame as a drag began.
          style={{ transform: `translateX(${-50 * page}%)` }}
        >
          <section
            ref={page0Ref}
            className="pr-artifact-card__page"
            role="tabpanel"
            id={`${cardId}-p0`}
            aria-labelledby={`${cardId}-t0`}
            aria-roledescription="page"
            aria-hidden={page !== 0}
          >
            {link.kind === "item" ? (
              <ArtifactItemPage
                link={link}
                authoredLabel={authoredLabel}
                listSnapshot={listSnapshot}
                headSha={pr.headSha}
                tabIndex={page1TabIndex}
                now={now}
                onOpen={(url) => {
                  onDismiss();
                  onOpen(url);
                }}
                onCopy={(url) => {
                  onDismiss();
                  void copyText(url);
                }}
                onRetry={onRetry}
              />
            ) : (
              <ArtifactTabPage
                link={link}
                listSnapshot={listSnapshot}
                tabIndex={page1TabIndex}
                onOpen={(url) => {
                  onDismiss();
                  onOpen(url);
                }}
                onCopy={(url) => {
                  onDismiss();
                  void copyText(url);
                }}
                onRetry={onRetry}
              />
            )}
          </section>

          <section
            ref={page1Ref}
            className="pr-artifact-card__page"
            role="tabpanel"
            id={`${cardId}-p1`}
            aria-labelledby={`${cardId}-t1`}
            aria-roledescription="page"
            aria-hidden={page !== 1}
          >
            <PrStatusCardBody
              pr={pr}
              branchDrift={branchDrift}
              watch={watch}
              now={now}
            />
            <PrCardActions
              pr={pr}
              merge={merge}
              onDismiss={() => onDismiss()}
              onLayoutChange={onLayoutChange}
              interactive={page === 1}
            />
          </section>
        </div>
      </div>

      <div className="pr-artifact-card__pager">
        <button
          ref={prevHintRef}
          type="button"
          className="pr-artifact-card__hint pr-artifact-card__hint--prev"
          hidden={page === 0}
          tabIndex={page === 0 ? -1 : 0}
          onClick={() => goToPage(0, { focusDot: true })}
        >
          <ChevronLeftIcon size={11} aria-hidden="true" />
          <span>{page1ShortName}</span>
        </button>

        <span className="pr-artifact-card__dots" role="tablist" aria-label="Card pages">
          <button
            ref={dot0Ref}
            type="button"
            className="pr-artifact-card__dot"
            role="tab"
            id={`${cardId}-t0`}
            aria-controls={`${cardId}-p0`}
            aria-selected={page === 0}
            tabIndex={page === 0 ? 0 : -1}
            aria-label={page1TabLabel}
            onClick={() => goToPage(0)}
          />
          <button
            ref={dot1Ref}
            type="button"
            className="pr-artifact-card__dot"
            role="tab"
            id={`${cardId}-t1`}
            aria-controls={`${cardId}-p1`}
            aria-selected={page === 1}
            tabIndex={page === 1 ? 0 : -1}
            aria-label={page2TabLabel}
            onClick={() => goToPage(1)}
          />
        </span>

        <button
          ref={nextHintRef}
          type="button"
          className="pr-artifact-card__hint"
          hidden={page === 1}
          tabIndex={page === 1 ? -1 : 0}
          onClick={() => goToPage(1, { focusDot: true })}
        >
          <span>{`PR #${link.pr.number}`}</span>
          <ChevronRightIcon size={11} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function ArtifactItemPage(props: {
  link: Extract<ParsedPullRequestArtifactLink, { kind: "item" }>;
  authoredLabel?: string;
  listSnapshot: PullRequestArtifactsListSnapshot;
  headSha?: string;
  tabIndex: number;
  now?: number;
  onOpen: (url: string) => void;
  onCopy: (url: string) => void;
  onRetry: () => void;
}) {
  const { link, authoredLabel, listSnapshot, headSha, tabIndex, now, onOpen, onCopy, onRetry } = props;
  const resolved = resolvePullRequestArtifactItem(listSnapshot, link.artifactNumber);
  const identity = `${link.pr.org}/${link.pr.repo}#${link.pr.number} · artifact #${link.artifactNumber}`;
  const fallbackTitle = authoredLabel || `Artifact #${link.artifactNumber}`;

  if (resolved.status === "ready") {
    const item = resolved.item;
    const openUrl = resolveArtifactOpenUrl(link, item);
    const format = describeArtifactFormat(item.type);
    const freshness = describeArtifactFreshness(item.commitOid, headSha);
    const age = formatArtifactAge(item.updatedAt ?? item.createdAt, now);

    return (
      <>
        <div className="pr-status-card__header">
          <span className="pr-status-card__eyebrow">PR Artifact</span>
          {format ? (
            <span className="pr-artifact-format">
              {renderArtifactMark(format.kind, 11)}
              <span>{format.badge}</span>
            </span>
          ) : null}
        </div>
        <div className="pr-status-card__title">{item.name}</div>
        <div className="pr-status-card__identity">{identity}</div>
        <div className="pr-status-card__section pr-artifact-card__meta">
          <div className="pr-artifact-card__row">
            <span className="pr-artifact-card__row-key">Commit</span>
            <span className="pr-artifact-card__row-value">
              {freshness.shortSha ? (
                <span className="pr-artifact-card__sha">{freshness.shortSha}</span>
              ) : null}
              {freshness.shortSha && freshness.label ? " · " : null}
              {freshness.label ? (
                <span
                  className={[
                    "pr-artifact-fresh",
                    freshness.kind === "current" ? "pr-artifact-fresh--current" : undefined,
                    freshness.kind === "stale" ? "pr-artifact-fresh--stale" : undefined,
                  ].filter(Boolean).join(" ")}
                >
                  <span className="pr-artifact-fresh__dot" aria-hidden="true" />
                  <span>{freshness.label}</span>
                </span>
              ) : null}
            </span>
          </div>
          {item.creator ? (
            <div className="pr-artifact-card__row">
              <span className="pr-artifact-card__row-key">Created by</span>
              <span className="pr-artifact-card__row-value">{`@${item.creator}`}</span>
            </div>
          ) : null}
          {age ? (
            <div className="pr-artifact-card__row">
              <span className="pr-artifact-card__row-key">Updated</span>
              <span className="pr-artifact-card__row-value" title={age.title}>
                {age.relative}
              </span>
            </div>
          ) : null}
        </div>
        {freshness.kind === "stale" ? (
          <div className="pr-artifact-card__notice">
            {"Built from "}
            <span className="pr-artifact-card__sha">{freshness.shortSha}</span>
            {". The PR head is now "}
            <span className="pr-artifact-card__sha">{freshness.headShortSha}</span>
            {"."}
          </div>
        ) : null}
        {format?.kind === "embedded_html" ? (
          <div className="pr-artifact-card__caption">
            Interactive page. Opens in your browser; PwrAgent never runs artifact HTML.
          </div>
        ) : null}
        <ArtifactCardActions
          url={openUrl}
          primaryLabel="Open artifact"
          tabIndex={tabIndex}
          onOpen={onOpen}
          onCopy={onCopy}
        />
      </>
    );
  }

  return (
    <>
      <div className="pr-status-card__header">
        <span className="pr-status-card__eyebrow">PR Artifact</span>
      </div>
      <div className="pr-status-card__title">{fallbackTitle}</div>
      <div className="pr-status-card__identity">{identity}</div>
      {resolved.status === "loading" || resolved.status === "unknown" ? (
        <div
          className="pr-status-card__section"
          role="status"
          aria-label="Loading artifact details"
        >
          <div className="pr-artifact-card__skel" style={{ width: "70%" }} />
          <div className="pr-artifact-card__skel" style={{ width: "52%" }} />
        </div>
      ) : null}
      {resolved.status === "link_only" ? (
        <div className="pr-artifact-card__caption">
          Details load on the machine that owns this thread.
        </div>
      ) : null}
      {resolved.status === "signed_out" ? (
        <div className="pr-artifact-card__notice pr-artifact-card__notice--error" role="alert">
          Sign in to GitHub in Settings → Accounts to see this artifact&apos;s details.
        </div>
      ) : null}
      {resolved.status === "error" ? (
        <div className="pr-artifact-card__notice pr-artifact-card__notice--error" role="alert">
          {resolved.code === "rate_limited"
            ? "GitHub's rate limit was reached. Try again in a few minutes."
            : "GitHub didn't answer. Details will load when you open this card again."}
        </div>
      ) : null}
      <ArtifactCardActions
        url={link.url}
        primaryLabel="Open artifact"
        tabIndex={tabIndex}
        onOpen={onOpen}
        onCopy={onCopy}
        onRetry={resolved.status === "error" ? onRetry : undefined}
      />
    </>
  );
}

function ArtifactTabPage(props: {
  link: Extract<ParsedPullRequestArtifactLink, { kind: "tab" }>;
  listSnapshot: PullRequestArtifactsListSnapshot;
  tabIndex: number;
  onOpen: (url: string) => void;
  onCopy: (url: string) => void;
  onRetry: () => void;
}) {
  const { link, listSnapshot, tabIndex, onOpen, onCopy, onRetry } = props;
  const identity = `${link.pr.org}/${link.pr.repo}#${link.pr.number}`;

  if (listSnapshot.status === "ready") {
    const items = listSnapshot.artifacts;
    const shown = items.slice(0, TAB_LIST_MAX_ITEMS);
    const remaining = Math.max(0, items.length - shown.length);
    const title = items.length === 0
      ? `No artifacts on #${link.pr.number} yet`
      : `${items.length}${listSnapshot.hasMore ? "+" : ""} ${items.length === 1 && !listSnapshot.hasMore ? "artifact" : "artifacts"} on #${link.pr.number}`;

    return (
      <>
        <div className="pr-status-card__header">
          <span className="pr-status-card__eyebrow">PR Artifacts</span>
        </div>
        <div className="pr-status-card__title">{title}</div>
        <div className="pr-status-card__identity">{identity}</div>
        {shown.length > 0 ? (
          <ul className="pr-artifact-card__list" aria-label={`Artifacts on #${link.pr.number}`}>
            {shown.map((item) => (
              <ArtifactTabListRow
                key={item.number}
                item={item}
                link={link}
                tabIndex={tabIndex}
                onOpen={onOpen}
              />
            ))}
          </ul>
        ) : null}
        {remaining > 0 || listSnapshot.hasMore ? (
          <div className="pr-artifact-card__caption">
            {remaining > 0
              ? `${remaining}${listSnapshot.hasMore ? "+" : ""} more on GitHub`
              : "More on GitHub"}
          </div>
        ) : null}
        <ArtifactCardActions
          url={link.artifactsTabUrl}
          primaryLabel="Open tab"
          tabIndex={tabIndex}
          onOpen={onOpen}
          onCopy={onCopy}
        />
      </>
    );
  }

  return (
    <>
      <div className="pr-status-card__header">
        <span className="pr-status-card__eyebrow">PR Artifacts</span>
      </div>
      <div className="pr-status-card__title">{`Artifacts on #${link.pr.number}`}</div>
      <div className="pr-status-card__identity">{identity}</div>
      {listSnapshot.status === "idle" || listSnapshot.status === "loading" ? (
        <div
          className="pr-status-card__section"
          role="status"
          aria-label="Loading artifacts"
        >
          <div className="pr-artifact-card__skel" style={{ width: "80%" }} />
          <div className="pr-artifact-card__skel" style={{ width: "64%" }} />
          <div className="pr-artifact-card__skel" style={{ width: "72%" }} />
        </div>
      ) : null}
      {listSnapshot.status === "link_only" ? (
        <div className="pr-artifact-card__caption">
          Details load on the machine that owns this thread.
        </div>
      ) : null}
      {listSnapshot.status === "signed_out" ? (
        <div className="pr-artifact-card__notice pr-artifact-card__notice--error" role="alert">
          Sign in to GitHub in Settings → Accounts to see this artifact&apos;s details.
        </div>
      ) : null}
      {listSnapshot.status === "error" ? (
        <div className="pr-artifact-card__notice pr-artifact-card__notice--error" role="alert">
          {listSnapshot.code === "rate_limited"
            ? "GitHub's rate limit was reached. Try again in a few minutes."
            : "GitHub didn't answer. Details will load when you open this card again."}
        </div>
      ) : null}
      <ArtifactCardActions
        url={link.artifactsTabUrl}
        primaryLabel="Open tab"
        tabIndex={tabIndex}
        onOpen={onOpen}
        onCopy={onCopy}
        onRetry={listSnapshot.status === "error" ? onRetry : undefined}
      />
    </>
  );
}

function ArtifactTabListRow(props: {
  item: PullRequestArtifactListItem;
  link: Extract<ParsedPullRequestArtifactLink, { kind: "tab" }>;
  tabIndex: number;
  onOpen: (url: string) => void;
}) {
  const { item, link, tabIndex, onOpen } = props;
  const format = describeArtifactFormat(item.type);
  const url = sanitizePullRequestArtifactUrl(item.url, link.pr, item.number) ?? link.artifactsTabUrl;
  const spokenFormat = format ? `, ${format.spoken}` : "";

  return (
    <li>
      <button
        type="button"
        tabIndex={tabIndex}
        aria-label={`${item.name} #${item.number}${spokenFormat}. Opens in browser`}
        onClick={() => onOpen(url)}
      >
        {renderArtifactMark(format?.kind ?? "pending", 12)}
        <span className="pr-artifact-card__list-name">{item.name}</span>
        {" "}
        <span className="pr-artifact-card__list-meta">{`#${item.number}`}</span>
      </button>
    </li>
  );
}

function ArtifactCardActions(props: {
  url: string;
  primaryLabel: string;
  tabIndex: number;
  onOpen: (url: string) => void;
  onCopy: (url: string) => void;
  onRetry?: () => void;
}) {
  return (
    <div className="pr-status-card__actions pr-artifact-card__actions">
      {props.onRetry ? (
        <button
          type="button"
          tabIndex={props.tabIndex}
          className="pr-status-card__action pr-artifact-card__action-retry"
          onClick={props.onRetry}
        >
          Retry
        </button>
      ) : null}
      <button
        type="button"
        tabIndex={props.tabIndex}
        className="pr-status-card__action"
        onClick={() => props.onCopy(props.url)}
      >
        <CopyIcon size={11} aria-hidden="true" />
        <span>Copy URL</span>
      </button>
      <button
        type="button"
        tabIndex={props.tabIndex}
        className="pr-status-card__action pr-artifact-card__action--primary"
        onClick={() => props.onOpen(props.url)}
      >
        <span>{props.primaryLabel}</span>
        <PopoutIcon size={11} aria-hidden="true" />
      </button>
    </div>
  );
}
