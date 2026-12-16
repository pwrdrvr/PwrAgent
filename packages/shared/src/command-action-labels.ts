const MAX_SEARCH_QUERY_LENGTH = 61;

export function formatSearchCommandActionLabel(params: {
  path?: string | null;
  query?: string | null;
}): string {
  const query = normalizeLabelText(params.query);
  if (query) {
    const displayQuery =
      query.length > MAX_SEARCH_QUERY_LENGTH
        ? `${query.slice(0, MAX_SEARCH_QUERY_LENGTH - 3)}...`
        : query;
    return `Searched "${displayQuery}"`;
  }

  const pathName = readMeaningfulPathName(params.path);
  return pathName ? `Searched ${pathName}` : "Searched";
}

/**
 * The label of a web search row, live and replayed. It reads as a search,
 * so its activity header counts it in the exploration part.
 */
export function formatWebSearchLabel(inProgress: boolean): string {
  return inProgress ? "Searching Web" : "Searched Web";
}

export function describeWebSearchAction(
  raw: unknown, fallbackQuery: string | undefined, inProgress: boolean,
): { label: string; subject?: string; pageOpen?: boolean } {
  const action = raw && typeof raw === "object" ? raw as Record<string, unknown> : undefined;
  const text = (value: unknown) => typeof value === "string" ? value.trim() || undefined : undefined;
  const url = text(action?.url);
  if (action?.type === "openPage") {
    return { label: inProgress ? "Opening page" : "Opened page", subject: url ?? fallbackQuery, pageOpen: true };
  }
  if (action?.type === "findInPage") {
    const pattern = text(action.pattern);
    return {
      label: inProgress ? "Searching page" : "Searched page",
      subject: [pattern, url].filter(Boolean).join(" in ") || fallbackQuery,
    };
  }
  const queries = new Set<string>();
  if (action?.type === "search") {
    if (Array.isArray(action.queries)) {
      for (const value of action.queries) {
        const query = text(value);
        if (query) queries.add(query);
      }
    }
    const query = text(action.query);
    if (query) queries.add(query);
    if (fallbackQuery) queries.add(fallbackQuery);
  }
  return { label: formatWebSearchLabel(inProgress), subject: [...queries].join(", ") || fallbackQuery };
}

export type ExplorationCounts = {
  /** Distinct files read. Reading one file twice is one file. */
  files?: number;
  searches?: number;
  lists?: number;
  /** Read-kind rows that are none of the above, such as a fetched page. */
  items?: number;
};

/**
 * The exploration part of an activity header: "Explored 2 files, 1 search".
 * Each noun counts what its rows did, so a search over a directory is a
 * search, never a file.
 */
export function formatExplorationSummary(counts: ExplorationCounts): string | undefined {
  const parts = [
    countNoun(counts.files, "file", "files"),
    countNoun(counts.searches, "search", "searches"),
    countNoun(counts.lists, "list", "lists"),
    countNoun(counts.items, "item", "items"),
  ].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? `Explored ${parts.join(", ")}` : undefined;
}

/**
 * Which exploration a read-kind row records, from the label the command
 * action builders write ("Read a.ts", "Searched \"q\"", "Listed src"). A
 * search still running ("Searching Web: q") is already a search.
 */
export function classifyExplorationLabel(
  label: string,
): "file" | "search" | "list" | undefined {
  const trimmed = label.trim();
  if (/^Read\s/.test(trimmed)) {
    return "file";
  }
  if (/^Search(?:ed|ing)(?:\s|$)/.test(trimmed)) {
    return "search";
  }
  if (/^Listed(?:\s|$)/.test(trimmed)) {
    return "list";
  }
  return undefined;
}

function countNoun(
  count: number | undefined,
  singular: string,
  plural: string,
): string | undefined {
  return count && count > 0 ? `${count} ${count === 1 ? singular : plural}` : undefined;
}

function normalizeLabelText(value: string | null | undefined): string | undefined {
  const normalized = value?.replace(/\s+/g, " ").trim();
  return normalized || undefined;
}

function readMeaningfulPathName(value: string | null | undefined): string | undefined {
  const normalized = normalizeLabelText(value)
    ?.replace(/\\/g, "/")
    .replace(/\/+$/g, "");
  if (
    !normalized
    || normalized === "."
    || normalized === ".."
    || /^[a-z]:$/i.test(normalized)
  ) {
    return undefined;
  }

  return normalized.split("/").filter(Boolean).pop();
}

const MAX_COMMAND_LABEL_LENGTH = 72;

