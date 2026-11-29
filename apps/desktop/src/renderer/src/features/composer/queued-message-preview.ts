import { fromMarkdown } from "mdast-util-from-markdown";
import type { ThreadLinkRef } from "@pwragent/shared/contracts/thread-link";
import { clipQueuedDisplayText } from "@pwragent/shared/queued-display-text";
import { parseInstanceReferenceUrl } from "../../lib/instance-references";
import { parsePullRequestUrl } from "../../lib/pull-request-links";
import { parseSkillMentionParts } from "../../lib/skill-mentions";
import type { ResolvedThreadLink, ThreadLinkContextValue } from "../../lib/thread-links";
import {
  composerThreadLabel,
  readComposerThreadReference,
  resolveComposerThreadHref,
} from "./composer-thread-references";

export type QueuedPreviewNode =
  | { type: "text"; text: string }
  | { type: "skill"; label: string }
  | { type: "reference"; kind: "directory" | "instance" | "pr"; label: string }
  | {
      type: "thread";
      link: ResolvedThreadLink;
      destination: ThreadLinkRef;
      fallbackLabel: string;
    }
  | { type: "inlineCode"; text: string }
  | { type: "codeBlock"; lang?: string; preview: string; multiline: boolean }
  | { type: "quote"; children: QueuedPreviewNode[] };

type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  alt?: string;
  lang?: string | null;
  ordered?: boolean | null;
  start?: number | null;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: MarkdownNode[];
};

const BARE_THREAD_URL_RE = /(?<![\w/\\])pwragent:\/\/thread\/[^\s()<>[\]"'`]+/gi;
const TRUNCATED_MENTION_LINK_RE = /\[([@$][^\]\r\n]+)\]\([^)\r\n]*\u2026$/;
const MAY_HAVE_MARKDOWN_RE = /[[`*_>#~\\\r\n<]|pwragent:\/\/|^\s*(?:[-+*]|\d+\.)\s/i;

function collapseInlineWhitespace(value: string): string {
  return value.replace(/\s+/g, " ");
}

function extractNodePlainText(node: MarkdownNode): string {
  if (typeof node.value === "string") {
    return node.value;
  }
  if (node.type === "image") {
    return node.alt ?? "";
  }
  if (!node.children) {
    return "";
  }
  return node.children.map(extractNodePlainText).join("");
}

function parseTextSegment(
  segment: string,
  threadLinks: ThreadLinkContextValue | undefined,
): QueuedPreviewNode[] {
  if (!segment) {
    return [];
  }

  const out: QueuedPreviewNode[] = [];
  const pushPlainText = (raw: string): void => {
    const truncated = TRUNCATED_MENTION_LINK_RE.exec(raw);
    const body = truncated ? raw.slice(0, truncated.index) : raw;
    if (body) {
      if (threadLinks && /pwragent:\/\/thread\//i.test(body)) {
        let cursor = 0;
        for (const match of body.matchAll(BARE_THREAD_URL_RE)) {
          const index = match.index ?? 0;
          const href = match[0].replace(/[.,;!]+$/, "");
          const destination = resolveComposerThreadHref(href, threadLinks);
          if (!destination) {
            continue;
          }
          if (index > cursor) {
            out.push({ type: "text", text: collapseInlineWhitespace(body.slice(cursor, index)) });
          }
          out.push({
            type: "thread",
            link: destination.link,
            destination: destination.ref,
            fallbackLabel: "",
          });
          cursor = index + href.length;
        }
        if (cursor < body.length) {
          out.push({ type: "text", text: collapseInlineWhitespace(body.slice(cursor)) });
        }
      } else {
        out.push({ type: "text", text: collapseInlineWhitespace(body) });
      }
    }
    if (truncated) {
      const label = truncated[1] ?? "";
      if (label.startsWith("$")) {
        out.push({ type: "skill", label });
      } else if (label.startsWith("@")) {
        out.push({ type: "reference", kind: "directory", label });
      }
      out.push({ type: "text", text: "\u2026" });
    }
  };

  for (const part of parseSkillMentionParts(segment)) {
    if (part.type === "skill") {
      out.push({ type: "skill", label: part.label });
    } else if (part.type === "directory") {
      out.push({ type: "reference", kind: "directory", label: part.label });
    } else {
      pushPlainText(part.text);
    }
  }
  return out;
}

function normalizeNodes(nodes: QueuedPreviewNode[]): QueuedPreviewNode[] {
  const merged: QueuedPreviewNode[] = [];
  for (const node of nodes) {
    if (node.type === "text") {
      const collapsed = collapseInlineWhitespace(node.text);
      if (!collapsed) {
        continue;
      }
      const prev = merged[merged.length - 1];
      if (prev?.type === "text") {
        prev.text = collapseInlineWhitespace(prev.text + collapsed);
      } else {
        merged.push({ type: "text", text: collapsed });
      }
    } else if (node.type === "quote") {
      const children = normalizeNodes(node.children);
      if (children.length > 0) {
        merged.push({ type: "quote", children });
      }
    } else {
      merged.push(node);
    }
  }

  while (merged[0]?.type === "text") {
    const trimmed = merged[0].text.replace(/^\s+/, "");
    if (trimmed) {
      merged[0].text = trimmed;
      break;
    }
    merged.shift();
  }
  while (merged[merged.length - 1]?.type === "text") {
    const last = merged[merged.length - 1]!;
    if (last.type !== "text") {
      break;
    }
    const trimmed = last.text.replace(/\s+$/, "");
    if (trimmed) {
      last.text = trimmed;
      break;
    }
    merged.pop();
  }

  return merged;
}

function convertLinkNode(
  node: MarkdownNode,
  sourceText: string,
  threadLinks: ThreadLinkContextValue | undefined,
): QueuedPreviewNode[] {
  const href = node.url ?? "";
  const threadRef = readComposerThreadReference(node, sourceText, threadLinks);
  if (threadRef) {
    return [{
      type: "thread",
      link: threadRef.link,
      destination: threadRef.ref,
      fallbackLabel: threadRef.fallbackLabel,
    }];
  }

  const label = collapseInlineWhitespace(extractNodePlainText(node)).trim();
  const instanceId = parseInstanceReferenceUrl(href);
  if (instanceId) {
    const display = (label || instanceId).replace(/^@/, "");
    return [{ type: "reference", kind: "instance", label: `@${display}` }];
  }

  const pullRequest = parsePullRequestUrl(href);
  if (pullRequest) {
    return [{
      type: "reference",
      kind: "pr",
      label: label || `#${pullRequest.number}`,
    }];
  }

  if (label.startsWith("$") && label.length > 1) {
    return [{ type: "skill", label }];
  }

  if (label.startsWith("@") && label.length > 1) {
    return [{ type: "reference", kind: "directory", label }];
  }

  const childNodes = convertInlineChildren(node.children ?? [], sourceText, threadLinks);
  if (childNodes.length > 0) {
    return childNodes;
  }
  return href ? [{ type: "text", text: href }] : [];
}

