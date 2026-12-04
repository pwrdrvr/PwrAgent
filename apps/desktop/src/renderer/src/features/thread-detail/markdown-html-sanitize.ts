import { isWindowsFilesystemPath } from "@pwragent/shared/path-display";
import type { Options } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema, type Options as SanitizeSchema } from "rehype-sanitize";
import { decodeMarkdownDestination } from "../../lib/directory-references";

type HastNode = {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

type MdastPosition = {
  start?: { line?: number; column?: number; offset?: number };
  end?: { line?: number; column?: number; offset?: number };
};

type MdastNode = {
  type: string;
  value?: string;
  position?: MdastPosition;
  data?: {
    hName?: string;
    hProperties?: Record<string, unknown>;
  };
  children?: MdastNode[];
};

const DETAILS_OPEN_BLOCK_RE =
  /^<details(\s[^>]*)?>\s*(?:<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary\s*>\s*)?$/i;
const DETAILS_CLOSE_BLOCK_RE = /^<\/details\s*>$/i;
const DETAILS_OPEN_TAG_RE = /<details(?:\s[^>]*)?>/gi;
const DETAILS_CLOSE_TAG_RE = /<\/details\s*>/gi;
const DETAILS_CONTAINER_PARENT_TYPES = new Set([
  "root",
  "blockquote",
  "listItem",
  "detailsBlock",
]);

const SAFE_TABLE_CELL_ALIGN_STYLE = /^text-align:\s*(?:left|center|right);?$/i;
const MAX_RAW_HTML_NODES = 500;
const MAX_RAW_HTML_CHARS = 16_384;
const CLOBBERED_ID_PROPERTIES = [
  "id",
  "name",
  "ariaDescribedBy",
  "ariaLabelledBy",
] as const;
const DOUBLE_CLOBBER_PREFIX = "user-content-user-content-";
const SINGLE_CLOBBER_PREFIX = "user-content-";
const FOOTNOTE_LABEL_ID = "footnote-label";
const PREFIXED_FOOTNOTE_LABEL_ID = SINGLE_CLOBBER_PREFIX + FOOTNOTE_LABEL_ID;
const HTML_TAG_NAME_PATTERN = /<\/?([a-zA-Z][a-zA-Z0-9:-]*)(?=[\s/>]|$)/g;
const HTML_COMMENT_PATTERN = /<!--/;

/**
 * GitHub-safe raw HTML tags from `rehype-sanitize`'s `defaultSchema` (excluding
 * `<input>`, which is only permitted when emitted by `remark-gfm` for task
 * lists, not raw HTML).
 */
const SAFE_RAW_HTML_TAGS = new Set(
  (defaultSchema.tagNames ?? [])
    .map((tag) => tag.toLowerCase())
    .filter((tag) => tag !== "input"),
);

/**
 * Active or dangerous HTML tags that must always be parsed and stripped by
 * `rehype-raw` + `rehype-sanitize` rather than preserved as literal text.
 */
const STRIPPED_DANGEROUS_HTML_TAGS = new Set([
  "applet",
  "base",
  "button",
  "embed",
  "form",
  "frame",
  "frameset",
  "iframe",
  "link",
  "math",
  "meta",
  "noscript",
  "object",
  "script",
  "select",
  "style",
  "svg",
  "template",
  "textarea",
]);

/**
 * Shared remark-rehype options for both `ReactMarkdown` and
 * `IncrementalMarkdown`.
 */
export const markdownRemarkRehypeOptions = {
  allowDangerousHtml: true,
} as const satisfies NonNullable<Options["remarkRehypeOptions"]>;

/**
 * GitHub-style HTML sanitization schema (`rehype-sanitize`'s `defaultSchema`),
 * extended only with attributes emitted by PwrAgent's remark plugins
 * (math classes for `rehype-katex`, table-profile data attributes, and GFM
 * table cell alignment) and PwrAgent's allowed URL schemes.
 *
 * Dangerous elements (`<script>`, `<iframe>`, `<style>`, `<object>`, `<embed>`,
 * `<form>`, `<base>`), event handlers (`on*`), arbitrary inline `style`, and
 * unsafe URL schemes (`javascript:`, `vbscript:`, `data:`) are stripped.
 */
export const markdownSanitizeSchema: SanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    code: [
      ...(defaultSchema.attributes?.code ?? []),
      ["className", /^language-./, "math", "math-inline", "math-display"],
    ],
    div: [
      ...(defaultSchema.attributes?.div ?? []),
      ["className", "math", "math-inline", "math-display"],
    ],
    span: [
      ...(defaultSchema.attributes?.span ?? []),
      ["className", "math", "math-inline", "math-display"],
    ],
    table: [
      ...(defaultSchema.attributes?.table ?? []),
      "data-table-cols",
      "data-table-rows",
      "data-pin-first-col",
      "dataTableCols",
      "dataTableRows",
      "dataPinFirstCol",
    ],
    td: [
      ...(defaultSchema.attributes?.td ?? []),
      "data-col-kind",
      "data-cell-math",
      "dataColKind",
      "dataCellMath",
      ["style", SAFE_TABLE_CELL_ALIGN_STYLE],
    ],
    th: [
      ...(defaultSchema.attributes?.th ?? []),
      "data-col-kind",
      "data-cell-math",
      "dataColKind",
      "dataCellMath",
      ["style", SAFE_TABLE_CELL_ALIGN_STYLE],
    ],
  },
  protocols: {
    ...defaultSchema.protocols,
    href: ["http", "https", "mailto", "file", "pwragent"],
    src: ["http", "https", "file"],
  },
};

