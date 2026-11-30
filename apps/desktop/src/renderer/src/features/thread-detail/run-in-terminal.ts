const RUNNABLE_SHELL_LANGUAGES = new Set([
  "bash",
  "bat",
  "cmd",
  "console",
  "dos",
  "fish",
  "ps1",
  "pwsh",
  "powershell",
  "sh",
  "shell",
  "shellscript",
  "shellsession",
  "terminal",
  "zsh",
]);

const SESSION_PROMPT_LANGUAGES = new Set(["console", "shellsession"]);

const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";

/** Maximum UTF-16 code units attached to the composer from a terminal snippet. */
export const TERMINAL_COMPOSER_SNIPPET_MAX_CHARS = 8_192;

/**
 * Normalize a fenced code block's `language-*` class name or bare language id.
 */
function normalizeLanguageToken(languageClassName?: string): string | undefined {
  if (!languageClassName) return undefined;
  const trimmed = languageClassName.trim().toLowerCase();
  if (!trimmed) return undefined;
  const token = trimmed.startsWith("language-") ? trimmed.slice("language-".length) : trimmed;
  return token.trim() || undefined;
}

/**
 * Whether a Markdown code fence represents a shell command block eligible for
 * explicit operator-initiated "Run in terminal".
 */
export function isRunnableShellLanguage(languageClassName?: string): boolean {
  const token = normalizeLanguageToken(languageClassName);
  return token !== undefined && RUNNABLE_SHELL_LANGUAGES.has(token);
}

/**
 * Extract the runnable command text from a Markdown shell code block.
 * Returns undefined for empty/whitespace-only blocks.
 */
export function extractRunnableShellCommand(
  code: string,
  languageClassName?: string,
): string | undefined {
  const normalized = code.replace(/\r\n?/g, "\n").replace(/\n+$/, "");
  if (!normalized.trim()) {
    return undefined;
  }
  const token = normalizeLanguageToken(languageClassName);
  const lines = normalized.split("\n");
  if (token && SESSION_PROMPT_LANGUAGES.has(token)) {
    const promptLines = lines
      .map((line) => stripShellPromptPrefix(line))
      .filter((line): line is string => line !== undefined);
    if (promptLines.length > 0) {
      const joined = promptLines.join("\n").trim();
      return joined || undefined;
    }
  }
  const nonEmptyLines = lines.filter((line) => line.trim().length > 0);
  if (nonEmptyLines.length > 0 && nonEmptyLines.every((line) => stripShellPromptPrefix(line) !== undefined)) {
    const stripped = lines
      .map((line) => (line.trim().length === 0 ? "" : stripShellPromptPrefix(line) ?? line))
      .join("\n")
      .trim();
    return stripped || undefined;
  }
  return normalized.trim() ? normalized : undefined;
}

function stripShellPromptPrefix(line: string): string | undefined {
  const match = /^\s*(?:\$|%)\s+(.*)$/.exec(line);
  return match ? match[1] : undefined;
}

/**
 * Strip raw control sequences and C0/C1 control bytes (except tab and newline)
 * so untrusted Markdown or tool text cannot inject escape sequences or break
 * out of bracketed paste when explicitly run in a terminal.
 */
export function sanitizeCommandForTerminalInput(command: string): string {
  const normalized = command
    .replace(/\r\n?/g, "\n")
    .replaceAll(BRACKETED_PASTE_START, "")
    .replaceAll(BRACKETED_PASTE_END, "");
  return stripUnsafeTerminalControls(normalized).replace(/\n+$/, "");
}

/**
 * Format an operator-approved command string for writing to a PTY.
 *
 * Uses bracketed paste (`\x1b[200~...\x1b[201~`) whenever the shell has
 * bracketed-paste mode enabled (or when explicitly requested) so multi-line
 * commands arrive atomically as one edit before `\r` executes them.
 */
export function formatCommandForTerminalWrite(
  command: string,
  options: { bracketedPaste?: boolean } = {},
): string | undefined {
  const sanitized = sanitizeCommandForTerminalInput(command);
  if (!sanitized.trim()) {
    return undefined;
  }
  const isMultiline = sanitized.includes("\n");
  if (options.bracketedPaste) {
    return `${BRACKETED_PASTE_START}${sanitized}${BRACKETED_PASTE_END}\r`;
  }
  if (isMultiline) {
    return `${sanitized.replace(/\n/g, "\r")}\r`;
  }
  return `${sanitized}\r`;
}

/**
 * Strip ANSI/OSC/CSI/DCS/APC/PM/SOS escape sequences and unsafe C0/C1 control
 * characters while preserving printable text, tabs, and newlines.
 */