function convertInlineChildren(
  children: MarkdownNode[],
  sourceText: string,
  threadLinks: ThreadLinkContextValue | undefined,
): QueuedPreviewNode[] {
  const out: QueuedPreviewNode[] = [];
  for (const child of children) {
    switch (child.type) {
      case "text":
        out.push(...parseTextSegment(child.value ?? "", threadLinks));
        break;
      case "inlineCode": {
        const text = collapseInlineWhitespace(child.value ?? "");
        if (text) {
          out.push({ type: "inlineCode", text });
        }
        break;
      }
      case "link":
        out.push(...convertLinkNode(child, sourceText, threadLinks));
        break;
      case "break":
        out.push({ type: "text", text: " " });
        break;
      case "image": {
        const alt = collapseInlineWhitespace(child.alt ?? "").trim();
        if (alt) {
          out.push({ type: "text", text: alt });
        }
        break;
      }
      case "html": {
        const raw = collapseInlineWhitespace(child.value ?? "").trim();
        if (raw) {
          out.push({ type: "text", text: raw });
        }
        break;
      }
      default:
        if (child.children) {
          out.push(...convertInlineChildren(child.children, sourceText, threadLinks));
        }
        break;
    }
  }
  return out;
}

function convertBlockChildren(
  children: MarkdownNode[],
  sourceText: string,
  threadLinks: ThreadLinkContextValue | undefined,
  insideQuote: boolean,
): QueuedPreviewNode[] {
  const blocks: QueuedPreviewNode[][] = [];

  for (const child of children) {
    let nodes: QueuedPreviewNode[] = [];
    switch (child.type) {
      case "paragraph":
      case "heading":
        nodes = normalizeNodes(
          convertInlineChildren(child.children ?? [], sourceText, threadLinks),
        );
        break;
      case "blockquote": {
        const quoteChildren = convertBlockChildren(
          child.children ?? [],
          sourceText,
          threadLinks,
          true,
        );
        if (quoteChildren.length > 0) {
          nodes = insideQuote
            ? quoteChildren
            : [{ type: "quote", children: quoteChildren }];
        }
        break;
      }
      case "code": {
        const lang = child.lang?.trim() || undefined;
        const lines = (child.value ?? "")
          .split(/\r?\n/)
          .map((line) => collapseInlineWhitespace(line).trim())
          .filter((line) => line.length > 0);
        nodes = [{
          type: "codeBlock",
          ...(lang ? { lang } : {}),
          preview: lines[0] ?? "",
          multiline: lines.length > 1,
        }];
        break;
      }
      case "list": {
        const start = typeof child.start === "number" ? child.start : 1;
        const items = child.children ?? [];
        const itemBlocks: QueuedPreviewNode[][] = [];
        items.forEach((item, index) => {
          const itemNodes = convertBlockChildren(
            item.children ?? [],
            sourceText,
            threadLinks,
            insideQuote,
          );
          if (itemNodes.length === 0) {
            return;
          }
          const marker = child.ordered ? `${start + index}. ` : "\u2022 ";
          itemBlocks.push([{ type: "text", text: marker }, ...itemNodes]);
        });
        itemBlocks.forEach((itemNodes, index) => {
          if (index > 0) {
            nodes.push({ type: "text", text: " " });
          }
          nodes.push(...itemNodes);
        });
        break;
      }
      case "html": {
        const raw = collapseInlineWhitespace(child.value ?? "").trim();
        if (raw) {
          nodes = [{ type: "text", text: raw }];
        }
        break;
      }
      case "thematicBreak":
        break;
      default:
        if (child.children) {
          nodes = convertBlockChildren(
            child.children,
            sourceText,
            threadLinks,
            insideQuote,
          );
        }
        break;
    }

    if (nodes.length > 0) {
      blocks.push(nodes);
    }
  }

  const flattened: QueuedPreviewNode[] = [];
  blocks.forEach((block, index) => {
    if (index > 0) {
      flattened.push({ type: "text", text: " " });
    }
    flattened.push(...block);
  });
  return normalizeNodes(flattened);
}