function rawNodeNeedsHtmlParsing(value: string): boolean {
  if (HTML_COMMENT_PATTERN.test(value)) {
    return true;
  }
  HTML_TAG_NAME_PATTERN.lastIndex = 0;
  let match = HTML_TAG_NAME_PATTERN.exec(value);
  while (match) {
    const tag = match[1]?.toLowerCase();
    if (tag && (SAFE_RAW_HTML_TAGS.has(tag) || STRIPPED_DANGEROUS_HTML_TAGS.has(tag))) {
      return true;
    }
    match = HTML_TAG_NAME_PATTERN.exec(value);
  }
  return false;
}

/**
 * Preserve unknown/XML-like tags as literal text and normalize generated
 * footnotes before any raw HTML is parsed.
 */
function prepareMarkdownForHtmlSanitization(node: HastNode): void {
  if (node.type === "raw" && typeof node.value === "string") {
    if (!rawNodeNeedsHtmlParsing(node.value)) {
      node.type = "text";
    }
    return;
  }
  if (node.type === "element" && node.properties) {
    // A frozen block and the current suffix can take different HTML paths.
    // Use the sanitized label and section marker on both paths.
    if (node.tagName === "a" && node.properties.dataFootnoteRef === true) {
      node.properties.ariaDescribedBy = [PREFIXED_FOOTNOTE_LABEL_ID];
    } else if (node.tagName === "h2" && node.properties.id === FOOTNOTE_LABEL_ID) {
      node.properties.id = PREFIXED_FOOTNOTE_LABEL_ID;
    } else if (node.tagName === "section" && node.properties.dataFootnotes === true) {
      node.properties.dataFootnotes = "";
    }
  }
  if (!node.children) {
    return;
  }
  for (const child of node.children) {
    prepareMarkdownForHtmlSanitization(child);
  }
}

type RawHtmlBudget = {
  nodes: number;
  chars: number;
  exceeded: boolean;
};

function measureRawHtml(node: HastNode, budget: RawHtmlBudget): void {
  if (budget.exceeded) {
    return;
  }
  if (node.type === "raw") {
    budget.nodes += 1;
    budget.chars += typeof node.value === "string" ? node.value.length : 0;
    if (budget.nodes > MAX_RAW_HTML_NODES || budget.chars > MAX_RAW_HTML_CHARS) {
      budget.exceeded = true;
    }
    return;
  }
  if (!node.children) {
    return;
  }
  for (const child of node.children) {
    measureRawHtml(child, budget);
    if (budget.exceeded) {
      return;
    }
  }
}

