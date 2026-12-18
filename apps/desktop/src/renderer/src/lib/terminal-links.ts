import type {
  IBufferLine,
  IDisposable,
  ILink,
  ILinkHandler,
  ILinkProvider,
  Terminal,
} from "@xterm/xterm";
import type { WebLinksAddon } from "@xterm/addon-web-links";
import { isFilePreviewPath } from "@pwragent/shared/file-preview";

export type TerminalFileLinkTarget = {
  path: string;
  label: string;
  line?: number;
  column?: number;
};

export type WorkspaceFileLinkMatch = TerminalFileLinkTarget & {
  startIndex: number;
  endIndex: number;
  rawText: string;
};

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:"]);

/** Only explicit http(s) URLs may open in the OS browser from a terminal. */
export function isAllowedTerminalExternalUrl(rawUri: string): boolean {
  try {
    const parsed = new URL(rawUri);
    return ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol);
  } catch {
    return false;
  }
}

/**
 * Parses an OSC-8 `file://` URI (with optional `#L<line>` or `:line:col`)
 * into a local path target for PwrAgent's in-app file viewer.
 */
export function parseFileUriTarget(rawUri: string): TerminalFileLinkTarget | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "file:") return undefined;
  // Reject remote UNC hosts except empty/localhost.
  if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") {
    return undefined;
  }
  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return undefined;
  }
  // Normalize `/C:/foo/bar` on Windows file URIs to `C:/foo/bar`.
  if (/^\/[A-Za-z]:\//.test(decodedPath)) {
    decodedPath = decodedPath.slice(1);
  }
  if (!decodedPath) return undefined;

  let line: number | undefined;
  let column: number | undefined;

  const hashMatch = /^#L(\d+)(?:C(\d+))?$/i.exec(parsed.hash);
  if (hashMatch) {
    line = positiveInt(hashMatch[1]);
    column = positiveInt(hashMatch[2]);
  } else {
    const suffixMatch = /:(\d+)(?::(\d+))?$/.exec(decodedPath);
    if (suffixMatch) {
      decodedPath = decodedPath.slice(0, suffixMatch.index);
      line = positiveInt(suffixMatch[1]);
      column = positiveInt(suffixMatch[2]);
    }
  }
  if (!decodedPath || !isFilePreviewPath(decodedPath)) return undefined;
  const label = pathBasename(decodedPath);
  return {
    path: decodedPath,
    label,
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
  };
}

/**
 * Wraps an xterm `ILinkProvider` so any synchronous exception or duplicate
 * callback invocation is contained and never breaks link hover detection.
 */
export function guardLinkProvider(provider: ILinkProvider): ILinkProvider {
  return {
    provideLinks(bufferLineNumber, callback) {
      let settled = false;
      const safeCallback = (links: ILink[] | undefined) => {
        if (settled) return;
        settled = true;
        callback(links);
      };
      try {
        provider.provideLinks(bufferLineNumber, safeCallback);
      } catch {
        safeCallback(undefined);
      }
    },
  };
}

/**
 * Loads `@xterm/addon-web-links` while wrapping its registered provider with
 * `guardLinkProvider` and enforcing HTTP(S) allowlist + selection guards.
 */
export function loadGuardedWebLinksAddon(
  terminal: Terminal,
  WebLinksAddonCtor: new (
    handler?: (event: MouseEvent, uri: string) => void,
  ) => WebLinksAddon,
  onOpenUrl: (uri: string) => void,
): IDisposable {
  const addon = new WebLinksAddonCtor((event, uri) => {
    if (event.button !== 0 || terminal.hasSelection()) return;
    if (!isAllowedTerminalExternalUrl(uri)) return;
    try {
      onOpenUrl(uri);
    } catch {
      // Never let link activation throw into xterm's pointer handler.
    }
  });
  const originalRegister = terminal.registerLinkProvider.bind(terminal);
  const patchedTerminal = terminal as Terminal & {
    registerLinkProvider: (provider: ILinkProvider) => IDisposable;
  };
  const hadOwnRegister = Object.prototype.hasOwnProperty.call(patchedTerminal, "registerLinkProvider");
  const previousRegister = patchedTerminal.registerLinkProvider;
  patchedTerminal.registerLinkProvider = (provider: ILinkProvider) =>
    originalRegister(guardLinkProvider(provider));
  try {
    terminal.loadAddon(addon);
  } finally {
    if (hadOwnRegister) {
      patchedTerminal.registerLinkProvider = previousRegister;
    } else {
      delete (patchedTerminal as { registerLinkProvider?: unknown }).registerLinkProvider;
    }
  }
  return addon;
}

/**
 * Creates xterm's built-in OSC-8 `linkHandler` routing HTTP(S) links to the OS
 * browser and `file://` links to PwrAgent's in-app file viewer.
 */
