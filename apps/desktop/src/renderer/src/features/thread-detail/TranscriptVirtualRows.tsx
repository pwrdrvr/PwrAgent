import {
  Fragment, useCallback, useLayoutEffect, useMemo, useReducer, useRef, useState,
  type ReactElement, type ReactNode, type RefObject,
} from "react";
import { ModalOwner } from "../../lib/useModalDialog";
import { isRecordedTranscriptAppend } from "../../lib/transcript-append";
import { useEventCallback } from "../../lib/useEventCallback";
import { isSidebarResizing, subscribeSidebarResizing } from "../../lib/sidebar-resize-signal";
import { TranscriptDisclosures } from "./transcript-disclosure-state";
import { TranscriptHeightIndex } from "./transcript-height-index";
import { detachTranscriptBottomGlue } from "./transcript-scroll-fit";
import { registerTranscriptWindow, type TranscriptSearchPresentation, type TranscriptWindowRow, type TranscriptWindowSearch } from "./transcript-window-navigation";
import { TranscriptSearchIndex } from "./TranscriptSearchIndex";

const TRANSCRIPT_WINDOW_THRESHOLD = 24;
const ESTIMATED_STRIDE = 88;
// Matches the flex gap of .transcript-list__content.
const GAP = 8;

type Props = {
  contentRef: RefObject<HTMLDivElement | null>;
  rows: readonly TranscriptWindowRow[];
  pendingRowIndex?: number;
  searchPresentation?: TranscriptSearchPresentation;
  renderRow: (index: number) => ReactElement;
  mountedIds: RefObject<readonly string[]>;
  glued: RefObject<boolean>;
  // A restore that scrolled to a saved row passes how far the browser's
  // whole-pixel snap moved it (actual minus requested scrollTop).
  onWindowCommit: (landingRemainder?: number) => void;
  children: ReactNode;
};

function keepsMountedRows(
  previous: readonly TranscriptWindowRow[],
  next: readonly TranscriptWindowRow[],
  last: number,
): boolean {
  if (last >= next.length) return false;
  for (let i = 0; i <= last; i++) {
    if (previous[i]!.id !== next[i]!.id) return false;
  }
  return true;
}

function TranscriptRowOwner({ id, retain, children }: {
  id: string; retain: (id: string) => () => void; children: ReactNode;
}) {
  const retainOwner = useCallback(() => retain(id), [id, retain]);
  return <ModalOwner.Provider value={retainOwner}>{children}</ModalOwner.Provider>;
}

