import type { CSSProperties } from "react";
import { graphemePrefix } from "@pwragent/shared/text-graphemes";

export type AnsiStyle = {
  color?: string;
  backgroundColor?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  inverse?: boolean;
};

export type AnsiSegment = {
  text: string;
  style?: AnsiStyle;
};

export type AnsiLine = AnsiSegment[];

export type ParseAnsiLinesOptions = {
  /** Stop parsing after emitting this many lines (bounds collapsed previews). */
  maxLines?: number;
  /** Stop parsing after emitting this many plain characters (including newlines). */
  maxChars?: number;
};

export type OutputPreviewPlan = {
  isTruncated: boolean;
  omittedNote?: string;
  shownLineCount: number;
  summary: string;
  totalLineCount: number;
  lines: AnsiLine[];
};

type DetailedParseResult = {
  lines: AnsiLine[];
  emittedChars: number;
  truncatedByLines: boolean;
  truncatedByChars: boolean;
};

const ANSI_STANDARD_COLORS = [
  "var(--terminal-ansi-black)",
  "var(--terminal-ansi-red)",
  "var(--terminal-ansi-green)",
  "var(--terminal-ansi-yellow)",
  "var(--terminal-ansi-blue)",
  "var(--terminal-ansi-magenta)",
  "var(--terminal-ansi-cyan)",
  "var(--terminal-ansi-white)",
] as const;

const ANSI_BRIGHT_COLORS = [
  "var(--terminal-ansi-bright-black)",
  "var(--terminal-ansi-bright-red)",
  "var(--terminal-ansi-bright-green)",
  "var(--terminal-ansi-bright-yellow)",
  "var(--terminal-ansi-bright-blue)",
  "var(--terminal-ansi-bright-magenta)",
  "var(--terminal-ansi-bright-cyan)",
  "var(--terminal-ansi-bright-white)",
] as const;

// Matches ECMA-48 7-bit CSI sequences (including private/subparameter prefixes
// such as >4;2m or 4:3m), 8-bit C1 CSI sequences (\u009b...), OSC sequences
// (BEL or ST terminated), charset designators (e.g. tput sgr0's ESC(B), and
// keypad mode switches ESC= / ESC>).
const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /(?:\u001b\[([0-9:;<=>?]*)([ -/]*)([@-~])|\u009b([0-9:;<=>?]*)([ -/]*)([@-~])|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[()*+\-./][0-9A-Za-z]|\u001b[=>])/g;

const PURE_SGR_PARAMS_RE = /^[0-9;]*$/;

// Sanitize both C0 (excluding \t and \n) and C1 (U+0080–U+009F) control bytes.
// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL_GLOBAL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

/**
 * Strips terminal escape sequences (7-bit/8-bit CSI, OSC, charset) and
 * replaces disallowed C0/C1 control characters with U+FFFD while preserving
 * tabs and newlines. Used for plain copy text and exact character counting.
 */
export function stripAnsiAndSanitizeOutput(value: string | undefined): string {
  const normalized = normalizeNewlines(value);
  if (!normalized) {
    return "";
  }
  const withoutEscapes = hasAnsiEscape(normalized)
    ? normalized.replace(ANSI_ESCAPE_RE, "")
    : normalized;
  return replaceDisallowedControlChars(withoutEscapes);
}

/**
 * Counts visible lines in raw command output without allocating split arrays,
 * treating `\r\n`, `\r`, and `\n` consistently, skipping escape sequences
 * (including OSC payloads that contain newlines), and ignoring a single
 * trailing newline ("a final newline ends the last line and starts none").
 */
export function countRawOutputLines(value: string | undefined): number {
  if (!value) {
    return 0;
  }
  if (!hasAnsiEscape(value)) {
    return countPlainLines(value);
  }

  let newlineCount = 0;
  let hasAnyVisibleChar = false;
  let hasVisibleSinceLastNewline = false;

  const scanSpan = (start: number, end: number): void => {
    for (let index = start; index < end; index += 1) {
      const code = value.charCodeAt(index);
      if (code === 0x0d) {
        if (index + 1 < end && value.charCodeAt(index + 1) === 0x0a) {
          index += 1;
        }
        newlineCount += 1;
        hasAnyVisibleChar = true;
        hasVisibleSinceLastNewline = false;
      } else if (code === 0x0a) {
        newlineCount += 1;
        hasAnyVisibleChar = true;
        hasVisibleSinceLastNewline = false;
      } else {
        hasAnyVisibleChar = true;
        hasVisibleSinceLastNewline = true;
      }
    }
  };

  const escapeRe = new RegExp(ANSI_ESCAPE_RE.source, "g");
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = escapeRe.exec(value)) !== null) {
    if (match.index > lastIndex) {
      scanSpan(lastIndex, match.index);
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < value.length) {
    scanSpan(lastIndex, value.length);
  }

  if (!hasAnyVisibleChar) {
    return 0;
  }
  if (newlineCount === 0) {
    return 1;
  }
  return hasVisibleSinceLastNewline ? newlineCount + 1 : newlineCount;
}

