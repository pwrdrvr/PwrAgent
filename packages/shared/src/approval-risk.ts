/**
 * Conservative risk classifier for mid-turn Full Access auto-approval.
 *
 * When the operator switches an active turn to Full Access on a provider that
 * queues the mode switch until the next turn, routine prompts are approved
 * automatically while dangerous, destructive, opaque, or explicitly flagged
 * prompts still pause for human review.
 *
 * Security model: this classifier is a speed bump, not a security boundary
 * (the next turn runs unprompted under Full Access). Eligibility gates
 * (plan turns, Outpost policy, deny-all, Job Monitors, messaging authorization)
 * live outside this module and must pass before this classifier runs.
 */

export type ApprovalRiskRule =
  | "unsupported_method"
  | "interactive_input"
  | "mcp_elicitation"
  | "mcp_tool_call"
  | "permissions_escalation"
  | "security_warning"
  | "matched_ask_rule"
  | "destructive_hint"
  | "sandbox_bypass"
  | "macos_permissions"
  | "grant_root"
  | "missing_command"
  | "title_only_command"
  | "unparseable_command"
  | "token_miser_wrapper"
  | "dynamic_command"
  | "destructive_delete"
  | "destructive_git"
  | "system_admin_or_disk"
  | "process_or_power"
  | "opaque_code_exec"
  | "remote_or_publish"
  | "destructive_sql"
  | "sensitive_path"
  | "file_delete"
  | "unresolved_file_path";

export type ApprovalRiskVerdict =
  | { verdict: "routine" }
  | { verdict: "hold"; rule: ApprovalRiskRule; label: string };

export type ApprovalRiskSignals = {
  acpMcpToolName?: string;
  toolName?: string;
  arguments?: Record<string, unknown>;
  bypassSandbox?: boolean;
  blockedPath?: string;
  securityWarning?: string;
  matchedAskRule?: boolean;
  destructiveHint?: boolean;
  readOnlyHint?: boolean;
  macosPermissions?: readonly unknown[];
  grantRoot?: string;
  additionalFileSystem?: {
    read?: readonly string[];
    write?: readonly string[];
  };
  commandSource?: "structured" | "title";
};

export type ApprovalRiskFileEntry = {
  path?: string;
  action?: string;
};

export type ApprovalRiskInput = {
  method: string;
  command?: {
    text: string;
    source: "structured" | "title";
  };
  files?: readonly ApprovalRiskFileEntry[];
  cwd?: string;
  homeDir?: string;
  signals?: ApprovalRiskSignals;
};

const MAX_COMMAND_LENGTH = 32_768;
const MAX_NESTING_DEPTH = 6;

const ROUTINE_READ_TOOLS = new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
  "View",
  "ListDir",
  "FindByName",
  "WebSearch",
  "WebFetch",
]);

const ROUTINE_EDIT_TOOLS = new Set([
  "Edit",
  "MultiEdit",
  "Write",
  "NotebookEdit",
]);

const SHELL_COMMAND_TOOLS = new Set([
  "Bash",
  "Shell",
  "Terminal",
  "RunCommand",
]);

const ALLOWED_COMMAND_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "terminal/create",
]);

const ALLOWED_FILE_METHODS = new Set([
  "item/fileChange/requestApproval",
  "fs/write_text_file",
]);

const DELETE_BINARIES = new Set([
  "rm",
  "rmdir",
  "unlink",
  "shred",
  "srm",
  "trash",
  "trash-put",
  "remove-item",
  "ri",
  "del",
  "erase",
  "rd",
  "rimraf",
  "truncate",
]);

const DESTRUCTIVE_NPX_PACKAGES = new Set([
  "rimraf",
  "del",
  "del-cli",
  "trash",
  "trash-cli",
  "empty-trash",
  "rm",
]);

const PRIVILEGE_OR_DISK_BINARIES = new Set([
  "sudo",
  "su",
  "doas",
  "pkexec",
  "dd",
  "fdisk",
  "sfdisk",
  "cfdisk",
  "parted",
  "gparted",
  "wipefs",
  "blkdiscard",
  "format",
  "mount",
  "umount",
  "chroot",
  "launchctl",
  "systemctl",
  "service",
  "iptables",
  "ip6tables",
  "nft",
  "pfctl",
  "ufw",
  "passwd",
  "useradd",
  "userdel",
  "usermod",
  "visudo",
  "reg",
  "regedit",
  "bcdedit",
  "diskpart",
  "icacls",
  "takeown",
]);

const PROCESS_OR_POWER_BINARIES = new Set([
  "kill",
  "pkill",
  "killall",
  "xkill",
  "taskkill",
  "stop-process",
  "shutdown",
  "reboot",
  "halt",
  "poweroff",
  "init",
  "telinit",
  "stop-computer",
  "restart-computer",
]);

const SHELL_WRAPPERS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ash",
  "ksh",
  "csh",
  "tcsh",
  "fish",
]);

const SHELL_KEYWORDS_PREFIX = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "do",
  "done",
  "while",
  "until",
  "coproc",
  "!",
  "{",
  "}",
  "esac",
  ";;",
]);

const TRANSPARENT_PREFIX_BINARIES = new Set([
  "command",
  "builtin",
  "nohup",
  "caffeinate",
  "setsid",
  "unbuffer",
  "chronic",
  "eatmydata",
  "fakeroot",
  "rlwrap",
  "busybox",
  "toybox",
]);

const REMOTE_ACCESS_BINARIES = new Set([
  "ssh",
  "scp",
  "sftp",
  "ssh-copy-id",
  "telnet",
  "nc",
  "ncat",
  "netcat",
]);

const VERSIONED_PYTHON_PATTERN = /^(?:python(?:\d+(?:\.\d+)*)?|pypy\d*)$/;
const VERSIONED_PERL_OR_RUBY_PATTERN = /^(?:perl|ruby)(?:\d+(?:\.\d+)*)?$/;
const VERSIONED_PHP_PATTERN = /^php(?:\d+(?:\.\d+)*)?$/;
const VERSIONED_LUA_PATTERN = /^lua(?:\d+(?:\.\d+)*)?$/;

const TOKEN_MISER_WRAPPER_PATTERN =
  /pwragent[-_]?token[-_]?miser|TOKEN_MISER_CAPTURE|token-miser-capture|__pwragent_tm_/i;