export function createOsc8LinkHandler(
  getTerminal: () => Terminal | null,
  handlers: {
    onOpenUrl: (uri: string) => void;
    onOpenFile: (target: TerminalFileLinkTarget) => void;
  },
): ILinkHandler {
  return {
    activate(event, text) {
      const terminal = getTerminal();
      if (event.button !== 0 || terminal?.hasSelection()) return;
      try {
        if (isAllowedTerminalExternalUrl(text)) {
          handlers.onOpenUrl(text);
          return;
        }
        const fileTarget = parseFileUriTarget(text);
        if (fileTarget) {
          handlers.onOpenFile(fileTarget);
        }
      } catch {
        // Contain activation errors so xterm pointer state stays consistent.
      }
    },
  };
}

// Matches POSIX/Windows paths with a directory segment or a bare filename
// (including multi-dot stems like `index.test.ts:10:5` or `Makefile:12`)
// plus optional `:line`, `:line:col`, or `(line,col)` suffix.
const FILE_TOKEN_PATTERN =
  /(?:[A-Za-z]:\\[^\s"'`<>|()[\]{}]+|(?:~\/|\.\.?\/|\/)?(?:[A-Za-z0-9_.@-]+[\\/])+[A-Za-z0-9_.@-]+|(?:[A-Za-z0-9_.-]+(?::\d+(?::\d+)?|\(\d+(?:,\d+)?\))))(?::\d+(?::\d+)?|\(\d+(?:,\d+)?\))?/g;

const URL_SPAN_PATTERN = /\bhttps?:\/\/[^\s"'`<>]+/gi;

export type TerminalPathResolveOptions = {
  /** Remote federated terminals must never expand `~/` against the viewer's local home directory. */
  isRemote?: boolean;
};

/**
 * Extracts clickable previewable workspace `file:line:col` matches from a
 * logical terminal line, skipping HTTP(S) URLs, hostnames, secrets, and
 * unpreviewable files.
 */
export function findWorkspaceFileLinks(
  lineText: string,
  cwd?: string,
  options?: TerminalPathResolveOptions,
): WorkspaceFileLinkMatch[] {
  if (!lineText) return [];
  const urlSpans: Array<{ start: number; end: number }> = [];
  URL_SPAN_PATTERN.lastIndex = 0;
  let urlMatch: RegExpExecArray | null;
  while ((urlMatch = URL_SPAN_PATTERN.exec(lineText)) !== null) {
    urlSpans.push({ start: urlMatch.index, end: urlMatch.index + urlMatch[0].length });
  }

  const matches: WorkspaceFileLinkMatch[] = [];
  let urlCursor = 0;
  FILE_TOKEN_PATTERN.lastIndex = 0;
  let tokenMatch: RegExpExecArray | null;
  while ((tokenMatch = FILE_TOKEN_PATTERN.exec(lineText)) !== null) {
    const startIndex = tokenMatch.index;
    let rawText = tokenMatch[0];
    // Strip trailing sentence punctuation that is not part of a `(line,col)` suffix.
    rawText = rawText.replace(/[.,;:!?]+$/, "");
    if (!rawText) continue;
    const endIndex = startIndex + rawText.length;

    while (urlCursor < urlSpans.length && urlSpans[urlCursor]!.end <= startIndex) {
      urlCursor += 1;
    }
    if (urlCursor < urlSpans.length && endIndex > urlSpans[urlCursor]!.start) {
      continue;
    }
    // Reject tokens immediately preceded by `://`, `@`, `.`, slashes, or
    // identifier chars so matches cannot start mid-token (e.g. after a dot in
    // `api.example.com:8080` or an email/URL host path).
    const before = startIndex > 0 ? lineText[startIndex - 1] : undefined;
    if (before && /[A-Za-z0-9_@:./\\]/.test(before)) {
      continue;
    }

    const parsed = parseWorkspaceFileToken(rawText, cwd, options);
    if (!parsed) continue;
    matches.push({
      ...parsed,
      startIndex,
      endIndex,
      rawText,
    });
  }
  return matches;
}

function parseWorkspaceFileToken(
  rawText: string,
  cwd?: string,
  options?: TerminalPathResolveOptions,
): TerminalFileLinkTarget | undefined {
  let pathPart = rawText;
  let line: number | undefined;
  let column: number | undefined;

  const parenMatch = /\((\d+)(?:,(\d+))?\)$/.exec(pathPart);
  if (parenMatch) {
    line = positiveInt(parenMatch[1]);
    column = positiveInt(parenMatch[2]);
    pathPart = pathPart.slice(0, parenMatch.index);
  } else {
    const colonMatch = /:(\d+)(?::(\d+))?$/.exec(pathPart);
    if (colonMatch) {
      line = positiveInt(colonMatch[1]);
      column = positiveInt(colonMatch[2]);
      pathPart = pathPart.slice(0, colonMatch.index);
    }
  }
  if (!pathPart || pathPart.endsWith("/") || pathPart.endsWith("\\")) {
    return undefined;
  }

  // Skip version strings like `1.2.3` or pure numeric tokens.
  if (/^\d+(?:\.\d+)+$/.test(pathPart)) {
    return undefined;
  }
  const hasSeparator = pathPart.includes("/") || pathPart.includes("\\");
  const base = pathBasename(pathPart);
  if (!hasSeparator && line === undefined) {
    return undefined;
  }
  if (!base || base === "." || base === "..") {
    return undefined;
  }

  const resolvedPath = resolveTerminalPath(pathPart, cwd, options);
  if (!resolvedPath || !isFilePreviewPath(resolvedPath)) return undefined;

  return {
    path: resolvedPath,
    label: base,
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
  };
}

export function resolveTerminalPath(
  rawPath: string,
  cwd?: string,
  options?: TerminalPathResolveOptions,
): string | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return normalizePosixOrWindowsPath(trimmed);
  }
  if (trimmed.startsWith("~/")) {
    if (options?.isRemote) return undefined;
    const home = typeof window !== "undefined"
      ? (window as unknown as { __pwragentHomeDir?: string }).__pwragentHomeDir
      : undefined;
    if (!home) return undefined;
    return normalizePosixOrWindowsPath(`${home.replace(/[\\/]+$/, "")}/${trimmed.slice(2)}`);
  }
  if (!cwd) return undefined;
  const separator = cwd.includes("\\") && !cwd.includes("/") ? "\\" : "/";
  const base = cwd.replace(/[\\/]+$/, "");
  return normalizePosixOrWindowsPath(`${base}${separator}${trimmed}`);
}

function normalizePosixOrWindowsPath(input: string): string {
  const isWindows = /^[A-Za-z]:[\\/]/.test(input);
  const slash = isWindows ? "\\" : "/";
  const normalized = input.replace(/[\\/]+/g, "/");
  const prefix = isWindows ? normalized.slice(0, 2) : normalized.startsWith("/") ? "/" : "";
  const rest = isWindows ? normalized.slice(2) : normalized.startsWith("/") ? normalized.slice(1) : normalized;
  const segments: string[] = [];
  for (const segment of rest.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (segments.length > 0) segments.pop();
      continue;
    }
    segments.push(segment);
  }
  if (isWindows) {
    return `${prefix}${slash}${segments.join(slash)}`;
  }
  return `${prefix}${segments.join("/")}`;
}

