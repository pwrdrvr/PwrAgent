type Point = { line: number; column: number; offset?: number };

type MdastNode = {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  alt?: string | null;
  position?: { start: Point; end: Point };
  children?: MdastNode[];
};

type MarkdownProcessor = {
  parse(text: string): MdastNode;
  data(): unknown;
};

/**
 * Non-ASCII brackets, quotes, separators and sentence marks end a bare URL.
 * `・`, `–` and `·` are left out: titles keep them unencoded in a URL
 * (`/wiki/ジョン・スミス`). Same set as Orca's prose URL boundary.
 */
const PROSE_URL_TERMINATOR =
  /(?=\P{ASCII})[\p{Ps}\p{Pe}\p{Pi}\p{Pf}\p{Z}、。，．！？：；｡､…‥—]/u;

/**
 * U+2005 ends a URL GFM tokenizes, and emphasis treats it as whitespace, just
 * like a space. Unlike a space it never comes from the source: a document
 * that already contains one keeps its tokenized links as GFM made them.
 */
const MARKER = "\u2005";

/** Unicode punctuation: GFM's text pass links a `www.` after it, its tokenizer does not. */
const TEXT_PASS_PREFIX = "，";

/**
 * Each pass ends the next URL in a run such as `https://a，https://b，https://c`.
 * A longer run keeps its later URLs as GFM made them.
 */
const MAX_REPARSES = 16;

/**
 * GFM ends a bare URL at whitespace and trims trailing ASCII punctuation, but
 * runs it on through prose punctuation from other scripts. In
 * `请看https://example.com/docs，然后继续` the link swallows `，然后继续`, and in
 * `**文档：https://example.com/docs**。` it swallows the closing `**` too.
 *
 * This ends each bare autolink (written as itself, not `[label](url)` or
 * `<url>`) at its first such terminator, as if whitespace stood there, so
 * GFM's own trailing-punctuation and parenthesis rules apply to the shorter
 * URL. Links GFM tokenized are re-parsed with a marker before the terminator,
 * which also lets swallowed emphasis close. Links GFM's later text pass found
 * (`：www.example.com。`) come after emphasis was settled and never swallowed
 * any, so the text pass runs again on their text alone.
 *
 * Runs before every other transformer: it replaces the tree with a re-parse.
 * Markers sit mid-line, so block structure and the incremental renderer's
 * block boundaries are unchanged, and positions map back to the source.
 */
export function remarkBareAutolinkProseBoundary(this: MarkdownProcessor) {
  return (tree: MdastNode, file: unknown): void => {
    // Positions start after a byte-order mark, so drop it to compare offsets.
    const source = String(file).replace(/^\uFEFF/, "");
    if (!PROSE_URL_TERMINATOR.test(source)) {
      return;
    }
    if (!source.includes(MARKER)) {
      endTokenizedLinks(this, tree, source);
    }
    splitTextPassLinks(treeTransforms(this), tree);
  };
}

function soleLabel(link: MdastNode): string | undefined {
  const [label, ...rest] = link.children ?? [];
  return label?.type === "text" && rest.length === 0 ? label.value : undefined;
}

/** Offsets in `text` of the first terminator inside each tokenized bare link. */
function collectTerminatorOffsets(node: MdastNode, text: string, offsets: number[]): void {
  for (const child of node.children ?? []) {
    if (child.type === "linkReference") {
      continue;
    }
    if (child.type !== "link") {
      collectTerminatorOffsets(child, text, offsets);
      continue;
    }
    const label = soleLabel(child);
    const start = child.position?.start.offset;
    const end = child.position?.end.offset;
    if (
      label === undefined
      || start === undefined
      || end === undefined
      || text.slice(start, end) !== label
    ) {
      continue;
    }
    const at = label.search(PROSE_URL_TERMINATOR);
    if (at > 0) {
      offsets.push(start + at);
    }
  }
}

/** How many of the ascending numbers are below `value`. */
function countBelow(sorted: readonly number[], value: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle]! < value) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

function endTokenizedLinks(parser: MarkdownProcessor, tree: MdastNode, source: string): void {
  const marked = new Set<number>();
  let marks: number[] = [];
  let markers: number[] = [];
  let current = tree;
  let text = source;
  for (let pass = 0; pass < MAX_REPARSES; pass++) {
    const found: number[] = [];
    collectTerminatorOffsets(current, text, found);
    const added = found
      .map((offset) => offset - countBelow(markers, offset))
      .filter((offset) => !marked.has(offset));
    if (added.length === 0) {
      break;
    }
    added.forEach((offset) => marked.add(offset));
    marks = [...marked].sort((a, b) => a - b);
    markers = marks.map((mark, index) => mark + index);
    text = marks
      .map((mark, index) => source.slice(marks[index - 1] ?? 0, mark))
      .concat(source.slice(marks.at(-1)))
      .join(MARKER);
    current = parser.parse(text);
  }
  if (current === tree) {
    return;
  }
  restoreSource(current, markers);
  tree.children = current.children;
  tree.position = current.position;
}