const POSIX_QUOTED_PATH_RE = "'(?:[^'\\n]|'\\\\'')*";
const SUBSHELL_WRAPPER_PREFIX = "__tm_w=0\n";
const SUBSHELL_WRAPPER_TAIL_DELIMITER = "\n)\n__tm_rc=$?\n";
const BRACE_WRAPPER_PREFIX = "{ ";
const BRACE_WRAPPER_TAIL_DELIMITER = "\n} >| ";
const WRAPPER_SUFFIX = '(exit "$__tm_rc")';
const DOLLAR_QUOTE_CONTINUATION_RE = /(?:\\\n)*['"]/y;

const SUBSHELL_TOKEN_MISER_HEAD_RE = new RegExp(
  `^__tm_w=0\\nif \\( : >> ${POSIX_QUOTED_PATH_RE}\\.out' && : >> ${POSIX_QUOTED_PATH_RE}\\.done' \\) 2>/dev/null; then\\n  __tm_w=1\\nfi\\n\\( if \\[ "\\$__tm_w" -eq 1 \\]; then exec >\\| ${POSIX_QUOTED_PATH_RE}\\.out' 2>&1; fi\\n`,
);
const SUBSHELL_TOKEN_MISER_TAIL_RE = new RegExp(
  `^\\n\\)\\n__tm_rc=\\$\\?\\nif \\[ "\\$__tm_w" -eq 1 \\]; then\\n  __tm_sz=\\$\\(command wc -c < ${POSIX_QUOTED_PATH_RE}\\.out' 2>/dev/null \\| command tr -d '\\[:space:\\]'\\)\\n  if \\[ -n "\\$__tm_sz" \\] && \\[ "\\$__tm_sz" -gt \\d+ \\]; then\\n    printf '%s\\\\n' "\\$__tm_rc" >\\| ${POSIX_QUOTED_PATH_RE}\\.done'\\n    __tm_i=0\\n    while \\[ ! -s ${POSIX_QUOTED_PATH_RE}\\.ready' \\] && \\[ "\\$__tm_i" -lt \\d+ \\]; do\\n      command sleep 0\\.025 2>/dev/null \\|\\| command sleep 1\\n      __tm_i=\\$\\(\\(__tm_i \\+ 1\\)\\)\\n    done\\n    if \\[ -s ${POSIX_QUOTED_PATH_RE}\\.resp' \\]; then\\n      command cat ${POSIX_QUOTED_PATH_RE}\\.resp'\\n    else\\n      command cat ${POSIX_QUOTED_PATH_RE}\\.out'\\n    fi\\n  else\\n    command cat ${POSIX_QUOTED_PATH_RE}\\.out'\\n  fi(?:\\n  command rm -f ${POSIX_QUOTED_PATH_RE}\\.out' 2>/dev/null \\|\\| true)?\\nfi\\n\\(exit "\\$__tm_rc"\\)$`,
);
const BRACE_TOKEN_MISER_TAIL_RE = new RegExp(
  `^\\n\\} >\\| ${POSIX_QUOTED_PATH_RE}\\.out' 2>&1\\n__tm_rc=\\$\\?\\n__tm_sz=\\$\\(command wc -c < ${POSIX_QUOTED_PATH_RE}\\.out' 2>/dev/null \\| command tr -d '\\[:space:\\]'\\)\\nif \\[ -n "\\$__tm_sz" \\] && \\[ "\\$__tm_sz" -gt \\d+ \\]; then\\n  printf '%s\\\\n' "\\$__tm_rc" >\\| ${POSIX_QUOTED_PATH_RE}\\.done'\\n  __tm_i=0\\n  while \\[ ! -s ${POSIX_QUOTED_PATH_RE}\\.ready' \\] && \\[ "\\$__tm_i" -lt \\d+ \\]; do\\n    command sleep 0\\.025 2>/dev/null \\|\\| command sleep 1\\n    __tm_i=\\$\\(\\(__tm_i \\+ 1\\)\\)\\n  done\\n  if \\[ -s ${POSIX_QUOTED_PATH_RE}\\.resp' \\]; then\\n    command cat ${POSIX_QUOTED_PATH_RE}\\.resp'\\n  else\\n    command cat ${POSIX_QUOTED_PATH_RE}\\.out'\\n  fi\\nelse\\n  command cat ${POSIX_QUOTED_PATH_RE}\\.out'\\nfi(?:\\ncommand rm -f ${POSIX_QUOTED_PATH_RE}\\.out' 2>/dev/null \\|\\| true)?\\n\\(exit "\\$__tm_rc"\\)$`,
);

function extractAutomaticTokenMiserOriginal(script: string): string | undefined {
  if (!script.endsWith(WRAPPER_SUFFIX)) {
    return undefined;
  }
  if (script.startsWith(SUBSHELL_WRAPPER_PREFIX)) {
    const tailIndex = script.lastIndexOf(SUBSHELL_WRAPPER_TAIL_DELIMITER);
    if (tailIndex < 0 || !SUBSHELL_TOKEN_MISER_TAIL_RE.test(script.slice(tailIndex))) {
      return undefined;
    }
    const headMatch = SUBSHELL_TOKEN_MISER_HEAD_RE.exec(script);
    if (!headMatch || headMatch[0].length > tailIndex) {
      return undefined;
    }
    return script.slice(headMatch[0].length, tailIndex);
  }
  if (script.startsWith(BRACE_WRAPPER_PREFIX)) {
    const tailIndex = script.lastIndexOf(BRACE_WRAPPER_TAIL_DELIMITER);
    if (
      tailIndex < BRACE_WRAPPER_PREFIX.length
      || !BRACE_TOKEN_MISER_TAIL_RE.test(script.slice(tailIndex))
    ) {
      return undefined;
    }
    return script.slice(BRACE_WRAPPER_PREFIX.length, tailIndex);
  }
  return undefined;
}

function startsWithDollarQuoteContinuation(text: string, index: number): boolean {
  const next = text[index];
  if (next === "'" || next === '"') {
    return true;
  }
  if (next !== "\\" || text[index + 1] !== "\n") {
    return false;
  }
  DOLLAR_QUOTE_CONTINUATION_RE.lastIndex = index;
  return DOLLAR_QUOTE_CONTINUATION_RE.test(text);
}

function readPosixScriptWord(text: string): { length: number; display: string; echoes: string[] } | undefined {
  let length = 0;
  let decodedScript = "";
  let escapedScript = "";
  // Adjacent quoted and escaped fragments form one word. Sticky matching
  // stops at the first separator so a trailing argument never joins it.
  for (const [fragment, single, double, escaped] of text.matchAll(
    /'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])|[^\s'"\\;&|<>()]+/gy,
  )) {
    const end = length + fragment.length;
    const literal = single ?? (escaped === "\n" ? "" : escaped);
    // Bash removes unquoted line continuations before recognizing $'…' or $"…".
    if (
      literal === undefined
      && double === undefined
      && fragment.endsWith("$")
      && startsWithDollarQuoteContinuation(text, end)
    ) {
      return undefined;
    }
    const doubleEcho = double?.replace(/\\(["\\$`\n])/g, (_, char: string) =>
      char === "\n" ? "" : char,
    );
    const decoded = literal ?? doubleEcho ?? fragment;
    // Keep the existing display for a standalone double-quoted script.
    // Joined fragments use the decoded word that the shell passes to -c.
    if (double !== undefined && fragment.length === text.length) {
      return { length: end, display: double, echoes: [decoded, double] };
    }
    decodedScript += decoded;
    escapedScript += literal ?? double ?? fragment;
    length = end;
  }
  // A provider can echo the script with or without its outer shell escapes.
  return { length, display: decodedScript, echoes: [decodedScript, escapedScript] };
}

function readRawCommandLabelText(command: string): { display: string; scriptEchoes?: string[] } {
  const trimmed = command.trim();
  const posixWrapper = /^(?:\/\S+\/)?(?:ba|z)?sh\s+(-l?c|-C)\s+/.exec(trimmed);
  if (posixWrapper) {
    const tail = trimmed.slice(posixWrapper[0].length);
    const word = readPosixScriptWord(tail);
    if (!word) {
      return { display: trimmed };
    }
    let display = trimmed;
    // Noclobber's script path can be echoed as a title. Keep its flag visible.
    if (posixWrapper[1] !== "-C") {
      if (!/^['"]/.test(tail)) {
        display = tail;
      } else if (word.length === tail.length && word.display.trim()) {
        display = word.display;
      }
    }
    return word.length > 0 ? { display, scriptEchoes: word.echoes } : { display };
  }

  // Quoted Windows executable paths can contain spaces, as in Program Files.
  const unwrapped = trimmed
    .replace(
      /^(?:"[^"]*(?:powershell|pwsh|cmd|bash)\.exe"|[^\s"]*(?:powershell|pwsh|cmd|bash)\.exe)\s+(?:-Command|-lc|-c|\/d\s+\/s\s+\/c|\/c)\s+/i,
      "",
    )
    .trim();
  const display = unwrapped === trimmed
    ? unwrapped
    : unwrapped.replace(/^(['"])([\s\S]*)\1$/, "$2");
  return { display };
}

/**
 * Extracts the original user command from an automatic Token Miser v2 POSIX
 * shell wrapper, whether raw or nested inside a shell `-lc` invocation (such
 * as Codex's shlex-quoted `/bin/zsh -lc ...` transcript records).
 */
export function unwrapAutomaticTokenMiserCommand(command: string): string | undefined {
  if (!command.includes("__tm_rc=")) {
    return undefined;
  }
  const trimmed = command.trim();
  const direct = extractAutomaticTokenMiserOriginal(trimmed);
  if (direct !== undefined) {
    return direct;
  }
  const parsed = readRawCommandLabelText(trimmed);
  const fromDisplay = extractAutomaticTokenMiserOriginal(parsed.display);
  if (fromDisplay !== undefined) {
    return fromDisplay;
  }
  if (parsed.scriptEchoes) {
    for (const echo of parsed.scriptEchoes) {
      const fromEcho = extractAutomaticTokenMiserOriginal(echo);
      if (fromEcho !== undefined) {
        return fromEcho;
      }
    }
  }
  return undefined;
}

function readCommandLabelText(command: string): { display: string; scriptEchoes?: string[] } {
  const tokenMiserOriginal = unwrapAutomaticTokenMiserCommand(command);
  if (tokenMiserOriginal !== undefined) {
    return readRawCommandLabelText(tokenMiserOriginal);
  }
  return readRawCommandLabelText(command);
}

/** Unwraps a shell invocation for display while keeping the script's formatting. */
export function unwrapCommandText(command: string): string {
  return readCommandLabelText(command).display;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** A command on one line for display. */
export function normalizeCommandText(command: string): string {
  return oneLine(unwrapCommandText(command));
}

/** Matches an echoed command title without changing which text is displayed. */
export function commandTitleMatchesInvocation(title: string, command: string): boolean {
  const candidate = normalizeCommandText(title);
  const { display, scriptEchoes } = readCommandLabelText(command);
  return candidate === oneLine(display)
    || (scriptEchoes?.some((echo) => candidate === oneLine(echo)) ?? false);
}

// `cd`, its `-L`/`-P`/`-e`/`-@` options and `--`, and at most one shell word.
// A word with `$(`, a pipe or a redirect does not match, so the label keeps
// that `cd`.
const CD_HEAD =
  "\\s*cd(?:[ \\t]+-[LPe@]+)*(?:[ \\t]+--)?"
  + "(?:[ \\t]+(?:'[^']*'|\"(?:[^\"\\\\]|\\\\[\\s\\S])*\"|\\\\[\\s\\S]|[^\\s'\"\\\\;&|<>()])+)?[ \\t]*";
// A cd step followed by `&&`, `;` or a newline.
const LEADING_CD_STEP_RE = new RegExp(`^${CD_HEAD}(?:&&|;|\\n)\\s*`);
// A cd step with nothing after it.
const LONE_CD_STEP_RE = new RegExp(`^${CD_HEAD};?\\s*$`);

/**
 * A command without its leading `cd <directory> &&` steps, for a row label.
 * The step only moves the shell, and a long path would push the command
 * itself out of the label. A command made only of `cd` steps is kept whole.
 */
export function stripLeadingCdSteps(command: string): string {
  let rest = command;
  for (let match = LEADING_CD_STEP_RE.exec(rest); match; match = LEADING_CD_STEP_RE.exec(rest)) {
    rest = rest.slice(match[0].length);
  }
  return rest === command || !rest.trim() || LONE_CD_STEP_RE.test(rest) ? command : rest;
}

/**
 * The label of a command row, live and replayed: one line of at most 72
 * characters, without leading `cd` steps. A multi-line script would otherwise
 * fill the transcript as the row's heading; the full command stays in the
 * row's expanded details.
 */
export function formatCommandLabel(command: string | undefined): string {
  const collapsed = command ? oneLine(stripLeadingCdSteps(unwrapCommandText(command))) : "";
  if (!collapsed) {
    return "Ran command";
  }
  return collapsed.length > MAX_COMMAND_LABEL_LENGTH
    ? `${collapsed.slice(0, MAX_COMMAND_LABEL_LENGTH - 3)}...`
    : collapsed;
}
