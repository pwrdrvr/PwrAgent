import {
  Fragment, useCallback, useLayoutEffect, useMemo, useRef, useState,
  type ReactElement, type ReactNode, type RefObject,
} from "react";
import { isSidebarResizing, subscribeSidebarResizing } from "../../lib/sidebar-resize-signal";
import { TranscriptDisclosures } from "./transcript-disclosure-state";
import { TranscriptHeightIndex } from "./transcript-height-index";
import { detachTranscriptBottomGlue } from "./transcript-scroll-fit";
import { registerTranscriptWindow, type TranscriptWindowRow, type TranscriptWindowSearch } from "./transcript-window-navigation";
import { TranscriptSearchIndex } from "./TranscriptSearchIndex";

export const TRANSCRIPT_WINDOW_THRESHOLD = 24;
const ESTIMATED_STRIDE = 88;
// Matches the flex gap of .transcript-list__content.
const GAP = 8;

type Props = {
  contentRef: RefObject<HTMLDivElement | null>;
  rows: readonly TranscriptWindowRow[];
  renderRow: (index: number) => ReactElement;
  mountedIds: RefObject<readonly string[]>;
  glued: RefObject<boolean>;
  onWindowCommit: () => void;
  children: ReactNode;
};

export function TranscriptVirtualRows({ contentRef, rows, renderRow, mountedIds, glued, onWindowCommit, children }: Props) {
  const enabled = rows.length > TRANSCRIPT_WINDOW_THRESHOLD;
  const disclosures = useRef(new Map<string, Set<string>>());
  const heights = useRef(new Map<string, number>());
  const model = useMemo(() => ({
    positions: new Map(rows.map((row, i) => [row.id, i])),
    index: new TranscriptHeightIndex(rows.map((row) => heights.current.get(row.id) ?? ESTIMATED_STRIDE)),
  }), [rows]);
  useLayoutEffect(() => {
    for (const id of disclosures.current.keys()) {
      if (!model.positions.has(id)) disclosures.current.delete(id);
    }
    for (const id of heights.current.keys()) {
      if (!model.positions.has(id)) heights.current.delete(id);
    }
  }, [model]);

  const [viewport, setViewport] = useState<{ id?: string; within: number; height: number }>({ within: 0, height: 600 });
  const [pins, setPins] = useState<string[]>([]);
  const [search, setSearch] = useState<TranscriptWindowSearch>();
  const pending = useRef<{ id: string; landed: (row: HTMLElement) => void } | undefined>(undefined);
  const [, remeasure] = useState(0);
  const total = model.index.offset(rows.length);
  const position = viewport.id ? model.positions.get(viewport.id) : undefined;
  const top = position === undefined || glued.current
    ? Math.max(0, total - viewport.height)
    : model.index.offset(position) + viewport.within;
  const [first, last] = enabled ? model.index.window(top, viewport.height) : [0, rows.length - 1];
  const visible = useMemo(() => {
    const indices = new Set<number>();
    for (let i = first; i <= last && i >= 0; i++) indices.add(i);
    for (const id of pins) {
      const index = model.positions.get(id);
      if (index !== undefined) indices.add(index);
    }
    return [...indices].sort((a, b) => a - b);
  }, [first, last, model, pins]);
  const mounted = useMemo(() => visible.map(i => rows[i]!.id), [rows, visible]);
  const renderRememberedRow = useCallback((i: number) => {
    const { id } = rows[i]!;
    let state = disclosures.current.get(id);
    if (!state) {
      state = new Set();
      disclosures.current.set(id, state);
    }
    return <TranscriptDisclosures.Provider key={id} value={state}>{renderRow(i)}</TranscriptDisclosures.Provider>;
  }, [renderRow, rows]);
  const rendered = useMemo(() => visible.map(renderRememberedRow), [visible, renderRememberedRow]);

  const sync = useCallback(() => {
    const scroller = contentRef.current?.parentElement;
    if (!scroller || !enabled || isSidebarResizing()) return;
    const height = scroller.clientHeight || 600;
    const first = model.index.rowAt(scroller.scrollTop);
    const id = rows[first]?.id;
    const within = scroller.scrollTop - model.index.offset(first);
    setViewport(previous => previous.id === id && previous.within === within && previous.height === height
      ? previous : { id, within, height });
    const doc = scroller.ownerDocument;
    const selection = doc.getSelection();
    const ids = mountedIds.current.filter(id => {
      const row = doc.getElementById(id);
      return row && (row.contains(doc.activeElement)
        || (selection && !selection.isCollapsed && selection.containsNode(row, true)));
    });
    setPins(previous => previous.length === ids.length && previous.every((id, i) => id === ids[i]) ? previous : ids);
  }, [contentRef, enabled, model, mountedIds, rows]);

  const reveal = useCallback((id: string, landed: (row: HTMLElement) => void) => {
    const content = contentRef.current;
    const scroller = content?.parentElement;
    const index = model.positions.get(id);
    if (!content || !scroller || index === undefined) return;
    detachTranscriptBottomGlue(content);
    const row = content.ownerDocument.getElementById(id);
    if (row && content.contains(row)) {
      pending.current = undefined;
      landed(row);
      return;
    }
    pending.current = { id, landed };
    scroller.scrollTop = Math.max(0, model.index.offset(index) - scroller.clientHeight / 2);
    sync();
  }, [contentRef, model, sync]);

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!enabled || !content) return;
    return registerTranscriptWindow(content, { rows, reveal, search: setSearch });
  }, [contentRef, enabled, reveal, rows]);

  useLayoutEffect(() => {
    mountedIds.current = mounted;
    if (enabled) onWindowCommit();
    const request = pending.current;
    if (request && mounted.includes(request.id)) {
      const row = contentRef.current?.ownerDocument.getElementById(request.id);
      if (row) {
        pending.current = undefined;
        request.landed(row);
      }
    }
  }, [contentRef, enabled, mounted, mountedIds, onWindowCommit]);

  useLayoutEffect(() => {
    const content = contentRef.current;
    const scroller = content?.parentElement;
    if (!enabled || !scroller || !content) return;
    const onResizeEnd = subscribeSidebarResizing(active => { if (!active) sync(); });
    scroller.addEventListener("scroll", sync, { passive: true });
    content.ownerDocument.addEventListener("selectionchange", sync);
    // Parent layout effects own initial restoration and bottom-follow.
    const frame = requestAnimationFrame(sync);
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", sync);
      content.ownerDocument.removeEventListener("selectionchange", sync);
      onResizeEnd();
    };
  }, [contentRef, enabled, sync]);

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!enabled || !content || typeof ResizeObserver === "undefined") return;
    const scroller = content.parentElement!;
    const observer = new ResizeObserver(entries => {
      let changed = false;
      for (const entry of entries) {
        const position = model.positions.get(entry.target.id);
        if (position === undefined) continue;
        const size = (entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height) + GAP;
        if (model.index.measure(position, size)) {
          heights.current.set(entry.target.id, size);
          changed = true;
        }
      }
      if (changed) remeasure(n => n + 1);
      if (glued.current && !isSidebarResizing()) scroller.scrollTop = scroller.scrollHeight;
      sync();
    });
    observer.observe(scroller);
    for (const id of mounted) {
      const row = content.ownerDocument.getElementById(id);
      if (row) observer.observe(row);
    }
    return () => observer.disconnect();
  }, [contentRef, enabled, glued, model, mounted, sync]);

  function spacer(start: number, end: number) {
    if (start >= end) return null;
    return <div aria-hidden="true" style={{ height: model.index.offset(end) - model.index.offset(start) - GAP }} />;
  }
  return (
    <div ref={contentRef} className="transcript-list__content" data-windowed={enabled || undefined} role="presentation">
      {visible.map((i, n) => (
        <Fragment key={rows[i]!.id}>
          {spacer(n ? visible[n - 1]! + 1 : 0, i)}
          {rendered[n]}
        </Fragment>
      ))}
      {spacer((visible.at(-1) ?? -1) + 1, rows.length)}
      {children}
      {enabled && search ? (
        <TranscriptSearchIndex rows={rows} renderRow={renderRememberedRow} request={search} contentRef={contentRef} />
      ) : null}
    </div>
  );
}
