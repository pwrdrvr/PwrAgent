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

// Matches CSI sequences (\x1b[...<final>) and OSC sequences (\x1b]...\x07 or \x1b]...\x1b\\).
const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /\u001b(?:\[([0-9;?]*)([@-~])|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;

/**
 * Strips terminal escape sequences (CSI/OSC) and replaces disallowed control
 * characters with U+FFFD while preserving tabs and newlines. Used for plain
 * copy text, line counts, and truncation boundaries.
 */
export function stripAnsiAndSanitizeOutput(value: string | undefined): string {
  const normalized = normalizeNewlines(value);
  const withoutEscapes = normalized.replace(ANSI_ESCAPE_RE, "");
  return replaceDisallowedControlChars(withoutEscapes);
}

/**
 * Parses command output into lines of styled ANSI SGR segments. Non-SGR escape
 * sequences (cursor motion, erase-line, OSC titles/hyperlinks) are stripped;
 * genuine disallowed control characters become U+FFFD.
 */
export function parseAnsiLines(value: string | undefined): AnsiLine[] {
  const normalized = normalizeNewlines(value);
  if (!normalized) {
    return [];
  }

  const lines: AnsiLine[] = [[]];
  let currentStyle: AnsiStyle = {};
  let lastIndex = 0;

  const pushText = (rawChunk: string): void => {
    if (!rawChunk) {
      return;
    }
    const clean = replaceDisallowedControlChars(rawChunk);
    const parts = clean.split("\n");
    const frozenStyle = hasAnyAnsiStyle(currentStyle) ? { ...currentStyle } : undefined;
    for (let index = 0; index < parts.length; index += 1) {
      if (index > 0) {
        lines.push([]);
      }
      const part = parts[index]!;
      if (!part) {
        continue;
      }
      const line = lines[lines.length - 1]!;
      const previous = line[line.length - 1];
      if (previous && ansiStylesEqual(previous.style, frozenStyle)) {
        previous.text += part;
      } else {
        line.push(frozenStyle ? { text: part, style: frozenStyle } : { text: part });
      }
    }
  };

  ANSI_ESCAPE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ANSI_ESCAPE_RE.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      pushText(normalized.slice(lastIndex, match.index));
    }
    const params = match[1];
    const finalByte = match[2];
    if (finalByte === "m" && params !== undefined && !params.includes("?")) {
      currentStyle = applySgrParams(currentStyle, params);
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < normalized.length) {
    pushText(normalized.slice(lastIndex));
  }

  return lines;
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

function normalizeNewlines(value: string | undefined): string {
  return (value ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function replaceDisallowedControlChars(text: string): string {
  let sanitized = "";
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    const isDisallowedControl =
      codePoint <= 0x08
      || codePoint === 0x0b
      || codePoint === 0x0c
      || (codePoint >= 0x0e && codePoint <= 0x1f)
      || codePoint === 0x7f;
    sanitized += isDisallowedControl ? "\uFFFD" : character;
  }
  return sanitized;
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
