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
    const diff = (before?: ReadonlySet<string>, after?: ReadonlySet<string>) => {
      if (before === after) return;
      for (const key of before ?? []) {
        if (!after?.has(key)) for (const i of affectedRows.get(key) ?? []) changed.add(i);
      }
      for (const key of after ?? []) {
        if (!before?.has(key)) for (const i of affectedRows.get(key) ?? []) changed.add(i);
      }
    };
    diff(previous?.groups, props.presentation?.groups);
    diff(previous?.activities, props.presentation?.activities);
    for (const i of changed) cache.current.delete(props.rows[i]!.id);
    if (changed.size) changedRows.current?.(changed);
  }, [affectedRows, props.presentation, props.rows]);

  useEffect(() => {
    const rows = props.rows;
    const counts = new Array<number>(rows.length).fill(0);
    const positions = new Map(rows.map((row, index) => [row.id, index]));
    const turns = new Set(rows.map(row => row.turnId));
    let prefix: TranscriptPrefixIndex | undefined;
    const report = () => {
      const index = prefix ??= new TranscriptPrefixIndex(counts);
      const length = index.offset(rows.length);
      props.request.report({
        length,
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
    let finished = false;
    const scheduleReport = () => {
      if (!finished || frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (finished) report();
      });
    };
    const observer = new MutationObserver(records => {
      const changed = new Set<Element>();
      for (const mutation of records) {
        const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
        const row = target?.closest(".transcript-list__item[id]");
        if (row) changed.add(row);
        if (target === content) {
          for (const node of mutation.addedNodes) {
            if (node instanceof Element && positions.has(node.id)) changed.add(node);
          }
        }
      }
      for (const element of changed) {
        const i = positions.get(element.id);
        if (i !== undefined) record(i, element);
      }
      scheduleReport();
    });
    if (content) observer.observe(content, { childList: true, characterData: true, subtree: true });
    let timer: ReturnType<typeof setTimeout>;
    const advance = () => {
      if (next === missing.length) {
        next = 0;
        missing.length = 0;
        finished = true;
        setBatch([]);
        report();
        return;
      }
      const slice = missing.slice(next, next + 16);
      next += slice.length;
      for (const i of slice) queued.delete(i);
      setBatch(slice);
    };
    changedRows.current = indices => {
      for (const i of indices) {
        const live = content?.ownerDocument.getElementById(rows[i]!.id);
        if (live) record(i, live);
        else enqueue(i);
      }
      if (finished && next < missing.length) {
        finished = false;
        advance();
      } else {
        scheduleReport();
      }
    };
    collect.current = (indices) => {
      for (const [i, element] of Array.from(host.children).entries()) {
        const row = props.rows[indices[i]!];
        if (!row || row.id !== element.id) continue;
        record(indices[i]!, content?.ownerDocument.getElementById(row.id) ?? element);
      }
      timer = setTimeout(advance, 0);
    };
    advance();
    return () => {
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
