import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from "react";
import { createPortal } from "react-dom";
import { TranscriptPrefixIndex } from "./transcript-height-index";
import type { TranscriptSearchPresentation, TranscriptWindowRow, TranscriptWindowSearch } from "./transcript-window-navigation";
import { literalPattern, MountedTranscriptSearch, transcriptTextNodes } from "./mounted-transcript-search";

// A search needs the text the operator would see (including markdown labels
// and folded disclosures). Index unmounted rows in small detached batches
// using the same renderer and context. Cache text for subsequent keystrokes
// and yield between batches so typing or closing cancels the remaining work.
export function TranscriptSearchIndex(props: {
  rows: readonly TranscriptWindowRow[];
  renderRow: (index: number) => ReactElement;
  request: TranscriptWindowSearch;
  presentation?: TranscriptSearchPresentation;
  contentRef: RefObject<HTMLElement | null>;
}) {
  const [host] = useState(() => document.createElement("div"));
  const [batch, setBatch] = useState<readonly number[]>([]);
  const cache = useRef(new Map<string, { identity: unknown; context?: object; text: string[] }>());
  const collect = useRef<((indices: readonly number[]) => void) | undefined>(undefined);

  const keys = props.presentation?.keys;
  const context = props.presentation?.context;
  const affectedRows = useMemo(() => {
    const byKey = new Map<string, number[]>();
    if (keys) {
      for (let i = 0; i < props.rows.length; i++) {
        for (const key of keys(i)) {
          const indices = byKey.get(key);
          if (indices) indices.push(i);
          else byKey.set(key, [i]);
        }
      }
    }
    return byKey;
  }, [props.rows, keys]);
  const changedRows = useRef<(indices: Set<number>) => void>(undefined);
  const previousPresentation = useRef(props.presentation);
  useEffect(() => {
    const previous = previousPresentation.current;
    previousPresentation.current = props.presentation;
    const changed = new Set<number>();
    const change = (key: string) => {
      for (const i of affectedRows.get(key) ?? []) changed.add(i);
    };
    const diff = (before?: ReadonlySet<string>, after?: ReadonlySet<string>) => {
      if (before === after) return;
      for (const key of before ?? []) {
        if (!after?.has(key)) change(key);
      }
      for (const key of after ?? []) {
        if (!before?.has(key)) change(key);
      }
    };
    diff(previous?.groups, props.presentation?.groups);
    diff(previous?.activities, props.presentation?.activities);
    diff(previous?.dismissed, props.presentation?.dismissed);
    const diffAnswers = (before?: ReadonlyMap<string, string>, after?: ReadonlyMap<string, string>) => {
      if (before === after) return;
      for (const [key, value] of before ?? []) {
        if (after?.get(key) !== value) change(key);
      }
      for (const key of after?.keys() ?? []) {
        if (!before?.has(key)) change(key);
      }
    };
    diffAnswers(previous?.replies, props.presentation?.replies);
    diffAnswers(previous?.sentAnswers, props.presentation?.sentAnswers);
    for (const i of changed) cache.current.delete(props.rows[i]!.id);
    if (changed.size) changedRows.current?.(changed);
  }, [affectedRows, props.presentation, props.rows]);

  useEffect(() => {
    const rows = props.rows;
    const counts = new Array<number>(rows.length).fill(0);
    const positions = new Map(rows.map((row, index) => [row.id, index]));
    const turns = new Set(rows.map(row => row.turnId));
    let prefix: TranscriptPrefixIndex | undefined;
    const waiting = new Map<number, Element>();
    let finished = false;
    const report = () => {
      const index = prefix ??= new TranscriptPrefixIndex(counts);
      const length = index.offset(rows.length);
      props.request.report({
        length,
        complete: finished && !waiting.size,
        ordinalOf({ rowId, occurrence }) {
          const i = positions.get(rowId);
          return i !== undefined && occurrence < counts[i]! ? index.offset(i) + occurrence : undefined;
        },
        range: (id, ordinal) => mounted.range(id, ordinal),
        tailCount: mounted.count(""),
        tailRange: ordinal => mounted.range("", ordinal),
        at(ordinal) {
          if (ordinal < 0 || ordinal >= length) return undefined;
          const i = index.rowAt(ordinal);
          return { rowId: rows[i]!.id, occurrence: ordinal - index.offset(i) };
        },
        hasTurn: turnId => turns.has(turnId),
        firstInTurn(turnId) {
          const row = rows.find((row, i) => row.turnId === turnId && counts[i]! > 0);
          return row && { rowId: row.id, occurrence: 0 };
        },
      });
    };
    const missing: number[] = [];
    const queued = new Set<number>();
    let next = 0;
    const enqueue = (i: number) => {
      if (!queued.has(i)) {
        queued.add(i);
        missing.push(i);
      }
    };
    const content = props.contentRef.current!;
    const liveRow = (i: number) => {
      const row = content.ownerDocument.getElementById(rows[i]!.id);
      return row && content.contains(row) ? row : undefined;
    };
    const needle = literalPattern(props.request.query);
    const hydrationMarker = "[data-transcript-search-pending]";
    const awaitingPayload = new Set<number>();
    const mountedRows = new Map<number, Element>();
    const cacheText = (i: number, element: Element) => {
      if (element.querySelector(hydrationMarker)) return undefined;
      const row = rows[i]!;
      const text = Array.from(transcriptTextNodes(element), node => node.data);
      const indexed = { identity: row.searchIdentity, context, text };
      cache.current.set(row.id, indexed);
      return indexed;
    };
    // The removed row still owns its subtree. Freeze its rendered text once
    // on eviction; live edits use the mounted index until then.
    const cacheDepartures = (records: MutationRecord[]) => {
      for (const record of records) {
        if (record.target !== content) continue;
        for (const node of record.removedNodes) {
          if (!(node instanceof Element) || content.contains(node)) continue;
          const i = positions.get(node.id);
          if (i !== undefined && mountedRows.get(i) === node) {
            mountedRows.delete(i);
            cacheText(i, node);
          }
        }
      }
    };
    const record = (i: number, detached?: Element, checkHydration = true) => {
      const row = rows[i]!;
      let count = 0;
      const live = liveRow(i);
      if (live && checkHydration) {
        if (live.querySelector(hydrationMarker)) awaitingPayload.add(i);
        else awaitingPayload.delete(i);
      }
      if (live && !awaitingPayload.has(i)) {
        mountedRows.set(i, live);
        count = mounted.count(row.id);
        cache.current.delete(row.id);
      } else {
        mountedRows.delete(i);
        const indexed = detached ? cacheText(i, detached) : cache.current.get(row.id);
        if (!indexed || indexed.identity !== row.searchIdentity || indexed.context !== context) return false;
        for (const text of indexed.text) {
          for (const _hit of text.matchAll(needle)) count++;
        }
      }
      counts[i] = count;
      prefix?.measure(i, count);
      return true;
    };
    const mounted = new MountedTranscriptSearch(props.request.container ?? content, props.request.query,
      props.request.highlight, node => {
        const row = node.parentElement?.closest(".transcript-list__item[id]");
        return row && positions.has(row.id) ? row.id : "";
      }, (ids, records) => {
        cacheDepartures(records);
        const changed = new Set<number>();
        for (const id of ids) {
          const i = positions.get(id);
          if (i !== undefined && liveRow(i)) changed.add(i);
        }
        for (const record of records) {
          // A final edit and eviction can share a delivery. Recount the
          // saved snapshot only if the departed row was also edited.
          if (!record.target.isConnected) {
            const element = record.target instanceof Element ? record.target : record.target.parentElement;
            const row = element?.closest(".transcript-list__item[id]");
            const i = row && positions.get(row.id);
            if (typeof i === "number") changed.add(i);
          }
          // Only inserted subtrees can introduce a loading disclosure.
          for (const node of record.addedNodes) {
            if (!(node instanceof Element)) continue;
            const i = positions.get(node.id);
            if (i !== undefined) changed.add(i);
            if (node.matches(hydrationMarker) || node.querySelector(hydrationMarker)) {
              const row = node.closest(".transcript-list__item[id]");
              const pendingIndex = row && positions.get(row.id);
              if (typeof pendingIndex === "number") awaitingPayload.add(pendingIndex);
            }
          }
        }
        refreshRows(changed, false);
      });
    props.rows.forEach((_row, i) => {
      if (!record(i)) enqueue(i);
    });
    for (const id of cache.current.keys()) {
      if (!positions.has(id)) cache.current.delete(id);
    }
    let frame: number | undefined;
    const scheduleReport = () => {
      if (!finished || frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (finished) report();
      });
    };
    let timer: ReturnType<typeof setTimeout>;
    const advance = () => {
      if (next === missing.length) {
        next = 0;
        missing.length = 0;
        finished = true;
        setBatch(current => current.length === waiting.size && current.every(i => waiting.has(i))
          ? current : [...waiting.keys()]);
        report();
        return;
      }
      const slice = missing.slice(next, next + 16);
      next += slice.length;
      for (const i of slice) queued.delete(i);
      setBatch([...new Set([...waiting.keys(), ...slice])]);
    };
    const refreshRows = (indices: Set<number>, checkHydration = true) => {
      for (const i of indices) {
        if (!record(i, undefined, checkHydration || awaitingPayload.has(i))) enqueue(i);
      }
      if (finished && next < missing.length) {
        finished = false;
        advance();
      } else {
        scheduleReport();
      }
    };
    changedRows.current = refreshRows;
    // Keep just the unresolved owners mounted while subsequent batches run.
    // Their reads can finish independently and change the ordinals of later hits.
    const hydration = new MutationObserver(records => {
      if (!waiting.size) return;
      let resolved = false;
      const changed = new Set<number>();
      for (const mutation of records) {
        const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
        const row = target?.closest(".transcript-list__item[id]");
        const i = row && positions.get(row.id);
        if (typeof i === "number") changed.add(i);
      }
      for (const i of changed) {
        const element = waiting.get(i);
        if (element && record(i, element)) {
          waiting.delete(i);
          resolved = true;
        }
      }
      if (!resolved) return;
      if (finished) advance();
      else report();
    });
    hydration.observe(host, { subtree: true, childList: true, attributes: true, attributeFilter: ["data-transcript-search-pending"] });
    collect.current = indices => {
      for (const [offset, element] of Array.from(host.children).entries()) {
        const i = indices[offset]!;
        if (rows[i]?.id !== element.id || waiting.get(i) === element) continue;
        if (record(i, element)) waiting.delete(i);
        else waiting.set(i, element);
      }
      if (waiting.size && !finished) report();
      if (!finished) timer = setTimeout(advance, 0);
    };
    advance();
    return () => {
      hydration.disconnect();
      // A query change and a window slide can commit together, before
      // MutationObserver delivers the evictions to this query.
      cacheDepartures(mounted.disconnect());
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(timer);
      collect.current = undefined;
      changedRows.current = undefined;
    };
  }, [context, host, props.contentRef, props.rows, props.request]);

  useLayoutEffect(() => {
    if (batch.length) collect.current?.(batch);
  }, [batch]);
  return createPortal(batch.map(i => props.rows[i] && props.renderRow(i)), host);
}