const DESTRUCTIVE_SQL_PATTERN =
  /\b(?:drop\s+(?:table|database|schema|view|index|trigger|function|role|user)|truncate\s+(?:table\s+)?[\w"`[\].]+)\b/i;

const SQL_DELETE_OR_UPDATE_PATTERN =
  /\b(?:delete\s+from\s+[\w"`[\].]+|update\s+[\w"`[\].]+\s+set\b)/i;

const SQL_WHERE_PATTERN = /\bwhere\b/i;

const FILE_DELETE_ACTIONS = new Set([
  "delete",
  "deleted",
  "remove",
  "removed",
  "unlink",
  "rm",
]);

const SHELL_RC_BASENAMES = new Set([
  ".bashrc",
  ".bash_profile",
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".profile",
  ".cshrc",
  ".tcshrc",
  ".kshrc",
]);

function hold(rule: ApprovalRiskRule, label: string): ApprovalRiskVerdict {
  return { verdict: "hold", rule, label };
}

function isInterpreterBinary(bin: string): boolean {
  return (
    SHELL_WRAPPERS.has(bin)
    || VERSIONED_PYTHON_PATTERN.test(bin)
    || VERSIONED_PERL_OR_RUBY_PATTERN.test(bin)
    || VERSIONED_PHP_PATTERN.test(bin)
    || VERSIONED_LUA_PATTERN.test(bin)
    || bin === "node"
    || bin === "nodejs"
    || bin === "bun"
    || bin === "deno"
    || bin === "pwsh"
    || bin === "powershell"
    || bin === "cmd"
    || bin === "osascript"
    || bin === "iex"
    || bin === "invoke-expression"
  );
}

function collapseDotSegments(posixPath: string): string {
  const isAbs = posixPath.startsWith("/");
  const isHome = posixPath === "~" || posixPath.startsWith("~/");
  const driveMatch = /^[a-z]:\//i.exec(posixPath);
  let prefix = "";
  let rest = posixPath;
  if (driveMatch) {
    prefix = driveMatch[0];
    rest = posixPath.slice(prefix.length);
  } else if (isHome) {
    prefix = "~/";
    rest = posixPath.slice(2);
  } else if (isAbs) {
    prefix = "/";
    rest = posixPath.slice(1);
  }

  const stack: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbs && !driveMatch) {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }
  if (isHome && stack.length === 0) return "~";
  return `${prefix}${stack.join("/")}`;
}

function normalizePathForCheck(
  rawPath: string,
  options?: { cwd?: string; homeDir?: string },
): string {
  let normalized = rawPath.trim().replace(/^['"]|['"]$/g, "").replace(/\\/g, "/");
  // Expand leading $HOME / ${HOME}
  normalized = normalized.replace(/^\$\{HOME\}(?=\/|$)|^\$HOME(?=\/|$)/, "~");

  const cleanHome = options?.homeDir
    ? options.homeDir.replace(/\\/g, "/").replace(/\/+$/, "")
    : undefined;
  const cleanCwd = options?.cwd
    ? options.cwd.replace(/\\/g, "/").replace(/^\$\{HOME\}(?=\/|$)|^\$HOME(?=\/|$)/, "~").replace(/\/+$/, "")
    : undefined;

  // Resolve relative paths against cwd when available
  const isAbsOrHome =
    normalized.startsWith("/")
    || normalized === "~"
    || normalized.startsWith("~/")
    || /^[a-z]:\//i.test(normalized);
  if (!isAbsOrHome && cleanCwd) {
    normalized = `${cleanCwd}/${normalized}`;
  }

  // Expand `~` to `cleanHome` before collapsing `..` so `~/proj/../.zshrc` resolves accurately.
  if (cleanHome && (normalized === "~" || normalized.startsWith("~/"))) {
    normalized = `${cleanHome}${normalized.slice(1)}`;
  }

  normalized = collapseDotSegments(normalized.replace(/\/+/g, "/"));

  // macOS `/private/etc`, `/private/var`, `/private/System`, `/private/Library`
  if (/^\/private\/(?:etc|var|System|Library)(?:\/|$)/i.test(normalized)) {
    normalized = normalized.slice("/private".length);
  }

  // Collapse homeDir back to `~` so home-rooted rules match uniformly.
  if (cleanHome && (normalized === cleanHome || normalized.startsWith(`${cleanHome}/`))) {
    normalized = `~${normalized.slice(cleanHome.length)}`;
  }

  return normalized;
}

const SENSITIVE_READ_OR_WRITE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /(?:^|\/)\.aws(?:\/|$)/i,
  /(?:^|\/)\.gnupg(?:\/|$)/i,
  /(?:^|\/)\.kube(?:\/|$)/i,
  /(?:^|\/)\.netrc$/i,
  /(?:^|\/)\.npmrc$/i,
  /(?:^|\/)\.pypirc$/i,
  /(?:^|\/)\.docker\/config\.json$/i,
  /(?:^|\/)Library\/Keychains(?:\/|$)/i,
  /(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore)$/i,
  /^\/etc\/(?:shadow|sudoers|passwd|master\.passwd)(?:\/|$)/i,
];

const SENSITIVE_WRITE_ONLY_PATTERNS: readonly RegExp[] = [
  /^\/(?:etc|usr|bin|sbin|System|Library|boot|dev|proc|sys|var\/root)(?:\/|$)/i,
  /^[a-z]:\/(?:Windows|Program Files|Program Files \(x86\)|ProgramData)(?:\/|$)/i,
  /(?:^|\/)\.git(?:\/|$)/i,
  /(?:^|\/)LaunchAgents(?:\/|$)/i,
  /(?:^|\/)LaunchDaemons(?:\/|$)/i,
  /^~\/(?:\.bashrc|\.bash_profile|\.zshrc|\.zprofile|\.zshenv|\.profile|\.cshrc|\.tcshrc|\.kshrc)$/i,
  /(?:^|\/)\.(?:codex|claude|pwragent|gemini)(?:\/|$)/i,
  /(?:^|\/)\.config\/(?:opencode|claude|codex|pwragent)(?:\/|$)/i,
];

function isSensitiveEnvFile(normalizedPath: string): boolean {
  const base = normalizedPath.split("/").pop()?.toLowerCase() ?? "";
  if (base === ".env") return true;
  if (!base.startsWith(".env.")) return false;
  return !/^\.env\.(?:example|sample|template|dist|defaults|schema)$/.test(base);
}

export function isSensitivePath(
  rawPath: string,
  options: { mode: "read" | "write"; cwd?: string; homeDir?: string },
): boolean {
  if (!rawPath.trim()) return false;
  const normalized = normalizePathForCheck(rawPath, options);
  if (isSensitiveEnvFile(normalized)) return true;
  if (SENSITIVE_READ_OR_WRITE_PATTERNS.some((pattern) => pattern.test(normalized))) {
    return true;
  }
  if (options.mode === "write") {
    if (SENSITIVE_WRITE_ONLY_PATTERNS.some((pattern) => pattern.test(normalized))) {
      return true;
    }
    // Writing any shell startup file via relative traversal (`proj/../.zshrc` or `.zshrc`)
    // is protected even when `cwd` was not supplied by the provider.
    const base = normalized.split("/").pop()?.toLowerCase() ?? "";
    if (
      SHELL_RC_BASENAMES.has(base)
      && (normalized === base || normalized.startsWith("../") || normalized.startsWith("~/"))
    ) {
      return true;
    }
  }
  return false;
}

type PendingHeredoc = {
  delimiter: string;
  quoted: boolean;
  stripTabs: boolean;
  segment: ShellSegment;
};

type ShellSegment = {
  tokens: string[];
  redirectTargets: string[];
  pipedFromPrevious: boolean;
  hasHeredocOrHereString: boolean;
  embeddedCommands: string[];
};

type ParseShellResult =
  | { ok: true; segments: ShellSegment[] }
  | { ok: false };

function extractEmbeddedFromUnquotedText(
  text: string,
): { ok: true; embedded: string[] } | { ok: false } {
  const embedded: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "$" && text[i + 1] === "(") {
      const extracted = extractParenSubshell(text, i + 2);
      if (!extracted) return { ok: false };
      embedded.push(extracted.body);
      i = extracted.endIndex;
      continue;
    }
    if (ch === "`") {
      const extracted = extractBacktickSubshell(text, i + 1);
      if (!extracted) return { ok: false };
      embedded.push(extracted.body);
      i = extracted.endIndex;
      continue;
    }
    i += 1;
  }
  return { ok: true, embedded };
}

function readHeredocDelimiter(
  command: string,
  startIndex: number,
): { delimiter: string; quoted: boolean; endIndex: number } | undefined {
  let i = startIndex;
  while (i < command.length && (command[i] === " " || command[i] === "\t")) {
    i += 1;
  }
  if (i >= command.length) return undefined;
  let delimiter = "";
  let quoted = false;
  while (i < command.length) {
    const ch = command[i]!;
    if (ch === "'" || ch === '"') {
      quoted = true;
      const quote = ch;
      i += 1;
      while (i < command.length && command[i] !== quote) {
        if (quote === '"' && command[i] === "\\" && i + 1 < command.length) {
          delimiter += command[i + 1]!;
          i += 2;
          continue;
        }
        delimiter += command[i]!;
        i += 1;
      }
      if (i >= command.length) return undefined;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= command.length) return undefined;
      quoted = true;
      delimiter += command[i + 1]!;
      i += 2;
      continue;
    }
    if (/[\s;|&()<>]/.test(ch)) {
      break;
    }
    delimiter += ch;
    i += 1;
  }
  if (!delimiter) return undefined;
  return { delimiter, quoted, endIndex: i };
}

function looksLikeWindowsPathToken(prefix: string): boolean {
  return /^[A-Za-z]:/.test(prefix) || prefix.startsWith("\\\\");
}