function convertRawNodesToText(node: HastNode): void {
  if (node.type === "raw" && typeof node.value === "string") {
    node.type = "text";
    return;
  }
  if (!node.children) {
    return;
  }
  for (const child of node.children) {
    convertRawNodesToText(child);
  }
}

/**
 * Enforce the raw HTML budget independently per top-level block so
 * `IncrementalMarkdown` prefix/suffix splicing produces the exact same output
 * as a full `ReactMarkdown` parse. Any single top-level block exceeding the
 * budget falls back to literal text; returns `true` when at least one `raw`
 * node remains for `rehype-raw` + `rehype-sanitize`.
 */
function enforcePerBlockRawHtmlBudget(tree: HastNode): boolean {
  const blocks = tree.children ?? [tree];
  let hasRaw = false;
  for (const block of blocks) {
    const budget: RawHtmlBudget = { nodes: 0, chars: 0, exceeded: false };
    measureRawHtml(block, budget);
    if (budget.exceeded) {
      convertRawNodesToText(block);
    } else if (budget.nodes > 0) {
      hasRaw = true;
    }
  }
  return hasRaw;
}

function normalizeWindowsUrlProperty(
  properties: Record<string, unknown> | undefined,
  key: "href" | "src",
): void {
  if (!properties) {
    return;
  }
  const value = properties[key];
  if (typeof value !== "string") {
    return;
  }
  const trimmed = value.trim();
  if (isWindowsFilesystemPath(decodeMarkdownDestination(trimmed))) {
    properties[key] = `file://${trimmed}`;
  }
}

/**
 * Convert bare Windows filesystem paths (`C:/...`, `C:%5C...`) on links and
 * images to `file://` URLs before `rehype-sanitize` runs so the drive letter is
 * not mistaken for a disallowed URL scheme.
 */
function normalizeWindowsFileUrls(node: HastNode): void {
  if (node.type === "element") {
    if (node.tagName === "a") {
      normalizeWindowsUrlProperty(node.properties, "href");
    } else if (node.tagName === "img") {
      normalizeWindowsUrlProperty(node.properties, "src");
    }
  }
  if (node.children) {
    for (const child of node.children) {
      normalizeWindowsFileUrls(child);
    }
  }
}

function collapseDoubleClobberValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value.startsWith(DOUBLE_CLOBBER_PREFIX)
      ? `${SINGLE_CLOBBER_PREFIX}${value.slice(DOUBLE_CLOBBER_PREFIX.length)}`
      : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => collapseDoubleClobberValue(item));
  }
  return value;
}

/**
 * Markdown's footnote ids and label references already have the clobber prefix.
 * Collapse the duplicate prefix added by `rehype-sanitize` so they still match.
 */
function collapseDoubleClobberPrefixes(node: HastNode): void {
  if (node.type === "element" && node.properties) {
    for (const key of CLOBBERED_ID_PROPERTIES) {
      if (key in node.properties) {
        node.properties[key] = collapseDoubleClobberValue(node.properties[key]);
      }
    }
  }
  if (node.children) {
    for (const child of node.children) {
      collapseDoubleClobberPrefixes(child);
    }
  }
}

/**
 * Parse embedded raw HTML with `rehype-raw` and sanitize the resulting tree
 * with GitHub's allowlist schema. Unknown/custom XML tags stay literal text,
 * and messages without recognized HTML (or exceeding the raw HTML budget) skip
 * both passes so `node.position` metadata and parse performance stay untouched.
 */
