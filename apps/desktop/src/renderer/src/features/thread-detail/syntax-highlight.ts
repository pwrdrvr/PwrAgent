import { useEffect, useMemo, useRef, useState } from "react";
import type { HighlighterCore, LanguageRegistration } from "@shikijs/core";

export type SyntaxToken = {
  content: string;
  color?: string;
  italic?: boolean;
  bold?: boolean;
};

export type SyntaxLine = SyntaxToken[];

export const MAX_SYNTAX_HIGHLIGHT_CHARS = 64_000;
export const MAX_SYNTAX_HIGHLIGHT_LINES = 1_500;
export const MAX_SYNTAX_HIGHLIGHT_LINE_LENGTH = 2_000;
const RAF_HIGHLIGHT_CHAR_LIMIT = 12_000;
const STREAM_HIGHLIGHT_DEBOUNCE_SMALL_MS = 120;
const STREAM_HIGHLIGHT_DEBOUNCE_MEDIUM_MS = 240;
const STREAM_HIGHLIGHT_DEBOUNCE_LARGE_MS = 400;

export function streamHighlightDebounceMs(charLength: number): number {
  if (charLength <= 4_000) {
    return STREAM_HIGHLIGHT_DEBOUNCE_SMALL_MS;
  }
  if (charLength <= 16_000) {
    return STREAM_HIGHLIGHT_DEBOUNCE_MEDIUM_MS;
  }
  return STREAM_HIGHLIGHT_DEBOUNCE_LARGE_MS;
}

const MAX_CACHE_ENTRIES = 256;
const MAX_CACHE_CHARS = 2_000_000;

function ownLookup<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

const SHIKI_THEME_NAME = "pwragent-css-vars";
const DEFAULT_FOREGROUND_VAR = "var(--syntax-foreground)";

type GrammarLoader = () => Promise<{ default: LanguageRegistration[] }>;

// Every dynamic import uses a literal module specifier so Vite chunks each
// grammar lazily and scripts/renderer-bytecode-scope.mjs can statically scan
// the module graph.
const GRAMMAR_LOADERS = {
  bash: () => import("@shikijs/langs/bash"),
  c: () => import("@shikijs/langs/c"),
  cpp: () => import("@shikijs/langs/cpp"),
  csharp: () => import("@shikijs/langs/csharp"),
  css: () => import("@shikijs/langs/css"),
  diff: () => import("@shikijs/langs/diff"),
  docker: () => import("@shikijs/langs/docker"),
  elixir: () => import("@shikijs/langs/elixir"),
  go: () => import("@shikijs/langs/go"),
  graphql: () => import("@shikijs/langs/graphql"),
  haskell: () => import("@shikijs/langs/haskell"),
  html: () => import("@shikijs/langs/html"),
  ini: () => import("@shikijs/langs/ini"),
  java: () => import("@shikijs/langs/java"),
  javascript: () => import("@shikijs/langs/javascript"),
  json: () => import("@shikijs/langs/json"),
  jsonc: () => import("@shikijs/langs/jsonc"),
  jsx: () => import("@shikijs/langs/jsx"),
  kotlin: () => import("@shikijs/langs/kotlin"),
  latex: () => import("@shikijs/langs/latex"),
  lua: () => import("@shikijs/langs/lua"),
  make: () => import("@shikijs/langs/make"),
  markdown: () => import("@shikijs/langs/markdown"),
  php: () => import("@shikijs/langs/php"),
  powershell: () => import("@shikijs/langs/powershell"),
  prisma: () => import("@shikijs/langs/prisma"),
  proto: () => import("@shikijs/langs/proto"),
  python: () => import("@shikijs/langs/python"),
  ruby: () => import("@shikijs/langs/ruby"),
  rust: () => import("@shikijs/langs/rust"),
  scala: () => import("@shikijs/langs/scala"),
  scss: () => import("@shikijs/langs/scss"),
  sql: () => import("@shikijs/langs/sql"),
  swift: () => import("@shikijs/langs/swift"),
  toml: () => import("@shikijs/langs/toml"),
  tsx: () => import("@shikijs/langs/tsx"),
  typescript: () => import("@shikijs/langs/typescript"),
  xml: () => import("@shikijs/langs/xml"),
  yaml: () => import("@shikijs/langs/yaml"),
  zig: () => import("@shikijs/langs/zig"),
} as const satisfies Record<string, GrammarLoader>;

