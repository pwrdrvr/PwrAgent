import type { CSSProperties } from "react";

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

// Matches ECMA-48 CSI sequences (including private/subparameter prefixes such
// as >4;2m or 4:3m), OSC sequences (BEL or ST terminated), charset designators
// (e.g. tput sgr0's ESC(B), and keypad mode switches ESC= / ESC>).
const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /\u001b(?:\[([0-9:;<=>?]*)([ -/]*)([@-~])|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[()*+\-./][0-9A-Za-z]|[=>])/g;

const PURE_SGR_PARAMS_RE = /^[0-9;]*$/;

// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

// eslint-disable-next-line no-control-regex
const DISALLOWED_CONTROL_GLOBAL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/**
 * Strips terminal escape sequences (CSI/OSC/charset) and replaces disallowed
 * control characters with U+FFFD while preserving tabs and newlines. Used for
 * plain copy text and exact character counting.
 */
export function stripAnsiAndSanitizeOutput(value: string | undefined): string {
  const normalized = normalizeNewlines(value);
  if (!normalized) {
    return "";
  }
  const withoutEscapes = normalized.includes("\u001b")
    ? normalized.replace(ANSI_ESCAPE_RE, "")
    : normalized;
  return replaceDisallowedControlChars(withoutEscapes);
}

/**
 * Counts lines in raw command output without allocating split arrays, treating
 * `\r\n`, `\r`, and `\n` consistently and ignoring a single trailing newline
 * ("a final newline ends the last line and starts none").
 */
export function countRawOutputLines(value: string | undefined): number {
  if (!value) {
    return 0;
  }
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
    if (!value.includes("\u001b")) {
      return 1;
    }
    return value.replace(ANSI_ESCAPE_RE, "").length > 0 ? 1 : 0;
  }
  const trailingTail = value.slice(lastNewlineEnd);
  const hasVisibleTrailingText =
    trailingTail.length > 0
    && (!trailingTail.includes("\u001b")
      || trailingTail.replace(ANSI_ESCAPE_RE, "").length > 0);
  return hasVisibleTrailingText ? newlineCount + 1 : newlineCount;
}

/**
 * Parses command output into lines of styled ANSI SGR segments, stopping early
 * when `maxLines` or `maxChars` is reached so collapsed previews stay O(1)
 * bounded regardless of total output size.
 */
export function parseAnsiLines(
  value: string | undefined,
  options?: ParseAnsiLinesOptions,
): AnsiLine[] {
  if (!value) {
    return [];
  }
  const maxLines = options?.maxLines;
  const maxChars = options?.maxChars;
  if (maxLines !== undefined && maxLines <= 0) {
    return [];
  }
  if (maxChars !== undefined && maxChars <= 0) {
    return [];
  }

  // Fast path: no ESC byte means no ANSI styling; avoid regex scanning and
  // bound work strictly to the requested line/char window.
  if (!value.includes("\u001b")) {
    return parsePlainTextLines(value, maxLines, maxChars);
  }

  const lines: AnsiLine[] = [[]];
  let currentStyle: AnsiStyle = {};
  let emittedChars = 0;
  let reachedLimit = false;

  const pushNormalizedChunk = (rawChunk: string): void => {
    if (!rawChunk || reachedLimit) {
      return;
    }
    const clean = replaceDisallowedControlChars(normalizeNewlines(rawChunk));
    const frozenStyle = hasAnyAnsiStyle(currentStyle) ? { ...currentStyle } : undefined;
    let start = 0;
    while (start <= clean.length && !reachedLimit) {
      const nl = clean.indexOf("\n", start);
      const end = nl === -1 ? clean.length : nl;
      let segmentText = clean.slice(start, end);

      if (maxChars !== undefined && emittedChars + segmentText.length >= maxChars) {
        const remaining = maxChars - emittedChars;
        segmentText = segmentText.slice(0, remaining);
        appendSegment(lines[lines.length - 1]!, segmentText, frozenStyle);
        emittedChars = maxChars;
        reachedLimit = true;
        return;
      }

      appendSegment(lines[lines.length - 1]!, segmentText, frozenStyle);
      emittedChars += segmentText.length;

      if (nl === -1) {
        return;
      }

      if (maxLines !== undefined && lines.length >= maxLines) {
        reachedLimit = true;
        return;
      }
      if (maxChars !== undefined && emittedChars + 1 >= maxChars) {
        emittedChars = maxChars;
        reachedLimit = true;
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
  while (!reachedLimit && (match = escapeRe.exec(value)) !== null) {
    if (match.index > lastIndex) {
      pushNormalizedChunk(value.slice(lastIndex, match.index));
    }
    if (reachedLimit) {
      break;
    }
    const params = match[1];
    const intermediate = match[2];
    const finalByte = match[3];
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

  if (!reachedLimit && lastIndex < value.length) {
    pushNormalizedChunk(value.slice(lastIndex));
  }

  return lines;
}

/**
 * Computes the bounded preview (or expanded view) for a command/file output in
 * one pass, without double-parsing or splitting all lines on collapsed views.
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
  const lineLimited =
    !options.isExpanded
    && totalLineCount >= options.previewLineLimit + options.minOmittedLines;

  if (lineLimited) {
    const omittedLines = totalLineCount - options.previewLineLimit;
    const omittedNote =
      `... ${omittedLines.toLocaleString()} line${omittedLines === 1 ? "" : "s"} omitted`;
    const summary =
      `Show ${omittedLines.toLocaleString()} more line${omittedLines === 1 ? "" : "s"}`;
    const lines = parseAnsiLines(raw, { maxLines: options.previewLineLimit });
    return {
      isTruncated: true,
      omittedNote,
      shownLineCount: options.previewLineLimit + 1,
      summary,
      totalLineCount,
      lines,
    };
  }

  if (!options.isExpanded && raw.length > options.previewCharLimit) {
    const plain = stripAnsiAndSanitizeOutput(raw);
    if (plain.length > options.previewCharLimit) {
      const omittedChars = plain.length - options.previewCharLimit;
      const omittedNote =
        `... ${omittedChars.toLocaleString()} character${omittedChars === 1 ? "" : "s"} omitted`;
      const summary =
        `Show ${omittedChars.toLocaleString()} more character${omittedChars === 1 ? "" : "s"}`;
      const lines = parseAnsiLines(raw, { maxChars: options.previewCharLimit });
      return {
        isTruncated: true,
        omittedNote,
        shownLineCount: lines.length + 1,
        summary,
        totalLineCount,
        lines,
      };
    }
  }

  const lines = parseAnsiLines(raw);
  return {
    isTruncated: false,
    shownLineCount: totalLineCount,
    summary: "",
    totalLineCount,
    lines,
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

function parsePlainTextLines(
  raw: string,
  maxLines: number | undefined,
  maxChars: number | undefined,
): AnsiLine[] {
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
    if (maxChars !== undefined && emittedChars + text.length >= maxChars) {
      text = text.slice(0, maxChars - emittedChars);
      lines.push(text ? [{ text }] : []);
      return lines;
    }

    lines.push(text ? [{ text }] : []);
    emittedChars += text.length;

    if (nextIndex > raw.length) {
      return lines;
    }
    if (maxLines !== undefined && lines.length >= maxLines) {
      return lines;
    }
    if (maxChars !== undefined && emittedChars + 1 >= maxChars) {
      return lines;
    }
    emittedChars += 1;
    index = nextIndex;
  }

  return lines;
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