/**
 * Parses command output into lines of styled ANSI SGR segments, stopping early
 * when `maxLines` or `maxChars` is reached (on grapheme cluster boundaries) so
 * collapsed previews stay O(1) bounded regardless of total output size.
 */
export function parseAnsiLines(
  value: string | undefined,
  options?: ParseAnsiLinesOptions,
): AnsiLine[] {
  return parseAnsiLinesDetailed(value, options).lines;
}

/**
 * Computes the bounded preview (or expanded view) for a command/file output in
 * one pass, enforcing BOTH `previewLineLimit` and `previewCharLimit` on
 * collapsed views without double-parsing or tearing Unicode clusters.
 */
export function buildAnsiOutputPreview(
  raw: string | undefined,
  options: {
    isExpanded: boolean;
    previewLineLimit: number;
    minOmittedLines: number;
    previewCharLimit: number;
  },
): OutputPreviewPlan {
  if (!raw) {
    return {
      isTruncated: false,
      shownLineCount: 0,
      summary: "",
      totalLineCount: 0,
      lines: [],
    };
  }

  const totalLineCount = countRawOutputLines(raw);
  if (totalLineCount === 0) {
    return {
      isTruncated: false,
      shownLineCount: 0,
      summary: "",
      totalLineCount: 0,
      lines: [],
    };
  }

  if (options.isExpanded) {
    const lines = parseAnsiLines(raw);
    return {
      isTruncated: false,
      shownLineCount: totalLineCount,
      summary: "",
      totalLineCount,
      lines,
    };
  }

  const lineLimited =
    totalLineCount >= options.previewLineLimit + options.minOmittedLines;
  const parsed = parseAnsiLinesDetailed(raw, {
    maxLines: lineLimited ? options.previewLineLimit : undefined,
    maxChars: options.previewCharLimit,
  });

  if (parsed.truncatedByChars) {
    if (lineLimited) {
      const remainingLines = Math.max(0, totalLineCount - parsed.lines.length);
      if (remainingLines > 0) {
        const summary = `Show all ${totalLineCount.toLocaleString()} lines`;
        const omittedNote =
          `... output truncated (${remainingLines.toLocaleString()} more line${remainingLines === 1 ? "" : "s"})`;
        return {
          isTruncated: true,
          omittedNote,
          shownLineCount: parsed.lines.length + 1,
          summary,
          totalLineCount,
          lines: parsed.lines,
        };
      }
    }
    const totalVisibleChars = countVisibleOutputChars(raw);
    const omittedChars = Math.max(1, totalVisibleChars - parsed.emittedChars);
    const omittedNote =
      `... ${omittedChars.toLocaleString()} character${omittedChars === 1 ? "" : "s"} omitted`;
    const summary =
      `Show ${omittedChars.toLocaleString()} more character${omittedChars === 1 ? "" : "s"}`;
    return {
      isTruncated: true,
      omittedNote,
      shownLineCount: parsed.lines.length + 1,
      summary,
      totalLineCount,
      lines: parsed.lines,
    };
  }

  if (lineLimited) {
    const omittedLines = totalLineCount - options.previewLineLimit;
    const omittedNote =
      `... ${omittedLines.toLocaleString()} line${omittedLines === 1 ? "" : "s"} omitted`;
    const summary =
      `Show ${omittedLines.toLocaleString()} more line${omittedLines === 1 ? "" : "s"}`;
    return {
      isTruncated: true,
      omittedNote,
      shownLineCount: parsed.lines.length + 1,
      summary,
      totalLineCount,
      lines: parsed.lines,
    };
  }

  return {
    isTruncated: false,
    shownLineCount: totalLineCount,
    summary: "",
    totalLineCount,
    lines: parsed.lines,
  };
}

