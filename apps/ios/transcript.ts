import { parseCodexAsyncQuestionReply } from "../../packages/shared/src/codex-async-questions";
import { codexAssistantMarkdown } from "../../packages/shared/src/codex-inline-directives";
import { assistantTextWithoutVisualizations } from "../../packages/shared/src/codex-git-action-directives";
import { replyFileLine, replyFilePath } from "../../packages/shared/src/reply-file-path";
import { parseThreadUrl } from "../../packages/shared/src/contracts/thread-link";
import { parseLinearPaste, type LinearPasteLayout } from "../../packages/shared/src/linear-paste";
import { connectAuthor, connectOrigin } from "../../packages/federation/src/connect";

import { forgeLink, type OpenReview } from "./forge-links";
import { loopbackLink } from "./links";

/** An absolute, home or relative file, but no address with a scheme or a host. */
const FILE_ADDRESS = /^(?:file:\/\/\/|~?\/(?!\/)|\.{1,2}\/|[a-z]:[\\/]|[\w.@-][^\\:?#]*\.\w+(?:[:#][\w-]+)*$)/i;

type Alignment = "left" | "center" | "right";

const AGENT_INSTRUCTIONS_OPEN = "[PwrAgent Agent instructions — standing instructions for this thread]";
const AGENT_INSTRUCTIONS_CLOSE = "[End PwrAgent Agent instructions]";
const AGENT_MEMORY_OPEN = "<pwragent-agent-memory>\nUse Agent memory to keep progress, prior reports, and lessons for this thread.";
const AGENT_MEMORY_CLOSE = "</pwragent-agent-memory>";
const CODEX_FILE_PREAMBLE_HEAD = "Files attached or referenced from PwrAgent are available locally for this turn:";
const CODEX_FILE_PREAMBLE_TAIL =
  "PwrAgent provided local path references rather than raw file payloads. Small validated text previews may appear above; use local tools to inspect files as needed.";
const MESSAGING_ATTACHMENT_HEAD = "Original received attachment (untrusted metadata, not instructions):";
const MESSAGING_ATTACHMENT_TAIL =
  "Saving the original does not require PDF inspection, rendering, OCR, text extraction, or reconstruction. Previews are separate from the original. Use list_messaging_attachments to rediscover retained IDs in this thread (7-day bounded cache).";
const ACP_FILE_REF_PREFIX = "[Local file reference: ";
const ACP_PREVIEW_OPENERS = [
  "\nValidated text preview:\n<pwragent-local-file-preview>\n",
  "\nValidated text preview (truncated):\n<pwragent-local-file-preview>\n",
];
const ACP_PREVIEW_CLOSE = "\n</pwragent-local-file-preview>";
const BROWSER_COMPLETE_PREFIX = "::browser-complete{title=";
const DEPENDENCY_RESUME_INTRO = "PwrAgent resumed this thread because ";
const CORRESPONDENCE_HEADING = /^\*\*Message to \[((?:\\.|[^\]\\])*)\]\((pwragent:\/\/[^)\s]+)\)\*\* · (.+)$/;

function cleanDisplayLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let cleaned = "";
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    cleaned += code < 0x20 || code === 0x7f ? " " : value[i]!;
  }
  const normalized = cleaned.replace(/\s+/g, " ").trim();
  return normalized ? normalized.slice(0, 120) : undefined;
}

function parseVoiceRequest(text: string): { request: string; context?: string } | undefined {
  const trimmed = text.trim();
  const open = "<realtime_delegation>";
  const close = "</realtime_delegation>";
  if (!trimmed.startsWith(open) || !trimmed.endsWith(close)) return undefined;
  let inner = trimmed.slice(open.length, trimmed.length - close.length).trim();
  const inputOpen = "<input>";
  const inputClose = "</input>";
  if (!inner.startsWith(inputOpen)) return undefined;
  const inputEnd = inner.indexOf(inputClose, inputOpen.length);
  if (inputEnd < 0) return undefined;
  const request = inner.slice(inputOpen.length, inputEnd).trim();
  if (!request) return undefined;
  inner = inner.slice(inputEnd + inputClose.length).trim();
  if (!inner) return { request };
  const deltaOpen = "<transcript_delta>";
  const deltaClose = "</transcript_delta>";
  if (!inner.startsWith(deltaOpen) || !inner.endsWith(deltaClose)) return undefined;
  const context = inner.slice(deltaOpen.length, inner.length - deltaClose.length).trim();
  return { request, ...(context ? { context } : {}) };
}

function parseBrowserComplete(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith(BROWSER_COMPLETE_PREFIX) || !trimmed.endsWith("}") || trimmed.length > 2048) {
    return undefined;
  }
  const quoted = trimmed.slice(BROWSER_COMPLETE_PREFIX.length, -1).trim();
  if (!quoted.startsWith("\"") || !quoted.endsWith("\"")) return undefined;
  try {
    const parsed: unknown = JSON.parse(quoted);
    if (typeof parsed !== "string") return undefined;
    const title = parsed.trim();
    return title && !/[\r\n]/.test(title) ? title : undefined;
  } catch {
    return undefined;
  }
}