function parseShellSegments(command: string): ParseShellResult {
  const segments: ShellSegment[] = [];
  let currentSegment: ShellSegment = {
    tokens: [],
    redirectTargets: [],
    pipedFromPrevious: false,
    hasHeredocOrHereString: false,
    embeddedCommands: [],
  };
  let pendingHeredocs: PendingHeredoc[] = [];
  const groupPipedStack: boolean[] = [];
  const keywordPipedStack: boolean[] = [];
  const isInsidePipedCompound = (): boolean =>
    groupPipedStack.some(Boolean) || keywordPipedStack.some(Boolean);
  let current = "";
  let hasToken = false;
  let expectingRedirectTarget = false;
  let inSingle = false;
  let inDouble = false;

  const pushCurrent = (): void => {
    if (!hasToken) return;
    if (expectingRedirectTarget) {
      currentSegment.redirectTargets.push(current);
      expectingRedirectTarget = false;
    } else {
      currentSegment.tokens.push(current);
    }
    current = "";
    hasToken = false;
  };

  const pushSegment = (nextPiped: boolean): void => {
    pushCurrent();
    if (expectingRedirectTarget) {
      return;
    }
    const hasContent =
      currentSegment.tokens.length > 0
      || currentSegment.redirectTargets.length > 0
      || currentSegment.embeddedCommands.length > 0
      || currentSegment.hasHeredocOrHereString;
    if (!hasContent) {
      // Preserve a pending pipe across whitespace, newlines, or group openers
      // (e.g., `curl x |\n bash`, `curl x | (bash)`, `curl x | { bash; }`).
      currentSegment.pipedFromPrevious =
        currentSegment.pipedFromPrevious || nextPiped || isInsidePipedCompound();
      return;
    }
    for (const token of currentSegment.tokens) {
      if (
        token === "while"
        || token === "until"
        || token === "for"
        || token === "select"
        || token === "if"
        || token === "case"
      ) {
        keywordPipedStack.push(currentSegment.pipedFromPrevious || isInsidePipedCompound());
      } else if (token === "done" || token === "fi" || token === "esac") {
        keywordPipedStack.pop();
      }
    }
    segments.push(currentSegment);
    currentSegment = {
      tokens: [],
      redirectTargets: [],
      pipedFromPrevious: nextPiped || isInsidePipedCompound(),
      hasHeredocOrHereString: false,
      embeddedCommands: [],
    };
  };

  const consumePendingHeredocs = (startIndex: number): number | undefined => {
    let pos = startIndex;
    for (const heredoc of pendingHeredocs) {
      let found = false;
      const bodyLines: string[] = [];
      while (pos <= command.length) {
        const nl = command.indexOf("\n", pos);
        const lineEnd = nl === -1 ? command.length : nl;
        const line = command.slice(pos, lineEnd);
        const candidate = heredoc.stripTabs ? line.replace(/^\t+/, "") : line;
        pos = nl === -1 ? command.length + 1 : nl + 1;
        if (candidate === heredoc.delimiter) {
          found = true;
          break;
        }
        bodyLines.push(line);
      }
      if (!found) {
        return undefined;
      }
      if (!heredoc.quoted && bodyLines.length > 0) {
        const scan = extractEmbeddedFromUnquotedText(bodyLines.join("\n"));
        if (!scan.ok) return undefined;
        heredoc.segment.embeddedCommands.push(...scan.embedded);
      }
    }
    pendingHeredocs = [];
    return Math.min(pos, command.length);
  };

  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    const next = command[i + 1];

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      i += 1;
      continue;
    }

    if (inDouble) {
      if (ch === "\\") {
        if (i + 1 >= command.length) return { ok: false };
        if (looksLikeWindowsPathToken(current) && next !== '"' && next !== "\\") {
          current += "\\";
          i += 1;
          continue;
        }
        current += command[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        i += 1;
        continue;
      }
      if (ch === "$" && next === "(") {
        const extracted = extractParenSubshell(command, i + 2);
        if (!extracted) return { ok: false };
        currentSegment.embeddedCommands.push(extracted.body);
        current += `$(${extracted.body})`;
        i = extracted.endIndex;
        continue;
      }
      if (ch === "`") {
        const extracted = extractBacktickSubshell(command, i + 1);
        if (!extracted) return { ok: false };
        currentSegment.embeddedCommands.push(extracted.body);
        current += `\`${extracted.body}\``;
        i = extracted.endIndex;
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }

    // Unquoted mode
    if (ch === "#") {
      if (!hasToken) {
        while (i < command.length && command[i] !== "\n") {
          i += 1;
        }
        continue;
      }
      current += ch;
      i += 1;
      continue;
    }

    if (ch === "\\") {
      if (i + 1 >= command.length) return { ok: false };
      if (next === "\n") {
        i += 2;
        continue;
      }
      // Preserve backslashes in Windows drive / UNC paths (e.g. `C:\Windows\System32\cmd.exe`)
      if (
        (looksLikeWindowsPathToken(current) || (!hasToken && next === "\\"))
        && next !== " " && next !== "\t" && next !== '"' && next !== "'"
      ) {
        current += "\\";
        hasToken = true;
        i += 1;
        continue;
      }
      current += next!;
      hasToken = true;
      i += 2;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      i += 1;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      i += 1;
      continue;
    }

    if (ch === "$" && next === "(") {
      const extracted = extractParenSubshell(command, i + 2);
      if (!extracted) return { ok: false };
      currentSegment.embeddedCommands.push(extracted.body);
      current += `$(${extracted.body})`;
      hasToken = true;
      i = extracted.endIndex;
      continue;
    }

    if ((ch === "<" || ch === ">") && next === "(") {
      const extracted = extractParenSubshell(command, i + 2);
      if (!extracted) return { ok: false };
      currentSegment.embeddedCommands.push(extracted.body);
      current += `${ch}(${extracted.body})`;
      hasToken = true;
      i = extracted.endIndex;
      continue;
    }

    if (ch === "`") {
      const extracted = extractBacktickSubshell(command, i + 1);
      if (!extracted) return { ok: false };
      currentSegment.embeddedCommands.push(extracted.body);
      current += `\`${extracted.body}\``;
      hasToken = true;
      i = extracted.endIndex;
      continue;
    }

    // Handle function declarations like `f() { rm -rf ~; }`
    if (ch === "(" && next === ")" && hasToken && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(current)) {
      current = "";
      hasToken = false;
      pushSegment(false);
      i += 2;
      continue;
    }

    if (ch === "(") {
      const openingPiped = currentSegment.pipedFromPrevious || isInsidePipedCompound();
      pushSegment(false);
      groupPipedStack.push(openingPiped);
      currentSegment.pipedFromPrevious = currentSegment.pipedFromPrevious || openingPiped;
      i += 1;
      continue;
    }

    if (ch === ")") {
      pushSegment(false);
      groupPipedStack.pop();
      currentSegment.pipedFromPrevious = isInsidePipedCompound();
      i += 1;
      continue;
    }

    // Only treat `{` / `}` as shell compound group delimiters when they appear
    // as standalone delimiter-bounded words, not inside `{}` (find/xargs) or
    // brace expansions (`{rm,-rf,x}`).
    if (!hasToken && ch === "{" && (next === undefined || /[\s;|&()\n]/.test(next))) {
      const openingPiped = currentSegment.pipedFromPrevious || isInsidePipedCompound();
      pushSegment(false);
      groupPipedStack.push(openingPiped);
      currentSegment.pipedFromPrevious = currentSegment.pipedFromPrevious || openingPiped;
      i += 1;
      continue;
    }

    if (!hasToken && ch === "}" && (next === undefined || /[\s;|&()\n]/.test(next))) {
      pushSegment(false);
      groupPipedStack.pop();
      currentSegment.pipedFromPrevious = isInsidePipedCompound();
      i += 1;
      continue;
    }

    if (ch === "\n") {
      pushSegment(false);
      i += 1;
      if (pendingHeredocs.length > 0) {
        const nextPos = consumePendingHeredocs(i);
        if (nextPos === undefined) return { ok: false };
        i = nextPos;
      }
      continue;
    }

    if (ch === ";") {
      pushSegment(false);
      i += 1;
      continue;
    }

    if (ch === "&" && next === "&") {
      pushSegment(false);
      i += 2;
      continue;
    }

    if (ch === "|" && next === "|") {
      pushSegment(false);
      i += 2;
      continue;
    }

    if (ch === "|" && next === "&") {
      pushSegment(true);
      i += 2;
      continue;
    }

    if (ch === "|") {
      pushSegment(true);
      i += 1;
      continue;
    }

    if (ch === "&" && next === ">") {
      pushCurrent();
      expectingRedirectTarget = true;
      i += command[i + 2] === ">" ? 3 : 2;
      continue;
    }

    if (ch === "&") {
      pushSegment(false);
      i += 1;
      continue;
    }

    if (ch === ">") {
      if (next === "&") {
        if (/^\d+$/.test(current)) {
          current = "";
          hasToken = false;
        } else {
          pushCurrent();
        }
        i += 2;
        while (i < command.length && /\d/.test(command[i]!)) {
          i += 1;
        }
        continue;
      }
      if (/^\d+$/.test(current)) {
        current = "";
        hasToken = false;
      } else {
        pushCurrent();
      }
      expectingRedirectTarget = true;
      i += next === ">" || next === "|" ? 2 : 1;
      continue;
    }

    if (ch === "<") {
      if (next === "<") {
        pushCurrent();
        currentSegment.hasHeredocOrHereString = true;
        if (command[i + 2] === "<") {
          // Here-string `<<<`
          i += 3;
          continue;
        }
        const stripTabs = command[i + 2] === "-";
        const delimStart = i + (stripTabs ? 3 : 2);
        const parsedDelim = readHeredocDelimiter(command, delimStart);
        if (!parsedDelim) return { ok: false };
        pendingHeredocs.push({
          delimiter: parsedDelim.delimiter,
          quoted: parsedDelim.quoted,
          stripTabs,
          segment: currentSegment,
        });
        i = parsedDelim.endIndex;
        continue;
      }
      pushCurrent();
      i += 1;
      continue;
    }

    if (/\s/.test(ch)) {
      pushCurrent();
      i += 1;
      continue;
    }

    current += ch;
    hasToken = true;
    i += 1;
  }

  if (inSingle || inDouble || pendingHeredocs.length > 0) {
    return { ok: false };
  }
  pushCurrent();
  if (expectingRedirectTarget) {
    return { ok: false };
  }
  if (
    currentSegment.tokens.length > 0
    || currentSegment.redirectTargets.length > 0
    || currentSegment.embeddedCommands.length > 0
    || currentSegment.hasHeredocOrHereString
  ) {
    segments.push(currentSegment);
  }
  return { ok: true, segments };
}

function extractParenSubshell(
  source: string,
  startIndex: number,
): { body: string; endIndex: number } | undefined {
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  let i = startIndex;
  while (i < source.length) {
    const ch = source[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') inDouble = false;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    // Skip quoted heredoc bodies inside `$(cat <<'EOF'\n...\nEOF\n)` so apostrophes
    // or parentheses in commit messages do not break paren matching.
    if (ch === "<" && source[i + 1] === "<" && source[i + 2] !== "<") {
      const stripTabs = source[i + 2] === "-";
      const parsedDelim = readHeredocDelimiter(source, i + (stripTabs ? 3 : 2));
      if (parsedDelim) {
        const nl = source.indexOf("\n", parsedDelim.endIndex);
        if (nl !== -1) {
          let pos = nl + 1;
          let found = false;
          while (pos <= source.length) {
            const lineNl = source.indexOf("\n", pos);
            const lineEnd = lineNl === -1 ? source.length : lineNl;
            const line = source.slice(pos, lineEnd);
            const candidate = stripTabs ? line.replace(/^\t+/, "") : line;
            pos = lineNl === -1 ? source.length + 1 : lineNl + 1;
            if (candidate === parsedDelim.delimiter) {
              found = true;
              break;
            }
          }
          if (found) {
            i = Math.min(pos, source.length);
            continue;
          }
        }
      }
    }
    if (ch === "'") {
      inSingle = true;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i += 1;
      continue;
    }
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        return {
          body: source.slice(startIndex, i),
          endIndex: i + 1,
        };
      }
    }
    i += 1;
  }
  return undefined;
}

function extractBacktickSubshell(
  source: string,
  startIndex: number,
): { body: string; endIndex: number } | undefined {
  let i = startIndex;
  let body = "";
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "\\") {
      if (i + 1 >= source.length) return undefined;
      body += source[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === "`") {
      return { body, endIndex: i + 1 };
    }
    body += ch;
    i += 1;
  }
  return undefined;
}

function baseCommandName(token: string): string {
  const normalized = token.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? normalized;
  return base.toLowerCase().replace(/\.exe$/, "");
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function isDynamicCommandToken(token: string): boolean {
  return token.includes("$") || token.includes("`") || /\{[^}]*(?:,|\.\.)[^}]*\}/.test(token);
}

function hasShortFlag(args: readonly string[], flagChar: string): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg.startsWith("-") && !arg.startsWith("--") && arg.length > 1) {
      if (arg.slice(1).includes(flagChar)) return true;
    }
  }
  return false;
}

function inspectGitConfigOverride(
  pair: string | undefined,
  depth: number,
  ctx: ClassifyContext,
): ApprovalRiskVerdict | undefined {
  if (!pair) return undefined;
  const eqIdx = pair.indexOf("=");
  if (eqIdx === -1) return undefined;
  const key = pair.slice(0, eqIdx).trim().toLowerCase();
  const val = pair.slice(eqIdx + 1).trimStart();
  if (key.startsWith("alias.") && val.startsWith("!")) {
    const nested = classifyCommandString(val.slice(1), depth + 1, ctx);
    if (nested.verdict === "hold") return nested;
    return hold("opaque_code_exec", "defines a shell Git alias via -c");
  }
  if (
    key === "core.sshcommand"
    || key === "core.fsmonitor"
    || key === "core.hookspath"
    || (key === "core.pager" && val !== "" && val !== "cat" && val !== "less" && val !== "more")
    || key === "diff.external"
    || key === "credential.helper"
    || /^filter\.[^.]+\.(?:clean|smudge|process)$/.test(key)
  ) {
    return hold("opaque_code_exec", "overrides Git command execution hooks via -c");
  }
  return undefined;
}

