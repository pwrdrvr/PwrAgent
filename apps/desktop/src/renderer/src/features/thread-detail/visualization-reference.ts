import { fromMarkdown } from "mdast-util-from-markdown";

const OPENAI = "\ue200visualize\ue202";
const PORTABLE = "::visualize";
const MAX_LINE = 8192;
const MAX_FRAMES = 4;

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

/** Only top-level prose lines can place a chart. Parse the original Markdown
 * so escapes in JSON survive, and quoted, fenced and inline examples stay text. */
export function visualizationLines(text: string, lines: string[], streaming: boolean) {
  const references = new Map<number, VisualizationReference>();
  if (!text.includes("\ue200") && !text.includes(PORTABLE)
    && !(streaming && PORTABLE.startsWith(lines.at(-1)?.trim() || " "))) return references;
  let frames = 0;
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
        if (ref) references.set(i, ref.kind === "file" && ++frames > MAX_FRAMES ? { kind: "limit" } : ref);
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
