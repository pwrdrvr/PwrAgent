import { createScanner, type JSONScanner } from "jsonc-parser";
import { isAbsolutePath } from "./path-display";
import type { AppServerReviewFinding } from "./contracts/normalized-app-server";

type Cursor = { text: string; scanner: JSONScanner };

// Use original source delimiters. The scanner consumes quoted strings (including
// escaped quotes) as single tokens, so braces in a finding body are just text.
function next(cursor: Cursor): string {
  cursor.scanner.scan();
  const { scanner, text } = cursor;
  const start = scanner.getTokenOffset();
  if (!scanner.getTokenLength()) return "";
  const token = text.charAt(start);
  if (!scanner.getTokenError()) return token;
  // JSON.parse rejects a malformed scalar later. Keep scanning only when
  // the token's end is known; an escaped quote at EOF does not close a string.
  if (/[-0-9]/.test(token)) return token;
  const end = scanner.getPosition() - 1;
  if (token !== '"' || end <= start || text[end] !== '"') return "";
  let i = end - 1;
  while (text[i] === "\\") i--;
  return (end - 1 - i) % 2 === 0 ? token : "";
}

/** Consume one value up to its actual closing delimiter, without inventing one. */
function endOfValue(cursor: Cursor, first: string): boolean {
  if (first !== "{" && first !== "[") return !!first && !",]}:".includes(first);
  const closers = [first === "{" ? "}" : "]"];
  while (closers.length) {
    const token = next(cursor);
    if (!token) return false;
    if (token === "{" || token === "[") closers.push(token === "{" ? "}" : "]");
    if (token === "}" || token === "]") {
      const expected = closers.pop();
      if (token !== expected) return false;
    }
  }
  return true;
}

/** Locate a direct property only; stop when member boundaries are ambiguous. */
function member(text: string, name: string): Cursor | undefined {
  const cursor = { text, scanner: createScanner(text, true) };
  if (next(cursor) !== "{") return undefined;
  while (next(cursor) === '"') {
    const matches = !cursor.scanner.getTokenError() && cursor.scanner.getTokenValue() === name;
    if (next(cursor) !== ":") return undefined;
    if (matches) return cursor;
    if (!endOfValue(cursor, next(cursor)) || next(cursor) !== ",") break;
  }
  return undefined;
}

function strictObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // A tolerant numeric value (482 for "482 + 12000") is never evidence.
  }
  return undefined;
}

/** Strictly read the rest of this finding with the damaged location omitted. */
function withoutLocation(text: string): Record<string, unknown> | undefined {
  const cursor = member(text, "code_location");
  if (!cursor || next(cursor) !== "{") return undefined;
  const start = cursor.scanner.getTokenOffset();
  if (!endOfValue(cursor, "{")) return undefined;
  return strictObject(text.slice(0, start) + "null" + text.slice(cursor.scanner.getPosition()));
}

export function recoverReviewFindings(
  text: string,
  validate: (value: unknown) => AppServerReviewFinding | undefined,
): { title: string; explanation: string; findings: AppServerReviewFinding[]; sourceIndices: number[] } | undefined {
  const cursor = text.startsWith("[") ? { text, scanner: createScanner(text, true) } : member(text, "findings");
  if (!cursor || next(cursor) !== "[") return undefined;
  const findings: AppServerReviewFinding[] = [];
  const sourceIndices: number[] = [];
  const evidence: string[] = [];
  let damaged = 0;
  let token = next(cursor);
  while (token && token !== "]") {
    const offset = cursor.scanner.getTokenOffset();
    if (!endOfValue(cursor, token)) break;
    const raw = cursor.text.slice(offset, cursor.scanner.getPosition());
    const object = strictObject(raw);
    const finding = validate(object);
    if (finding) {
      sourceIndices.push(findings.length + damaged);
      findings.push(finding);
    } else {
      damaged++;
      const record = object ?? withoutLocation(raw);
      if (typeof record?.title === "string" && record.title.trim()
        && typeof record.body === "string" && record.body.trim()) {
        const locationInvalid = !object || !validReviewLocation(record.code_location);
        evidence.push([record.title, record.body, locationInvalid ? "Invalid line location" : "Invalid finding data"].join("\n\n"));
      }
    }
    token = next(cursor);
    if (token !== ",") break;
    token = next(cursor);
  }
  if (!findings.length && !evidence.length) return undefined;
  const counts = [`${findings.length} validated finding${findings.length === 1 ? "" : "s"}`];
  if (damaged) counts.push(`${damaged} damaged finding${damaged === 1 ? "" : "s"}`);
  return {
    title: `Partial review · ${counts.join(", ")}`,
    explanation: ["Overall verdict inconclusive.", ...(token === "]" ? [] : ["The findings list could not be read to the end."]), ...evidence].join("\n\n"),
    findings, sourceIndices,
  };
}

export function validReviewLocation(value: unknown): value is AppServerReviewFinding["code_location"] {
  if (!value || typeof value !== "object" || !("absolute_file_path" in value)
    || typeof value.absolute_file_path !== "string" || value.absolute_file_path !== value.absolute_file_path.trimStart()
    || !isAbsolutePath(value.absolute_file_path)
    || !("line_range" in value)) return false;
  const range = value.line_range;
  return !!range && typeof range === "object" && "start" in range && "end" in range
    && typeof range.start === "number" && typeof range.end === "number"
    && Number.isSafeInteger(range.start) && range.start > 0 && Number.isSafeInteger(range.end) && range.end >= range.start;
}