function classifyGitArgs(
  args: readonly string[],
  depth: number,
  ctx: ClassifyContext,
): ApprovalRiskVerdict | undefined {
  let idx = 0;
  while (idx < args.length) {
    const arg = args[idx]!;
    if (arg === "-c") {
      const verdict = inspectGitConfigOverride(args[idx + 1], depth, ctx);
      if (verdict) return verdict;
      idx += 2;
      continue;
    }
    if (arg.startsWith("-c") && arg.length > 2) {
      const verdict = inspectGitConfigOverride(arg.slice(2), depth, ctx);
      if (verdict) return verdict;
      idx += 1;
      continue;
    }
    if (arg === "-C" || arg === "--git-dir" || arg === "--work-tree" || arg === "--namespace" || arg === "--config-env") {
      idx += 2;
      continue;
    }
    if (arg.startsWith("-")) {
      idx += 1;
      continue;
    }
    break;
  }
  const subcommand = args[idx]?.toLowerCase();
  if (!subcommand) return undefined;
  const subArgs = args.slice(idx + 1);

  switch (subcommand) {
    case "rm":
      return hold("destructive_git", "removes files with git rm");
    case "reset":
      if (subArgs.some((a) => a === "--hard" || a === "--merge")) {
        return hold("destructive_git", "runs a destructive Git reset");
      }
      return undefined;
    case "clean":
      if (
        hasShortFlag(subArgs, "f")
        || subArgs.includes("--force")
        || hasShortFlag(subArgs, "d")
        || hasShortFlag(subArgs, "x")
        || hasShortFlag(subArgs, "X")
      ) {
        return hold("destructive_git", "removes untracked files with git clean");
      }
      return undefined;
    case "push": {
      if (
        hasShortFlag(subArgs, "f")
        || subArgs.some((a) =>
          a === "--force"
          || a === "--force-with-lease"
          || a.startsWith("--force-with-lease=")
          || a === "--force-if-includes"
          || a === "--delete"
          || a === "-d"
          || a === "--mirror"
          || a === "--prune",
        )
      ) {
        return hold("destructive_git", "runs a force or destructive git push");
      }
      for (const arg of subArgs) {
        if (!arg.startsWith("-") && (arg.startsWith("+") || arg.startsWith(":"))) {
          return hold("destructive_git", "runs a force or destructive git push");
        }
      }
      return undefined;
    }
    case "branch":
      if (
        hasShortFlag(subArgs, "D")
        || (
          (hasShortFlag(subArgs, "d") || subArgs.includes("--delete"))
          && (hasShortFlag(subArgs, "f") || subArgs.includes("--force"))
        )
      ) {
        return hold("destructive_git", "force-deletes a Git branch");
      }
      return undefined;
    case "switch":
      if (
        hasShortFlag(subArgs, "f")
        || hasShortFlag(subArgs, "C")
        || subArgs.includes("--force")
        || subArgs.includes("--discard-changes")
        || subArgs.includes("--force-create")
      ) {
        return hold("destructive_git", "discards changes or force-resets a branch with git switch");
      }
      return undefined;
    case "checkout": {
      if (
        hasShortFlag(subArgs, "f")
        || hasShortFlag(subArgs, "B")
        || subArgs.includes("--force")
        || subArgs.includes("--")
        || subArgs.includes(".")
      ) {
        return hold("destructive_git", "discards working tree changes with git checkout");
      }
      // `git checkout <tree-ish> <path>...` overwrites working-tree files without `--`.
      // Exclude `-b <new-branch> <start-point>` which creates a branch rather than overwriting files.
      const createsBranch = hasShortFlag(subArgs, "b") || subArgs.includes("--orphan");
      if (!createsBranch) {
        const positionals: string[] = [];
        for (let i = 0; i < subArgs.length; i += 1) {
          const arg = subArgs[i]!;
          if (arg === "-t" || arg === "--track" || arg === "--no-track" || arg === "-q" || arg === "--quiet" || arg === "--detach") {
            continue;
          }
          if (arg.startsWith("-")) {
            continue;
          }
          positionals.push(arg);
        }
        if (positionals.length >= 2) {
          return hold("destructive_git", "overwrites files from a commit with git checkout");
        }
      }
      return undefined;
    }
    case "restore":
      return hold("destructive_git", "discards working tree changes with git restore");
    case "stash": {
      const stashOp = subArgs[0]?.toLowerCase();
      if (stashOp === "drop" || stashOp === "clear") {
        return hold("destructive_git", "permanently drops Git stash entries");
      }
      return undefined;
    }
    case "filter-branch":
    case "filter-repo":
      return hold("destructive_git", "rewrites Git history");
    case "reflog":
      if (subArgs.includes("expire") || subArgs.includes("delete")) {
        return hold("destructive_git", "modifies Git reflog history");
      }
      return undefined;
    case "gc":
      if (subArgs.some((a) => a.startsWith("--prune"))) {
        return hold("destructive_git", "prunes Git objects");
      }
      return undefined;
    case "update-ref":
      if (hasShortFlag(subArgs, "d")) {
        return hold("destructive_git", "deletes a Git ref");
      }
      return undefined;
    case "worktree":
      if (
        (subArgs[0] === "remove" && (hasShortFlag(subArgs.slice(1), "f") || subArgs.includes("--force")))
        || subArgs[0] === "prune"
      ) {
        return hold("destructive_git", "removes or prunes Git worktrees");
      }
      return undefined;
    default:
      return undefined;
  }
}

function classifySqlInCommand(rawCommand: string): ApprovalRiskVerdict | undefined {
  if (DESTRUCTIVE_SQL_PATTERN.test(rawCommand)) {
    return hold("destructive_sql", "runs a destructive SQL statement");
  }
  if (SQL_DELETE_OR_UPDATE_PATTERN.test(rawCommand) && !SQL_WHERE_PATTERN.test(rawCommand)) {
    return hold("destructive_sql", "runs an unfiltered SQL DELETE or UPDATE");
  }
  return undefined;
}

type ClassifyContext = {
  cwd?: string;
  homeDir?: string;
  dynamicCwd?: boolean;
};

function stripLeadingShellKeywords(tokens: readonly string[]): readonly string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const token = tokens[idx]!;
    if (SHELL_KEYWORDS_PREFIX.has(token)) {
      idx += 1;
      continue;
    }
    if (token === "function") {
      // `function foo` or `function foo()`
      idx += 2;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_-]*\(\)$/.test(token)) {
      idx += 1;
      continue;
    }
    if (token === "for" || token === "select") {
      // Loop header (`for f in *`): only inspect anything after an inline `do`
      const doIdx = tokens.indexOf("do", idx + 1);
      if (doIdx !== -1) {
        idx = doIdx + 1;
        continue;
      }
      return [];
    }
    if (token === "case") {
      return [];
    }
    break;
  }
  return tokens.slice(idx);
}