export function ansiStyleToCss(style: AnsiStyle | undefined): CSSProperties | undefined {
  if (!style) {
    return undefined;
  }
  const css: CSSProperties = {};
  if (style.inverse) {
    css.color = style.backgroundColor ?? "var(--bg-panel)";
    css.backgroundColor = style.color ?? "var(--text-primary)";
  } else {
    if (style.color) {
      css.color = style.color;
    }
    if (style.backgroundColor) {
      css.backgroundColor = style.backgroundColor;
    }
  }
  if (style.bold) {
    css.fontWeight = 600;
  }
  if (style.dim) {
    css.opacity = 0.72;
  }
  if (style.italic) {
    css.fontStyle = "italic";
  }
  if (style.underline && style.strikethrough) {
    css.textDecoration = "underline line-through";
  } else if (style.underline) {
    css.textDecoration = "underline";
  } else if (style.strikethrough) {
    css.textDecoration = "line-through";
  }
  return css;
}

function parseAnsiLinesDetailed(
  value: string | undefined,
  options?: ParseAnsiLinesOptions,
): DetailedParseResult {
  if (!value) {
    return {
      lines: [],
      emittedChars: 0,
      truncatedByLines: false,
      truncatedByChars: false,
    };
  }
  const maxLines = options?.maxLines;
  const maxChars = options?.maxChars;
  if (maxLines !== undefined && maxLines <= 0) {
    return {
      lines: [],
      emittedChars: 0,
      truncatedByLines: true,
      truncatedByChars: false,
    };
  }
  if (maxChars !== undefined && maxChars <= 0) {
    return {
      lines: [],
      emittedChars: 0,
      truncatedByLines: false,
      truncatedByChars: true,
    };
  }

  // Fast path: no ESC or 8-bit CSI byte means no ANSI styling; avoid regex
  // scanning and bound work strictly to the requested line/char window.
  if (!hasAnsiEscape(value)) {
    return parsePlainTextLinesDetailed(value, maxLines, maxChars);
  }

  const lines: AnsiLine[] = [[]];
  let currentStyle: AnsiStyle = {};
  let emittedChars = 0;
  let truncatedByLines = false;
  let truncatedByChars = false;

  const pushNormalizedChunk = (rawChunk: string): void => {
    if (!rawChunk || truncatedByLines || truncatedByChars) {
      return;
    }
    const clean = replaceDisallowedControlChars(normalizeNewlines(rawChunk));
    const frozenStyle = hasAnyAnsiStyle(currentStyle) ? { ...currentStyle } : undefined;
    let start = 0;
    while (start <= clean.length && !truncatedByLines && !truncatedByChars) {
      const nl = clean.indexOf("\n", start);
      const end = nl === -1 ? clean.length : nl;
      let segmentText = clean.slice(start, end);

      if (maxChars !== undefined && emittedChars + segmentText.length > maxChars) {
        const remaining = maxChars - emittedChars;
        segmentText = remaining > 0 ? graphemePrefix(segmentText, remaining) : "";
        const currentLine = lines[lines.length - 1]!;
        if (segmentText.length > 0) {
          appendSegment(currentLine, segmentText, frozenStyle);
          emittedChars += segmentText.length;
        } else if (currentLine.length === 0 && lines.length > 1) {
          // A newly opened non-empty line could not fit even its first grapheme
          // cluster; pop the phantom blank line and roll back its opening newline
          // so remaining-line and omitted-char counts stay exact.
          lines.pop();
          emittedChars = Math.max(0, emittedChars - 1);
        }
        truncatedByChars = true;
        return;
      }

      appendSegment(lines[lines.length - 1]!, segmentText, frozenStyle);
      emittedChars += segmentText.length;

      if (nl === -1) {
        return;
      }

      if (maxLines !== undefined && lines.length >= maxLines) {
        truncatedByLines = true;
        return;
      }
      if (maxChars !== undefined && emittedChars + 1 > maxChars) {
        truncatedByChars = true;
        return;
      }

      lines.push([]);
      emittedChars += 1;
      start = nl + 1;
    }
  };

  // Scan the raw string directly (handling CRLF/CR inside each text slice) so
  // bounded previews do not copy or normalize megabytes past the cutoff.
  const escapeRe = new RegExp(ANSI_ESCAPE_RE.source, "g");
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while (!truncatedByLines && !truncatedByChars && (match = escapeRe.exec(value)) !== null) {
    if (match.index > lastIndex) {
      pushNormalizedChunk(value.slice(lastIndex, match.index));
    }
    if (truncatedByLines || truncatedByChars) {
      break;
    }
    const params = match[1] ?? match[4];
    const intermediate = match[2] ?? match[5];
    const finalByte = match[3] ?? match[6];
    if (
      finalByte === "m"
      && !intermediate
      && params !== undefined
      && PURE_SGR_PARAMS_RE.test(params)
    ) {
      currentStyle = applySgrParams(currentStyle, params);
    }
    lastIndex = match.index + match[0].length;
  }

  if (!truncatedByLines && !truncatedByChars && lastIndex < value.length) {
    pushNormalizedChunk(value.slice(lastIndex));
  }

  return {
    lines,
    emittedChars,
    truncatedByLines,
    truncatedByChars,
  };
}

