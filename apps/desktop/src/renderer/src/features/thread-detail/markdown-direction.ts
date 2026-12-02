import { Children, isValidElement, type ReactNode } from "react";

export type MarkdownDirection = "ltr" | "rtl" | "auto";
export type ResolvedTextDirection = "ltr" | "rtl";

type HastLikeNode = {
  children?: readonly HastLikeNode[];
  properties?: Record<string, unknown>;
  tagName?: string;
  type?: string;
  value?: string;
};

// Strong RTL characters matching UAX #9 BiDi classes R and AL (verified
// against Chromium's ICU BiDi table across U+0590..U+08FF, U+FB1D..U+FDFF,
// and U+FE70..U+FEFC): RLM (U+200F), ALM (U+061C), and RTL blocks excluding
// combining marks (`\p{M}`, NSM), Arabic-Indic / Extended Arabic-Indic digits
// (AN/EN), neutral punctuation (CS/ET/ON), and noncharacter/unassigned gaps.
const STRONG_RTL_CHAR_RE =
  // Combining marks in these ranges are excluded by the lookahead.
  // eslint-disable-next-line no-misleading-character-class
  /[\u200f\u061c]|(?!\p{M})(?:[\u0590-\u05ff\u0608\u060b\u060d\u0610-\u065f\u066d-\u06dc\u06df-\u06e8\u06ea-\u06ef\u06fa-\u07f5\u07fa-\u088f\u0892-\u08e1\u08e3-\u08ff\ufb1d-\ufb28\ufb2a-\ufbc2\ufbd3-\ufd3d\ufd50-\ufd8f\ufd92-\ufdc7\ufdf0-\ufdfc\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}])/u;

// Any strong directional character: LRM (U+200E), RLM (U+200F), ALM (U+061C),
// Unicode letters & letter-numbers (`\p{L}`, `\p{Nl}` such as Roman numerals),
// or strong RTL punctuation/digits matched by `STRONG_RTL_CHAR_RE`.
const FIRST_STRONG_CHAR_RE =
  // Combining marks in these ranges are excluded by the lookahead.
  // eslint-disable-next-line no-misleading-character-class
  /[\u200e\u200f\u061c]|[\p{L}\p{Nl}]|(?!\p{M})(?:[\u0590-\u05ff\u0608\u060b\u060d\u0610-\u065f\u066d-\u06dc\u06df-\u06e8\u06ea-\u06ef\u06fa-\u07f5\u07fa-\u088f\u0892-\u08e1\u08e3-\u08ff\ufb1d-\ufb28\ufb2a-\ufbc2\ufbd3-\ufd3d\ufd50-\ufd8f\ufd92-\ufdc7\ufdf0-\ufdfc\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}])/u;

// Cap per-call container scans so streaming large neutral/numeric-only tables,
// lists, or blockquotes stays strictly O(1) per chunk (O(N) across a stream)
// instead of rescanning O(N) nodes on every chunk (O(N^2)).
export const MAX_DIRECTION_SCAN_NODES = 64;
export const MAX_DIRECTION_SCAN_CHARS = 512;

// Memoize completed HAST subtrees within a render pass so nested containers
// (e.g. blockquote > ul > li) never re-walk the same subtree O(depth * N).
const hastDirectionCache = new WeakMap<object, ResolvedTextDirection | null>();

// Elements whose text must not determine an enclosing prose block's base
// direction (code spans/blocks, raw markup, math, icons, and explicit isolates).
const SKIPPED_DIRECTION_TAGS = new Set([
  "bdi",
  "button",
  "code",
  "math",
  "pre",
  "script",
  "style",
  "svg",
  "textarea",
]);

// Block descendants that carry their own `dir` attribute. Under the WHATWG
// HTML `dir="auto"` algorithm, an ancestor with `dir="auto"` skips any
// descendant that itself has a `dir` attribute — so containers whose prose
// lives inside these block children (such as `<blockquote>`, `<ul>`, `<ol>`,
// loose `<li>`, and `<table>`) must resolve their own direction explicitly.
const BLOCK_DIRECTION_CHILD_TAGS = new Set([
  "blockquote",
  "details",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "li",
  "ol",
  "p",
  "pre",
  "summary",
  "table",
  "td",
  "th",
  "ul",
]);

