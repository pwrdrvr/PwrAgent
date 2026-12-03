import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type RefObject } from "react";
import { createPortal } from "react-dom";
import { TranscriptPrefixIndex } from "./transcript-height-index";
import type { TranscriptSearchPresentation, TranscriptWindowRow, TranscriptWindowSearch } from "./transcript-window-navigation";

export function transcriptMatchRanges(container: Element, query: string): Range[] {
  const needle = literalPattern(query);
  const ranges: Range[] = [];
  if (!query) return ranges;
  visitText(container, (text, node) => {
    forEachMatch(text, needle, (at, length) => {
      const range = container.ownerDocument.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + length);
      ranges.push(range);
    });
  });
  return ranges;
}

function visitText(container: Element, visit: (text: string, node: Node) => void) {
  const walker = container.ownerDocument.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.parentElement?.matches("script, style")) visit(node.nodeValue ?? "", node);
  }
}

// Match against the original string so Range offsets remain UTF-16 offsets
// even for characters whose lowercase mapping changes length.
function literalPattern(query: string) {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
}

function forEachMatch(text: string, pattern: RegExp, visit: (at: number, length: number) => void) {
  for (const match of text.matchAll(pattern)) visit(match.index, match[0].length);
}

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
    const needle = literalPattern(props.request.query);
    const record = (i: number, element?: Element) => {
      const row = rows[i]!;
      let indexed = cache.current.get(row.id);
      if (element) {
        if (element.querySelector("[data-transcript-search-pending]")) return false;
        const text: string[] = [];
        visitText(element, value => text.push(value));
        indexed = { identity: row.searchIdentity, context, text };
        cache.current.set(row.id, indexed);
      }
      if (!indexed || indexed.identity !== row.searchIdentity || indexed.context !== context) return false;
      let count = 0;
      for (const text of indexed.text) forEachMatch(text, needle, () => count++);
      counts[i] = count;
      prefix?.measure(i, count);
      return true;
    };
    props.rows.forEach((row, i) => {
      const live = props.contentRef.current?.ownerDocument.getElementById(row.id);
      if (!record(i, live ?? undefined)) enqueue(i);
    });
    for (const id of cache.current.keys()) {
      if (!positions.has(id)) cache.current.delete(id);
    }
    const content = props.contentRef.current;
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
    const refreshRows = (indices: Set<number>) => {
      for (const i of indices) {
        const live = content?.ownerDocument.getElementById(rows[i]!.id);
        if (!live || !record(i, live)) enqueue(i);
      }
      if (finished && next < missing.length) {
        finished = false;
        advance();
      } else {
        scheduleReport();
      }
    };
    changedRows.current = refreshRows;
    const mutatedRows = (records: MutationRecord[]) => {
      const changed = new Set<number>();
      const include = (row: Element | null | undefined) => {
        const i = row && positions.get(row.id);
        if (typeof i === "number") changed.add(i);
      };
      for (const mutation of records) {
        const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
        include(target?.closest(".transcript-list__item[id]"));
        if (target === content) {
          for (const node of mutation.addedNodes) {
            if (node instanceof Element) include(node);
          }
        }
      }
      return changed;
    };
    const observer = new MutationObserver(records => refreshRows(mutatedRows(records)));
    if (content) observer.observe(content, { childList: true, characterData: true, subtree: true });
    // Keep just the unresolved owners mounted while subsequent batches run.
    // Their reads can finish independently and change the ordinals of later hits.
    const hydration = new MutationObserver(records => {
      if (!waiting.size) return;
      let resolved = false;
      for (const i of mutatedRows(records)) {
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
        const live = content?.ownerDocument.getElementById(element.id);
        if ((live && record(i, live)) || record(i, element)) waiting.delete(i);
        else waiting.set(i, element);
      }
      if (waiting.size && !finished) report();
      if (!finished) timer = setTimeout(advance, 0);
    };
    advance();
    return () => {
      hydration.disconnect();
      observer.disconnect();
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