function rehypeSanitizedRawHtml() {
  const rawTransform = rehypeRaw();
  const sanitizeTransform = rehypeSanitize(markdownSanitizeSchema);
  return (tree: HastNode, file: unknown) => {
    prepareMarkdownForHtmlSanitization(tree);
    if (!enforcePerBlockRawHtmlBudget(tree)) {
      return tree;
    }
    const parsed = rawTransform(tree as never, file as never) as HastNode;
    normalizeWindowsFileUrls(parsed);
    const sanitized = sanitizeTransform(parsed as never) as HastNode;
    collapseDoubleClobberPrefixes(sanitized);
    return sanitized;
  };
}

function hasOpenBooleanAttribute(rawAttributes: string | undefined): boolean {
  if (!rawAttributes) {
    return false;
  }
  const stripped = rawAttributes.replace(/"[^"]*"|'[^']*'/g, '""');
  return /(?:^|\s)open(?=\s|=|$)/i.test(stripped);
}

function foldDetailsChildren(children: MdastNode[]): MdastNode[] {
  const result: MdastNode[] = [];
  for (let index = 0; index < children.length; index += 1) {
    const node = children[index]!;
    if (node.type === "html" && typeof node.value === "string") {
      const openMatch = DETAILS_OPEN_BLOCK_RE.exec(node.value.trim());
      if (openMatch) {
        let depth = 1;
        let closeIndex = -1;
        for (let scan = index + 1; scan < children.length; scan += 1) {
          const candidate = children[scan]!;
          if (candidate.type !== "html" || typeof candidate.value !== "string") {
            continue;
          }
          const opens = candidate.value.match(DETAILS_OPEN_TAG_RE)?.length ?? 0;
          const closes = candidate.value.match(DETAILS_CLOSE_TAG_RE)?.length ?? 0;
          depth += opens - closes;
          if (depth === 0) {
            if (DETAILS_CLOSE_BLOCK_RE.test(candidate.value.trim())) {
              closeIndex = scan;
            }
            break;
          }
        }
        if (closeIndex > index) {
          const closeNode = children[closeIndex]!;
          const innerChildren = foldDetailsChildren(children.slice(index + 1, closeIndex));
          const detailsChildren: MdastNode[] = [];
          const summaryContent = openMatch[2];
          if (summaryContent !== undefined) {
            const needsRawSummary = summaryContent.includes("<") || summaryContent.includes("&");
            detailsChildren.push({
              type: "paragraph",
              data: { hName: "summary" },
              children: [
                needsRawSummary
                  ? { type: "html", value: summaryContent }
                  : { type: "text", value: summaryContent },
              ],
            });
          }
          detailsChildren.push(...innerChildren);
          result.push({
            type: "detailsBlock",
            position: node.position?.start && closeNode.position?.end
              ? { start: node.position.start, end: closeNode.position.end }
              : node.position,
            data: {
              hName: "details",
              hProperties: hasOpenBooleanAttribute(openMatch[1]) ? { open: true } : {},
            },
            children: detailsChildren,
          });
          index = closeIndex;
          continue;
        }
      }
    }
    if (node.children && DETAILS_CONTAINER_PARENT_TYPES.has(node.type)) {
      node.children = foldDetailsChildren(node.children);
    }
    result.push(node);
  }
  return result;
}

/**
 * Group balanced multi-block `<details>...</details>` HTML nodes into a single
 * MDAST container node before `remark-rehype`. This keeps a 1-to-1 top-level
 * alignment between MDAST and HAST so `@ai-markdown/engine`'s incremental
 * prefix freeze stays O(n) while streaming documents with `<details>` blocks,
 * and avoids running `parse5` (`rehype-raw`) on pure `<details>` + Markdown
 * bodies.
 */
export function remarkDetailsBlocks() {
  return (tree: MdastNode) => {
    if (tree.children) {
      tree.children = foldDetailsChildren(tree.children);
    }
  };
}

/**
 * Base rehype chain that parses embedded raw HTML and sanitizes the tree
 * before `rehype-katex` or JSX rendering runs.
 */
export const markdownHtmlRehypePlugins: NonNullable<Options["rehypePlugins"]> = [
  rehypeSanitizedRawHtml,
];