function classifyTokens(
  rawTokens: readonly string[],
  segmentFlags: { pipedFromPrevious: boolean; hasHeredocOrHereString: boolean },
  depth: number,
  ctx: ClassifyContext,
): ApprovalRiskVerdict | undefined {
  if (depth > MAX_NESTING_DEPTH) {
    return hold("opaque_code_exec", "runs deeply nested shell commands");
  }
  const stripped = stripLeadingShellKeywords(rawTokens);
  let idx = 0;
  while (idx < stripped.length && isEnvAssignment(stripped[idx]!)) {
    idx += 1;
  }
  if (idx >= stripped.length) return undefined;

  const headToken = stripped[idx]!;
  if (isDynamicCommandToken(headToken)) {
    return hold("dynamic_command", "runs a dynamically computed command");
  }

  const bin = baseCommandName(headToken);
  const args = stripped.slice(idx + 1);

  // Piping or passing a heredoc/here-string/process substitution into a shell or script interpreter
  if (segmentFlags.pipedFromPrevious && isInterpreterBinary(bin)) {
    return hold("opaque_code_exec", "pipes input into a shell or interpreter");
  }
  if (segmentFlags.hasHeredocOrHereString && isInterpreterBinary(bin)) {
    return hold("opaque_code_exec", "passes a heredoc or here-string to an interpreter");
  }
  if (
    (isInterpreterBinary(bin) || bin === "source" || bin === ".")
    && args.some((arg) => arg.includes("<("))
  ) {
    return hold("opaque_code_exec", "executes process substitution input in an interpreter");
  }

  // `exec [-cl] [-a name] command ...`
  if (bin === "exec") {
    let nextIdx = 0;
    while (nextIdx < args.length) {
      const arg = args[nextIdx]!;
      if (arg === "--") {
        nextIdx += 1;
        break;
      }
      if (arg === "-a") {
        nextIdx += 2;
        continue;
      }
      if (arg.startsWith("-")) {
        nextIdx += 1;
        continue;
      }
      break;
    }
    return nextIdx < args.length
      ? classifyTokens(args.slice(nextIdx), segmentFlags, depth + 1, ctx)
      : undefined;
  }

  // `trap 'command' SIGNAL...`
  if (bin === "trap") {
    let nextIdx = 0;
    let isQueryOnly = false;
    while (nextIdx < args.length && args[nextIdx]!.startsWith("-")) {
      const arg = args[nextIdx]!;
      if (arg === "--") {
        nextIdx += 1;
        break;
      }
      if (arg === "-p" || arg === "-l") {
        isQueryOnly = true;
      }
      nextIdx += 1;
    }
    if (!isQueryOnly && nextIdx < args.length) {
      const action = args[nextIdx]!;
      if (action && action !== "-") {
        const nested = classifyCommandString(action, depth + 1, ctx);
        if (nested.verdict === "hold") return nested;
      }
    }
    return undefined;
  }

  // `watch [flags] command ...`
  if (bin === "watch") {
    let nextIdx = 0;
    while (nextIdx < args.length && args[nextIdx]!.startsWith("-")) {
      const arg = args[nextIdx]!;
      if (arg === "--") {
        nextIdx += 1;
        break;
      }
      if (arg === "-n" || arg === "--interval" || arg === "-d" || arg === "--differences") {
        nextIdx += 2;
        continue;
      }
      nextIdx += 1;
    }
    const rest = args.slice(nextIdx);
    if (rest.length === 1) {
      const nested = classifyCommandString(rest[0]!, depth + 1, ctx);
      if (nested.verdict === "hold") return nested;
    } else if (rest.length > 1) {
      const tokenVerdict = classifyTokens(
        rest,
        { pipedFromPrevious: false, hasHeredocOrHereString: false },
        depth + 1,
        ctx,
      );
      if (tokenVerdict) return tokenVerdict;
      const joinedVerdict = classifyCommandString(rest.join(" "), depth + 1, ctx);
      if (joinedVerdict.verdict === "hold") return joinedVerdict;
    }
    return undefined;
  }

  // `parallel [flags] command ::: args`
  if (bin === "parallel") {
    let nextIdx = 0;
    while (nextIdx < args.length && args[nextIdx]!.startsWith("-")) {
      const arg = args[nextIdx]!;
      if (arg === "--") {
        nextIdx += 1;
        break;
      }
      if (arg === "-S" || arg === "--sshlogin" || arg === "--sshloginfile" || arg.startsWith("--sshlogin=")) {
        return hold("remote_or_publish", "runs GNU parallel on remote hosts");
      }
      if (
        arg === "-j" || arg === "--jobs" || arg === "-I" || arg === "-n" || arg === "-N"
        || arg === "-L" || arg === "-P" || arg === "-d" || arg === "--colsep"
        || arg === "--tagstring" || arg === "--results" || arg === "--joblog"
        || arg === "--workdir" || arg === "--wd" || arg === "-a" || arg === "--arg-file"
      ) {
        nextIdx += 2;
        continue;
      }
      nextIdx += 1;
    }
    const sepIdx = args.findIndex((a, i) => i >= nextIdx && (a === ":::" || a === "::::"));
    const cmdTokens = sepIdx >= nextIdx ? args.slice(nextIdx, sepIdx) : args.slice(nextIdx);
    if (cmdTokens.length === 1 && /\s/.test(cmdTokens[0]!)) {
      const nested = classifyCommandString(cmdTokens[0]!, depth + 1, ctx);
      if (nested.verdict === "hold") return nested;
    } else if (cmdTokens.length > 0) {
      const tokenVerdict = classifyTokens(
        cmdTokens,
        { pipedFromPrevious: false, hasHeredocOrHereString: false },
        depth + 1,
        ctx,
      );
      if (tokenVerdict) return tokenVerdict;
    }
    return undefined;
  }

  // `uv run` / `poetry run` / `pipenv run` / `pdm run` / `hatch run`
  if (
    (bin === "uv" || bin === "poetry" || bin === "pipenv" || bin === "pdm" || bin === "hatch")
    && args[0] === "run"
  ) {
    let nextIdx = 1;
    while (nextIdx < args.length && args[nextIdx]!.startsWith("-")) {
      const arg = args[nextIdx]!;
      if (arg === "--") {
        nextIdx += 1;
        break;
      }
      if (
        arg === "-p" || arg === "--python" || arg === "--with" || arg === "--with-editable"
        || arg === "--with-requirements" || arg === "--directory" || arg === "--project"
        || arg === "--group" || arg === "--extra" || arg === "--env-file" || arg === "-C"
      ) {
        nextIdx += 2;
        continue;
      }
      nextIdx += 1;
    }
    if (nextIdx < args.length) {
      return classifyTokens(
        args.slice(nextIdx),
        { pipedFromPrevious: false, hasHeredocOrHereString: false },
        depth + 1,
        ctx,
      );
    }
  }

  // `time` with optional value-taking flags (`time -f %e rm x`, `time -o out rm x`)
  if (bin === "time") {
    let nextIdx = 0;
    while (nextIdx < args.length && args[nextIdx]!.startsWith("-")) {
      const arg = args[nextIdx]!;
      if (arg === "-f" || arg === "--format" || arg === "-o" || arg === "--output") {
        nextIdx += 2;
      } else {
        nextIdx += 1;
      }
    }
    return nextIdx < args.length
      ? classifyTokens(args.slice(nextIdx), segmentFlags, depth + 1, ctx)
      : undefined;
  }

  // Transparent wrappers: command, builtin, exec, nohup, caffeinate, setsid, busybox, etc.
  if (TRANSPARENT_PREFIX_BINARIES.has(bin)) {
    let nextIdx = 0;
    while (nextIdx < args.length && args[nextIdx]!.startsWith("-")) {
      nextIdx += 1;
    }
    return nextIdx < args.length
      ? classifyTokens(args.slice(nextIdx), segmentFlags, depth + 1, ctx)
      : undefined;
  }

  // env [flags] [VAR=VAL ...] command ...
  if (bin === "env") {
    let nextIdx = 0;
    while (nextIdx < args.length) {
      const arg = args[nextIdx]!;
      if (arg === "-S" || arg === "--split-string") {
        const splitArg = args[nextIdx + 1];
        if (!splitArg) {
          return hold("opaque_code_exec", "invokes env -S without a static command");
        }
        const nested = classifyCommandString(splitArg, depth + 1, ctx);
        if (nested.verdict === "hold") return nested;
        nextIdx += 2;
        continue;
      }
      if (arg.startsWith("--split-string=")) {
        const nested = classifyCommandString(arg.slice("--split-string=".length), depth + 1, ctx);
        if (nested.verdict === "hold") return nested;
        nextIdx += 1;
        continue;
      }
      if (arg.startsWith("-S") && arg.length > 2) {
        const nested = classifyCommandString(arg.slice(2), depth + 1, ctx);
        if (nested.verdict === "hold") return nested;
        nextIdx += 1;
        continue;
      }
      if (arg === "-u" || arg === "--unset" || arg === "-C" || arg === "--chdir") {
        nextIdx += 2;
        continue;
      }
      if (arg.startsWith("-") || isEnvAssignment(arg)) {
        nextIdx += 1;
        continue;
      }
      break;
    }
    return nextIdx < args.length
      ? classifyTokens(args.slice(nextIdx), segmentFlags, depth + 1, ctx)
      : undefined;
  }

  // timeout [flags] duration command ...
  if (bin === "timeout" || bin === "gtimeout") {
    let nextIdx = 0;
    while (nextIdx < args.length && args[nextIdx]!.startsWith("-")) {
      const arg = args[nextIdx]!;
      if (arg === "-s" || arg === "--signal" || arg === "-k" || arg === "--kill-after") {
        nextIdx += 2;
      } else {
        nextIdx += 1;
      }
    }
    nextIdx += 1;
    return nextIdx < args.length
      ? classifyTokens(args.slice(nextIdx), segmentFlags, depth + 1, ctx)
      : undefined;
  }

  // nice / stdbuf / ionice / chrt
  if (bin === "nice" || bin === "stdbuf" || bin === "ionice" || bin === "chrt") {
    let nextIdx = 0;
    while (nextIdx < args.length && args[nextIdx]!.startsWith("-")) {
      const arg = args[nextIdx]!;
      if (arg === "-n" || arg === "-i" || arg === "-o" || arg === "-e" || arg === "-c" || arg === "-p") {
        nextIdx += 2;
      } else {
        nextIdx += 1;
      }
    }
    return nextIdx < args.length
      ? classifyTokens(args.slice(nextIdx), segmentFlags, depth + 1, ctx)
      : undefined;
  }

  // xargs [flags] [command ...]
  if (bin === "xargs") {
    let nextIdx = 0;
    while (nextIdx < args.length && args[nextIdx]!.startsWith("-")) {
      const arg = args[nextIdx]!;
      if (arg === "--") {
        nextIdx += 1;
        break;
      }
      if (
        arg === "-I" || arg === "-L" || arg === "-n" || arg === "-P" || arg === "-s"
        || arg === "-d" || arg === "-E" || arg === "-a"
        || arg === "--max-args" || arg === "--max-procs" || arg === "--max-lines"
        || arg === "--max-chars" || arg === "--replace" || arg === "--delimiter"
        || arg === "--eof" || arg === "--arg-file" || arg === "--process-slot-var"
      ) {
        nextIdx += 2;
      } else {
        nextIdx += 1;
      }
    }
    if (nextIdx < args.length) {
      return classifyTokens(
        args.slice(nextIdx),
        { pipedFromPrevious: false, hasHeredocOrHereString: false },
        depth + 1,
        ctx,
      );
    }
    return undefined;
  }

  // npx / pnpx / bunx / pnpm [flags] exec|dlx / npm [flags] exec / yarn [flags] exec|dlx|<pkg> / bun x|exec
  const isPackageManager = bin === "pnpm" || bin === "npm" || bin === "yarn" || bin === "bun";
  let pmSubIdx = 0;
  if (isPackageManager) {
    while (pmSubIdx < args.length && args[pmSubIdx]!.startsWith("-")) {
      const arg = args[pmSubIdx]!;
      if (arg === "--") {
        pmSubIdx += 1;
        break;
      }
      if (
        arg === "--filter" || arg === "-F" || arg === "--dir" || arg === "-C"
        || arg === "--prefix" || arg === "--workspace" || arg === "-w" || arg === "--cwd"
      ) {
        pmSubIdx += 2;
        continue;
      }
      pmSubIdx += 1;
    }
  }
  const pmSub = isPackageManager ? args[pmSubIdx] : undefined;
  const isPmExec =
    ((bin === "pnpm" || bin === "npm" || bin === "yarn") && (pmSub === "exec" || pmSub === "dlx"))
    || (bin === "bun" && (pmSub === "x" || pmSub === "exec"));
  const isDirectDestructivePmBin =
    (bin === "yarn" || bin === "pnpm") && pmSub !== undefined && DESTRUCTIVE_NPX_PACKAGES.has(pmSub.toLowerCase());
  if (isDirectDestructivePmBin) {
    return hold("destructive_delete", `deletes files with ${pmSub}`);
  }
  if (bin === "npx" || bin === "pnpx" || bin === "bunx" || isPmExec) {
    let nextIdx = isPmExec ? pmSubIdx + 1 : 0;
    while (nextIdx < args.length && args[nextIdx]!.startsWith("-")) {
      const arg = args[nextIdx]!;
      if (arg === "--") {
        nextIdx += 1;
        break;
      }
      if (arg === "-p" || arg === "--package" || arg === "-c" || arg === "--call") {
        if (arg === "-c" || arg === "--call") {
          const callStr = args[nextIdx + 1];
          if (callStr) {
            const nested = classifyCommandString(callStr, depth + 1, ctx);
            if (nested.verdict === "hold") return nested;
          }
        }
        nextIdx += 2;
      } else {
        nextIdx += 1;
      }
    }
    const pkg = args[nextIdx];
    if (pkg) {
      // Strip scope (`@scope/name`) and version (`name@1.2.3`)
      const withoutScope = pkg.startsWith("@") ? (pkg.split("/")[1] ?? pkg) : pkg;
      const pkgName = withoutScope.split("@")[0]?.toLowerCase() ?? "";
      if (DESTRUCTIVE_NPX_PACKAGES.has(pkgName)) {
        return hold("destructive_delete", `deletes files with ${pkgName}`);
      }
      if (pkgName === "shx" && nextIdx + 1 < args.length) {
        return classifyTokens(
          args.slice(nextIdx + 1),
          { pipedFromPrevious: false, hasHeredocOrHereString: false },
          depth + 1,
          ctx,
        );
      }
      const nested = classifyTokens(
        args.slice(nextIdx),
        { pipedFromPrevious: false, hasHeredocOrHereString: false },
        depth + 1,
        ctx,
      );
      if (nested) return nested;
    }
  }

  // sh/bash/zsh/csh/tcsh/ksh/fish -c / -lc "<nested>"
  if (SHELL_WRAPPERS.has(bin)) {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === "--") break;
      if (arg === "-c" || (arg.startsWith("-") && !arg.startsWith("--") && arg.slice(1).includes("c"))) {
        const nested = args[i + 1];
        if (nested === undefined) {
          return hold("opaque_code_exec", "invokes a shell command without a static script");
        }
        const nestedVerdict = classifyCommandString(nested, depth + 1, ctx);
        if (nestedVerdict.verdict === "hold") return nestedVerdict;
        return undefined;
      }
    }
  }

  // PowerShell / cmd
  if (bin === "pwsh" || bin === "powershell") {
    for (let i = 0; i < args.length; i += 1) {
      const lower = args[i]!.toLowerCase();
      if (lower === "-e" || lower === "-enc" || lower === "-encodedcommand") {
        return hold("opaque_code_exec", "runs an encoded PowerShell command");
      }
      if (lower === "-c" || lower === "-command") {
        const nested = args.slice(i + 1).join(" ");
        if (!nested.trim()) {
          return hold("opaque_code_exec", "runs an opaque PowerShell command");
        }
        const nestedVerdict = classifyCommandString(nested, depth + 1, ctx);
        if (nestedVerdict.verdict === "hold") return nestedVerdict;
        return undefined;
      }
    }
  }
  if (bin === "cmd") {
    for (let i = 0; i < args.length; i += 1) {
      const lower = args[i]!.toLowerCase();
      if (lower === "/c" || lower === "/k") {
        const nested = args.slice(i + 1).join(" ");
        if (nested.trim()) {
          const nestedVerdict = classifyCommandString(nested, depth + 1, ctx);
          if (nestedVerdict.verdict === "hold") return nestedVerdict;
        }
        return undefined;
      }
    }
  }

  // 1. Delete commands
  if (DELETE_BINARIES.has(bin)) {
    return hold("destructive_delete", "deletes files");
  }

  // find -delete / find -exec / find -execdir / find -ok
  if (bin === "find") {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === "-delete") {
        return hold("destructive_delete", "deletes files with find -delete");
      }
      if (arg === "-exec" || arg === "-execdir" || arg === "-ok" || arg === "-okdir") {
        const end = args.findIndex((token, index) => index > i && (token === ";" || token === "+"));
        const execTokens = end > i ? args.slice(i + 1, end) : args.slice(i + 1);
        const execVerdict = classifyTokens(
          execTokens,
          { pipedFromPrevious: false, hasHeredocOrHereString: false },
          depth + 1,
          ctx,
        );
        if (execVerdict) return execVerdict;
      }
    }
  }

  // 2. Git destructive subcommands
  if (bin === "git") {
    const gitVerdict = classifyGitArgs(args, depth, ctx);
    if (gitVerdict) return gitVerdict;
  }

  // 3. System admin / disk / privilege escalation
  if (PRIVILEGE_OR_DISK_BINARIES.has(bin) || bin.startsWith("mkfs")) {
    return hold("system_admin_or_disk", "modifies system or disk state");
  }
  if (bin === "crontab") {
    // Allow read-only `crontab -l` (and `crontab -u <user> -l`).
    let isListOnly = false;
    let hasOther = false;
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === "-l") {
        isListOnly = true;
      } else if (arg === "-u" && i + 1 < args.length) {
        i += 1;
      } else {
        hasOther = true;
      }
    }
    if (!isListOnly || hasOther) {
      return hold("system_admin_or_disk", "modifies scheduled crontab entries");
    }
  }
  if (bin === "diskutil") {
    const sub = args[0]?.toLowerCase() ?? "";
    if (
      sub.startsWith("erase")
      || sub === "partitiondisk"
      || sub === "zerodisk"
      || sub === "randomdisk"
      || sub === "unmountdisk"
      || sub === "eject"
      || (sub === "apfs" && (args[1]?.toLowerCase() ?? "").startsWith("delete"))
    ) {
      return hold("system_admin_or_disk", "modifies disk state with diskutil");
    }
  }
  if (bin === "defaults" && args[0]?.toLowerCase() === "delete") {
    return hold("system_admin_or_disk", "deletes macOS defaults");
  }
  if (bin === "chmod") {
    if (
      hasShortFlag(args, "R")
      || args.includes("--recursive")
      || args.some((a) => /^(?:0?777|a\+rwx|[ugoa]*\+s|[2467][0-7]{3})$/.test(a))
    ) {
      return hold("system_admin_or_disk", "changes recursive or broad file permissions");
    }
  }
  if (bin === "chown" && (hasShortFlag(args, "R") || args.includes("--recursive"))) {
    return hold("system_admin_or_disk", "changes recursive file ownership");
  }

  // 4. Process / power
  if (PROCESS_OR_POWER_BINARIES.has(bin)) {
    return hold("process_or_power", "terminates processes or changes system power state");
  }

  // 5. Opaque inline code execution
  if (bin === "eval" || bin === "iex" || bin === "invoke-expression") {
    return hold("opaque_code_exec", "runs eval");
  }
  if (VERSIONED_PYTHON_PATTERN.test(bin) && (hasShortFlag(args, "c") || args.includes("--command"))) {
    return hold("opaque_code_exec", "runs inline Python code");
  }
  if (
    (
      bin === "node" || bin === "nodejs" || bin === "bun" || bin === "deno"
      || bin === "tsx" || bin === "ts-node" || bin === "esno" || bin === "jiti"
    )
    && (hasShortFlag(args, "e") || hasShortFlag(args, "p") || args.includes("--eval") || args.includes("--print") || args[0] === "eval")
  ) {
    return hold("opaque_code_exec", "runs inline JavaScript code");
  }
  if (VERSIONED_PERL_OR_RUBY_PATTERN.test(bin) && (hasShortFlag(args, "e") || hasShortFlag(args, "E"))) {
    return hold("opaque_code_exec", "runs inline script code");
  }
  if (VERSIONED_PHP_PATTERN.test(bin) && hasShortFlag(args, "r")) {
    return hold("opaque_code_exec", "runs inline PHP code");
  }
  if (VERSIONED_LUA_PATTERN.test(bin) && hasShortFlag(args, "e")) {
    return hold("opaque_code_exec", "runs inline Lua code");
  }
  if (bin === "osascript" && (hasShortFlag(args, "e") || args.includes("-"))) {
    return hold("opaque_code_exec", "runs inline AppleScript/JXA code");
  }
  if ((bin === "awk" || bin === "gawk" || bin === "mawk") && args.some((a) => /\bsystem\s*\(/.test(a))) {
    return hold("opaque_code_exec", "runs shell commands inside awk");
  }

  // 6. Remote / publish / infra mutations
  if (REMOTE_ACCESS_BINARIES.has(bin)) {
    return hold("remote_or_publish", "connects to a remote host");
  }
  if (bin === "rsync" && args.some((a) => a === "--delete" || a.startsWith("--delete-") || /^[^/-][^:]*:/.test(a))) {
    return hold("remote_or_publish", "runs remote or deleting rsync");
  }
  if (bin === "curl" || bin === "wget" || bin === "iwr" || bin === "invoke-webrequest" || bin === "irm" || bin === "invoke-restmethod") {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (
        arg === "-F" || arg === "--form"
        || arg === "-T" || arg === "--upload-file"
        || arg === "--post-file"
      ) {
        return hold("remote_or_publish", "uploads local files over the network");
      }
      if (
        (arg === "-d" || arg === "--data" || arg === "--data-binary" || arg === "--data-raw" || arg === "--data-urlencode")
        && (args[i + 1]?.startsWith("@") ?? false)
      ) {
        return hold("remote_or_publish", "uploads local file data over the network");
      }
      if (/^(?:-d|--data(?:-[a-z]+)?=)@/.test(arg)) {
        return hold("remote_or_publish", "uploads local file data over the network");
      }
      if (
        ((arg === "-X" || arg === "--request" || arg.toLowerCase() === "-method") && args[i + 1]?.toUpperCase() === "DELETE")
        || arg.toUpperCase() === "-XDELETE"
        || arg.toUpperCase() === "--REQUEST=DELETE"
      ) {
        return hold("remote_or_publish", "sends an HTTP DELETE request");
      }
      // Output file targets (`curl -o`, `wget -O`, `iwr -OutFile`) checked as writes!
      let outPath: string | undefined;
      if (
        arg === "-o" || arg === "--output"
        || arg === "-O" || arg === "--output-document"
        || arg.toLowerCase() === "-outfile"
      ) {
        outPath = args[i + 1];
      } else if (arg.startsWith("--output=")) {
        outPath = arg.slice("--output=".length);
      } else if (arg.startsWith("--output-document=")) {
        outPath = arg.slice("--output-document=".length);
      } else if (bin === "curl" && arg.startsWith("-o") && arg.length > 2) {
        outPath = arg.slice(2);
      } else if (bin === "wget" && arg.startsWith("-O") && arg.length > 2) {
        outPath = arg.slice(2);
      }
      if (
        outPath
        && (
          ctx.dynamicCwd
          || isSensitivePath(outPath, { mode: "write", cwd: ctx.cwd, homeDir: ctx.homeDir })
        )
      ) {
        return hold("sensitive_path", "writes download output to a protected path");
      }
    }
  }
  if (bin === "gh" || bin === "glab") {
    const positionals: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === "--") {
        positionals.push(...args.slice(i + 1));
        break;
      }
      if (arg === "-R" || arg === "--repo" || arg === "--hostname") {
        i += 1;
        continue;
      }
      if (arg.startsWith("-")) continue;
      positionals.push(arg);
    }
    const sub = positionals[0]?.toLowerCase();
    const action = positionals[1]?.toLowerCase();
    if (
      (sub === "pr" || sub === "mr") && (action === "merge" || action === "close")
    ) {
      return hold("remote_or_publish", "merges or closes a pull request");
    }
    if (
      (sub === "repo" || sub === "release" || sub === "issue" || sub === "secret" || sub === "variable" || sub === "gist")
      && (action === "delete" || action === "create" || action === "archive" || action === "set" || action === "remove")
    ) {
      return hold("remote_or_publish", "mutates forge resources");
    }
    if (
      sub === "api"
      && args.some((a, i) =>
        ((a === "-X" || a === "--method") && !["GET", "HEAD"].includes((args[i + 1] ?? "").toUpperCase()))
        || /^--method=(?!GET$|HEAD$).+/i.test(a)
        || /^-X(?!GET$|HEAD$).+/i.test(a)
        || a === "-f" || a === "-F" || a === "--field" || a === "--raw-field" || a === "--input",
      )
    ) {
      return hold("remote_or_publish", "sends a mutating forge API request");
    }
  }
  if (
    (bin === "npm" || bin === "pnpm" || bin === "yarn")
    && (pmSub === "publish" || pmSub === "unpublish" || pmSub === "deprecate")
  ) {
    return hold("remote_or_publish", "publishes or unpublishes a package");
  }
  if (bin === "cargo" || bin === "poetry") {
    let subIdx = 0;
    while (subIdx < args.length && args[subIdx]!.startsWith("-")) {
      const arg = args[subIdx]!;
      if (arg === "--manifest-path" || arg === "-C" || arg === "--directory" || arg === "--project") {
        subIdx += 2;
        continue;
      }
      subIdx += 1;
    }
    const sub = args[subIdx];
    if (sub === "publish" || sub === "unpublish" || sub === "yank") {
      return hold("remote_or_publish", "publishes or unpublishes a package");
    }
  }
  if ((bin === "twine" && args[0] === "upload") || (bin === "gem" && args[0] === "push")) {
    return hold("remote_or_publish", "publishes a package");
  }
  if (bin === "terraform" || bin === "tofu") {
    let subIdx = 0;
    while (subIdx < args.length && args[subIdx]!.startsWith("-")) {
      const arg = args[subIdx]!;
      if (arg === "-chdir") {
        subIdx += 2;
        continue;
      }
      subIdx += 1;
    }
    const sub = args[subIdx];
    if (sub === "apply" || sub === "destroy" || sub === "state") {
      return hold("remote_or_publish", "mutates Terraform infrastructure");
    }
  }
  if (bin === "pulumi") {
    let subIdx = 0;
    while (subIdx < args.length && args[subIdx]!.startsWith("-")) {
      const arg = args[subIdx]!;
      if (arg === "-C" || arg === "--cwd" || arg === "-s" || arg === "--stack") {
        subIdx += 2;
        continue;
      }
      subIdx += 1;
    }
    const sub = args[subIdx];
    if (sub === "up" || sub === "destroy") {
      return hold("remote_or_publish", "mutates Pulumi infrastructure");
    }
  }
  if (bin === "kubectl" || bin === "oc") {
    let subIdx = 0;
    while (subIdx < args.length && args[subIdx]!.startsWith("-")) {
      const arg = args[subIdx]!;
      if (
        arg === "-n" || arg === "--namespace" || arg === "--context" || arg === "--kubeconfig"
        || arg === "--cluster" || arg === "--user" || arg === "--server" || arg === "-s"
        || arg === "--as" || arg === "--as-group" || arg === "--token"
      ) {
        subIdx += 2;
        continue;
      }
      subIdx += 1;
    }
    if (["delete", "apply", "patch", "replace", "drain", "cordon", "taint"].includes(args[subIdx] ?? "")) {
      return hold("remote_or_publish", "mutates Kubernetes cluster state");
    }
  }
  if (bin === "helm") {
    let subIdx = 0;
    while (subIdx < args.length && args[subIdx]!.startsWith("-")) {
      const arg = args[subIdx]!;
      if (
        arg === "-n" || arg === "--namespace" || arg === "--kube-context" || arg === "--kubeconfig"
        || arg === "--kube-apiserver" || arg === "--kube-token" || arg === "--registry-config"
        || arg === "--repository-config" || arg === "--repository-cache"
      ) {
        subIdx += 2;
        continue;
      }
      subIdx += 1;
    }
    const sub = args[subIdx];
    if (sub === "uninstall" || sub === "delete" || sub === "upgrade" || sub === "install") {
      return hold("remote_or_publish", "mutates Helm releases");
    }
  }
  if (bin === "docker" || bin === "podman" || bin === "docker-compose") {
    const isCompose = bin === "docker-compose" || args[0] === "compose";
    let dockerIdx = bin === "docker-compose" ? 0 : (args[0] === "compose" ? 1 : 0);
    if (isCompose) {
      while (dockerIdx < args.length && args[dockerIdx]!.startsWith("-")) {
        const arg = args[dockerIdx]!;
        if (
          arg === "-f" || arg === "--file" || arg === "-p" || arg === "--project-name"
          || arg === "--env-file" || arg === "--profile" || arg === "--project-directory"
        ) {
          dockerIdx += 2;
          continue;
        }
        dockerIdx += 1;
      }
    }
    const sub = args[dockerIdx];
    const subArgs = args.slice(dockerIdx + 1);
    if (
      !isCompose
      && (
        sub === "push"
        || (sub === "system" && subArgs[0] === "prune")
        || (sub === "volume" && (subArgs[0] === "rm" || subArgs[0] === "prune"))
        || (sub === "rm" && hasShortFlag(subArgs, "f"))
      )
    ) {
      return hold("remote_or_publish", "pushes or prunes Docker resources");
    }
    if (sub === "exec" || sub === "run") {
      let nextIdx = 0;
      while (nextIdx < subArgs.length && subArgs[nextIdx]!.startsWith("-")) {
        const arg = subArgs[nextIdx]!;
        if (arg === "--") {
          nextIdx += 1;
          break;
        }
        if (arg === "--privileged") {
          return hold("system_admin_or_disk", "runs a privileged container");
        }
        if (
          arg === "-u" || arg === "--user" || arg === "-w" || arg === "--workdir"
          || arg === "-e" || arg === "--env" || arg === "--env-file"
          || arg === "--name" || arg === "--entrypoint" || arg === "-v" || arg === "--volume"
          || arg === "-p" || arg === "--publish" || arg === "--network" || arg === "--mount"
          || arg === "--platform" || arg === "--cpus" || arg === "--memory" || arg === "-m"
          || arg === "-l" || arg === "--label" || arg === "--detach-keys"
          || arg === "--pid" || arg === "--ipc" || arg === "--cap-add" || arg === "--cap-drop"
          || arg === "--device" || arg === "--security-opt" || arg === "--ulimit"
          || arg === "--restart" || arg === "--pull" || arg === "--runtime"
          || arg === "--index"
        ) {
          nextIdx += 2;
          continue;
        }
        nextIdx += 1;
      }
      // Skip container/service/image positional argument and classify the inner command.
      const innerStart = nextIdx + 1;
      if (innerStart < subArgs.length) {
        const innerVerdict = classifyTokens(
          subArgs.slice(innerStart),
          { pipedFromPrevious: false, hasHeredocOrHereString: false },
          depth + 1,
          ctx,
        );
        if (innerVerdict) return innerVerdict;
      }
    }
  }
  if (
    bin === "aws"
    && args.some((a) => /^(?:rm|rb|delete|terminate|destroy|purge)/.test(a.toLowerCase()) || a === "--delete")
  ) {
    return hold("remote_or_publish", "runs a destructive AWS CLI command");
  }
  if ((bin === "gcloud" || bin === "az") && args.some((a) => a.toLowerCase() === "delete")) {
    return hold("remote_or_publish", "runs a destructive cloud CLI command");
  }

  // 7. SQL inside CLI arguments (psql, sqlite3, mysql, sqlcmd, etc.)
  const sqlVerdict = classifySqlInCommand(stripped.join(" "));
  if (sqlVerdict) return sqlVerdict;

  // 8. Sensitive paths in arguments (any read/write of credential files; writes to protected roots)
  const isWriteLikeBinary =
    bin === "cp" || bin === "mv" || bin === "tee" || bin === "ln" || bin === "install"
    || bin === "touch" || bin === "truncate" || bin === "sed" || bin === "dd"
    || bin === "mkdir" || bin === "chmod" || bin === "chown";
  for (const arg of args) {
    if (arg.startsWith("-")) continue;
    const target = bin === "dd" && arg.startsWith("of=") ? arg.slice(3) : arg;
    const isRelativeTarget =
      !target.startsWith("/")
      && target !== "~"
      && !target.startsWith("~/")
      && !/^[a-z]:[/\\]/i.test(target)
      && !/^\$\{?HOME\}?(?:\/|$)/.test(target);
    if (isWriteLikeBinary && ctx.dynamicCwd && isRelativeTarget) {
      return hold("sensitive_path", "writes to a relative path after an unresolved directory change");
    }
    if (
      isSensitivePath(target, {
        mode: isWriteLikeBinary ? "write" : "read",
        cwd: ctx.cwd,
        homeDir: ctx.homeDir,
      })
    ) {
      return hold("sensitive_path", "touches a sensitive or protected path");
    }
  }

  return undefined;
}

