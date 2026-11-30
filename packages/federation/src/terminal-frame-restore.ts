import type { Terminal } from "@xterm/headless";

// FgFlags.UNDERLINE in @xterm/headless AttributeData (1 << 28).
// xterm's isUnderline() also returns true whenever HAS_EXTENDED is set on bg
// (including OSC-8 hyperlinks with no SGR underline), so check the real bit.
const FG_UNDERLINE_BIT = 1 << 28;

type ExtendedAttrLike = {
  urlId?: number;
  underlineStyle?: number;
  underlineColor?: number;
  isUnderlineColorPalette?: () => boolean;
  isUnderlineColorRGB?: () => boolean;
};

type AttrLike = {
  fg: number;
  bg: number;
  extended?: ExtendedAttrLike;
  isBold(): number;
  isDim(): number;
  isItalic(): number;
  isBlink(): number;
  isInverse(): number;
  isInvisible(): number;
  isStrikethrough(): number;
  isOverline(): number;
  isFgPalette(): boolean;
  isFgRGB(): boolean;
  getFgColor(): number;
  isBgPalette(): boolean;
  isBgRGB(): boolean;
  getBgColor(): number;
};

type CellLike = AttrLike & {
  getChars(): string;
  getWidth(): number;
};

type OscLinkData = {
  id?: string;
  uri: string;
};

type InternalTerminalCore = {
  buffer?: {
    scrollTop: number;
    scrollBottom: number;
  };
  coreService?: {
    decPrivateModes?: {
      origin?: boolean;
    };
  };
  _inputHandler?: {
    _curAttrData?: AttrLike;
  };
  _oscLinkService?: {
    getLinkData?: (linkId: number) => OscLinkData | undefined;
  };
};