export function TranscriptVirtualRows({ contentRef, rows, pendingRowIndex, searchPresentation, renderRow, mountedIds, glued, onWindowCommit, children }: Props) {
  const enabled = rows.length > TRANSCRIPT_WINDOW_THRESHOLD;
  const disclosures = useRef(new Map<string, Set<string>>());
  const heights = useRef(new Map<string, number>());
  const committed = useRef<{ rows: readonly TranscriptWindowRow[]; index: TranscriptHeightIndex; positions: Map<string, number> }>(undefined);
  const model = useMemo(() => {
    const prior = committed.current;
    const append = prior && prior.index.length === prior.rows.length && isRecordedTranscriptAppend(prior.rows, rows);
    const positions = append ? prior.positions : new Map<string, number>();
    const sizes: number[] = [];
    for (let i = append ? prior.rows.length : 0; i < rows.length; i++) {
      const id = rows[i]!.id;
      positions.set(id, i);
      const size = heights.current.get(id) ?? ESTIMATED_STRIDE;
      if (append) prior.index.append(size);
      else sizes.push(size);
    }
    // An old committed navigation closure can run while React prepares an
    // append. Restrict its lookups to the length of its own snapshot.
    const positionOf = (id: string) => {
      const position = positions.get(id);
      return position !== undefined && position < rows.length ? position : undefined;
    };
    const index = append ? prior.index : new TranscriptHeightIndex(sizes);
    return { rows, positions, index, append, positionOf };
  }, [rows]);
  useLayoutEffect(() => {
    committed.current = model;
    if (model.append) return;
    for (const id of disclosures.current.keys()) {
      if (!model.positions.has(id)) disclosures.current.delete(id);
    }
    for (const id of heights.current.keys()) {
      if (!model.positions.has(id)) heights.current.delete(id);
    }
  }, [model]);

  // The live reading offset is needed on prepend/remeasure, even when a
  // scroll stays inside the current mounted window and requires no commit.
  const anchor = useRef<{ id?: string; within: number; offset: number; height: number }>({
    within: 0,
    offset: 0,
    height: 600,
  });
  // When a live thread crosses TRANSCRIPT_WINDOW_THRESHOLD from a mounted
  // non-windowed list, keep all rows mounted for one layout commit so their
  // real heights and the current scrollTop are measured before any rows above
  // the viewport are replaced by spacers. Cold mounts and switches from a short
  // cached thread to a different long thread virtualize immediately.
  const windowReady = useRef(enabled);
  const priorCommitted = committed.current;
  const deferWindow =
    enabled
    && priorCommitted !== undefined
    && !windowReady.current
    && (model.append || priorCommitted.rows.some((row) => model.positionOf(row.id) !== undefined));
  const pinnedIds = useRef<string[]>([]);
  const pins = pinnedIds.current;
  const selectionSpan = useRef<{ start?: string; end?: string }>({});
  const selected = selectionSpan.current;
  const [search, setSearch] = useState<TranscriptWindowSearch>();
  const pending = useRef<{ id: string; landed: (row: HTMLElement) => void } | undefined>(undefined);
  const [, invalidateWindow] = useReducer((revision: number) => revision + 1, 0);
  const [modalOwners, setModalOwners] = useState(() => new Map<string, number>());
  const retainModalOwner = useCallback((id: string) => {
    const update = (delta: number) => setModalOwners(current => {
      const next = new Map(current);
      const count = (next.get(id) ?? 0) + delta;
      if (count) next.set(id, count);
      else next.delete(id);
      return next;
    });
    update(1);
    return () => update(-1);
  }, []);
  const committedWindow = useRef<{
    model: typeof model;
    height: number;
    bounds: readonly [number, number];
  }>(undefined);
  const windowFor = (top: number, height: number) => {
    const previous = committedWindow.current;
    // Keep the mounted overscan until half of it has been used. Small scrolls
    // can cross a row boundary without mounting and measuring a new window.
    // A streamed reply or tool update can rebuild the rows without a recorded
    // append. If every row through the mounted window kept its position, its
    // offsets are unchanged, so the bounds still apply: a change at the tail
    // must not remount (and remeasure) rows above the reader.
    const reusable = !glued.current && previous !== undefined && previous.height === height
      && (previous.model === model || keepsMountedRows(previous.model.rows, model.rows, previous.bounds[1]));
    return model.index.window(top, height, rows.length, reusable ? previous.bounds : undefined);
  };
  const viewport = anchor.current;
  const position = viewport.id ? model.positionOf(viewport.id) : undefined;
  const maxTop = Math.max(0, model.index.offset(rows.length) - viewport.height);
  const top = glued.current
    ? maxTop
    : position !== undefined
      ? model.index.offset(position) + viewport.within
      : Math.min(viewport.offset, maxTop);
  const [first, last] = enabled && !deferWindow ? windowFor(top, viewport.height) : [0, rows.length - 1];
  useLayoutEffect(() => {
    committedWindow.current = enabled && !deferWindow
      ? { model, height: viewport.height, bounds: [first, last] }
      : undefined;
  }, [deferWindow, enabled, first, last, model, viewport.height]);
  // Find observes live DOM mutations. Keep the single streaming row in its
  // index while reading elsewhere, so each delta updates just that row.
  const searchPin = search && pendingRowIndex;
  const visible = useMemo(() => {
    const indices = new Set<number>();
    for (let i = first; i <= last && i >= 0; i++) indices.add(i);
    if (searchPin !== undefined && searchPin >= 0) indices.add(searchPin);
    // Native copy traverses the DOM between the two endpoints. Keep that
    // interval in document flow until the operator collapses the selection.
    const start = selected.start === undefined ? undefined : model.positionOf(selected.start);
    const end = selected.end === undefined ? undefined : model.positionOf(selected.end);
    if (start !== undefined && end !== undefined) {
      for (let i = start; i <= end; i++) indices.add(i);
    }
    for (const id of [...pins, ...modalOwners.keys()]) {
      const index = model.positionOf(id);
      if (index !== undefined) indices.add(index);
    }
    return [...indices].sort((a, b) => a - b);
  }, [first, last, model, modalOwners, pins, searchPin, selected]);
  const mounted = useMemo(() => visible.map(i => rows[i]!.id), [rows, visible]);
  const renderRememberedRow = useCallback((i: number) => {
    const { id } = rows[i]!;
    let state = disclosures.current.get(id);
    if (!state) {
      state = new Set();
      disclosures.current.set(id, state);
    }
    return (
      <TranscriptRowOwner key={id} id={id} retain={retainModalOwner}>
        <TranscriptDisclosures.Provider value={state}>{renderRow(i)}</TranscriptDisclosures.Provider>
      </TranscriptRowOwner>
    );
  }, [renderRow, retainModalOwner, rows]);
  const rendered = useMemo(() => visible.map(renderRememberedRow), [visible, renderRememberedRow]);

  const sync = useEventCallback(() => {
    const scroller = contentRef.current?.parentElement;
    if (!scroller || !enabled || isSidebarResizing()) return;
    const height = scroller.clientHeight || 600;
    const offset = scroller.scrollTop;
    const index = model.index.rowAt(offset, rows.length);
    anchor.current = { id: rows[index]?.id, within: offset - model.index.offset(index), offset, height };
    const windowTop = glued.current ? Math.max(0, model.index.offset(rows.length) - height) : offset;
    const [start, end] = windowFor(windowTop, height);
    const doc = scroller.ownerDocument;
    const selection = doc.getSelection();
    const pinned = new Set<string>();
    const content = contentRef.current!;
    const rowOf = (node: Node | null) => {
      const element = node instanceof Element ? node : node?.parentElement;
      const row = element?.closest(".transcript-list__item[id]");
      return row && content.contains(row) ? row.id : undefined;
    };
    const focused = rowOf(doc.activeElement);
    if (focused) pinned.add(focused);
    let selectionStart: string | undefined;
    let selectionEnd: string | undefined;
    if (selection && !selection.isCollapsed && selection.rangeCount) {
      const range = selection.getRangeAt(0);
      if (range.intersectsNode(content)) {
        const boundary = (node: Node, offset: number, isStart: boolean) => {
          const target = node === content ? node.childNodes[offset - (isStart ? 0 : 1)] : node;
          if (!target) return undefined;
          const id = rowOf(target);
          if (id) return id;
          if (target instanceof HTMLElement && target.dataset.spacerStart !== undefined) {
            const index = Number(isStart ? target.dataset.spacerStart : target.dataset.spacerEnd);
            return rows[index]?.id;
          }
          // A range can start above the transcript or end below it. Elements
          // after its final row (such as the composer) contain no row text.
          if (content.contains(target)) return isStart ? undefined : rows.at(-1)?.id;
          return isStart ? rows[0]?.id : rows.at(-1)?.id;
        };
        selectionStart = boundary(range.startContainer, range.startOffset, true);
        selectionEnd = boundary(range.endContainer, range.endOffset, false);
      }
    }
    const spanChanged = selectionSpan.current.start !== selectionStart || selectionSpan.current.end !== selectionEnd;
    if (spanChanged) selectionSpan.current = { start: selectionStart, end: selectionEnd };
    // A clamped scroll can leave a navigation target outside the estimated
    // range. Mount it for the landing callback even at an unchanged offset.
    const target = pending.current && model.positionOf(pending.current.id);
    if (target !== undefined && (target < start || target > end)) pinned.add(rows[target]!.id);
    const ids = [...pinned];
    const pinsChanged = ids.length !== pinnedIds.current.length || ids.some((id, i) => id !== pinnedIds.current[i]);
    if (pinsChanged) pinnedIds.current = ids;
    if (pinsChanged || spanChanged || first !== start || last !== end || viewport.height !== height) {
      invalidateWindow();
    }
  });

  // A reveal can land after the rows were replaced. Apply synchronous restore
  // measurements and observer deliveries to the same committed height index.
  const measureRow = useEventCallback((id: string, height: number) => {
    const index = model.positionOf(id);
    const size = height + GAP;
    if (index === undefined || !model.index.measure(index, size)) return false;
    heights.current.set(id, size);
    return true;
  });

  const reveal = useCallback((id: string, landed: (row: HTMLElement) => void) => {
    const content = contentRef.current;
    const scroller = content?.parentElement;
    const index = model.positionOf(id);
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
    const scroller = content.parentElement!;
    return registerTranscriptWindow(content, {
      rows, reveal, search: setSearch,
      capture() {
        const top = scroller.getBoundingClientRect().top;
        for (const id of mountedIds.current) {
          const element = content.ownerDocument.getElementById(id);
          if (!element) continue;
          const rect = element.getBoundingClientRect();
          if (rect.bottom < top + 32) continue;
          const index = model.positionOf(id);
          if (index !== undefined && rect.top < top + scroller.clientHeight) {
            return { key: rows[index]!.key, within: top - rect.top };
          }
          break;
        }
        return undefined;
      },
      restore(position) {
        const row = rows.find(candidate => candidate.key === position.key);
        if (!row) return false;
        reveal(row.id, element => {
          // A cold window has only estimates. Measure the newly mounted
          // neighborhood before deriving its next window from the restored
          // offset, which may be deep inside a tall message.
          let changed = false;
          for (const id of mountedIds.current) {
            const measured = content.ownerDocument.getElementById(id);
            if (measured && measureRow(id, measured.getBoundingClientRect().height)) changed = true;
          }
          if (changed) invalidateWindow();
          detachTranscriptBottomGlue(element);
          const requested = scroller.scrollTop
            + element.getBoundingClientRect().top - scroller.getBoundingClientRect().top + position.within;
          scroller.scrollTop = requested;
          onWindowCommit(scroller.scrollTop - requested);
          sync();
        });
        return true;
      },
    });
  }, [contentRef, enabled, measureRow, model, mountedIds, onWindowCommit, reveal, rows, sync]);

  useLayoutEffect(() => {
    mountedIds.current = mounted;
    if (!enabled) {
      windowReady.current = false;
      return;
    }
    const content = contentRef.current;
    const scroller = content?.parentElement;
    // Measure any newly mounted row before it can ever be unmounted into an
    // estimated spacer (e.g., on the 24 -> 25 threshold crossing or when a
    // live append lands before ResizeObserver delivers). Skip zero-height
    // boxes so layout-less test environments keep ESTIMATED_STRIDE.
    if (content) {
      for (const id of mounted) {
        if (heights.current.has(id)) continue;
        const row = content.ownerDocument.getElementById(id);
        if (!row) continue;
        const height = row.getBoundingClientRect().height;
        if (height > 0) measureRow(id, height);
      }
    }
    if (!windowReady.current) {
      windowReady.current = true;
      if (deferWindow && content && scroller) {
        sync();
      }
    }
    onWindowCommit();
    const request = pending.current;
    if (request && mounted.includes(request.id)) {
      const row = content?.ownerDocument.getElementById(request.id);
      if (row) {
        pending.current = undefined;
        request.landed(row);
      }
    } else if (scroller && !glued.current) {
      // Keep the virtual anchor aligned with any scrollTop restoration made by
      // onWindowCommit before an async native scroll event arrives.
      const offset = scroller.scrollTop;
      const height = scroller.clientHeight || anchor.current.height;
      const index = model.index.rowAt(offset, rows.length);
      anchor.current = {
        id: rows[index]?.id,
        within: offset - model.index.offset(index),
        offset,
        height,
      };
    }
  }, [contentRef, deferWindow, enabled, glued, measureRow, model, mounted, mountedIds, onWindowCommit, rows, sync]);

  useLayoutEffect(() => {
    const content = contentRef.current;
    const scroller = content?.parentElement;
    if (!enabled || !scroller || !content) return;
    scroller.addEventListener("scroll", sync, { passive: true });
    content.ownerDocument.addEventListener("selectionchange", sync);
    // Parent layout effects own initial restoration and bottom-follow.
    const frame = requestAnimationFrame(sync);
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", sync);
      content.ownerDocument.removeEventListener("selectionchange", sync);
    };
  }, [contentRef, enabled, sync]);

  const observerRef = useRef<ResizeObserver | null>(null);
  const observedRows = useRef(new Map<string, Element>());
  const measureRows = useEventCallback((entries?: readonly ResizeObserverEntry[]) => {
    const scroller = contentRef.current?.parentElement;
    if (!scroller || isSidebarResizing()) return;
    let changed = false;
    if (entries) {
      for (const entry of entries) {
        if (observedRows.current.get(entry.target.id) === entry.target) {
          const height = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
          if (measureRow(entry.target.id, height)) changed = true;
        }
      }
    } else {
      // The sidebar drag suppressed measurements until its final width.
      for (const [id, row] of observedRows.current) {
        if (measureRow(id, row.getBoundingClientRect().height)) changed = true;
      }
    }
    if (changed) invalidateWindow();
    if (glued.current) scroller.scrollTop = scroller.scrollHeight;
    sync();
  });

  useLayoutEffect(() => {
    const scroller = contentRef.current?.parentElement;
    if (!enabled || !scroller || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(entries => measureRows(entries));
    observerRef.current = observer;
    observer.observe(scroller);
    const unsubscribe = subscribeSidebarResizing(active => { if (!active) measureRows(); });
    return () => {
      unsubscribe();
      observer.disconnect();
      observerRef.current = null;
      observedRows.current.clear();
    };
  }, [contentRef, enabled, measureRows]);

  useLayoutEffect(() => {
    const observer = observerRef.current;
    const content = contentRef.current;
    if (!observer || !content) return;
    const next = new Map<string, Element>();
    for (const id of mounted) {
      const row = content.ownerDocument.getElementById(id);
      if (row) next.set(id, row);
    }
    for (const [id, row] of observedRows.current) {
      if (next.get(id) !== row) observer.unobserve(row);
    }
    for (const [id, row] of next) {
      if (observedRows.current.get(id) !== row) observer.observe(row);
    }
    observedRows.current = next;
  }, [contentRef, enabled, mounted, rendered]);

  function spacer(start: number, end: number) {
    if (start >= end) return null;
    return <div aria-hidden="true" data-spacer-start={start} data-spacer-end={end - 1} style={{ height: Math.max(0, model.index.offset(end) - model.index.offset(start) - GAP) }} />;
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
        <TranscriptSearchIndex rows={rows} presentation={searchPresentation} renderRow={renderRememberedRow} request={search} contentRef={contentRef} />
      ) : null}
    </div>
  );
}