function updateCwdFromSegment(
  rawTokens: readonly string[],
  ctx: ClassifyContext,
): ClassifyContext {
  const stripped = stripLeadingShellKeywords(rawTokens);
  let idx = 0;
  while (idx < stripped.length && isEnvAssignment(stripped[idx]!)) {
    idx += 1;
  }
  const head = stripped[idx];
  if (!head) return ctx;
  const bin = baseCommandName(head);
  if (bin !== "cd" && bin !== "pushd") return ctx;
  const args = stripped.slice(idx + 1).filter((arg) => !arg.startsWith("-") || arg === "-");
  const target = args[0];
  if (!target) {
    return { ...ctx, cwd: "~", dynamicCwd: false };
  }
  if (target === "-") {
    return { ...ctx, dynamicCwd: true };
  }
  if (
    target.includes("$")
    && !/^\$\{?HOME\}?(?:\/|$)/.test(target)
  ) {
    return { ...ctx, dynamicCwd: true };
  }
  return {
    ...ctx,
    cwd: normalizePathForCheck(target, { cwd: ctx.cwd, homeDir: ctx.homeDir }),
    dynamicCwd: false,
  };
}

function classifyCommandString(
  commandText: string,
  depth: number,
  initialCtx: ClassifyContext,
): ApprovalRiskVerdict {
  const trimmed = commandText.trim();
  if (!trimmed) {
    return hold("missing_command", "has no inspectable command");
  }
  if (trimmed.length > MAX_COMMAND_LENGTH) {
    return hold("unparseable_command", "command is too large to inspect safely");
  }
  if (TOKEN_MISER_WRAPPER_PATTERN.test(trimmed)) {
    return hold("token_miser_wrapper", "contains an unwrapped Token Miser command");
  }
  if (depth > MAX_NESTING_DEPTH) {
    return hold("opaque_code_exec", "runs deeply nested shell commands");
  }

  const parsed = parseShellSegments(trimmed);
  if (!parsed.ok || parsed.segments.length === 0) {
    return hold("unparseable_command", "cannot be safely parsed");
  }

  let ctx: ClassifyContext = { ...initialCtx };
  for (const segment of parsed.segments) {
    // Check redirect targets as writes
    for (const target of segment.redirectTargets) {
      const isHomeVar = /^\$\{?HOME\}?(?:\/|$)/.test(target);
      const isRelativeTarget =
        !target.startsWith("/")
        && target !== "~"
        && !target.startsWith("~/")
        && !/^[a-z]:[/\\]/i.test(target)
        && !isHomeVar;
      if (
        (isDynamicCommandToken(target) && !isHomeVar)
        || (ctx.dynamicCwd && isRelativeTarget)
        || isSensitivePath(target, { mode: "write", cwd: ctx.cwd, homeDir: ctx.homeDir })
      ) {
        return hold("sensitive_path", "redirects output to a protected or dynamic path");
      }
    }
    // Check all embedded command substitutions (`$(...)`, `` `...` ``, `<(...)`)
    for (const embedded of segment.embeddedCommands) {
      const embeddedVerdict = classifyCommandString(embedded, depth + 1, ctx);
      if (embeddedVerdict.verdict === "hold") {
        return embeddedVerdict;
      }
    }
    if (segment.tokens.length > 0) {
      const tokenVerdict = classifyTokens(
        segment.tokens,
        {
          pipedFromPrevious: segment.pipedFromPrevious,
          hasHeredocOrHereString: segment.hasHeredocOrHereString,
        },
        depth,
        ctx,
      );
      if (tokenVerdict) {
        return tokenVerdict;
      }
      ctx = updateCwdFromSegment(segment.tokens, ctx);
    }
  }

  return { verdict: "routine" };
}