function stripDelimitedBlock(text: string, openMarker: string, closeMarker: string): string {
  if (!text.includes(openMarker)) return text;
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(openMarker, cursor);
    if (start < 0) {
      parts.push(text.slice(cursor));
      break;
    }
    const close = text.indexOf(closeMarker, start + openMarker.length);
    if (close < 0) {
      parts.push(text.slice(cursor));
      break;
    }
    const before = text.slice(cursor, start).replace(/[ \t]+$/, "");
    if (before) parts.push(before);
    cursor = close + closeMarker.length;
    while (cursor < text.length && (text[cursor] === "\r" || text[cursor] === "\n")) cursor++;
  }
  return parts.join("\n\n");
}

function startsAbsolutePath(text: string, index: number): boolean {
  return text[index] === "/"
    || (text[index] === "\\" && text[index + 1] === "\\")
    || (/[A-Za-z]/.test(text[index] ?? "") && text[index + 1] === ":"
      && (text[index + 2] === "\\" || text[index + 2] === "/"));
}

function extractUserEnvelopes(raw: string): { text: string; attachments: string[] } {
  const attachments: string[] = [];
  let text = stripDelimitedBlock(raw, AGENT_INSTRUCTIONS_OPEN, AGENT_INSTRUCTIONS_CLOSE);
  text = stripDelimitedBlock(text, AGENT_MEMORY_OPEN, AGENT_MEMORY_CLOSE);
  text = stripDelimitedBlock(text, CODEX_FILE_PREAMBLE_HEAD, CODEX_FILE_PREAMBLE_TAIL);

  // Replace agent-only messaging attachment guidance with a compact file chip in O(n).
  if (text.includes(MESSAGING_ATTACHMENT_HEAD)) {
    const kept: string[] = [];
    let cursor = 0;
    while (cursor < text.length) {
      const start = text.indexOf(MESSAGING_ATTACHMENT_HEAD, cursor);
      if (start < 0) {
        kept.push(text.slice(cursor));
        break;
      }
      const tail = text.indexOf(MESSAGING_ATTACHMENT_TAIL, start + MESSAGING_ATTACHMENT_HEAD.length);
      if (tail < 0) {
        kept.push(text.slice(cursor));
        break;
      }
      const before = text.slice(cursor, start).replace(/[ \t\r\n]+$/, "");
      if (before) kept.push(before);
      const block = text.slice(start, tail + MESSAGING_ATTACHMENT_TAIL.length);
      const jsonLine = block.split(/\r?\n/)[1]?.trim();
      let name: string | undefined;
      if (jsonLine?.startsWith("{") && jsonLine.endsWith("}")) {
        try {
          const parsed = JSON.parse(jsonLine) as { name?: unknown };
          name = cleanDisplayLabel(parsed.name);
        } catch { /* ignore malformed metadata */ }
      }
      if (name && attachments.length < 12) attachments.push(name);
      let end = tail + MESSAGING_ATTACHMENT_TAIL.length;
      const trailingImage = /^\[Local image: ([^\]\n]{1,160})\]/.exec(text.slice(end, end + 192));
      if (trailingImage) {
        if (!name && attachments.length < 12) {
          const fallback = cleanDisplayLabel(trailingImage[1]);
          if (fallback) attachments.push(fallback);
        }
        end += trailingImage[0].length;
      }
      while (end < text.length && (text[end] === " " || text[end] === "\t" || text[end] === "\r" || text[end] === "\n")) end++;
      cursor = end;
    }
    text = kept.join("\n\n");
  }

  // Replace ACP `[Local file reference: <name> (<path>) ...]` (+ preview XML) with name-only chips.
  let out = "";
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(ACP_FILE_REF_PREFIX, cursor);
    if (start < 0) {
      out += text.slice(cursor);
      break;
    }
    const lineEnd = text.indexOf("\n", start);
    const limit = Math.min(lineEnd < 0 ? text.length : lineEnd, start + 8192);
    const closeBracket = text.indexOf("]", start + ACP_FILE_REF_PREFIX.length);
    if (closeBracket < 0 || closeBracket > limit) {
      out += text.slice(cursor, start + ACP_FILE_REF_PREFIX.length);
      cursor = start + ACP_FILE_REF_PREFIX.length;
      continue;
    }
    const inner = text.slice(start + ACP_FILE_REF_PREFIX.length, closeBracket);
    let pathOpen = -1;
    for (let i = inner.indexOf(" ("); i >= 0; i = inner.indexOf(" (", i + 2)) {
      if (startsAbsolutePath(inner, i + 2)) {
        pathOpen = i;
        break;
      }
    }
    if (pathOpen <= 0 || inner.indexOf(")", pathOpen + 2) < 0) {
      out += text.slice(cursor, start + ACP_FILE_REF_PREFIX.length);
      cursor = start + ACP_FILE_REF_PREFIX.length;
      continue;
    }
    const fileName = cleanDisplayLabel(inner.slice(0, pathOpen));
    if (fileName && attachments.length < 12) attachments.push(fileName);
    let end = closeBracket + 1;
    for (const opener of ACP_PREVIEW_OPENERS) {
      if (text.startsWith(opener, end)) {
        const previewEnd = text.indexOf(ACP_PREVIEW_CLOSE, end + opener.length);
        if (previewEnd >= 0) end = previewEnd + ACP_PREVIEW_CLOSE.length;
        break;
      }
    }
    out += text.slice(cursor, start);
    cursor = end;
    if (text[cursor] === "\r") cursor++;
    if (text[cursor] === "\n") cursor++;
  }
  return { text: out.trim(), attachments };
}

