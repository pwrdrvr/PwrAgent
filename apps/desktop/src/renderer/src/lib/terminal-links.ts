import type {
  IBufferLine,
  IDisposable,
  ILink,
  ILinkHandler,
  ILinkProvider,
  Terminal,
} from "@xterm/xterm";
import type { WebLinksAddon } from "@xterm/addon-web-links";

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
  if (!decodedPath) return undefined;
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
  const previousRegister = patchedTerminal.registerLinkProvider;
  patchedTerminal.registerLinkProvider = (provider: ILinkProvider) =>
    originalRegister(guardLinkProvider(provider));
  try {
    terminal.loadAddon(addon);
  } finally {
    patchedTerminal.registerLinkProvider = previousRegister;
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

// Matches POSIX/Windows paths with an explicit file extension or directory
// segment plus optional `:line`, `:line:col`, or `(line,col)` suffix.
const FILE_TOKEN_PATTERN =
  /(?:[A-Za-z]:\\[^\s"'`<>|()[\]{}]+|(?:~\/|\.\.?\/|\/)?(?:[A-Za-z0-9_.@-]+[\\/])+[A-Za-z0-9_.@-]+|(?:[A-Za-z0-9_-]+\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?|\(\d+(?:,\d+)?\))))(?::\d+(?::\d+)?|\(\d+(?:,\d+)?\))?/g;

const URL_SPAN_PATTERN = /\bhttps?:\/\/[^\s"'`<>]+/gi;

const KNOWN_FILENAME_WITHOUT_EXT = new Set([
  "Dockerfile",
  "Makefile",
  "Procfile",
  "LICENSE",
  "README",
  "CHANGELOG",
]);

/**
 * Extracts clickable workspace `file:line:col` matches from a logical terminal
 * line, skipping HTTP(S) URLs, bare hostnames, and numeric version strings.
 */
export function findWorkspaceFileLinks(
  lineText: string,
  cwd?: string,
): WorkspaceFileLinkMatch[] {
  if (!lineText) return [];
  const urlSpans: Array<{ start: number; end: number }> = [];
  URL_SPAN_PATTERN.lastIndex = 0;
  let urlMatch: RegExpExecArray | null;
  while ((urlMatch = URL_SPAN_PATTERN.exec(lineText)) !== null) {
    urlSpans.push({ start: urlMatch.index, end: urlMatch.index + urlMatch[0].length });
  }

  const matches: WorkspaceFileLinkMatch[] = [];
  FILE_TOKEN_PATTERN.lastIndex = 0;
  let tokenMatch: RegExpExecArray | null;
  while ((tokenMatch = FILE_TOKEN_PATTERN.exec(lineText)) !== null) {
    const startIndex = tokenMatch.index;
    let rawText = tokenMatch[0];
    // Strip trailing sentence punctuation that is not part of a `(line,col)` suffix.
    rawText = rawText.replace(/[.,;:!?]+$/, "");
    if (!rawText) continue;
    const endIndex = startIndex + rawText.length;

    if (urlSpans.some((span) => startIndex < span.end && endIndex > span.start)) {
      continue;
    }
    // Reject tokens immediately preceded by `://`, `@`, or identifier chars
    // (e.g. email addresses or URL host paths).
    const before = startIndex > 0 ? lineText[startIndex - 1] : undefined;
    if (before && /[A-Za-z0-9_@:]/.test(before)) {
      continue;
    }

    const parsed = parseWorkspaceFileToken(rawText, cwd);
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
  // Skip bare hostnames without path separator when there is no line number
  // (e.g., `example.com`), and require either a path separator or a known
  // file-extension + line suffix.
  const hasSeparator = pathPart.includes("/") || pathPart.includes("\\");
  const base = pathBasename(pathPart);
  if (!hasSeparator && line === undefined) {
    return undefined;
  }
  if (!base || base === "." || base === "..") {
    return undefined;
  }
  if (!hasSeparator && !base.includes(".") && !KNOWN_FILENAME_WITHOUT_EXT.has(base)) {
    return undefined;
  }
  // Require a plausible filename (extension or known extensionless file) when
  // matching a slash path without line numbers so ratios like `1/2` or
  // `foo/bar` aren't treated as files unless they look like a file path.
  if (hasSeparator && line === undefined && !base.includes(".") && !KNOWN_FILENAME_WITHOUT_EXT.has(base)) {
    return undefined;
  }

  const resolvedPath = resolveTerminalPath(pathPart, cwd);
  if (!resolvedPath) return undefined;

  return {
    path: resolvedPath,
    label: base,
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
  };
}

export function resolveTerminalPath(rawPath: string, cwd?: string): string | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return normalizePosixOrWindowsPath(trimmed);
  }
  if (trimmed.startsWith("~/")) {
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

/**
 * Registers a guarded xterm link provider for workspace `file:line:col` paths,
 * supporting wrapped logical lines across terminal rows.
 */
export function createWorkspaceFileLinkProvider(
  terminal: Terminal,
  options: {
    getCwd: () => string | undefined;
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

      // Walk back to the start of the wrapped logical line.
      let startRow = zeroBasedLine;
      while (startRow > 0) {
        const line = buffer.getLine(startRow);
        if (!line?.isWrapped) break;
        startRow -= 1;
      }

      // Collect all physical rows belonging to this logical line (bounded).
      const rows: Array<{ rowIndex: number; text: string; startOffset: number }> = [];
      let fullText = "";
      const maxRows = 16;
      for (let rowIndex = startRow; rowIndex < buffer.length && rows.length < maxRows; rowIndex += 1) {
        const line: IBufferLine | undefined = buffer.getLine(rowIndex);
        if (!line) break;
        if (rowIndex > startRow && !line.isWrapped) break;
        const nextLine = buffer.getLine(rowIndex + 1);
        const trimRight = !nextLine?.isWrapped;
        const text = line.translateToString(trimRight);
        rows.push({ rowIndex, text, startOffset: fullText.length });
        fullText += text;
      }

      const matches = findWorkspaceFileLinks(fullText, options.getCwd());
      if (matches.length === 0) {
        callback(undefined);
        return;
      }

      const links: ILink[] = [];
      for (const match of matches) {
        const startPos = offsetToBufferPosition(rows, match.startIndex);
        const endPos = offsetToBufferPosition(rows, match.endIndex - 1);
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
  rows: readonly { rowIndex: number; text: string; startOffset: number }[],
  offset: number,
): { x: number; y: number } | undefined {
  for (const row of rows) {
    const rowEnd = row.startOffset + row.text.length;
    if (offset >= row.startOffset && offset < rowEnd) {
      return {
        x: offset - row.startOffset + 1,
        y: row.rowIndex + 1,
      };
    }
  }
  return undefined;
}