export function stripUnsafeTerminalControls(text: string): string {
  let result = text
    // OSC sequences (BEL or ST terminated)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    // DCS, SOS, PM, APC sequences (ST terminated)
    .replace(/\x1b[PX^_][\s\S]*?(?:\x1b\\|$)/g, "")
    // CSI sequences
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    // 2-byte ESC sequences
    .replace(/\x1b[@-Z\\-_]/g, "")
    // Any remaining ESC
    .replace(/\x1b/g, "");
  // Strip C0 controls except \t (0x09) and \n (0x0A), DEL (0x7F), and C1 (0x80-0x9F)
  result = result.replace(/[\x00-\x08\x0b-\x0c\x0e-\x1f\x7f-\x9f]/g, "");
  return result;
}

/**
 * Sanitize raw terminal text (selection or rendered screen lines) into clean
 * bounded plain text suitable for opt-in composer attachment.
 */
export function sanitizeTerminalSnippetText(
  rawText: string,
  maxChars: number = TERMINAL_COMPOSER_SNIPPET_MAX_CHARS,
): { text: string; truncated: boolean } {
  const limit = Math.max(1, Math.min(TERMINAL_COMPOSER_SNIPPET_MAX_CHARS, Math.floor(maxChars)));
  const cleaned = stripUnsafeTerminalControls(rawText.replace(/\r\n?/g, "\n"))
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/^\n+|\n+$/g, "");
  if (cleaned.length <= limit) {
    return { text: cleaned, truncated: false };
  }
  let start = cleaned.length - limit;
  // Never start on a trailing UTF-16 low surrogate.
  if (start < cleaned.length && /[\uDC00-\uDFFF]/.test(cleaned[start] ?? "")) {
    start += 1;
  }
  return { text: cleaned.slice(start), truncated: true };
}

/**
 * Format a bounded, sanitized terminal selection or output snippet into a
 * Markdown block for explicit opt-in insertion into the composer draft.
 */
export function formatTerminalSnippetForComposer(
  rawText: string,
  options: {
    label?: string;
    selection?: boolean;
    maxChars?: number;
  } = {},
): string | undefined {
  const { text, truncated } = sanitizeTerminalSnippetText(rawText, options.maxChars);
  if (!text.trim()) {
    return undefined;
  }
  const safeLabel = options.label
    ? stripUnsafeTerminalControls(options.label).replace(/[`\r\n]/g, "").trim().slice(0, 60)
    : undefined;
  const kind = options.selection ? "Terminal selection" : "Terminal output";
  const headerBase = safeLabel ? `${kind} (\`${safeLabel}\`)` : kind;
  const header = truncated
    ? `${headerBase} (truncated to last ${text.length.toLocaleString()} chars):`
    : `${headerBase}:`;
  const fence = buildSafeCodeFence(text);
  return `${header}\n${fence}text\n${text}\n${fence}`;
}

function buildSafeCodeFence(content: string): string {
  let longest = 0;
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > longest) {
      longest = match[0].length;
    }
  }
  return "`".repeat(Math.max(3, longest + 1));
}

export type TerminalBufferLineLike = {
  isWrapped?: boolean;
  translateToString: (trimRight?: boolean) => string;
};

export type TerminalBufferLike = {
  length: number;
  getLine: (index: number) => TerminalBufferLineLike | undefined;
};

/**
 * Read up to `maxLines` trailing non-empty logical lines (and bounded by
 * `maxChars`) by walking backwards from the active buffer tail. Stays
 * O(min(scrollback, maxLines)) instead of scanning an entire scrollback buffer.
 */
export function readTerminalBufferTail(
  buffer: TerminalBufferLike | undefined,
  maxLines: number,
  maxChars: number = TERMINAL_COMPOSER_SNIPPET_MAX_CHARS * 2,
): string {
  if (!buffer || buffer.length <= 0 || maxLines <= 0) {
    return "";
  }
  const charBudget = Math.max(1, Math.floor(maxChars));
  const collected: string[] = [];
  let totalChars = 0;
  let index = buffer.length - 1;

  // Skip trailing blank rows at the bottom of the viewport.
  while (index >= 0) {
    const line = buffer.getLine(index);
    if (line && line.translateToString(true).trim().length > 0) {
      break;
    }
    index -= 1;
  }

  while (index >= 0 && collected.length < maxLines && totalChars < charBudget) {
    const wrappedParts: string[] = [];
    let current = buffer.getLine(index);
    let logicalChars = 0;
    while (current) {
      const text = current.translateToString(wrappedParts.length === 0);
      wrappedParts.push(text);
      logicalChars += text.length;
      if (!current.isWrapped || index === 0 || logicalChars >= charBudget) {
        index -= 1;
        break;
      }
      index -= 1;
      current = buffer.getLine(index);
    }
    if (wrappedParts.length === 0) {
      index -= 1;
      continue;
    }
    wrappedParts.reverse();
    const logicalLine = wrappedParts.join("");
    collected.push(logicalLine);
    totalChars += logicalLine.length + 1;
  }

  collected.reverse();
  return collected.join("\n");
}