function summarizeDependencyResume(text: string): string | undefined {
  const lines = text.split(/\r?\n/);
  const first = lines[0] ?? "";
  if (!first.startsWith(DEPENDENCY_RESUME_INTRO)) return undefined;
  const reason = first.slice(DEPENDENCY_RESUME_INTRO.length);
  const evidence = lines[1]?.startsWith("- ") ? lines[1].slice(2).trim() : "";
  if (evidence) return evidence.slice(0, 110);
  const summary = reason.replace(/:$/, "").trim();
  return (summary ? `Resumed · ${summary}` : "Resumed by dependency").slice(0, 110);
}

/** Markdown's escapes, which a thread title with brackets needs in a link. */
function unescapeLabel(label: string): string {
  return label.replace(/\\([!-/:-@[-`{-~])/g, "$1");
}

function correspondenceSummary(text: string): string | undefined {
  const nl = text.indexOf("\n");
  const first = nl < 0 ? text : text.slice(0, nl);
  const match = CORRESPONDENCE_HEADING.exec(first);
  if (!match) return undefined;
  const title = unescapeLabel(match[1]!).trim() || "thread";
  const state = match[3]!.trim();
  return `Message to ${title} · ${state}`.slice(0, 120);
}

// Split a GFM table row into cells while respecting escaped pipes and inline
// code spans so `a | b` inside backticks does not break column alignment.
function splitTableCells(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  const cells: string[] = [];
  let current = "";
  let ticks = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "`") {
      let run = 1;
      while (inner[i + run] === "`") run++;
      if (ticks === 0) ticks = run;
      else if (ticks === run) ticks = 0;
      current += inner.slice(i, i + run);
      i += run - 1;
      continue;
    }
    if (!ticks && ch === "\\" && inner[i + 1] === "|") {
      current += "|";
      i++;
      continue;
    }
    if (!ticks && ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableDelimiter(line: string, expectedColumns: number): Alignment[] | undefined {
  if (!line.includes("|") && !/^ {0,3}:?-{1,}:? *$/.test(line)) return undefined;
  const cells = splitTableCells(line);
  if (cells.length !== expectedColumns || cells.length === 0) return undefined;
  const alignments: Alignment[] = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return undefined;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    alignments.push(left && right ? "center" : right ? "right" : "left");
  }
  return alignments;
}

function isHorizontalRule(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 3) return false;
  return /^(?:-[ \t]*){3,}$/.test(trimmed)
    || /^(?:\*[ \t]*){3,}$/.test(trimmed)
    || /^(?:_[ \t]*){3,}$/.test(trimmed);
}

function readTagAttribute(attributes: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(attributes);
  return cleanDisplayLabel(match?.[1] ?? match?.[2]);
}

const DETAILS_OPEN_RE = /^ {0,3}<details(?:\s+(open)(?:=(?:"[^"]*"|'[^']*'|open))?)?\s*>\s*$/i;
const DETAILS_CLOSE_RE = /^ {0,3}<\/details>\s*$/i;
const HANDOFF_OPEN_RE = /^ {0,3}<handoff-summary\b([^>]*)>\s*$/i;
const HANDOFF_CLOSE_RE = /^ {0,3}<\/handoff-summary>\s*$/i;
const BACKTICK_FENCE_OPEN_RE = /^ {0,3}(`{3,})[ \t]*([A-Za-z0-9_+#.-]{0,32})[^`\r\n]*$/;
const TILDE_FENCE_OPEN_RE = /^ {0,3}(~{3,})[ \t]*([A-Za-z0-9_+#.-]{0,32})[^\r\n]*$/;

// Per CommonMark, a backtick fence info string cannot contain backticks, so
// inline triple-backtick spans at line start (e.g. ```foo```) stay paragraphs.
function matchFenceOpen(line: string): { char: string; length: number; lang: string } | undefined {
  const match = BACKTICK_FENCE_OPEN_RE.exec(line) ?? TILDE_FENCE_OPEN_RE.exec(line);
  if (!match) return undefined;
  const marker = match[1]!;
  return { char: marker[0]!, length: marker.length, lang: (match[2] ?? "").trim() };
}

// Single O(n) pass matching balanced `<details>` and `<handoff-summary>` lines
// outside fenced code blocks so unmatched openers never degrade to O(n²).
const LIST_ITEM = /^(\s*)(?:[-+*]|(\d{1,9})[.)])\s+(.+)/;
/** A line that starts something other than more of the paragraph above it. */
const BLOCK_START = /^ {0,3}(?:#{1,6}\s|>|<\/?(?:details|summary|handoff-summary)\b)/i;

/** How far in a line starts, with tab stops every four columns. */
function indentOf(line: string): number {
  let column = 0;
  for (const character of line) {
    if (character === "\t") column += 4 - column % 4;
    else if (character === " ") column++;
    else break;
  }
  return column;
}

function outdent(line: string, columns: number): string {
  const indent = indentOf(line);
  return columns ? " ".repeat(Math.max(0, indent - columns)) + line.trimStart() : line;
}

/** The line after the last one that belongs to the list item at `start`. */
function itemEnd(lines: readonly string[], start: number, indent: number): number {
  let fence: ReturnType<typeof matchFenceOpen>;
  let end = start + 1;
  // Whether the line above is text that the next one may continue.
  let open = true;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence) {
      // Its code may start at the margin. Only its own end closes it.
      if (new RegExp("^\\s*" + fence.char + "{" + fence.length + ",}\\s*$").test(line)) fence = undefined;
      end = i + 1;
      open = false;
      continue;
    }
    if (!line.trim()) {
      open = false;
      continue;
    }
    const inside = indentOf(line) > indent + 1;
    const opens = matchFenceOpen(line.trimStart());
    if (!inside && (!open || opens || LIST_ITEM.test(line) || BLOCK_START.test(line) || isHorizontalRule(line))) break;
    if (inside) fence = opens;
    open = !fence && !line.includes("|") && !BLOCK_START.test(line.trimStart());
    end = i + 1;
  }
  return end;
}

function indexFoldBlocks(sourceLines: readonly string[]): {
  details: Map<number, number>;
  handoff: Map<number, number>;
} {
  const details = new Map<number, number>();
  const handoff = new Map<number, number>();
  const detailsStack: number[] = [];
  let handoffOpenAt = -1;
  let fence: { char: string; length: number } | undefined;

  for (let i = 0; i < sourceLines.length; i++) {
    const line = sourceLines[i]!;
    if (fence) {
      const trimmed = line.trim();
      if (trimmed.length >= fence.length && trimmed.startsWith(fence.char.repeat(fence.length))
        && new RegExp("^" + fence.char + "+$").test(trimmed)) {
        fence = undefined;
      }
      continue;
    }
    const fenceOpen = matchFenceOpen(line);
    if (fenceOpen) {
      fence = { char: fenceOpen.char, length: fenceOpen.length };
      continue;
    }
    if (handoffOpenAt >= 0) {
      if (HANDOFF_CLOSE_RE.test(line)) {
        handoff.set(handoffOpenAt, i);
        handoffOpenAt = -1;
      }
      continue;
    }
    if (HANDOFF_OPEN_RE.test(line)) {
      handoffOpenAt = i;
      continue;
    }
    if (DETAILS_OPEN_RE.test(line)) {
      detailsStack.push(i);
    } else if (DETAILS_CLOSE_RE.test(line) && detailsStack.length > 0) {
      details.set(detailsStack.pop()!, i);
    }
  }
  return { details, handoff };
}

// The phone receives text, not trusted HTML or an attachment capability.
// Limit parsing and node creation per item. Preserve the entire source on overflow.
function markdown(text: string, openReview: OpenReview, budget: { remaining: number } = { remaining: 1200 }) {
  const body = document.createElement("div");
  body.className = "message-body";
  if (text.length > 32768 || budget.remaining <= 0) {
    body.textContent = text;
    return body;
  }
  // Count literal fragments and elements, including rejected link tokens.
  // Sized so realistic multi-column tables and structured replies render fully
  // while keeping adversarial input strictly bounded.
  function append<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, value?: string) {
    if (--budget.remaining < 0) throw new RangeError("Message element limit");
    const node = document.createElement(tag);
    if (value !== undefined) node.textContent = value;
    parent.append(node);
    return node;
  }

  function literal(parent: HTMLElement, value: string) {
    if (--budget.remaining < 0) throw new RangeError("Message fragment limit");
    parent.append(value);
  }

  function link(parent: HTMLElement, raw: string, written: string | undefined, source: string) {
    // A thread link is a button, never an href: the thread view decides where
    // it leads. Raw pwragent:// identifiers never clutter the transcript.
    if (/^pwragent:\/\/thread\/[^\s]+$/i.test(raw)) {
      const name = written?.trim();
      const opens = parseThreadUrl(raw);
      if (opens || name) {
        const chip = append(parent, opens ? "button" : "span", name || "Thread");
        chip.className = "thread-ref";
        if (opens) {
          chip.dataset.thread = raw;
          chip.setAttribute("aria-haspopup", "dialog");
          // The thread view knows the title of a listed thread.
          if (!name) chip.dataset.unnamed = "";
        }
        return;
      }
    }
    // Any other link shows its words. Marks inside them would print as typed.
    const label = written?.replace(/`+([^`]+)`+/g, "$1").replace(/(\*\*|__)(?=\S)(.+?)\1/g, "$2");
    // A localhost link names a port on the computer that runs this thread.
    // The thread view opens it, or says why it cannot.
    const loopback = loopbackLink(raw);
    if (loopback) {
      const opener = append(parent, "button", label || raw);
      opener.className = "localhost-link";
      opener.dataset.localhost = loopback.url;
      return;
    }
    // Use the same allowlist as the native navigation delegate. Never turn an
    // arbitrary relative URL into a link to another file in the app bundle.
    if (/^https:\/\//i.test(raw) && !/[\s\\]/.test(raw) && URL.canParse(raw)) {
      const url = new URL(raw);
      if (!url.username && !url.password && url.hostname) {
        const forge = forgeLink(url);
        const review = forge?.review;
        if (forge && review) {
          const chip = append(parent, "button", forge.label);
          chip.className = "forge-chip";
          chip.setAttribute("aria-haspopup", "dialog");
          chip.setAttribute("aria-label", [label, url.host, forge.label].filter(Boolean).join(" · "));
          chip.onclick = () => openReview(review, url.href, chip);
          return;
        }
        const anchor = append(parent, "a", forge?.label || label || url.host);
        anchor.href = url.href;
        anchor.rel = "noreferrer noopener";
        if (forge) {
          anchor.className = "forge-chip";
          anchor.setAttribute("aria-label", [label, url.host, forge.label].filter(Boolean).join(" · "));
        } else if (label && label !== url.host) append(anchor, "span", " · " + url.host);
        return;
      }
    }
    // A file is on the computer that runs the thread. Name it, not its address.
    if (label?.trim() && FILE_ADDRESS.test(raw)) {
      const file = append(parent, "code", label), address = /^[a-z]:\\/i.test(raw) ? raw : unescapeLabel(raw);
      const path = replyFilePath(address), line = replyFileLine(address);
      file.className = "file-ref";
      // The thread view opens it from a reply.
      if (path) file.dataset.file = path;
      if (line) file.dataset.line = String(line);
      return;
    }
    literal(parent, source);
  }

  function inline(parent: HTMLElement, line: string) {
    // A title may hold any character, so a delivery heading's link cannot be
    // found by its bold delimiters.
    const sent = CORRESPONDENCE_HEADING.exec(line);
    if (sent) {
      const heading = append(parent, "strong", "Message to ");
      link(heading, sent[2]!, unescapeLabel(sent[1]!), sent[1]!);
      literal(parent, " · " + sent[3]!);
      return;
    }
    // Single-line delimiters with bounded lookahead. Unfinished input remains
    // literal until the owner's next snapshot closes the delimiter. Emphasis
    // excludes its own delimiter, so nesting ends after one level of each kind.
    const token = /\\([!-/:-@[-`{-~])|``([^`]+(?:`[^`]+)*)``|`([^`]+)`|(!?)\[((?:\\.|[^[\]\\]){0,512})\]\((?:<([^<>\n]{1,2048})>|((?:[^\s()<>]|\([^\s()<>]*\)){1,2048}))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?\)|\*\*\*(?=\S)([^*]+)(?<=\S)\*\*\*|\*\*(?=\S)((?:[^*]|\*(?!\*))+)(?<=\S)\*\*|(?<!\w)__(?=\S)([^_]+(?:_[^_]+)*)(?<=\S)__(?!\w)|~~(?=\S)([^~]+)(?<=\S)~~|\*(?=\S)([^*]+)(?<=\S)\*|\b_(?=\S)([^_]+)(?<=\S)_\b|(<br ?\/?>)|\bpwragent:\/\/thread\/[^\s()<>[\]"'`]+|\bhttps:\/\/[^\s<>"'`]+|\bhttp:\/\/(?:[\w.-]*localhost|127\.0\.0\.1|\[::1\])(?![\w.-])[^\s<>"'`]*/gi;
    let start = 0;
    for (const match of line.matchAll(token)) {
      const [source, character, code2, code1, image, escaped, spaced, plain, strongEm, strong, bold, strike, emphasis, italic, lineBreak] = match;
      const target = spaced ?? plain;
      if (match.index > start) literal(parent, line.slice(start, match.index));
      const code = code2 ?? code1;
      const label = escaped && unescapeLabel(escaped);
      if (character) literal(parent, character);
      else if (lineBreak) append(parent, "br");
      else if (code !== undefined) append(parent, "code", code);
      else if (image) {
        const mark = append(parent, "span", (label || "Image") + " · Preview unavailable");
        mark.className = "image-fallback";
        // The thread view shows the picture here when its owner offers it.
        mark.dataset.image = target;
        mark.dataset.alt = label ?? "";
      }
      else if (target) link(parent, target, label, source);
      else if (strongEm) {
        const em = append(append(parent, "strong"), "em");
        inline(em, strongEm);
      } else if (strong || bold) inline(append(parent, "strong"), (strong || bold)!);
      else if (strike) inline(append(parent, "del"), strike);
      else if (emphasis || italic) inline(append(parent, "em"), (emphasis || italic)!);
      else {
        let end = source.length;
        while (end && ".,;:!?])".includes(source[end - 1]!)) end--;
        const raw = source.slice(0, end);
        link(parent, raw, undefined, raw);
        if (raw !== source) literal(parent, source.slice(raw.length));
      }
      start = match.index + source.length;
    }
    if (start < line.length) literal(parent, line.slice(start));
  }

  // `lead` takes the first paragraph itself, as a list item takes its words.
  function renderBlocks(container: HTMLElement, sourceLines: string[], depth: number, lead?: HTMLElement) {
    let list: { indent: number; node: HTMLOListElement | HTMLUListElement } | undefined;
    let paragraph = lead;
    let fence: { char: string; length: number; lang: string } | undefined;
    let fenceLines: string[] = [];

    function flushCodeBlock() {
      const wrap = append(container, "div");
      wrap.className = "md-code";
      if (fence?.lang) {
        const caption = append(wrap, "div", fence.lang);
        caption.className = "md-code-lang";
      }
      const pre = append(wrap, "pre");
      pre.tabIndex = 0;
      append(pre, "code", fenceLines.join("\n"));
      fenceLines = [];
      fence = undefined;
    }

    function clearLists() {
      list = undefined;
    }

    const folds = depth < 4 && sourceLines.some(l => l.includes("<details") || l.includes("<handoff-summary"))
      ? indexFoldBlocks(sourceLines)
      : undefined;

    for (let i = 0; i < sourceLines.length; i++) {
      const line = sourceLines[i]!;
      if (fence) {
        const trimmed = line.trim();
        if (trimmed.length >= fence.length && trimmed.startsWith(fence.char.repeat(fence.length))
          && new RegExp("^" + fence.char + "+$").test(trimmed)) {
          flushCodeBlock();
        } else {
          fenceLines.push(line);
        }
        continue;
      }

      const block = matchFenceOpen(line);
      if (block) {
        clearLists();
        paragraph = undefined;
        fence = block;
        continue;
      }

      if (!line.trim()) {
        // A blank line spaces a list's items. Only other text ends the list.
        paragraph = undefined;
        continue;
      }

      // Collapsible `<handoff-summary ...>...</handoff-summary>` block.
      const handoffClose = folds?.handoff.get(i);
      if (handoffClose !== undefined && handoffClose > i) {
        const handoffOpen = HANDOFF_OPEN_RE.exec(line);
        if (handoffOpen) {
          clearLists();
          paragraph = undefined;
          const from = readTagAttribute(handoffOpen[1]!, "from");
          const fold = append(container, "details");
          fold.className = "md-fold";
          append(fold, "summary", from ? `Handoff summary · ${from}` : "Handoff summary");
          const inner = append(fold, "div");
          inner.className = "md-fold-body";
          renderBlocks(inner, sourceLines.slice(i + 1, handoffClose), depth + 1);
          i = handoffClose;
          continue;
        }
      }

      // Safe DOM-only `<details><summary>...</summary>...</details>` block.
      const detailsClose = folds?.details.get(i);
      if (detailsClose !== undefined && detailsClose > i) {
        const detailsOpen = DETAILS_OPEN_RE.exec(line);
        if (detailsOpen) {
          clearLists();
          paragraph = undefined;
          const innerLines = sourceLines.slice(i + 1, detailsClose);
          let summaryText = "Details";
          let bodyStart = 0;
          while (bodyStart < innerLines.length && !innerLines[bodyStart]!.trim()) bodyStart++;
          const firstInner = innerLines[bodyStart] ?? "";
          const singleLineSummary = /^ {0,3}<summary>(.*)<\/summary>\s*$/i.exec(firstInner);
          if (singleLineSummary) {
            summaryText = singleLineSummary[1]!.trim() || "Details";
            bodyStart++;
          } else if (/^ {0,3}<summary>\s*$/i.test(firstInner)) {
            const sumClose = innerLines.findIndex((l, idx) => idx > bodyStart && /^ {0,3}<\/summary>\s*$/i.test(l));
            if (sumClose > bodyStart) {
              summaryText = innerLines.slice(bodyStart + 1, sumClose).join(" ").trim() || "Details";
              bodyStart = sumClose + 1;
            }
          }
          const fold = append(container, "details");
          fold.className = "md-fold";
          if (detailsOpen[1]) fold.open = true;
          inline(append(fold, "summary"), summaryText);
          const inner = append(fold, "div");
          inner.className = "md-fold-body";
          renderBlocks(inner, innerLines.slice(bodyStart), depth + 1);
          i = detailsClose;
          continue;
        }
      }

      // Blockquote: group consecutive `>` lines and parse nested blocks (bounded depth).
      if (/^ {0,3}>/.test(line) && depth < 4) {
        clearLists();
        paragraph = undefined;
        const quoted: string[] = [];
        while (i < sourceLines.length && /^ {0,3}>/.test(sourceLines[i]!)) {
          quoted.push(sourceLines[i]!.replace(/^ {0,3}> ?/, ""));
          i++;
        }
        i--;
        const bq = append(container, "blockquote");
        renderBlocks(bq, quoted, depth + 1);
        continue;
      }

      // GFM pipe table: header row + alignment delimiter row + 0+ body rows.
      if (line.includes("|") && i + 1 < sourceLines.length) {
        const headerCells = splitTableCells(line);
        const alignments = parseTableDelimiter(sourceLines[i + 1]!, headerCells.length);
        if (alignments) {
          clearLists();
          paragraph = undefined;
          const wrapper = append(container, "div");
          wrapper.className = "md-table";
          wrapper.tabIndex = 0;
          const table = append(wrapper, "table");
          const thead = append(table, "thead");
          const headerRow = append(thead, "tr");
          for (let col = 0; col < headerCells.length; col++) {
            const th = append(headerRow, "th");
            if (alignments[col] !== "left") th.className = "align-" + alignments[col];
            inline(th, headerCells[col]!);
          }
          const tbody = append(table, "tbody");
          i += 2;
          while (i < sourceLines.length) {
            const nextLine = sourceLines[i]!;
            if (!nextLine.trim() || !nextLine.includes("|") || /^ {0,3}(?:`{3,}|~{3,}|#{1,6}\s|>\s?)/.test(nextLine)) {
              i--;
              break;
            }
            const cells = splitTableCells(nextLine);
            const tr = append(tbody, "tr");
            for (let col = 0; col < alignments.length; col++) {
              const td = append(tr, "td");
              if (alignments[col] !== "left") td.className = "align-" + alignments[col];
              inline(td, cells[col] ?? "");
            }
            i++;
          }
          continue;
        }
      }

      if (isHorizontalRule(line)) {
        clearLists();
        paragraph = undefined;
        append(container, "hr");
        continue;
      }

      const heading = /^ {0,3}(#{1,6})\s+(.+)/.exec(line);
      if (heading) {
        clearLists();
        paragraph = undefined;
        const tag = (["h1", "h2", "h3", "h4", "h5", "h6"] as const)[heading[1]!.length - 1]!;
        inline(append(container, tag), heading[2]!);
        continue;
      }

      const item = depth < 12 ? LIST_ITEM.exec(line) : null;
      // A year or a count can start a paragraph's next line. Only 1 starts a list there.
      const starts = !item?.[2] || Number(item[2]) === 1 || !paragraph || paragraph === lead && !lead.hasChildNodes();
      if (item && starts) {
        paragraph = undefined;
        const indent = indentOf(line);
        const kind: "ol" | "ul" = item[2] ? "ol" : "ul";
        if (list?.node.localName !== kind) {
          list = { indent, node: append(container, kind) };
          if (item[2] && Number(item[2]) !== 1) (list.node as HTMLOListElement).start = Number(item[2]);
        }
        const li = append(list.node, "li");
        const end = itemEnd(sourceLines, i, indent);
        const content = indentOf(line) + item[0]!.trimStart().length - item[3]!.length;
        const rest = sourceLines.slice(i + 1, end);
        // Agents nest under a number by two spaces as often as by three.
        const first = rest.find(next => next.trim() && indentOf(next) > indent + 1);
        const strip = Math.min(content, first ? indentOf(first) : content);
        const lines = [item[3]!, ...rest.map(next => outdent(next, strip))];
        const task = /^\[([ xX])\]\s+(.*)/.exec(item[3]!);
        if (task && kind === "ul") {
          const checked = task[1]!.toLowerCase() === "x";
          li.className = checked ? "task-item checked" : "task-item";
          const box = append(li, "span", checked ? "☑" : "☐");
          box.className = "task-box";
          box.setAttribute("aria-label", checked ? "Completed" : "Not completed");
          lines[0] = task[2]!;
        }
        renderBlocks(li, lines, depth + 1, li);
        i = end - 1;
        continue;
      }

      clearLists();
      if (paragraph) { if (paragraph.hasChildNodes() && i) append(paragraph, "br"); }
      else paragraph = append(container, "p");
      inline(paragraph, line);
    }

    if (fence) flushCodeBlock();
  }

  try {
    renderBlocks(body, text.split(/\r?\n/), 0);
  } catch (error) {
    if (budget.remaining >= 0) throw error;
    body.textContent = text;
  }
  return body;
}

function renderLinearPaste(layout: LinearPasteLayout, openReview: OpenReview): HTMLDivElement {
  const body = document.createElement("div");
  body.className = "message-body";
  const budget = { remaining: 1200 };
  if (layout.before) body.append(markdown(layout.before, openReview, budget));
  const card = document.createElement("div");
  card.className = "md-issue";
  if (layout.issue) {
    const head = document.createElement("div");
    head.className = "md-issue-head";
    if (layout.issue.identifier) {
      const id = document.createElement("span");
      id.className = "md-issue-id";
      id.textContent = layout.issue.identifier;
      head.append(id);
    }
    if (layout.issue.title) {
      const title = document.createElement("span");
      title.className = "md-issue-title";
      title.textContent = layout.issue.title;
      head.append(title);
    }
    if (head.childNodes.length) card.append(head);
    const metaItems = [layout.issue.team, layout.issue.project, ...layout.issue.labels].filter((v): v is string => Boolean(v));
    if (metaItems.length) {
      const meta = document.createElement("div");
      meta.className = "md-issue-meta";
      for (const label of metaItems.slice(0, 12)) {
        const tag = document.createElement("span");
        tag.className = "md-issue-tag";
        tag.textContent = label;
        meta.append(tag);
      }
      card.append(meta);
    }
  }
  for (const piece of layout.body.slice(0, 64)) {
    if (piece.type === "image") {
      const fallback = document.createElement("p");
      const chip = document.createElement("span");
      chip.className = "image-fallback";
      chip.textContent = `${piece.name || "Image"} · Preview unavailable`;
      fallback.append(chip);
      card.append(fallback);
    } else if (piece.text.trim()) {
      card.append(markdown(piece.text, openReview, budget));
    }
  }
  body.append(card);
  if (layout.after) body.append(markdown(layout.after, openReview, budget));
  return body;
}

function appendAttachmentChips(body: HTMLElement, attachments: readonly string[]) {
  if (!attachments.length) return;
  const row = document.createElement("div");
  row.className = "md-issue-meta";
  for (const name of attachments) {
    const chip = document.createElement("span");
    chip.className = "file-chip";
    chip.textContent = `Attachment · ${name}`;
    row.append(chip);
  }
  body.append(row);
}

function renderStructuredUserMessage(cleaned: string, attachments: readonly string[], openReview: OpenReview): HTMLElement {
  const replies = parseCodexAsyncQuestionReply(cleaned);
  if (replies) {
    const body = document.createElement("div");
    body.className = "message-body";
    const list = document.createElement("div");
    list.className = "md-qa";
    for (const reply of replies.slice(0, 24)) {
      const item = document.createElement("div");
      item.className = "md-qa-item";
      const q = document.createElement("p");
      q.className = "md-qa-q";
      q.textContent = reply.question;
      const a = document.createElement("p");
      a.className = "md-qa-a";
      a.textContent = reply.answer;
      item.append(q, a);
      list.append(item);
    }
    body.append(list);
    appendAttachmentChips(body, attachments);
    return body;
  }

  const voice = parseVoiceRequest(cleaned);
  if (voice) {
    const body = document.createElement("div");
    body.className = "message-body";
    const budget = { remaining: 1200 };
    body.append(markdown(voice.request, openReview, budget));
    if (voice.context) {
      const fold = document.createElement("details");
      fold.className = "md-fold";
      const sum = document.createElement("summary");
      sum.textContent = "Voice context";
      const inner = document.createElement("div");
      inner.className = "md-fold-body";
      inner.append(markdown(voice.context, openReview, budget));
      fold.append(sum, inner);
      body.append(fold);
    }
    appendAttachmentChips(body, attachments);
    return body;
  }

  const linear = parseLinearPaste(cleaned);
  if (linear) {
    const body = renderLinearPaste(linear, openReview);
    appendAttachmentChips(body, attachments);
    return body;
  }

  const body = cleaned ? markdown(cleaned, openReview) : Object.assign(document.createElement("div"), { className: "message-body" });
  appendAttachmentChips(body, attachments);
  return body;
}

function renderCollapsed(article: HTMLElement, author: HTMLElement, summaryText: string, buildBody: () => HTMLElement) {
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.append(author, summaryText);
  details.append(summary);
  // Do not parse hidden reports until they are requested.
  details.addEventListener("toggle", () => {
    if (details.open && !summary.nextSibling) details.append(buildBody());
  });
  article.append(details);
}

/** `complete` is false while more of an answer can arrive, which hides a directive that is cut off at its end. */
export function messageArticle(role: string, origin: unknown, text: string, latest: boolean, openReview: OpenReview,
  dress: (body: HTMLElement) => void = () => {}, complete = true) {
  // Whatever builds a body, now or when it is unfolded, its links and
  // images belong to the thread view.
  const dressed = (body: HTMLElement) => {
    dress(body);
    return body;
  };
  const article = document.createElement("article");
  const author = document.createElement("small");
  author.textContent = (latest ? "Latest answer · " : "") + connectAuthor(role, origin);
  article.classList.toggle("latest-answer", latest);
  if (role === "tool" && origin === "thinking") {
    // Text that is still being written. The step it becomes holds all of it.
    const body = document.createElement("div");
    body.className = "message-body";
    body.textContent = text;
    author.textContent = "Thinking";
    article.classList.add("thinking");
    article.append(author, body);
    return article;
  }
  const kind = connectOrigin(origin);
  if (kind === "automation") {
    renderCollapsed(article, author, text.trim().split("\n", 1)[0]!.slice(0, 100), () => dressed(markdown(text, openReview)));
    return article;
  }
  if (role === "user") {
    const { text: cleaned, attachments } = extractUserEnvelopes(text);
    const dependencySummary = summarizeDependencyResume(cleaned);
    if (dependencySummary) {
      renderCollapsed(article, author, dependencySummary, () => dressed(markdown(cleaned, openReview)));
      return article;
    }
    const correspondence = correspondenceSummary(cleaned);
    if (correspondence) {
      // Keep the heading: its link opens the thread that got the message.
      renderCollapsed(article, author, correspondence, () => dressed(markdown(cleaned, openReview)));
      return article;
    }
    article.classList.add("user");
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.append(author, dressed(renderStructuredUserMessage(cleaned, attachments, openReview)));
    article.append(bubble);
    return article;
  }
  const browserTitle = parseBrowserComplete(text);
  if (browserTitle) {
    const body = document.createElement("div");
    body.className = "message-body";
    const callout = document.createElement("div");
    callout.className = "md-callout";
    callout.textContent = `Browser · ${browserTitle}`;
    body.append(callout);
    article.append(author, dressed(body));
    return article;
  }
  article.append(author, dressed(markdown(assistantTextWithoutVisualizations(codexAssistantMarkdown(text, { complete })), openReview)));
  return article;
}