/** Drops the markers from the re-parsed tree and maps its points to the source. */
function restoreSource(node: MdastNode, markers: readonly number[]): void {
  for (const point of node.position ? [node.position.start, node.position.end] : []) {
    if (point.offset === undefined) {
      continue;
    }
    const lineStart = point.offset - point.column + 1;
    point.column -= countBelow(markers, point.offset) - countBelow(markers, lineStart);
    point.offset -= countBelow(markers, point.offset);
  }
  for (const key of ["value", "url", "title", "alt"] as const) {
    const value = node[key];
    if (typeof value === "string" && value.includes(MARKER)) {
      node[key] = value.replaceAll(MARKER, "");
    }
  }
  if (!node.children) {
    return;
  }
  node.children.forEach((child) => restoreSource(child, markers));
  node.children = node.children.filter((child) => child.type !== "text" || child.value !== "");
}

type Transform = (tree: MdastNode) => MdastNode | undefined | void;

/** The from-markdown transforms, GFM's text pass among them. */
function treeTransforms(processor: MarkdownProcessor): Transform[] {
  const data = processor.data() as { fromMarkdownExtensions?: unknown[] };
  const extensions = (data.fromMarkdownExtensions ?? []).flat(Infinity);
  return extensions.flatMap(
    (extension) => (extension as { transforms?: Transform[] }).transforms ?? [],
  );
}

/** What the text pass makes of one text node's value. */
function textPass(transforms: readonly Transform[], value: string): MdastNode[] {
  let tree: MdastNode = {
    type: "root",
    children: [{ type: "paragraph", children: [{ type: "text", value }] }],
  };
  for (const transform of transforms) {
    tree = transform(tree) ?? tree;
  }
  return tree.children?.[0]?.children ?? [{ type: "text", value }];
}

function pieceText(piece: MdastNode): string | undefined {
  return piece.type === "link" ? soleLabel(piece) : piece.value;
}

/**
 * The text pass's pieces of `value`, each link ended at its first terminator.
 * The URL before the terminator is passed again behind a `，`, as the original
 * link followed punctuation, so the text pass's own trailing-punctuation and
 * parenthesis rules apply to it. The text from the terminator on, which may
 * hold the next link of a run, is passed again too.
 */
function endTextPassLinks(
  transforms: readonly Transform[],
  value: string,
  depth = 0,
): MdastNode[] {
  const pieces = textPass(transforms, value);
  let offset = 0;
  for (const [index, piece] of pieces.entries()) {
    const text = pieceText(piece) ?? "";
    const at = piece.type === "link" ? text.search(PROSE_URL_TERMINATOR) : -1;
    if (at > 0 && depth < MAX_REPARSES) {
      const [prefix, ...head] = textPass(transforms, `${TEXT_PASS_PREFIX}${text.slice(0, at)}`);
      if (prefix?.type !== "text" || !prefix.value?.startsWith(TEXT_PASS_PREFIX)) {
        return pieces;
      }
      prefix.value = prefix.value.slice(TEXT_PASS_PREFIX.length);
      return [
        ...pieces.slice(0, index),
        prefix,
        ...head,
        ...endTextPassLinks(transforms, value.slice(offset + at), depth + 1),
      ].filter((node) => node.type !== "text" || node.value !== "");
    }
    offset += text.length;
  }
  return pieces;
}

/**
 * GFM's text pass links `www.` after punctuation once emphasis is settled. It
 * splits one text node into position-less text and links, and runs each link
 * on to the next space. Rejoining those pieces gives back the node's text, so
 * the text pass can run again with each link ended at its terminator.
 */
function splitTextPassLinks(transforms: readonly Transform[], node: MdastNode): void {
  if (!node.children) {
    return;
  }
  const children: MdastNode[] = [];
  let run: MdastNode[] = [];
  const flush = () => {
    const texts = run.map(pieceText);
    const overruns = run.some(
      (piece) => piece.type === "link" && (pieceText(piece)?.search(PROSE_URL_TERMINATOR) ?? -1) > 0,
    );
    children.push(...(overruns && texts.every((text) => text !== undefined)
      ? endTextPassLinks(transforms, texts.join(""))
      : run));
    run = [];
  };
  for (const child of node.children) {
    if (!child.position && (child.type === "text" || child.type === "link")) {
      run.push(child);
      continue;
    }
    flush();
    if (child.type !== "link" && child.type !== "linkReference") {
      splitTextPassLinks(transforms, child);
    }
    children.push(child);
  }
  flush();
  node.children = children;
}