export type SupportedSyntaxLanguage = keyof typeof GRAMMAR_LOADERS;

const LANGUAGE_ALIASES: Record<string, SupportedSyntaxLanguage> = {
  sh: "bash",
  shell: "bash",
  shellscript: "bash",
  zsh: "bash",
  console: "bash",
  "c++": "cpp",
  cc: "cpp",
  cxx: "cpp",
  h: "c",
  hh: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  cs: "csharp",
  "c#": "csharp",
  dockerfile: "docker",
  ex: "elixir",
  exs: "elixir",
  golang: "go",
  gql: "graphql",
  hs: "haskell",
  htm: "html",
  cfg: "ini",
  conf: "ini",
  properties: "ini",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsonl: "json",
  ndjson: "json",
  json5: "jsonc",
  kt: "kotlin",
  kts: "kotlin",
  tex: "latex",
  makefile: "make",
  mk: "make",
  md: "markdown",
  mdx: "markdown",
  patch: "diff",
  ps: "powershell",
  ps1: "powershell",
  pwsh: "powershell",
  protobuf: "proto",
  py: "python",
  python3: "python",
  rb: "ruby",
  rs: "rust",
  sass: "scss",
  less: "css",
  svg: "xml",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  yml: "yaml",
};

const DISPLAY_LABELS: Record<string, string> = {
  bash: "bash",
  c: "c",
  cpp: "c++",
  csharp: "c#",
  css: "css",
  diff: "diff",
  docker: "dockerfile",
  elixir: "elixir",
  go: "go",
  graphql: "graphql",
  haskell: "haskell",
  html: "html",
  ini: "ini",
  java: "java",
  javascript: "javascript",
  json: "json",
  jsonc: "jsonc",
  jsx: "jsx",
  kotlin: "kotlin",
  latex: "latex",
  lua: "lua",
  make: "makefile",
  markdown: "markdown",
  php: "php",
  powershell: "powershell",
  prisma: "prisma",
  proto: "protobuf",
  python: "python",
  ruby: "ruby",
  rust: "rust",
  scala: "scala",
  scss: "scss",
  sql: "sql",
  swift: "swift",
  toml: "toml",
  tsx: "tsx",
  typescript: "typescript",
  xml: "xml",
  yaml: "yaml",
  zig: "zig",
};

const FILE_NAME_LANGUAGES: Record<string, SupportedSyntaxLanguage> = {
  dockerfile: "docker",
  containerfile: "docker",
  makefile: "make",
  gnumakefile: "make",
  gemfile: "ruby",
  rakefile: "ruby",
  ".bashrc": "bash",
  ".zshrc": "bash",
  ".profile": "bash",
  ".env": "ini",
  ".gitignore": "ini",
  ".gitattributes": "ini",
  ".editorconfig": "ini",
  ".dockerignore": "ini",
};

const EXTENSION_LANGUAGES: Record<string, SupportedSyntaxLanguage> = {
  bash: "bash",
  c: "c",
  cc: "cpp",
  cfg: "ini",
  cjs: "javascript",
  conf: "ini",
  cpp: "cpp",
  cs: "csharp",
  css: "css",
  cts: "typescript",
  cxx: "cpp",
  diff: "diff",
  dockerfile: "docker",
  ex: "elixir",
  exs: "elixir",
  fish: "bash",
  go: "go",
  gql: "graphql",
  graphql: "graphql",
  h: "c",
  hh: "cpp",
  hpp: "cpp",
  hs: "haskell",
  htm: "html",
  html: "html",
  hxx: "cpp",
  ini: "ini",
  java: "java",
  js: "javascript",
  json: "json",
  jsonc: "jsonc",
  jsonl: "json",
  jsx: "jsx",
  kt: "kotlin",
  kts: "kotlin",
  less: "css",
  lua: "lua",
  md: "markdown",
  mdx: "markdown",
  mjs: "javascript",
  mk: "make",
  mts: "typescript",
  patch: "diff",
  php: "php",
  prisma: "prisma",
  properties: "ini",
  proto: "proto",
  ps1: "powershell",
  py: "python",
  pyi: "python",
  rb: "ruby",
  rs: "rust",
  sass: "scss",
  scala: "scala",
  scss: "scss",
  sh: "bash",
  sql: "sql",
  svg: "xml",
  swift: "swift",
  tex: "latex",
  toml: "toml",
  ts: "typescript",
  tsx: "tsx",
  xml: "xml",
  yaml: "yaml",
  yml: "yaml",
  zig: "zig",
  zsh: "bash",
};