function isControlCode(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

function sanitizeOsc8Uri(uri: string): string {
  let result = "";
  for (let index = 0; index < uri.length; index += 1) {
    const code = uri.charCodeAt(index);
    if (!isControlCode(code)) result += uri[index];
  }
  return result;
}

function sanitizeOsc8Id(id: string | undefined): string {
  if (!id) return "";
  let result = "";
  for (let index = 0; index < id.length; index += 1) {
    const code = id.charCodeAt(index);
    const char = id[index];
    if (!isControlCode(code) && char !== ";" && char !== ":" && char !== "=") {
      result += char;
    }
  }
  return result;
}

function formatOsc8Open(link: OscLinkData | undefined): string | undefined {
  if (!link) return undefined;
  const uri = sanitizeOsc8Uri(link.uri);
  if (!uri) return undefined;
  const id = sanitizeOsc8Id(link.id);
  return `\x1b]8;${id ? `id=${id}` : ""};${uri}\x07`;
}

function formatSgrFromAttr(attr: AttrLike): string {
  const params: string[] = ["0"];
  if (attr.isBold()) params.push("1");
  if (attr.isDim()) params.push("2");
  if (attr.isItalic()) params.push("3");
  if ((attr.fg & FG_UNDERLINE_BIT) !== 0) {
    const style = attr.extended?.underlineStyle ?? 0;
    params.push(style >= 1 && style <= 5 ? `4:${style}` : "4");
    if (attr.extended?.isUnderlineColorPalette?.()) {
      params.push(`58:5:${attr.extended.underlineColor ?? 0}`);
    } else if (attr.extended?.isUnderlineColorRGB?.()) {
      const rgb = attr.extended.underlineColor ?? 0;
      params.push(`58:2::${(rgb >> 16) & 255}:${(rgb >> 8) & 255}:${rgb & 255}`);
    }
  }
  if (attr.isBlink()) params.push("5");
  if (attr.isInverse()) params.push("7");
  if (attr.isInvisible()) params.push("8");
  if (attr.isStrikethrough()) params.push("9");
  if (attr.isOverline()) params.push("53");

  if (attr.isFgPalette()) {
    const color = attr.getFgColor();
    if (color >= 0 && color < 8) params.push(String(30 + color));
    else if (color >= 8 && color < 16) params.push(String(90 + (color - 8)));
    else if (color >= 16 && color <= 255) params.push(`38;5;${color}`);
  } else if (attr.isFgRGB()) {
    const rgb = attr.getFgColor();
    params.push(`38;2;${(rgb >> 16) & 255};${(rgb >> 8) & 255};${rgb & 255}`);
  }

  if (attr.isBgPalette()) {
    const color = attr.getBgColor();
    if (color >= 0 && color < 8) params.push(String(40 + color));
    else if (color >= 8 && color < 16) params.push(String(100 + (color - 8)));
    else if (color >= 16 && color <= 255) params.push(`48;5;${color}`);
  } else if (attr.isBgRGB()) {
    const rgb = attr.getBgColor();
    params.push(`48;2;${(rgb >> 16) & 255};${(rgb >> 8) & 255};${rgb & 255}`);
  }

  return `\x1b[${params.join(";")}m`;
}

function collectViewportOsc8Sequences(terminal: Terminal, core: InternalTerminalCore): string {
  const getLinkData = core._oscLinkService?.getLinkData?.bind(core._oscLinkService);
  if (!getLinkData) return "";
  const buffer = terminal.buffer.active;
  const cell = buffer.getNullCell() as unknown as CellLike;
  const chunks: string[] = [];

  for (let row = 0; row < terminal.rows; row += 1) {
    const line = buffer.getLine(buffer.baseY + row);
    if (!line) continue;
    let col = 0;
    while (col < terminal.cols) {
      line.getCell(col, cell as never);
      const urlId = cell.extended?.urlId ?? 0;
      const width = Math.max(1, cell.getWidth());
      if (urlId === 0) {
        col += width;
        continue;
      }

      const openSeq = formatOsc8Open(getLinkData(urlId));
      const startCol = col;
      let runPayload = "";
      let lastSgr = "";

      while (col < terminal.cols) {
        line.getCell(col, cell as never);
        if ((cell.extended?.urlId ?? 0) !== urlId) break;
        const cellWidth = cell.getWidth();
        if (cellWidth > 0 && openSeq) {
          const sgr = formatSgrFromAttr(cell);
          if (sgr !== lastSgr) {
            runPayload += sgr;
            lastSgr = sgr;
          }
          runPayload += cell.getChars() || " ";
        }
        col += Math.max(1, cellWidth);
      }

      if (openSeq && runPayload) {
        chunks.push(`\x1b[${row + 1};${startCol + 1}H${openSeq}${runPayload}\x1b]8;;\x07`);
      }
    }
  }

  return chunks.join("");
}

/**
 * Patches gaps in `@xterm/addon-serialize` output so replaying a snapshot into
 * a fresh terminal reproduces the active screen's cursor position (after
 * `DECSTBM`), active pen state (SGR + OSC-8), and viewport OSC-8 hyperlinks.
 * Returns `serialized` untouched when no gap applies.
 */
export function appendTerminalFrameRestoreSequences(
  terminal: Terminal,
  serialized: string,
  byteLimit: number,
): string {
  const core = (terminal as unknown as { _core?: InternalTerminalCore })._core;
  if (!core) return serialized;

  const scrollTop = core.buffer?.scrollTop ?? 0;
  const scrollBottom = core.buffer?.scrollBottom ?? Math.max(0, terminal.rows - 1);
  const hasScrollRegion = scrollTop !== 0 || scrollBottom !== terminal.rows - 1;
  const origin = Boolean(core.coreService?.decPrivateModes?.origin);
  const curAttr = core._inputHandler?._curAttrData;
  const activeUrlId = curAttr?.extended?.urlId ?? 0;
  const activeOsc8Open = activeUrlId > 0
    ? formatOsc8Open(core._oscLinkService?.getLinkData?.(activeUrlId))
    : undefined;
  const viewportOsc8 = collectViewportOsc8Sequences(terminal, core);

  if (!hasScrollRegion && !origin && !viewportOsc8 && !activeOsc8Open) {
    return serialized;
  }

  const buffer = terminal.buffer.active;
  const wraparound = Boolean(terminal.modes?.wraparoundMode);
  const insertMode = Boolean(terminal.modes?.insertMode);
  const cursorRow = origin
    ? Math.max(1, Math.min(Math.max(1, scrollBottom - scrollTop + 1), buffer.cursorY - scrollTop + 1))
    : Math.max(1, Math.min(terminal.rows, buffer.cursorY + 1));
  const cursorCol = Math.max(1, Math.min(terminal.cols, buffer.cursorX + 1));
  const cursorRestore = (hasScrollRegion || origin || Boolean(viewportOsc8))
    ? `\x1b[${cursorRow};${cursorCol}H`
    : "";
  const penRestore = (viewportOsc8 || activeOsc8Open) && curAttr
    ? `${formatSgrFromAttr(curAttr)}${activeOsc8Open ?? ""}`
    : "";

  const viewportPatch = viewportOsc8
    ? `${origin ? "\x1b[?6l" : ""}${wraparound ? "\x1b[?7l" : ""}${insertMode ? "\x1b[4l" : ""}`
      + viewportOsc8
      + `${insertMode ? "\x1b[4h" : ""}${wraparound ? "\x1b[?7h" : ""}${origin ? "\x1b[?6h" : ""}`
    : "";

  const serializedBytes = Buffer.byteLength(serialized);
  const fullSuffix = `${viewportPatch}${cursorRestore}${penRestore}`;
  if (serializedBytes + Buffer.byteLength(fullSuffix) <= byteLimit) {
    return serialized + fullSuffix;
  }

  const minimalSuffix = `${cursorRestore}${activeOsc8Open && curAttr ? `${formatSgrFromAttr(curAttr)}${activeOsc8Open}` : ""}`;
  if (minimalSuffix && serializedBytes + Buffer.byteLength(minimalSuffix) <= byteLimit) {
    return serialized + minimalSuffix;
  }

  return serialized;
}