type ScanBudget = {
  exhausted: boolean;
  remainingChars: number;
  remainingNodes: number;
};

/**
 * Implements the UAX #9 P2/P3 first-strong-character rule used by HTML's
 * `dir="auto"`, returning `"rtl"` or `"ltr"` for the first strong directional
 * character in `text`, or `undefined` when `text` contains only neutrals.
 */
export function inferFirstStrongDirection(
  text: string,
): ResolvedTextDirection | undefined {
  const match = FIRST_STRONG_CHAR_RE.exec(text);
  if (!match) {
    return undefined;
  }
  const ch = match[0];
  if (ch === "\u200e") {
    return "ltr";
  }
  return STRONG_RTL_CHAR_RE.test(ch) ? "rtl" : "ltr";
}

function hasSkippedClass(properties: Record<string, unknown> | undefined): boolean {
  const className = properties?.className;
  if (typeof className === "string") {
    return /\b(?:sr-only|katex)\b/.test(className);
  }
  if (Array.isArray(className)) {
    return className.some(
      (token) => token === "sr-only" || token === "katex",
    );
  }
  return false;
}

function isLocalChipHref(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed) {
    return false;
  }
  return (
    /^file:\/\//i.test(trimmed)
    || trimmed.startsWith("/")
    || trimmed.startsWith("~/")
    || /^[a-z]:(?:[\\/]|%5c)/i.test(trimmed)
    || trimmed.startsWith("\\\\")
    || /^%5c%5c/i.test(trimmed)
  );
}

function isSkillMarkdownHref(href: string): boolean {
  const cleaned = href
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/:\d+(?::\d+)?$/, "");
  return /(?:^|[\\/]|%5c)SKILL\.md$/i.test(cleaned);
}

function firstNonWhitespaceHastChar(node: HastLikeNode, maxNodes = 8): string | undefined {
  let remaining = maxNodes;
  const stack: HastLikeNode[] = [node];
  while (stack.length > 0 && remaining > 0) {
    const current = stack.pop()!;
    remaining -= 1;
    if (current.type === "text" && typeof current.value === "string") {
      const trimmed = current.value.trimStart();
      if (trimmed.length > 0) {
        return trimmed[0];
      }
      continue;
    }
    if (Array.isArray(current.children)) {
      for (let index = current.children.length - 1; index >= 0; index -= 1) {
        stack.push(current.children[index]!);
      }
    }
  }
  return undefined;
}

function isSkippedLocalChipAnchor(node: HastLikeNode): boolean {
  const href = typeof node.properties?.href === "string" ? node.properties.href : "";
  if (!isLocalChipHref(href)) {
    return false;
  }
  if (isSkillMarkdownHref(href)) {
    return true;
  }
  const firstChar = firstNonWhitespaceHastChar(node);
  return firstChar === "$" || firstChar === "@";
}

function isSkippedHastElement(node: HastLikeNode): boolean {
  if (node.type !== "element") {
    return false;
  }
  const tagName = node.tagName?.toLowerCase();
  if (tagName && SKIPPED_DIRECTION_TAGS.has(tagName)) {
    return true;
  }
  if (tagName === "a" && isSkippedLocalChipAnchor(node)) {
    return true;
  }
  const explicitDir = node.properties?.dir;
  if (explicitDir === "ltr" || explicitDir === "rtl" || explicitDir === "auto") {
    return true;
  }
  return hasSkippedClass(node.properties);
}

