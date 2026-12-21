import { connectAuthor, connectOrigin } from "../../packages/federation/src/connect";

import { forgeLink, type OpenReview } from "./forge-links";

type Alignment = "left" | "center" | "right";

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

// The phone receives text, not trusted HTML or an attachment capability.
// Limit parsing and node creation per item. Preserve the entire source on overflow.
function markdown(text: string, openReview: OpenReview) {
  const body = document.createElement("div");
  body.className = "message-body";
  if (text.length > 32768) {
    body.textContent = text;
    return body;
  }
  // Count literal fragments and elements, including rejected link tokens.
  // Sized so realistic multi-column tables and structured replies render fully
  // while keeping adversarial input strictly bounded.
  let remaining = 1200;
  function append<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, value?: string) {
    if (--remaining < 0) throw new RangeError("Message element limit");
    const node = document.createElement(tag);
    if (value !== undefined) node.textContent = value;
    parent.append(node);
    return node;
  }

  function literal(parent: HTMLElement, value: string) {
    if (--remaining < 0) throw new RangeError("Message fragment limit");
    parent.append(value);
  }

  function link(parent: HTMLElement, raw: string, label: string | undefined, source: string) {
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
    literal(parent, source);
  }

  function inline(parent: HTMLElement, line: string) {
    // Single-line delimiters with bounded lookahead. Unfinished input remains
    // literal until the owner's next snapshot closes the delimiter.
    const token = /``([^`]+(?:`[^`]+)*)``|`([^`]+)`|(!?)\[([^[\]]{0,512})\]\(([^\s()]{1,2048})\)|\*\*\*([^*]+)\*\*\*|\*\*([^*]+)\*\*|__([^_]+)__|~~([^~]+)~~|\*([^*]+)\*|\b_([^_]+)_\b|\bhttps:\/\/[^\s<>"'`]+/gi;
    let start = 0;
    for (const match of line.matchAll(token)) {
      const [source, code2, code1, image, label, target, strongEm, strong, bold, strike, emphasis, italic] = match;
      if (match.index > start) literal(parent, line.slice(start, match.index));
      const code = code2 ?? code1;
      if (code !== undefined) append(parent, "code", code);
      else if (image) append(parent, "span", (label || "Image") + " · Preview unavailable").className = "image-fallback";
      else if (target) link(parent, target, label, source);
      else if (strongEm) {
        const em = append(append(parent, "strong"), "em");
        literal(em, strongEm);
      } else if (strong || bold) append(parent, "strong", strong || bold);
      else if (strike) append(parent, "del", strike);
      else if (emphasis || italic) append(parent, "em", emphasis || italic);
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

  function renderBlocks(container: HTMLElement, sourceLines: string[], depth: number) {
    type ListFrame = { indent: number; kind: "ul" | "ol"; node: HTMLOListElement | HTMLUListElement; lastItem?: HTMLLIElement };
    const listStack: ListFrame[] = [];
    let paragraph: HTMLParagraphElement | undefined;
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
      listStack.length = 0;
    }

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

      const block = /^ {0,3}(`{3,}|~{3,})[ \t]*([A-Za-z0-9_+#.-]{0,32})/.exec(line);
      if (block) {
        clearLists();
        paragraph = undefined;
        const marker = block[1]!;
        fence = { char: marker[0]!, length: marker.length, lang: (block[2] ?? "").trim() };
        continue;
      }

      if (!line.trim()) {
        clearLists();
        paragraph = undefined;
        continue;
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

      const item = /^( *)(?:[-+*]|(\d{1,9})[.)])\s+(.+)/.exec(line);
      if (item) {
        paragraph = undefined;
        const indent = Math.min(item[1]!.length, 12);
        const kind: "ol" | "ul" = item[2] ? "ol" : "ul";
        const startNum = item[2] ? Number(item[2]) : 1;
        while (listStack.length > 1 && indent < listStack[listStack.length - 1]!.indent) {
          listStack.pop();
        }
        const top = listStack[listStack.length - 1];
        if (!top) {
          const node = append(container, kind);
          if (kind === "ol" && startNum !== 1) (node as HTMLOListElement).start = startNum;
          listStack.push({ indent, kind, node });
        } else if (indent >= top.indent + 2 && top.lastItem && listStack.length < 4) {
          const node = append(top.lastItem, kind);
          if (kind === "ol" && startNum !== 1) (node as HTMLOListElement).start = startNum;
          listStack.push({ indent, kind, node });
        } else if (top.kind !== kind) {
          const parent = listStack.length > 1 ? listStack[listStack.length - 2]!.lastItem! : container;
          listStack.pop();
          const node = append(parent, kind);
          if (kind === "ol" && startNum !== 1) (node as HTMLOListElement).start = startNum;
          listStack.push({ indent, kind, node });
        }
        const active = listStack[listStack.length - 1]!;
        const li = append(active.node, "li");
        active.lastItem = li;
        const task = /^\[([ xX])\]\s+(.*)/.exec(item[3]!);
        if (task && kind === "ul") {
          const checked = task[1]!.toLowerCase() === "x";
          li.className = checked ? "task-item checked" : "task-item";
          const box = append(li, "span", checked ? "☑" : "☐");
          box.className = "task-box";
          box.setAttribute("aria-label", checked ? "Completed" : "Not completed");
          inline(li, task[2]!);
        } else {
          inline(li, item[3]!);
        }
        continue;
      }

      clearLists();
      if (paragraph) append(paragraph, "br");
      else paragraph = append(container, "p");
      inline(paragraph, line);
    }

    if (fence) flushCodeBlock();
  }

  try {
    renderBlocks(body, text.split(/\r?\n/), 0);
  } catch (error) {
    if (remaining >= 0) throw error;
    body.textContent = text;
  }
  return body;
}

export function messageArticle(role: string, origin: unknown, text: string, latest: boolean, openReview: OpenReview) {
  const article = document.createElement("article");
  const author = document.createElement("small");
  author.textContent = (latest ? "Latest answer · " : "") + connectAuthor(role, origin);
  article.classList.toggle("latest-answer", latest);
  if (connectOrigin(origin) === "automation") {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.append(author, text.trim().split("\n", 1)[0]!.slice(0, 100));
    details.append(summary);
    // Do not parse hidden automation reports until they are requested.
    details.addEventListener("toggle", () => {
      if (details.open && !summary.nextSibling) details.append(markdown(text, openReview));
    });
    article.append(details);
  } else {
    article.classList.toggle("user", role === "user");
    article.append(author, markdown(text, openReview));
  }
  return article;
}
