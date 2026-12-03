// The Markdown writer owns appendData. Only its exact mutation sequence may
// retain offsets; a React nodeValue assignment is a replacement, even when
// the same Text object grew. Observers can receive several writes together.
const appends = new WeakMap<Text, number>();

export function appendRenderedText(node: Text, suffix: string) {
  node.appendData(suffix);
  appends.set(node, (appends.get(node) ?? 0) + 1);
}

export function literalPattern(query: string) {
  return new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
}

export function* transcriptTextNodes(root: Node): Generator<Text> {
  if (root.nodeType === Node.TEXT_NODE) {
    if (!root.parentElement?.matches("script, style")) yield root as Text;
    return;
  }
  const walker = root.ownerDocument!.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (!node.parentElement?.matches("script, style")) yield node as Text;
  }
}

function makeRange(node: Text, at: number, length: number) {
  const range = node.ownerDocument.createRange();
  range.setStart(node, at);
  range.setEnd(node, at + length);
  return range;
}

// A reveal may commit before MutationObserver delivers the new row. Only
// materialize the requested occurrence while the mounted index catches up.
export function transcriptMatchRange(container: Element, query: string, occurrence = 0): Range | undefined {
  if (!query) return undefined;
  const needle = literalPattern(query);
  for (const node of transcriptTextNodes(container)) {
    for (const hit of node.data.matchAll(needle)) {
      if (occurrence-- === 0) return makeRange(node, hit.index, hit[0].length);
    }
  }
  return undefined;
}

type Leaf = { node: Text; order: number; length: number; version: number; ranges: Range[]; group: Group };
type Group = {
  id: string;
  leaves: Set<Leaf>;
  count: number;
  ordered?: Leaf[];
  selected?: { ordinal: number; leaf: Leaf; range: Range };
};

// A query owns one set of mounted ranges. Detached rows retain only strings.
// DOM order is needed for navigation, never to repaint an unchanged match.
export class MountedTranscriptSearch {
  private readonly leaves = new Map<Text, Leaf>();
  private readonly groups = new Map<string, Group>();
  private readonly pattern: RegExp;
  private readonly observer: MutationObserver;

  constructor(
    private readonly root: Element,
    private readonly query: string,
    private readonly highlight: { add(range: Range): void; delete(range: Range): boolean; clear(): void } | undefined,
    private readonly rowId: (node: Text) => string,
    changed: (ids: Set<string>, records: MutationRecord[]) => void,
  ) {
    this.pattern = literalPattern(query);
    for (const node of transcriptTextNodes(root)) this.insert(node);
    this.observer = new MutationObserver(records => {
      const dirty = new Set<string>();
      const writes = new Map<Text, number>();
      const added = new Set<Node>();
      for (const record of records) {
        if (record.type === "characterData") {
          const node = record.target as Text;
          writes.set(node, (writes.get(node) ?? 0) + 1);
        } else {
          for (const removed of record.removedNodes) {
            for (const node of transcriptTextNodes(removed)) this.remove(node, dirty);
          }
          for (const node of record.addedNodes) added.add(node);
        }
      }
      for (const subtree of added) {
        if (!this.root.contains(subtree)) continue;
        for (const node of transcriptTextNodes(subtree)) {
          // Insert reads the final value, including writes in this delivery.
          if (!this.leaves.has(node)) writes.delete(node);
          dirty.add(this.insert(node).group.id);
        }
      }
      for (const [node, mutations] of writes) {
        const leaf = this.leaves.get(node);
        if (!leaf) continue;
        const edit = appends.get(node);
        const appended = edit !== undefined && edit - leaf.version === mutations && node.length >= leaf.length;
        this.scan(leaf, appended ? leaf.length : 0);
        dirty.add(leaf.group.id);
      }
      if (dirty.size || records.some(record => record.type === "childList")) changed(dirty, records);
    });
    this.observer.observe(root, { subtree: true, characterData: true, childList: true });
  }