function extractToolFilePaths(args: Record<string, unknown> | undefined): string[] {
  if (!args) return [];
  const paths: string[] = [];
  for (const key of ["file_path", "filePath", "path", "notebook_path", "target_file", "targetPath"]) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) {
      paths.push(value.trim());
    }
  }
  return paths;
}

function classifyFileEntries(
  files: readonly ApprovalRiskFileEntry[] | undefined,
  ctx: ClassifyContext,
): ApprovalRiskVerdict {
  if (!files || files.length === 0) {
    return hold("unresolved_file_path", "has unresolved file paths");
  }
  for (const file of files) {
    const action = file.action?.trim().toLowerCase();
    if (action && FILE_DELETE_ACTIONS.has(action)) {
      return hold("file_delete", "deletes files");
    }
    const targetPath = file.path?.trim();
    if (!targetPath) {
      return hold("unresolved_file_path", "has unresolved file paths");
    }
    if (isSensitivePath(targetPath, { mode: "write", cwd: ctx.cwd, homeDir: ctx.homeDir })) {
      return hold("sensitive_path", "writes to a protected path");
    }
  }
  return { verdict: "routine" };
}

export function classifyApprovalRisk(input: ApprovalRiskInput): ApprovalRiskVerdict {
  const signals = input.signals ?? {};
  const ctx: ClassifyContext = { cwd: input.cwd, homeDir: input.homeDir };

  // 1. Always-hold request methods
  if (input.method === "item/tool/requestUserInput") {
    return hold("interactive_input", "asks a question");
  }
  if (input.method === "item/permissions/requestApproval") {
    return hold("permissions_escalation", "requests elevated permissions");
  }
  if (input.method === "mcpServer/elicitation/request") {
    return hold("mcp_elicitation", "requests MCP or forge approval");
  }
  if (
    !ALLOWED_COMMAND_METHODS.has(input.method)
    && !ALLOWED_FILE_METHODS.has(input.method)
  ) {
    return hold("unsupported_method", "uses an unsupported approval method");
  }

  // 2. Always-hold structured danger signals
  if (signals.acpMcpToolName || (signals.toolName && signals.toolName.startsWith("mcp__"))) {
    return hold("mcp_tool_call", "calls an MCP tool");
  }
  if (signals.securityWarning && signals.securityWarning.trim()) {
    return hold("security_warning", "flagged with a security warning");
  }
  if (signals.matchedAskRule === true) {
    return hold("matched_ask_rule", "matched an operator ask rule");
  }
  if (signals.destructiveHint === true) {
    return hold("destructive_hint", "marked destructive");
  }
  if (signals.bypassSandbox === true) {
    return hold("sandbox_bypass", "requests running outside the sandbox");
  }
  if (signals.macosPermissions && signals.macosPermissions.length > 0) {
    return hold("macos_permissions", "requests macOS permissions");
  }
  if (signals.grantRoot && signals.grantRoot.trim()) {
    return hold("grant_root", "requests broad write access");
  }
  if (
    signals.blockedPath
    && isSensitivePath(signals.blockedPath, { mode: "write", cwd: ctx.cwd, homeDir: ctx.homeDir })
  ) {
    return hold("sensitive_path", "touches a protected path");
  }
  if (signals.additionalFileSystem) {
    for (const readPath of signals.additionalFileSystem.read ?? []) {
      if (isSensitivePath(readPath, { mode: "read", cwd: ctx.cwd, homeDir: ctx.homeDir })) {
        return hold("sensitive_path", "requests extra read access to a sensitive path");
      }
    }
    for (const writePath of signals.additionalFileSystem.write ?? []) {
      if (isSensitivePath(writePath, { mode: "write", cwd: ctx.cwd, homeDir: ctx.homeDir })) {
        return hold("sensitive_path", "requests extra write access to a protected path");
      }
    }
  }

  // 3. File-change approvals
  if (ALLOWED_FILE_METHODS.has(input.method)) {
    return classifyFileEntries(input.files, ctx);
  }

  // 4. Command / tool approvals (`item/commandExecution/requestApproval` / `terminal/create`)
  const toolName = signals.toolName?.trim();
  if (toolName && !SHELL_COMMAND_TOOLS.has(toolName)) {
    if (ROUTINE_READ_TOOLS.has(toolName)) {
      const paths = extractToolFilePaths(signals.arguments);
      for (const targetPath of paths) {
        if (isSensitivePath(targetPath, { mode: "read", cwd: ctx.cwd, homeDir: ctx.homeDir })) {
          return hold("sensitive_path", "reads a sensitive path");
        }
      }
      return { verdict: "routine" };
    }
    if (ROUTINE_EDIT_TOOLS.has(toolName)) {
      const paths = extractToolFilePaths(signals.arguments);
      if (paths.length === 0) {
        return hold("unresolved_file_path", "has unresolved file paths");
      }
      return classifyFileEntries(
        paths.map((p) => ({ path: p, action: "edit" })),
        ctx,
      );
    }
    return hold("unsupported_method", `calls unrecognized tool ${toolName}`);
  }

  const commandSource = input.command?.source ?? signals.commandSource;
  if (commandSource === "title") {
    return hold("title_only_command", "does not expose the underlying command");
  }
  const commandText = input.command?.text;
  if (!commandText || !commandText.trim()) {
    return hold("missing_command", "has no inspectable command");
  }
  return classifyCommandString(commandText, 0, ctx);
}
