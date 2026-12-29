import { fromMarkdown } from "mdast-util-from-markdown";
import type { AssistantTextStream } from "../../lib/assistant-text-stream";

const OPENAI = "\ue200visualize\ue202";
const PORTABLE = "::visualize";
const MAX_LINE = 8192;
export const MAX_VISUALIZATION_FRAMES = 4;

export type VisualizationReference =
  | { kind: "file"; path: string; title: string; wide: boolean }
  | { kind: "pending" | "invalid" | "limit" };

function parseLine(line: string, streaming: boolean): VisualizationReference | undefined {
  if (streaming && line && (OPENAI.startsWith(line) || PORTABLE.startsWith(line))) {
    return { kind: "pending" };
  }
  const native = line.startsWith(OPENAI);
  if (line === PORTABLE || line === OPENAI) return { kind: "invalid" };
  if (!native && !line.startsWith(PORTABLE + "{")) return undefined;
  if (line.length > MAX_LINE) return { kind: "invalid" };
  if (!line.endsWith(native ? "\ue201" : "}")) {
    return { kind: streaming ? "pending" : "invalid" };
  }
  try {
    const payload: unknown = JSON.parse(native ? line.slice(OPENAI.length, -1) : line.slice(PORTABLE.length));
    if (payload && typeof payload === "object" && "path" in payload && typeof payload.path === "string") {
      const { path } = payload;
      if (/^(?:\/(?!\/)|[A-Za-z]:[\\/])/.test(path) && /\.html$/i.test(path)
        && !/\p{Cc}/u.test(path) && !path.split(/[\\/]/).includes("..")) {
        const title = "title" in payload && typeof payload.title === "string"
          ? payload.title.replace(/\s+/g, " ").trim()
          : "";
        return {
          kind: "file",
          path,
          title: title.slice(0, 120) || path.split(/[\\/]/).at(-1)!,
          wide: "mode" in payload && payload.mode === "wide",
        };
      }
    }
  } catch {
    // A complete but malformed directive should never become a file read.
  }
  return { kind: "invalid" };
}

type Placements = ReadonlyMap<number, VisualizationReference>;
const empty: Placements = new Map();
const settled = new WeakMap<AssistantTextStream["lineage"], {
  revision: number;
  length: number;
  pending: boolean;
  openParagraph: boolean;
  underline: boolean;
  placements: Placements;
}>();

// Only the delta assembler guarantees an immutable prefix. Never reuse an
// index across a snapshot, fork, or a rewrite by the Markdown preprocessors.
export function visualizationLines(
  text: string, lines: readonly string[], streaming: boolean, stream?: AssistantTextStream,
): Placements {
  const live = streaming && stream?.source === text ? stream : undefined;
  const prior = live && settled.get(live.lineage);
  const previous = live && prior && prior.revision <= live.revision ? prior : undefined;
  if (previous?.length === text.length) return previous.placements;
  const start = previous?.length ?? 0;
  const tail = lines.at(-1) ?? "";
  const partial = streaming && tail.length <= PORTABLE.length + 3 && PORTABLE.startsWith(tail.trimStart() || " ");
  // Plain bytes in an unfinished JSON string cannot close the reference.
  // A delimiter or Markdown punctuation must be checked by the real parser.
  if (live && previous?.pending && tail.length <= MAX_LINE && /^[\w ./-]+$/.test(text.slice(start))) {
    settled.set(live.lineage, { ...previous, length: text.length, revision: live.revision });
    return previous.placements;
  }
  // Prose on the next line cannot change an earlier placement. A closing
  // code span, link or HTML tag, or a setext underline, can change it.
  const delta = text.slice(start);
  const reconsider = previous?.openParagraph && (previous.underline
    || /[\x60\]>]/.test(delta) || /(?:^|\n)[ \t]*[=-]/.test(delta));
  const fresh = reconsider || previous?.pending || partial || text.includes("\ue200", start)
    || text.includes(PORTABLE, Math.max(0, start - PORTABLE.length + 1));
  const placements = fresh ? parsePlacements(text, lines, streaming) : previous?.placements ?? empty;
  // A blank line ends the paragraph. Until then a later delimiter can
  // still turn a candidate into literal code, a heading, or ordinary text.
  if (live) {
    const pending = placements.get(lines.length - 1)?.kind === "pending"
      && /^ {0,3}(?:\ue200visualize\ue202|::visualize)\{/.test(tail);
    const suffix = text.slice(Math.max(0, start - PORTABLE.length + 1));
    const last = Math.max(suffix.lastIndexOf("\ue200"), suffix.lastIndexOf(PORTABLE));
    const afterMarker = last >= 0 ? suffix.slice(last) : delta;
    const completeLine = (last >= 0 || previous?.pending) && afterMarker.includes("\n");
    if (!partial && (!fresh || pending || completeLine || (last < 0 && !previous?.pending && previous?.openParagraph))) {
      const openParagraph = Boolean((completeLine || previous?.openParagraph)
        && !/\n[ \t\r]*\n/.test(last >= 0 ? afterMarker : text.slice(Math.max(0, start - 1))));
      const underline = Boolean(openParagraph && fresh && /^ {0,3}(?:=+|-+)[ \t]*$/.test(tail));
      settled.set(live.lineage, {
        revision: live.revision, length: text.length, placements, pending, openParagraph, underline,
      });
    } else if (previous?.pending) {
      settled.delete(live.lineage);
    }
  }
  return placements;
}

/** Only top-level prose lines can place a chart. Parse the original Markdown
 * so escapes in JSON survive, and quoted, fenced and inline examples stay text. */
function parsePlacements(text: string, lines: readonly string[], streaming: boolean) {
  const references = new Map<number, VisualizationReference>();
  for (const block of fromMarkdown(text).children) {
    if (block.type !== "paragraph" || !block.position) continue;
    for (const child of block.children) {
      if (child.type !== "text" || !child.position) continue;
      const { start, end } = child.position;
      for (let i = start.line - 1; i < end.line; i += 1) {
        const raw = lines[i] ?? "";
        if (i === start.line - 1 && (start.column > 4 || raw.slice(0, start.column - 1).trim())) continue;
        if (!/^ {0,3}(?:\ue200|:)/.test(raw)) continue;
        const ref = parseLine(raw.trim(), streaming && i === lines.length - 1);
        if (ref) references.set(i, ref);
      }
    }
  }
  return references;
}

/** Give copied replies a usable Markdown link without leaking control tokens. */
export function visualizationCopyText(text: string): string {
  if (!text.includes(OPENAI) && !text.includes(PORTABLE)) return text;
  const lines = text.split("\n");
  for (const [index, ref] of visualizationLines(text, lines, false)) {
    if (ref.kind !== "file") {
      lines[index] = "Visualization unavailable";
      continue;
    }
    const label = ref.title.replace(/[\\[\]]/g, "\\$&");
    const href = ref.path.replace(/\\/g, "/").replace(/[\s<>%#?]/g, encodeURIComponent);
    lines[index] = `[${label}](<${href}>)`;
  }
  return lines.join("\n");
}
