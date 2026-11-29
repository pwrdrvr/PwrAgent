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

// Strong RTL characters (UAX #9 BiDi classes R and AL): RLM (U+200F), ALM
// (U+061C), and letters (\p{L}) in RTL scripts (Hebrew, Arabic, Syriac,
// Thaana, NKo, Samaritan, Mandaic, presentation forms, and supplementary RTL
// blocks). Constraining script ranges to `\p{L}` automatically excludes
// combining marks (harakat/niqqud, BiDi class NSM) and Arabic-Indic / Extended
// Arabic-Indic digits (BiDi classes AN / EN), matching HTML's `dir="auto"`.
const STRONG_RTL_CHAR_RE =
  /[\u200f\u061c]|(?=\p{L})[\u05d0-\u05ff\u0620-\u08ff\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;

// Any strong directional character: LRM (U+200E), RLM (U+200F), ALM (U+061C),
// or any Unicode letter (`\p{L}`). Neutrals, digits, combining marks,
// punctuation, and emoji are skipped until the first strong character.
const FIRST_STRONG_CHAR_RE = /[\u200e\u200f\u061c]|\p{L}/u;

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
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "li",
  "ol",
  "p",
  "table",
  "td",
  "th",
  "ul",
]);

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

function inferDirectionFromHast(
  node: HastLikeNode | undefined,
  isRoot: boolean,
): ResolvedTextDirection | undefined {
  if (!node) {
    return undefined;
  }
  if (node.type === "text" && typeof node.value === "string") {
    return inferFirstStrongDirection(node.value);
  }
  if (!isRoot && node.type === "element") {
    const tagName = node.tagName?.toLowerCase();
    if (tagName && SKIPPED_DIRECTION_TAGS.has(tagName)) {
      return undefined;
    }
    const explicitDir = node.properties?.dir;
    if (explicitDir === "ltr" || explicitDir === "rtl" || explicitDir === "auto") {
      return undefined;
    }
    if (hasSkippedClass(node.properties)) {
      return undefined;
    }
  }
  if (!Array.isArray(node.children)) {
    return undefined;
  }
  for (const child of node.children) {
    const found = inferDirectionFromHast(child, false);
    if (found) {
      return found;
    }
  }
  return undefined;
}

function inferDirectionFromReactChildren(
  children: ReactNode,
): ResolvedTextDirection | undefined {
  let found: ResolvedTextDirection | undefined;
  Children.forEach(children, (child) => {
    if (found || child === null || child === undefined || typeof child === "boolean") {
      return;
    }
    if (typeof child === "string" || typeof child === "number") {
      found = inferFirstStrongDirection(String(child));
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
      found = inferDirectionFromReactChildren(child.props.children);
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
 * characters are present.
 */
export function resolveMarkdownContainerDirection(
  node: unknown,
  children: ReactNode,
): MarkdownDirection {
  const hast = node as HastLikeNode | undefined;
  if (hast && typeof hast === "object") {
    return inferDirectionFromHast(hast, true) ?? "auto";
  }
  return inferDirectionFromReactChildren(children) ?? "auto";
}