function pathBasename(filePath: string): string {
  const normalized = filePath.replace(/[\\/]+$/, "");
  const index = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"));
  return index >= 0 ? normalized.slice(index + 1) : normalized;
}

function positiveInt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

type RowTextMapping = {
  rowIndex: number;
  text: string;
  startOffset: number;
  /** 1-based starting terminal column for each UTF-16 code unit in `text`. */
  startCols: number[];
  /** 1-based ending terminal column for each UTF-16 code unit in `text`. */
  endCols: number[];
};

const MAX_WRAP_LOOKBACK_ROWS = 8;
const MAX_WRAP_LOOKAHEAD_ROWS = 8;

function extractRowTextAndColumns(
  line: IBufferLine,
  cols: number,
  trimRight: boolean,
  reusableCell: ReturnType<Terminal["buffer"]["active"]["getNullCell"]> | undefined,
): { text: string; startCols: number[]; endCols: number[] } {
  if (typeof line.getCell !== "function" || cols <= 0) {
    const text = line.translateToString(trimRight);
    const startCols: number[] = new Array(text.length);
    const endCols: number[] = new Array(text.length);
    for (let i = 0; i < text.length; i += 1) {
      startCols[i] = i + 1;
      endCols[i] = i + 1;
    }
    return { text, startCols, endCols };
  }

  let rawText = "";
  const startCols: number[] = [];
  const endCols: number[] = [];
  let lastWrittenLength = 0;
  let lastNonWhitespaceLength = 0;
  const maxCol = Math.min(cols, typeof line.length === "number" ? line.length : cols);

  for (let col = 0; col < maxCol; col += 1) {
    const cell = line.getCell(col, reusableCell);
    if (!cell) continue;
    const width = cell.getWidth();
    if (width === 0) continue;
    const chars = cell.getChars();
    const emitted = chars || " ";
    const cellStart = col + 1;
    const cellEnd = col + Math.max(1, width);
    rawText += emitted;
    for (let i = 0; i < emitted.length; i += 1) {
      startCols.push(cellStart);
      endCols.push(cellEnd);
    }
    if (chars) {
      lastWrittenLength = rawText.length;
      if (chars !== " ") {
        lastNonWhitespaceLength = rawText.length;
      }
    }
  }

  // Always drop trailing unwritten empty cells (e.g. wide-char wrap padding at
  // `cols - 1`) so wrapped rows do not gain a synthetic space, while preserving
  // literal trailing spaces on non-final wrapped rows.
  const finalLength = trimRight ? lastNonWhitespaceLength : lastWrittenLength;
  if (finalLength < rawText.length) {
    return {
      text: rawText.slice(0, finalLength),
      startCols: startCols.slice(0, finalLength),
      endCols: endCols.slice(0, finalLength),
    };
  }
  return { text: rawText, startCols, endCols };
}