function inferDirectionFromHast(
  node: HastLikeNode | undefined,
  isRoot: boolean,
  budget: ScanBudget,
): ResolvedTextDirection | undefined {
  if (!node) {
    return undefined;
  }
  if (budget.remainingNodes <= 0 || budget.remainingChars <= 0) {
    budget.exhausted = true;
    return undefined;
  }
  budget.remainingNodes -= 1;

  if (!isRoot && isSkippedHastElement(node)) {
    return undefined;
  }
  if (hastDirectionCache.has(node)) {
    return hastDirectionCache.get(node) ?? undefined;
  }

  if (node.type === "text" && typeof node.value === "string") {
    const slice = node.value.length > budget.remainingChars
      ? node.value.slice(0, budget.remainingChars)
      : node.value;
    if (node.value.length > budget.remainingChars) {
      budget.exhausted = true;
    }
    budget.remainingChars -= slice.length;
    const found = inferFirstStrongDirection(slice);
    if (found || !budget.exhausted) {
      hastDirectionCache.set(node, found ?? null);
    }
    return found;
  }
  if (!Array.isArray(node.children)) {
    hastDirectionCache.set(node, null);
    return undefined;
  }
  const exhaustedBefore = budget.exhausted;
  for (const child of node.children) {
    const found = inferDirectionFromHast(child, false, budget);
    if (found) {
      hastDirectionCache.set(node, found);
      return found;
    }
    if (budget.exhausted) {
      return undefined;
    }
  }
  if (!exhaustedBefore && !budget.exhausted) {
    hastDirectionCache.set(node, null);
  }
  return undefined;
}

function inferDirectionFromReactChildren(
  children: ReactNode,
  budget: ScanBudget,
): ResolvedTextDirection | undefined {
  let found: ResolvedTextDirection | undefined;
  Children.forEach(children, (child) => {
    if (
      found
      || budget.exhausted
      || child === null
      || child === undefined
      || typeof child === "boolean"
    ) {
      return;
    }
    if (budget.remainingNodes <= 0 || budget.remainingChars <= 0) {
      budget.exhausted = true;
      return;
    }
    budget.remainingNodes -= 1;
    if (typeof child === "string" || typeof child === "number") {
      const text = String(child);
      const slice = text.length > budget.remainingChars
        ? text.slice(0, budget.remainingChars)
        : text;
      if (text.length > budget.remainingChars) {
        budget.exhausted = true;
      }
      budget.remainingChars -= slice.length;
      found = inferFirstStrongDirection(slice);
      return;
    }
    if (isValidElement<{ children?: ReactNode; dir?: unknown }>(child)) {
      if (typeof child.type === "string" && SKIPPED_DIRECTION_TAGS.has(child.type)) {
        return;
      }
      if (
        child.props.dir === "ltr"
        || child.props.dir === "rtl"
        || child.props.dir === "auto"
      ) {
        return;
      }
      found = inferDirectionFromReactChildren(child.props.children, budget);
    }
  });
  return found;
}

/**
 * Returns true when a HAST container (such as a loose `<li>`) has a block
 * child that carries its own `dir` attribute, which would cause native
 * `dir="auto"` on the container to skip that child's text.
 */
export function hasBlockDirectionChild(node: unknown): boolean {
  const hast = node as HastLikeNode | undefined;
  if (!Array.isArray(hast?.children)) {
    return false;
  }
  for (const child of hast.children) {
    if (
      child.type === "element"
      && typeof child.tagName === "string"
      && BLOCK_DIRECTION_CHILD_TAGS.has(child.tagName.toLowerCase())
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the `dir` attribute for Markdown container blocks (`<blockquote>`,
 * `<ul>`, `<ol>`, loose `<li>`, `<table>`) whose prose sits inside child
 * `dir="auto"` elements. Returns `"rtl"` or `"ltr"` from the first strong
 * non-code prose character, falling back to `"auto"` when only neutral
 * characters are present within the scan budget.
 */
export function resolveMarkdownContainerDirection(
  node: unknown,
  children: ReactNode,
): MarkdownDirection {
  const budget: ScanBudget = {
    exhausted: false,
    remainingChars: MAX_DIRECTION_SCAN_CHARS,
    remainingNodes: MAX_DIRECTION_SCAN_NODES,
  };
  const hast = node as HastLikeNode | undefined;
  if (hast && typeof hast === "object") {
    return inferDirectionFromHast(hast, true, budget) ?? "auto";
  }
  return inferDirectionFromReactChildren(children, budget) ?? "auto";
}