function parsePlainTextLinesDetailed(
  raw: string,
  maxLines: number | undefined,
  maxChars: number | undefined,
): DetailedParseResult {
  const lines: AnsiLine[] = [];
  let index = 0;
  let emittedChars = 0;

  while (index <= raw.length) {
    let lineEnd = index;
    let nextIndex = raw.length + 1;
    while (lineEnd < raw.length) {
      const code = raw.charCodeAt(lineEnd);
      if (code === 0x0a) {
        nextIndex = lineEnd + 1;
        break;
      }
      if (code === 0x0d) {
        nextIndex =
          lineEnd + 1 < raw.length && raw.charCodeAt(lineEnd + 1) === 0x0a
            ? lineEnd + 2
            : lineEnd + 1;
        break;
      }
      lineEnd += 1;
    }

    let text = replaceDisallowedControlChars(raw.slice(index, lineEnd));
    if (maxChars !== undefined && emittedChars + text.length > maxChars) {
      const remaining = maxChars - emittedChars;
      text = remaining > 0 ? graphemePrefix(text, remaining) : "";
      if (text.length > 0 || lines.length === 0) {
        lines.push(text ? [{ text }] : []);
        emittedChars += text.length;
      } else {
        // Roll back the opening newline of this unfittable line so we do not
        // emit a phantom blank line or undercount omitted lines.
        emittedChars = Math.max(0, emittedChars - 1);
      }
      return {
        lines,
        emittedChars,
        truncatedByLines: false,
        truncatedByChars: true,
      };
    }

    lines.push(text ? [{ text }] : []);
    emittedChars += text.length;

    if (nextIndex > raw.length) {
      return {
        lines,
        emittedChars,
        truncatedByLines: false,
        truncatedByChars: false,
      };
    }
    if (maxLines !== undefined && lines.length >= maxLines) {
      return {
        lines,
        emittedChars,
        truncatedByLines: nextIndex < raw.length,
        truncatedByChars: false,
      };
    }
    if (maxChars !== undefined && emittedChars + 1 > maxChars) {
      return {
        lines,
        emittedChars,
        truncatedByLines: false,
        truncatedByChars: true,
      };
    }
    emittedChars += 1;
    index = nextIndex;
  }

  return {
    lines,
    emittedChars,
    truncatedByLines: false,
    truncatedByChars: false,
  };
}

function countPlainLines(value: string): number {
  let newlineCount = 0;
  let lastNewlineEnd = -1;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === 0x0d) {
      if (index + 1 < value.length && value.charCodeAt(index + 1) === 0x0a) {
        index += 1;
      }
      newlineCount += 1;
      lastNewlineEnd = index + 1;
    } else if (code === 0x0a) {
      newlineCount += 1;
      lastNewlineEnd = index + 1;
    }
  }
  if (newlineCount === 0) {
    return 1;
  }
  return lastNewlineEnd < value.length ? newlineCount + 1 : newlineCount;
}

/**
 * Counts UTF-16 code units of `stripAnsiAndSanitizeOutput(value)` without
 * allocating a stripped string copy.
 */
function countVisibleOutputChars(value: string): number {
  const countSpan = (start: number, end: number): number => {
    let count = 0;
    for (let index = start; index < end; index += 1) {
      if (
        value.charCodeAt(index) === 0x0d
        && index + 1 < end
        && value.charCodeAt(index + 1) === 0x0a
      ) {
        index += 1;
      }
      count += 1;
    }
    return count;
  };

  if (!hasAnsiEscape(value)) {
    return countSpan(0, value.length);
  }

  const escapeRe = new RegExp(ANSI_ESCAPE_RE.source, "g");
  let total = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = escapeRe.exec(value)) !== null) {
    if (match.index > lastIndex) {
      total += countSpan(lastIndex, match.index);
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < value.length) {
    total += countSpan(lastIndex, value.length);
  }
  return total;
}

function hasAnsiEscape(value: string): boolean {
  return value.includes("\u001b") || value.includes("\u009b");
}

function appendSegment(
  line: AnsiLine,
  text: string,
  style: AnsiStyle | undefined,
): void {
  if (!text) {
    return;
  }
  const previous = line[line.length - 1];
  if (previous && ansiStylesEqual(previous.style, style)) {
    previous.text += text;
  } else {
    line.push(style ? { text, style } : { text });
  }
}

function normalizeNewlines(value: string | undefined): string {
  if (!value) {
    return "";
  }
  return value.includes("\r")
    ? value.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
    : value;
}