export function normalizeSyntaxLanguage(
  raw: string | undefined,
): SupportedSyntaxLanguage | undefined {
  if (!raw) {
    return undefined;
  }
  const token = raw.trim().toLowerCase().replace(/^language-/, "").split(/[\s{:]/, 1)[0];
  if (!token) {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(GRAMMAR_LOADERS, token)) {
    return token as SupportedSyntaxLanguage;
  }
  return ownLookup(LANGUAGE_ALIASES, token);
}

export function formatCodeLanguageLabel(raw: string | undefined): string | undefined {
  if (!raw) {
    return undefined;
  }
  const normalized = normalizeSyntaxLanguage(raw);
  if (normalized) {
    return ownLookup(DISPLAY_LABELS, normalized) ?? normalized;
  }
  const cleaned = raw.trim().toLowerCase().replace(/^language-/, "").split(/[\s{:]/, 1)[0];
  if (!cleaned || cleaned === "text" || cleaned === "plaintext" || cleaned === "plain") {
    return undefined;
  }
  return cleaned.length <= 24 ? cleaned : cleaned.slice(0, 24);
}

export function inferSyntaxLanguageFromPath(
  filePath: string | undefined,
): SupportedSyntaxLanguage | undefined {
  if (!filePath) {
    return undefined;
  }
  const baseName = filePath.split(/[\\/]/).pop()?.trim().toLowerCase();
  if (!baseName) {
    return undefined;
  }
  const byName = ownLookup(FILE_NAME_LANGUAGES, baseName);
  if (byName) {
    return byName;
  }
  if (baseName.startsWith("dockerfile.")) {
    return "docker";
  }
  if (baseName.startsWith("makefile.")) {
    return "make";
  }
  const dotIndex = baseName.lastIndexOf(".");
  if (dotIndex <= 0 || dotIndex === baseName.length - 1) {
    return undefined;
  }
  const ext = baseName.slice(dotIndex + 1);
  return ownLookup(EXTENSION_LANGUAGES, ext);
}

export function isHighlightableCode(code: string): boolean {
  if (!code || code.length > MAX_SYNTAX_HIGHLIGHT_CHARS) {
    return false;
  }
  let lineCount = 1;
  let lineLength = 0;
  for (let index = 0; index < code.length; index += 1) {
    const ch = code.charCodeAt(index);
    if (ch === 0x0d) {
      if (code.charCodeAt(index + 1) === 0x0a) {
        continue;
      }
      lineCount += 1;
      if (lineCount > MAX_SYNTAX_HIGHLIGHT_LINES) {
        return false;
      }
      lineLength = 0;
    } else if (ch === 0x0a) {
      lineCount += 1;
      if (lineCount > MAX_SYNTAX_HIGHLIGHT_LINES) {
        return false;
      }
      lineLength = 0;
    } else {
      lineLength += 1;
      if (lineLength > MAX_SYNTAX_HIGHLIGHT_LINE_LENGTH) {
        return false;
      }
    }
  }
  return true;
}

let highlighterInstance: HighlighterCore | undefined;
let highlighterPromise: Promise<HighlighterCore> | undefined;
const loadedLanguages = new Set<SupportedSyntaxLanguage>();
const pendingLanguages = new Map<SupportedSyntaxLanguage, Promise<boolean>>();
const failedLanguages = new Set<SupportedSyntaxLanguage>();

type CacheEntry = {
  chars: number;
  lines: SyntaxLine[];
};

const highlightCache = new Map<string, CacheEntry>();
let highlightCacheChars = 0;

function cacheKey(language: SupportedSyntaxLanguage, code: string): string {
  return `${language}:${code}`;
}

function getCachedLines(
  language: SupportedSyntaxLanguage,
  code: string,
): SyntaxLine[] | undefined {
  const key = cacheKey(language, code);
  const entry = highlightCache.get(key);
  if (!entry) {
    return undefined;
  }
  // Refresh LRU order.
  highlightCache.delete(key);
  highlightCache.set(key, entry);
  return entry.lines;
}

function putCachedLines(
  language: SupportedSyntaxLanguage,
  code: string,
  lines: SyntaxLine[],
): void {
  const key = cacheKey(language, code);
  const chars = key.length;
  if (chars > MAX_CACHE_CHARS) {
    return;
  }
  const existing = highlightCache.get(key);
  if (existing) {
    highlightCacheChars -= existing.chars;
    highlightCache.delete(key);
  }
  highlightCache.set(key, { chars, lines });
  highlightCacheChars += chars;
  for (const [oldestKey, oldestEntry] of highlightCache) {
    if (
      highlightCache.size <= MAX_CACHE_ENTRIES
      && highlightCacheChars <= MAX_CACHE_CHARS
    ) {
      break;
    }
    highlightCache.delete(oldestKey);
    highlightCacheChars -= oldestEntry.chars;
  }
}

async function ensureHighlighter(): Promise<HighlighterCore> {
  if (highlighterInstance) {
    return highlighterInstance;
  }
  highlighterPromise ??= Promise.all([
    import("@shikijs/core"),
    import("@shikijs/engine-javascript"),
  ])
    .then(async ([core, jsEngine]) => {
      const theme = core.createCssVariablesTheme({
        name: SHIKI_THEME_NAME,
        variablePrefix: "--syntax-",
        variableDefaults: {},
        fontStyle: true,
      });
      const instance = await core.createHighlighterCore({
        themes: [theme],
        langs: [],
        engine: jsEngine.createJavaScriptRegexEngine({ forgiving: true }),
      });
      highlighterInstance = instance;
      return instance;
    })
    .catch((error: unknown) => {
      highlighterPromise = undefined;
      throw error;
    });
  return highlighterPromise;
}

export async function ensureSyntaxLanguage(
  language: SupportedSyntaxLanguage,
): Promise<boolean> {
  if (loadedLanguages.has(language)) {
    return true;
  }
  if (failedLanguages.has(language)) {
    return false;
  }
  const inFlight = pendingLanguages.get(language);
  if (inFlight) {
    return inFlight;
  }
  const promise = (async () => {
    try {
      const [highlighter, grammarModule] = await Promise.all([
        ensureHighlighter(),
        GRAMMAR_LOADERS[language](),
      ]);
      await highlighter.loadLanguage(grammarModule.default);
      loadedLanguages.add(language);
      return true;
    } catch {
      if (highlighterInstance) {
        failedLanguages.add(language);
      }
      return false;
    } finally {
      pendingLanguages.delete(language);
    }
  })();
  pendingLanguages.set(language, promise);
  return promise;
}

export function highlightCodeSync(
  code: string,
  language: SupportedSyntaxLanguage,
  options?: { cache?: boolean },
): SyntaxLine[] | undefined {
  if (!isHighlightableCode(code)) {
    return undefined;
  }
  const cached = getCachedLines(language, code);
  if (cached) {
    return cached;
  }
  if (!highlighterInstance || !loadedLanguages.has(language)) {
    return undefined;
  }
  try {
    const result = highlighterInstance.codeToTokens(code, {
      lang: language,
      theme: SHIKI_THEME_NAME,
    });
    const lines: SyntaxLine[] = result.tokens.map((rawLine) => {
      const tokens: SyntaxToken[] = [];
      for (const rawToken of rawLine) {
        if (!rawToken.content) {
          continue;
        }
        const color = rawToken.color && rawToken.color !== DEFAULT_FOREGROUND_VAR
          ? rawToken.color
          : undefined;
        const fontStyle = rawToken.fontStyle ?? 0;
        const italic = (fontStyle & 1) !== 0;
        const bold = (fontStyle & 2) !== 0;
        const previous = tokens[tokens.length - 1];
        if (
          previous
          && previous.color === color
          && Boolean(previous.italic) === italic
          && Boolean(previous.bold) === bold
        ) {
          previous.content += rawToken.content;
        } else {
          tokens.push({
            content: rawToken.content,
            ...(color ? { color } : {}),
            ...(italic ? { italic: true } : {}),
            ...(bold ? { bold: true } : {}),
          });
        }
      }
      return tokens;
    });
    if (options?.cache !== false) {
      putCachedLines(language, code, lines);
    }
    return lines;
  } catch {
    return undefined;
  }
}

export async function highlightCodeAsync(
  code: string,
  language: SupportedSyntaxLanguage,
  options?: { cache?: boolean },
): Promise<SyntaxLine[] | undefined> {
  if (!isHighlightableCode(code)) {
    return undefined;
  }
  const cached = getCachedLines(language, code);
  if (cached) {
    return cached;
  }
  const ready = await ensureSyntaxLanguage(language);
  if (!ready) {
    return undefined;
  }
  return highlightCodeSync(code, language, options);
}

export function getCachedSyntaxHighlight(
  code: string,
  language: SupportedSyntaxLanguage,
): SyntaxLine[] | undefined {
  return getCachedLines(language, code);
}

export function getSyntaxHighlightCacheStats(): {
  entries: number;
  chars: number;
  maxEntries: number;
  maxChars: number;
} {
  return {
    entries: highlightCache.size,
    chars: highlightCacheChars,
    maxEntries: MAX_CACHE_ENTRIES,
    maxChars: MAX_CACHE_CHARS,
  };
}

/**
 * Returns syntax-highlighted lines for `(code, language)` once the language
 * grammar is loaded. Cache hits resolve synchronously on render to avoid
 * flicker; uncached blocks highlight asynchronously so streaming deltas never
 * block frames with O(N^2) re-tokenization or evict settled entries from the
 * shared LRU cache.
 */
export function useSyntaxHighlight(
  code: string,
  language: SupportedSyntaxLanguage | undefined,
): SyntaxLine[] | undefined {
  const canHighlight = Boolean(language && isHighlightableCode(code));
  const initialBlockRef = useRef<{
    code?: string;
    language?: SupportedSyntaxLanguage;
  }>({
    code: code || undefined,
    language,
  });
  if (initialBlockRef.current.language !== language) {
    initialBlockRef.current = {
      code: code || undefined,
      language,
    };
  } else if (initialBlockRef.current.code === undefined && code) {
    initialBlockRef.current = {
      code,
      language,
    };
  }
  const mutatedDuringMount = Boolean(
    initialBlockRef.current.code !== undefined && code !== initialBlockRef.current.code,
  );

  const syncLines = useMemo(() => {
    if (!canHighlight || !language) {
      return undefined;
    }
    const cached = getCachedLines(language, code);
    if (cached) {
      return cached;
    }
    // Only highlight synchronously on initial mount of a settled small block
    // whose grammar is already warm; streaming updates defer to the debounced
    // effect below so deltas never block frames or thrash the shared cache.
    if (
      !mutatedDuringMount
      && code.length <= RAF_HIGHLIGHT_CHAR_LIMIT
      && loadedLanguages.has(language)
    ) {
      return highlightCodeSync(code, language);
    }
    return undefined;
  }, [canHighlight, code, language, mutatedDuringMount]);

  const [asyncResult, setAsyncResult] = useState<{
    code: string;
    language: SupportedSyntaxLanguage;
    lines: SyntaxLine[];
  }>();

  useEffect(() => {
    if (!canHighlight || !language || syncLines) {
      return undefined;
    }

    let cancelled = false;
    let rafId: number | undefined;
    let timerId: ReturnType<typeof setTimeout> | undefined;

    const run = () => {
      void highlightCodeAsync(code, language, {
        cache: !mutatedDuringMount,
      }).then((lines) => {
        if (!cancelled && lines) {
          setAsyncResult({ code, language, lines });
        }
      });
    };

    if (mutatedDuringMount) {
      timerId = setTimeout(run, streamHighlightDebounceMs(code.length));
    } else if (
      code.length > RAF_HIGHLIGHT_CHAR_LIMIT
      && typeof window !== "undefined"
      && typeof window.requestAnimationFrame === "function"
    ) {
      rafId = window.requestAnimationFrame(run);
    } else {
      run();
    }

    return () => {
      cancelled = true;
      if (timerId !== undefined) {
        clearTimeout(timerId);
      }
      if (rafId !== undefined && typeof window !== "undefined") {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [canHighlight, code, language, mutatedDuringMount, syncLines]);

  if (!canHighlight || !language) {
    return undefined;
  }
  if (syncLines) {
    return syncLines;
  }
  if (asyncResult && asyncResult.code === code && asyncResult.language === language) {
    return asyncResult.lines;
  }
  return undefined;
}
