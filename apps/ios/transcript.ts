import { connectAuthor, connectOrigin } from "../../packages/federation/src/connect";

import { forgeLink, type OpenReview } from "./forge-links";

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
  let remaining = 256;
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
    const token = /`([^`]+)`|(!?)\[([^[\]]{0,512})\]\(([^\s()]{1,2048})\)|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|\b_([^_]+)_\b|\bhttps:\/\/[^\s<>"'`]+/gi;
    let start = 0;
    for (const match of line.matchAll(token)) {
      const [source, code, image, label, target, strong, bold, emphasis, italic] = match;
      if (match.index > start) literal(parent, line.slice(start, match.index));
      if (code) append(parent, "code", code);
      else if (image) append(parent, "span", (label || "Image") + " · Preview unavailable").className = "image-fallback";
      else if (target) link(parent, target, label, source);
      else if (strong || bold) append(parent, "strong", strong || bold);
      else if (emphasis || italic) append(parent, "em", emphasis || italic);
      else {
        let end = source.length;
        while (end && ".,;:!?])".includes(source[end - 1])) end--;
        const raw = source.slice(0, end);
        link(parent, raw, undefined, raw);
        if (raw !== source) literal(parent, source.slice(raw.length));
      }
      start = match.index + source.length;
    }
    if (start < line.length) literal(parent, line.slice(start));
  }

  let list: HTMLOListElement | HTMLUListElement | undefined;
  let paragraph: HTMLParagraphElement | undefined;
  let fence: string | undefined;
  let lines: string[] = [];
  function codeBlock() {
    const pre = append(body, "pre");
    pre.tabIndex = 0;
    append(pre, "code", lines.join("\n"));
    lines = [];
    fence = undefined;
  }
  try {
    for (const line of text.split(/\r?\n/)) {
      if (fence) {
        const marker = line.trim();
        if (marker.startsWith(fence) && /^(`+|~+)$/.test(marker)) codeBlock();
        else lines.push(line);
        continue;
      }
      const block = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      const heading = /^ {0,3}(#{1,6})\s+(.+)/.exec(line);
      const item = /^ {0,3}(?:[-+*]|(\d{1,9})[.)])\s+(.+)/.exec(line);
      if (!item) list = undefined;
      if (block || heading || item || !line.trim()) paragraph = undefined;
      if (block) fence = block[1];
      else if (heading) {
        const tag = (["h1", "h2", "h3", "h4", "h5", "h6"] as const)[heading[1].length - 1];
        inline(append(body, tag), heading[2]);
      } else if (item) {
        if (item[1]) {
          if (list?.localName !== "ol") {
            const ordered = append(body, "ol");
            ordered.start = Number(item[1]);
            list = ordered;
          }
        } else if (list?.localName !== "ul") list = append(body, "ul");
        inline(append(list, "li"), item[2]);
      } else if (line.trim()) {
        if (paragraph) append(paragraph, "br");
        else paragraph = append(body, "p");
        inline(paragraph, line);
      }
    }
    if (fence) codeBlock();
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
    summary.append(author, text.trim().split("\n", 1)[0].slice(0, 100));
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