function replaceDisallowedControlChars(text: string): string {
  return DISALLOWED_CONTROL_RE.test(text)
    ? text.replace(DISALLOWED_CONTROL_GLOBAL_RE, "\uFFFD")
    : text;
}

function applySgrParams(previous: AnsiStyle, rawParams: string): AnsiStyle {
  const codes = rawParams === ""
    ? [0]
    : rawParams.split(";").map((part) => (part === "" ? 0 : Number.parseInt(part, 10)));
  const next: AnsiStyle = { ...previous };

  for (let index = 0; index < codes.length; index += 1) {
    const code = codes[index]!;
    if (Number.isNaN(code)) {
      continue;
    }
    if (code === 0) {
      delete next.color;
      delete next.backgroundColor;
      delete next.bold;
      delete next.dim;
      delete next.italic;
      delete next.underline;
      delete next.strikethrough;
      delete next.inverse;
    } else if (code === 1) {
      next.bold = true;
    } else if (code === 2) {
      next.dim = true;
    } else if (code === 3) {
      next.italic = true;
    } else if (code === 4) {
      next.underline = true;
    } else if (code === 7) {
      next.inverse = true;
    } else if (code === 9) {
      next.strikethrough = true;
    } else if (code === 22) {
      delete next.bold;
      delete next.dim;
    } else if (code === 23) {
      delete next.italic;
    } else if (code === 24) {
      delete next.underline;
    } else if (code === 27) {
      delete next.inverse;
    } else if (code === 29) {
      delete next.strikethrough;
    } else if (code >= 30 && code <= 37) {
      next.color = ANSI_STANDARD_COLORS[code - 30];
    } else if (code === 39) {
      delete next.color;
    } else if (code >= 40 && code <= 47) {
      next.backgroundColor = ANSI_STANDARD_COLORS[code - 40];
    } else if (code === 49) {
      delete next.backgroundColor;
    } else if (code >= 90 && code <= 97) {
      next.color = ANSI_BRIGHT_COLORS[code - 90];
    } else if (code >= 100 && code <= 107) {
      next.backgroundColor = ANSI_BRIGHT_COLORS[code - 100];
    } else if (code === 38 || code === 48) {
      const target = code === 38 ? "color" : "backgroundColor";
      const mode = codes[index + 1];
      if (mode === 5 && index + 2 < codes.length) {
        const colorIndex = codes[index + 2]!;
        const resolved = resolveAnsi256Color(colorIndex);
        if (resolved) {
          next[target] = resolved;
        }
        index += 2;
      } else if (mode === 2 && index + 4 < codes.length) {
        const r = clampChannel(codes[index + 2]!);
        const g = clampChannel(codes[index + 3]!);
        const b = clampChannel(codes[index + 4]!);
        next[target] = `rgb(${r}, ${g}, ${b})`;
        index += 4;
      }
    }
  }

  return next;
}

function resolveAnsi256Color(index: number): string | undefined {
  if (!Number.isInteger(index) || index < 0 || index > 255) {
    return undefined;
  }
  if (index < 8) {
    return ANSI_STANDARD_COLORS[index];
  }
  if (index < 16) {
    return ANSI_BRIGHT_COLORS[index - 8];
  }
  if (index <= 231) {
    const offset = index - 16;
    const red = Math.floor(offset / 36);
    const green = Math.floor((offset % 36) / 6);
    const blue = offset % 6;
    const toChannel = (step: number) => (step === 0 ? 0 : 55 + step * 40);
    return `rgb(${toChannel(red)}, ${toChannel(green)}, ${toChannel(blue)})`;
  }
  const gray = 8 + (index - 232) * 10;
  return `rgb(${gray}, ${gray}, ${gray})`;
}

function clampChannel(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.min(255, Math.round(value)));
}

function hasAnyAnsiStyle(style: AnsiStyle): boolean {
  return Boolean(
    style.color
    || style.backgroundColor
    || style.bold
    || style.dim
    || style.italic
    || style.underline
    || style.strikethrough
    || style.inverse,
  );
}

function ansiStylesEqual(
  left: AnsiStyle | undefined,
  right: AnsiStyle | undefined,
): boolean {
  if (left === right) {
    return true;
  }
  if (!left || !right) {
    return false;
  }
  return (
    left.color === right.color
    && left.backgroundColor === right.backgroundColor
    && left.bold === right.bold
    && left.dim === right.dim
    && left.italic === right.italic
    && left.underline === right.underline
    && left.strikethrough === right.strikethrough
    && left.inverse === right.inverse
  );
}