  count(id: string) {
    return this.groups.get(id)?.count ?? 0;
  }

  range(id: string, ordinal: number) {
    const group = this.groups.get(id);
    if (!group || ordinal < 0 || ordinal >= group.count) return undefined;
    if (group.selected?.ordinal === ordinal) return group.selected.range;
    const requested = ordinal;
    if (!group.ordered) {
      group.ordered = Array.from(group.leaves).sort((a, b) =>
        a.node.compareDocumentPosition(b.node) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1);
      group.ordered.forEach((leaf, index) => { leaf.order = index; });
    }
    for (const leaf of group.ordered) {
      if (ordinal < leaf.ranges.length) {
        const range = leaf.ranges[ordinal]!;
        group.selected = { ordinal: requested, leaf, range };
        return range;
      }
      ordinal -= leaf.ranges.length;
    }
    return undefined;
  }

  disconnect() {
    const pending = this.observer.takeRecords();
    this.observer.disconnect();
    this.highlight?.clear();
    return pending;
  }

  private insert(node: Text) {
    const existing = this.leaves.get(node);
    if (existing) return existing;
    const id = this.rowId(node);
    let group = this.groups.get(id);
    if (!group) this.groups.set(id, group = { id, leaves: new Set(), count: 0 });
    const leaf: Leaf = { node, order: Infinity, version: 0, length: 0, ranges: [], group };
    this.leaves.set(node, leaf);
    group.leaves.add(leaf);
    group.ordered = undefined;
    this.scan(leaf, 0);
    return leaf;
  }

  private remove(node: Text, dirty: Set<string>) {
    const leaf = this.leaves.get(node);
    if (!leaf) return;
    const group = leaf.group;
    dirty.add(group.id);
    group.leaves.delete(leaf);
    group.count -= leaf.ranges.length;
    // Removal records arrive after detachment. Keep the order from the last
    // navigation. Inserting matches before the selection invalidates it in
    // scan(), so unranked leaves cannot precede a still-cached occurrence.
    if (leaf.ranges.length && group.selected && leaf.order <= group.selected.leaf.order) group.selected = undefined;
    group.ordered = undefined;
    for (const range of leaf.ranges) this.highlight?.delete(range);
    if (!group.leaves.size) this.groups.delete(group.id);
    this.leaves.delete(node);
  }

  private scan(leaf: Leaf, prefix: number) {
    const { node, group, ranges } = leaf;
    const oldCount = ranges.length;
    // Keep the greedy non-overlapping matches ending before the edit.
    // A trailing unpaired high surrogate can become a different code point.
    if (prefix && /[\uD800-\uDBFF]/.test(node.substringData(prefix - 1, 1))) prefix--;
    while (ranges.length && (!prefix || ranges.at(-1)!.endOffset > prefix)) {
      const removed = ranges.pop()!;
      this.highlight?.delete(removed);
      if (group.selected?.range === removed) group.selected = undefined;
      group.count--;
    }
    // Unicode simple case folding matches one code point per query code
    // point. Allow two UTF-16 units per point and align at a code point.
    let start = Math.max(0, prefix - this.query.length * 2);
    if (start && /[\uDC00-\uDFFF]/.test(node.substringData(start, 1))) start--;
    start = Math.max(start, ranges.at(-1)?.endOffset ?? 0);
    for (const hit of node.substringData(start, node.length - start).matchAll(this.pattern)) {
      const range = makeRange(node, start + hit.index, hit[0].length);
      ranges.push(range);
      group.count++;
      this.highlight?.add(range);
    }
    // Later leaves cannot shift the selected occurrence. In particular,
    // appending another block need not sort the paragraph history again.
    if (ranges.length !== oldCount && group.selected && group.selected.leaf !== leaf
      && (node.compareDocumentPosition(group.selected.leaf.node) & Node.DOCUMENT_POSITION_FOLLOWING)) {
      group.selected = undefined;
    }
    leaf.version = appends.get(node) ?? 0;
    leaf.length = node.length;
  }
}
