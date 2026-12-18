/**
 * A run of text, or a path (any whitespace-free run holding a `/` or `\`)
 * cut into the pieces a line may end between.
 */
export type PathWrappingPiece =
  | { kind: "text"; text: string }
  | { kind: "path"; segments: string[] };

const PATH_TOKEN = /[^\s/\\]*[/\\]\S*/g;

function isSeparator(char: string): boolean {
  return char === "/" || char === "\\";
}

/**
 * Cut a path after each separator, so a line can end only at a directory
 * boundary. A run of separators stays with the name before it (`https://`),
 * and leading separators stay with the first name (`/Users/`), so no line
 * starts or ends on a bare slash.
 */
export function splitPathSegments(path: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let index = 0;
  while (index < path.length && isSeparator(path[index] ?? "")) index += 1;
  for (; index < path.length; index += 1) {
    const ended = isSeparator(path[index] ?? "") && !isSeparator(path[index + 1] ?? "/");
    if (ended) {
      segments.push(path.slice(start, index + 1));
      start = index + 1;
    }
  }
  if (start < path.length) segments.push(path.slice(start));
  return segments;
}

/**
 * Split text into plain runs and paths. Joining every piece back together
 * gives the input exactly: rendering changes where lines may break, never
 * what a reader or a screen reader gets.
 */
export function splitPathWrappingText(text: string): PathWrappingPiece[] {
  const pieces: PathWrappingPiece[] = [];
  let last = 0;
  for (const match of text.matchAll(PATH_TOKEN)) {
    const index = match.index ?? 0;
    if (index > last) pieces.push({ kind: "text", text: text.slice(last, index) });
    pieces.push({ kind: "path", segments: splitPathSegments(match[0]) });
    last = index + match[0].length;
  }
  if (last < text.length) pieces.push({ kind: "text", text: text.slice(last) });
  return pieces;
}