/**
 * Registers a guarded xterm link provider for workspace `file:line:col` paths,
 * supporting wrapped logical lines across terminal rows and wide/emoji glyphs.
 */
export function createWorkspaceFileLinkProvider(
  terminal: Terminal,
  options: {
    getCwd: () => string | undefined;
    isRemote?: () => boolean;
    onOpenFile: (target: TerminalFileLinkTarget) => void;
  },
): ILinkProvider {
  return guardLinkProvider({
    provideLinks(bufferLineNumber, callback) {
      const buffer = terminal.buffer.active;
      const zeroBasedLine = bufferLineNumber - 1;
      if (zeroBasedLine < 0 || zeroBasedLine >= buffer.length) {
        callback(undefined);
        return;
      }

      // Walk back to the start of the wrapped logical line within a bounded window
      // so hovering a deeply wrapped line stays O(1) and always includes `zeroBasedLine`.
      let startRow = zeroBasedLine;
      while (startRow > 0 && zeroBasedLine - startRow < MAX_WRAP_LOOKBACK_ROWS) {
        const line = buffer.getLine(startRow);
        if (!line?.isWrapped) break;
        startRow -= 1;
      }

      const endRowLimit = Math.min(buffer.length - 1, zeroBasedLine + MAX_WRAP_LOOKAHEAD_ROWS);
      const reusableCell = typeof buffer.getNullCell === "function" ? buffer.getNullCell() : undefined;
      const rows: RowTextMapping[] = [];
      let fullText = "";
      for (let rowIndex = startRow; rowIndex <= endRowLimit; rowIndex += 1) {
        const line: IBufferLine | undefined = buffer.getLine(rowIndex);
        if (!line) break;
        if (rowIndex > startRow && !line.isWrapped) break;
        const nextLine = rowIndex < endRowLimit ? buffer.getLine(rowIndex + 1) : undefined;
        const trimRight = !nextLine?.isWrapped;
        const mapped = extractRowTextAndColumns(line, terminal.cols, trimRight, reusableCell);
        rows.push({
          rowIndex,
          text: mapped.text,
          startOffset: fullText.length,
          startCols: mapped.startCols,
          endCols: mapped.endCols,
        });
        fullText += mapped.text;
      }

      const matches = findWorkspaceFileLinks(fullText, options.getCwd(), {
        isRemote: options.isRemote?.() ?? false,
      });
      if (matches.length === 0) {
        callback(undefined);
        return;
      }

      const links: ILink[] = [];
      for (const match of matches) {
        const startPos = offsetToBufferPosition(rows, match.startIndex, "start");
        const endPos = offsetToBufferPosition(rows, match.endIndex - 1, "end");
        if (!startPos || !endPos) continue;
        // Only emit links that intersect the requested physical line.
        if (bufferLineNumber < startPos.y || bufferLineNumber > endPos.y) continue;
        links.push({
          text: match.rawText,
          range: {
            start: startPos,
            end: endPos,
          },
          activate(event) {
            if (event.button !== 0 || terminal.hasSelection()) return;
            try {
              options.onOpenFile({
                path: match.path,
                label: match.label,
                ...(match.line !== undefined ? { line: match.line } : {}),
                ...(match.column !== undefined ? { column: match.column } : {}),
              });
            } catch {
              // Keep xterm pointer handling resilient.
            }
          },
        });
      }

      callback(links.length > 0 ? links : undefined);
    },
  });
}

function offsetToBufferPosition(
  rows: readonly RowTextMapping[],
  offset: number,
  edge: "start" | "end",
): { x: number; y: number } | undefined {
  for (const row of rows) {
    const rowEnd = row.startOffset + row.text.length;
    if (offset >= row.startOffset && offset < rowEnd) {
      const localOffset = offset - row.startOffset;
      const col = edge === "start" ? row.startCols[localOffset] : row.endCols[localOffset];
      if (col === undefined) return undefined;
      return {
        x: col,
        y: row.rowIndex + 1,
      };
    }
  }
  return undefined;
}
