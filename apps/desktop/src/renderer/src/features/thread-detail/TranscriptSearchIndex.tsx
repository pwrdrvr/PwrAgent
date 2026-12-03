import { useEffect, useLayoutEffect, useRef, useState, type ReactElement, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { TranscriptWindowRow, TranscriptWindowSearch } from "./transcript-window-navigation";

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
  contentRef: RefObject<HTMLElement | null>;
}) {
  const [host] = useState(() => document.createElement("div"));
  const [batch, setBatch] = useState<readonly number[]>([]);
  const cache = useRef(new Map<string, { identity: unknown; presentation: object; text: string[] }>());
  const collect = useRef<((indices: readonly number[]) => void) | undefined>(undefined);

  useEffect(() => {
    const counts = new Map<string, number>();
    const missing: number[] = [];
    const needle = literalPattern(props.request.query);
    const record = (row: TranscriptWindowRow, element?: Element) => {
      let indexed = cache.current.get(row.id);
      if (element) {
        const text: string[] = [];
        visitText(element, value => text.push(value));
        indexed = { identity: row.searchIdentity, presentation: row.presentation, text };
        cache.current.set(row.id, indexed);
      }
      if (!indexed || indexed.identity !== row.searchIdentity || indexed.presentation !== row.presentation) return false;
      let count = 0;
      for (const text of indexed.text) forEachMatch(text, needle, () => count++);
      counts.set(row.id, count);
      return true;
    };
    props.rows.forEach((row, i) => {
      const live = props.contentRef.current?.ownerDocument.getElementById(row.id);
      if (!record(row, live ?? undefined)) missing.push(i);
    });
    const byId = new Map(props.rows.map(row => [row.id, row]));
    for (const id of cache.current.keys()) {
      if (!byId.has(id)) cache.current.delete(id);
    }
    const content = props.contentRef.current;
    let frame: number | undefined;
    const observer = new MutationObserver(records => {
      const changed = new Set<Element>();
      for (const mutation of records) {
        const target = mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
        const row = target?.closest(".transcript-list__item[id]");
        if (row) changed.add(row);
        if (target === content) {
          for (const node of mutation.addedNodes) {
            if (node instanceof Element && byId.has(node.id)) changed.add(node);
          }
        }
      }
      for (const element of changed) {
        const row = byId.get(element.id);
        if (row) record(row, element);
      }
      if (finished && frame === undefined) {
        frame = requestAnimationFrame(() => {
          frame = undefined;
          props.request.report(counts);
        });
      }
    });
    if (content) observer.observe(content, { childList: true, characterData: true, subtree: true });
    let finished = false;
    let next = 0;
    let timer: ReturnType<typeof setTimeout>;
    const advance = () => {
      if (next === missing.length) {
        finished = true;
        setBatch([]);
        props.request.report(counts);
        return;
      }
      const slice = missing.slice(next, next + 16);
      next += slice.length;
      setBatch(slice);
    };
    collect.current = (indices) => {
      for (const [i, element] of Array.from(host.children).entries()) {
        const row = props.rows[indices[i]!];
        if (!row || row.id !== element.id) continue;
        record(row, element);
      }
      timer = setTimeout(advance, 0);
    };
    advance();
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearTimeout(timer);
      collect.current = undefined;
    };
  }, [host, props.contentRef, props.rows, props.request]);

  useLayoutEffect(() => {
    if (batch.length) collect.current?.(batch);
  }, [batch]);
  return createPortal(batch.map(i => props.rows[i] && props.renderRow(i)), host);
}
