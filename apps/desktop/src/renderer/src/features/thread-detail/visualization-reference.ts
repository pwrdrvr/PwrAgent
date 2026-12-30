import { MAX_LINE, OPENAI, PORTABLE, parsePlacements, type VisualizationReference } from "../../../../shared/visualization-placements";
export { MAX_VISUALIZATION_FRAMES, type VisualizationReference } from "../../../../shared/visualization-placements";
import type { AssistantTextStream } from "../../lib/assistant-text-stream";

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