const PREVIEW_MAX_VISIBLE_CHARS = 240;

function hasUnclosedCodeFence(text: string): boolean {
  let openFence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trimStart();
    if (!openFence) {
      const open = /^(```+|~~~+)/.exec(trimmed);
      if (open) {
        openFence = open[1]![0]!.repeat(open[1]!.length);
      }
    } else if (trimmed.startsWith(openFence) && trimmed.slice(openFence.length).trim() === "") {
      openFence = undefined;
    }
  }
  return Boolean(openFence);
}

/**
 * Older owners could slice a mention link mid-URL (e.g. `[$foo](/a/b_c_d…`),
 * where underscores/asterisks inside the unclosed path would otherwise split
 * into Markdown emphasis nodes. Close that trailing destination before parsing.
 */
function repairTrailingTruncatedMentionLink(text: string): string {
  if (!text.endsWith("\u2026") || hasUnclosedCodeFence(text)) {
    return text;
  }
  const match = TRUNCATED_MENTION_LINK_RE.exec(text);
  if (!match) {
    return text;
  }
  const label = match[1] ?? "";
  return `${text.slice(0, match.index)}[${label}](truncated)\u2026`;
}

/**
 * Parse a queued message's raw Markdown text into compact, one-line preview
 * tokens (skills, project/instance/PR/thread references, inline code, fenced
 * code blocks, quote blocks, and clean prose).
 */
export function parseQueuedMessagePreview(
  text: string,
  threadLinks?: ThreadLinkContextValue,
): QueuedPreviewNode[] {
  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }
  const bounded = clipQueuedDisplayText(trimmed, {
    maxVisible: PREVIEW_MAX_VISIBLE_CHARS,
  });
  if (!MAY_HAVE_MARKDOWN_RE.test(bounded)) {
    return [{ type: "text", text: collapseInlineWhitespace(bounded) }];
  }
  const normalized = repairTrailingTruncatedMentionLink(bounded);
  const tree = fromMarkdown(normalized) as MarkdownNode;
  return convertBlockChildren(tree.children ?? [], normalized, threadLinks, false);
}

function flattenPreviewNodesToPlainText(nodes: readonly QueuedPreviewNode[]): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
          return node.text;
        case "skill":
          return node.label;
        case "reference":
          return node.label;
        case "thread":
          return `#${composerThreadLabel(node.link, node.fallbackLabel).replace(/^#/, "")}`;
        case "inlineCode":
          return node.text;
        case "codeBlock": {
          const code = node.preview
            ? `${node.preview}${node.multiline ? " \u2026" : ""}`
            : "code";
          return node.lang ? `${node.lang}: ${code}` : code;
        }
        case "quote":
          return flattenPreviewNodesToPlainText(node.children);
      }
    })
    .join("");
}

/** Plain-text summary for accessible labels (e.g. reorder handles) without raw Markdown syntax. */
export function formatQueuedMessagePreviewPlainText(
  text: string,
  threadLinks?: ThreadLinkContextValue,
): string {
  return collapseInlineWhitespace(
    flattenPreviewNodesToPlainText(parseQueuedMessagePreview(text, threadLinks)),
  ).trim();
}
