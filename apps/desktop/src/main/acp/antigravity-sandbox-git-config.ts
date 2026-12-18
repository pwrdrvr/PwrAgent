import { copyFile, lstat, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isInsideDirectory } from "../bundled-git";
import { resolvePwragentRoot } from "../profile";
import type { AddThreadTodoInput } from "../thread-todos/thread-todo-service";

/**
 * Antigravity's Auto-mode terminal sandbox reads only the Git files it knows
 * (`~/.gitconfig`, the global excludes file) and denies the rest of the home
 * folder. When `~/.gitconfig` includes another file, Git stops on the
 * unreadable include before it does anything:
 *
 *   fatal: unable to access '/Users/me/.gitconfig-work': Operation not permitted
 *
 * Git opens an `includeIf "hasconfig:remote.*.url:…"` include for every
 * repository, even one whose remotes do not match, and a `gitdir:` include
 * for every repository under that folder. Every git command in those
 * repositories then fails inside the sandbox, and the model asks to run it
 * outside, which needs the operator's approval.
 *
 * `Operation not permitted` (EPERM) is the sandbox's denial. A file the
 * operator cannot read gives `Permission denied` (EACCES) instead.
 */
const SANDBOXED_GIT_CONFIG_FAILURE =
  /^fatal: unable to access '(.+)': Operation not permitted\r?$/mu;

/**
 * A system config PwrAgent generated, `<root>/git/gitconfig-<hash>`, under any
 * PwrAgent root: a dev profile with its own PWRAGENT_HOME can inherit one
 * from the installed app.
 */
const GENERATED_SYSTEM_CONFIG = /[\\/]git[\\/]gitconfig-[0-9a-f]{16}$/u;

/** Keeps the card's detail within its limit. */
const MAX_REPORTED_PATH_LENGTH = 300;

/** Matches Git's own MAX_INCLUDE_DEPTH in config.c. */
const MAX_INCLUDE_DEPTH = 10;

/** Caps staged config and excludes/template copies so unexpected large files are skipped. */
const MAX_STAGED_FILE_BYTES = 512 * 1024;

/** Directory prefix for sandbox-readable staged Git configs under OS temp space. */
const STAGED_GIT_CONFIG_PREFIX = "pwragent-agy-gitconfig-";

export type StagedAntigravityGitConfig = {
  /** Private temp directory holding the staged config and its included copies. */
  directory: string;
  /** File path to pass to `agy` as `GIT_CONFIG_GLOBAL`. */
  configPath: string;
};

type ParsedSection = {
  section: string;
  subsection?: string;
};

type ScannedHeader = {
  end: number;
  rawSection: string;
  section: string;
  subsection?: string;
};

type ParsedValue = {
  value: string;
  nextLineIndex: number;
};

const GIT_ESCAPE_MAP: Record<string, string> = {
  n: "\n",
  t: "\t",
  b: "\b",
  "\\": "\\",
  '"': '"',
};

function scanSectionHeader(line: string, start: number): ScannedHeader | undefined {
  if (line[start] !== "[") return undefined;
  let index = start + 1;
  while (index < line.length && (line[index] === " " || line[index] === "\t")) index += 1;
  const nameStart = index;
  while (index < line.length && /[A-Za-z0-9-]/u.test(line[index]!)) index += 1;
  if (index === nameStart) return undefined;
  const rawSection = line.slice(nameStart, index);
  const section = rawSection.toLowerCase();

  let subsection: string | undefined;
  if (line[index] === ".") {
    // Deprecated `[section.subsection]` syntax: subsection is lowercased by Git.
    const subStart = index + 1;
    const close = line.indexOf("]", subStart);
    if (close === -1) return undefined;
    subsection = line.slice(subStart, close).toLowerCase();
    return { end: close + 1, rawSection, section, subsection };
  }

  while (index < line.length && (line[index] === " " || line[index] === "\t")) index += 1;
  if (line[index] === '"') {
    index += 1;
    let decoded = "";
    while (index < line.length) {
      const ch = line[index]!;
      if (ch === '"') {
        index += 1;
        while (index < line.length && (line[index] === " " || line[index] === "\t")) index += 1;
        if (line[index] !== "]") return undefined;
        return { end: index + 1, rawSection, section, subsection: decoded };
      }
      if (ch === "\\") {
        index += 1;
        if (index >= line.length) return undefined;
        decoded += line[index]!;
        index += 1;
        continue;
      }
      decoded += ch;
      index += 1;
    }
    return undefined;
  }

  if (line[index] !== "]") return undefined;
  return { end: index + 1, rawSection, section };
}

function escapeGitConfigQuoted(value: string): string | undefined {
  if (/[\0\r\n]/u.test(value)) return undefined;
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function formatGitConfigString(value: string): string | undefined {
  const escaped = escapeGitConfigQuoted(value);
  return escaped === undefined ? undefined : `"${escaped}"`;
}

function rewriteRelativeGitDirCondition(condition: string, sourceDir: string): string | undefined {
  const match = /^(gitdir(?:\/i)?):\.\/(.*)$/isu.exec(condition);
  if (!match) return undefined;
  const prefix = match[1]!;
  const rest = match[2]!;
  const normalizedDir = sourceDir.replaceAll("\\", "/").replace(/\/+$/u, "");
  return `${prefix}:${normalizedDir}/${rest}`;
}

/**
 * Parses a Git config value starting at `rawValue` on `lines[lineIndex]`,
 * consuming any trailing unescaped `\` line continuations.
 */
function parseGitConfigValue(
  lines: readonly string[],
  lineIndex: number,
  rawValue: string,
): ParsedValue {
  let current = rawValue;
  let index = lineIndex;
  let quoted = false;
  let value = "";
  let pendingWhitespace = "";

  for (let pos = 0; ; pos += 1) {
    if (pos >= current.length) {
      return { value, nextLineIndex: index + 1 };
    }
    const ch = current[pos]!;
    if (!quoted && (ch === "#" || ch === ";")) {
      return { value, nextLineIndex: index + 1 };
    }
    if (!quoted && (ch === " " || ch === "\t")) {
      if (value.length > 0) pendingWhitespace += ch;
      continue;
    }
    if (ch === '"') {
      if (!quoted) {
        value += pendingWhitespace;
        pendingWhitespace = "";
      }
      quoted = !quoted;
      continue;
    }
    if (ch === "\\") {
      if (pos === current.length - 1) {
        // Line continuation: join the next physical line if present.
        if (index + 1 < lines.length) {
          index += 1;
          current = lines[index]!;
          pos = -1;
          continue;
        }
        return { value, nextLineIndex: index + 1 };
      }
      value += pendingWhitespace;
      pendingWhitespace = "";
      pos += 1;
      const escaped = current[pos]!;
      value += GIT_ESCAPE_MAP[escaped] ?? escaped;
      continue;
    }
    value += pendingWhitespace;
    pendingWhitespace = "";
    value += ch;
  }
}

function expandGitTilde(value: string, home: string): string {
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return value;
}

function isIncludePathKey(section: ParsedSection | undefined, key: string): boolean {
  if (!section || key !== "path") return false;
  return (section.section === "include" && section.subsection === undefined)
    || (section.section === "includeif" && section.subsection !== undefined);
}

function isExternalAssetKey(section: ParsedSection | undefined, key: string): boolean {
  if (!section || section.subsection !== undefined) return false;
  return (section.section === "core" && (key === "excludesfile" || key === "attributesfile"))
    || (section.section === "commit" && key === "template");
}

function defaultGlobalExcludesPath(home: string): string {
  return path.resolve(path.join(home, ".gitignore_global"));
}

async function readBoundedConfigFile(filePath: string): Promise<string | undefined> {
  const info = await stat(filePath).catch(() => undefined);
  if (!info?.isFile() || info.size > MAX_STAGED_FILE_BYTES) return undefined;
  return await readFile(filePath, "utf8").catch(() => undefined);
}

async function fileExistsForGit(filePath: string): Promise<boolean> {
  const info = await lstat(filePath).catch(() => undefined);
  return info !== undefined;
}

/**
 * Inspects a Git config file to decide whether staging is needed for
 * Antigravity's terminal sandbox (any include/includeIf path, relative
 * gitdir:./ condition, or non-default external excludes/attributes/template).
 */
async function configRequiresStaging(
  text: string,
  home: string,
): Promise<boolean> {
  const lines = text.split(/\r?\n/u);
  let currentSection: ParsedSection | undefined;
  let lineIndex = 0;

  while (lineIndex < lines.length) {
    let rest = lines[lineIndex]!;
    let cursor = 0;
    while (cursor < rest.length && (rest[cursor] === " " || rest[cursor] === "\t")) cursor += 1;

    while (cursor < rest.length && rest[cursor] === "[") {
      const header = scanSectionHeader(rest, cursor);
      if (!header) break;
      currentSection = { section: header.section, subsection: header.subsection };
      if (
        header.section === "includeif"
        && header.subsection !== undefined
        && /^(gitdir(?:\/i)?):\.\/(.*)$/isu.test(header.subsection)
      ) {
        return true;
      }
      cursor = header.end;
      while (cursor < rest.length && (rest[cursor] === " " || rest[cursor] === "\t")) cursor += 1;
    }

    rest = rest.slice(cursor);
    if (!rest || rest.startsWith("#") || rest.startsWith(";")) {
      lineIndex += 1;
      continue;
    }

    const eqIndex = rest.indexOf("=");
    if (eqIndex === -1) {
      lineIndex += 1;
      continue;
    }

    const key = rest.slice(0, eqIndex).trim().toLowerCase();
    const parsed = parseGitConfigValue(lines, lineIndex, rest.slice(eqIndex + 1));
    lineIndex = parsed.nextLineIndex;

    if (isIncludePathKey(currentSection, key) && parsed.value.trim().length > 0) {
      return true;
    }
    if (isExternalAssetKey(currentSection, key)) {
      const raw = parsed.value.trim();
      if (raw.startsWith("~/") || path.isAbsolute(raw)) {
        const resolved = path.resolve(expandGitTilde(raw, home));
        if (resolved !== defaultGlobalExcludesPath(home)) {
          return true;
        }
        const info = await lstat(resolved).catch(() => undefined);
        if (!info || info.isSymbolicLink()) {
          return true;
        }
      }
    }
  }

  return false;
}

type StagingContext = {
  stageDir: string;
  home: string;
  stagedConfigs: Map<string, string>;
  stagedAssets: Map<string, string>;
  activeDestinations: Map<string, string>;
  nextConfigIndex: number;
  nextAssetIndex: number;
};

async function stageAssetFile(
  resolvedPath: string,
  context: StagingContext,
): Promise<string | undefined> {
  const existing = context.stagedAssets.get(resolvedPath);
  if (existing) return existing;

  const info = await stat(resolvedPath).catch((error: NodeJS.ErrnoException) => error);
  if (info instanceof Error) {
    if (info.code === "ENOENT" || info.code === "ENOTDIR") {
      // Point at a missing file inside the sandbox-readable stageDir so open()
      // yields ENOENT instead of Seatbelt EPERM, preserving host Git behavior.
      return path.join(context.stageDir, "missing-asset");
    }
    return undefined;
  }
  if (!info.isFile() || info.size > MAX_STAGED_FILE_BYTES) return undefined;

  const destination = path.join(context.stageDir, `asset-${context.nextAssetIndex}`);
  context.nextAssetIndex += 1;
  await copyFile(resolvedPath, destination);
  context.stagedAssets.set(resolvedPath, destination);
  return destination;
}

async function rewriteAndStageConfigFile(
  sourceFile: string,
  context: StagingContext,
  depth: number,
  explicitDestination?: string,
): Promise<string | undefined> {
  const resolvedSource = path.resolve(sourceFile);
  if (!explicitDestination) {
    const cached = context.stagedConfigs.get(resolvedSource);
    if (cached) return cached;
  }

  const info = await stat(resolvedSource).catch((error: NodeJS.ErrnoException) => error);
  if (info instanceof Error) {
    if (info.code === "ENOENT" || info.code === "ENOTDIR") {
      return path.join(context.stageDir, "missing.gitconfig");
    }
    return undefined;
  }
  if (!info.isFile() || info.size > MAX_STAGED_FILE_BYTES) return undefined;

  const canonical = await realpath(resolvedSource).catch(() => resolvedSource);
  const activeDestination = context.activeDestinations.get(canonical);
  if (activeDestination) {
    // Point cyclic includes at the already-allocated staged file so staged
    // configs stay self-contained inside stageDir instead of leaking $HOME.
    return activeDestination;
  }
  if (depth >= MAX_INCLUDE_DEPTH) {
    return path.join(context.stageDir, "missing.gitconfig");
  }

  const text = await readFile(resolvedSource, "utf8").catch(() => undefined);
  if (text === undefined) return undefined;

  const destination = explicitDestination ?? path.join(context.stageDir, `include-${context.nextConfigIndex}.gitconfig`);
  if (!explicitDestination) {
    context.nextConfigIndex += 1;
  }
  // Real Git resolves relative `[include] path = ./…` against the symlink path
  // (`resolvedSource`), while `includeIf "gitdir:./…"` resolves against the
  // realpath (`canonical`) via `strbuf_realpath_forgiving` in config.c.
  const sourceDir = path.dirname(resolvedSource);
  const canonicalDir = path.dirname(canonical);
  const lines = text.split(/\r?\n/u);
  const outputLines: string[] = [];
  let currentSection: ParsedSection | undefined;
  let lineIndex = 0;

  context.activeDestinations.set(canonical, destination);
  try {
    while (lineIndex < lines.length) {
      const physicalLine = lines[lineIndex]!;
      let cursor = 0;
      let prefixOut = "";

      while (cursor < physicalLine.length && (physicalLine[cursor] === " " || physicalLine[cursor] === "\t")) {
        prefixOut += physicalLine[cursor]!;
        cursor += 1;
      }

      while (cursor < physicalLine.length && physicalLine[cursor] === "[") {
        const header = scanSectionHeader(physicalLine, cursor);
        if (!header) break;
        currentSection = { section: header.section, subsection: header.subsection };
        if (header.section === "includeif" && header.subsection !== undefined) {
          const rewritten = rewriteRelativeGitDirCondition(header.subsection, canonicalDir);
          const escaped = rewritten ? escapeGitConfigQuoted(rewritten) : undefined;
          prefixOut += escaped
            ? `[${header.rawSection} "${escaped}"]`
            : physicalLine.slice(cursor, header.end);
        } else {
          prefixOut += physicalLine.slice(cursor, header.end);
        }
        cursor = header.end;
        while (cursor < physicalLine.length && (physicalLine[cursor] === " " || physicalLine[cursor] === "\t")) {
          prefixOut += physicalLine[cursor]!;
          cursor += 1;
        }
      }

      const tail = physicalLine.slice(cursor);
      if (!tail || tail.startsWith("#") || tail.startsWith(";")) {
        outputLines.push(prefixOut + tail);
        lineIndex += 1;
        continue;
      }

      const eqIndex = tail.indexOf("=");
      if (eqIndex === -1) {
        outputLines.push(prefixOut + tail);
        lineIndex += 1;
        continue;
      }

      const rawKey = tail.slice(0, eqIndex);
      const key = rawKey.trim().toLowerCase();
      const parsed = parseGitConfigValue(lines, lineIndex, tail.slice(eqIndex + 1));

      let rewrittenValue: string | undefined;
      if (isIncludePathKey(currentSection, key)) {
        const rawTarget = parsed.value.trim();
        if (rawTarget.length > 0) {
          const expanded = expandGitTilde(rawTarget, context.home);
          const targetPath = path.isAbsolute(expanded)
            ? expanded
            : path.resolve(sourceDir, expanded);
          const stagedTarget = await rewriteAndStageConfigFile(targetPath, context, depth + 1);
          rewrittenValue = stagedTarget ? formatGitConfigString(stagedTarget) : undefined;
        }
      } else if (isExternalAssetKey(currentSection, key)) {
        const rawTarget = parsed.value.trim();
        if (rawTarget.startsWith("~/") || path.isAbsolute(rawTarget)) {
          const targetPath = path.resolve(expandGitTilde(rawTarget, context.home));
          const stagedAsset = await stageAssetFile(targetPath, context);
          rewrittenValue = stagedAsset ? formatGitConfigString(stagedAsset) : undefined;
        }
      }

      if (rewrittenValue !== undefined) {
        outputLines.push(`${prefixOut}${rawKey}= ${rewrittenValue}`);
      } else {
        outputLines.push(prefixOut + tail);
        for (let extra = lineIndex + 1; extra < parsed.nextLineIndex; extra += 1) {
          outputLines.push(lines[extra]!);
        }
      }
      lineIndex = parsed.nextLineIndex;
    }
  } finally {
    context.activeDestinations.delete(canonical);
  }

  await writeFile(destination, `${outputLines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
  context.stagedConfigs.set(resolvedSource, destination);
  return destination;
}

/**
 * Stages a sandbox-readable global Git config (with included files and external
 * excludes/attributes/template files copied into OS temp space and rewritten)
 * when the operator's global Git config would otherwise be blocked inside
 * Antigravity's terminal sandbox.
 *
 * Returns `undefined` when no staging is needed (e.g., `GIT_CONFIG_GLOBAL` is
 * already disabled, no global config exists, or `~/.gitconfig` is a plain
 * regular file with no includes or external paths).
 */
export async function stageAntigravitySandboxGitConfig(
  env: NodeJS.ProcessEnv,
  options: { tempRoot?: string } = {},
): Promise<StagedAntigravityGitConfig | undefined> {
  const home = env.HOME?.trim() || os.homedir();
  if (!home) return undefined;

  const tempBase = options.tempRoot ?? os.tmpdir();
  const resolvedTempRoot = await realpath(tempBase).catch(() => path.resolve(tempBase));

  const explicitGlobal = env.GIT_CONFIG_GLOBAL;
  const sources: string[] = [];
  let mustStage = false;

  if (explicitGlobal !== undefined) {
    if (explicitGlobal === "" || explicitGlobal === "/dev/null") {
      return undefined;
    }
    if (!await fileExistsForGit(explicitGlobal)) {
      return undefined;
    }
    sources.push(explicitGlobal);
    const resolvedExplicit = path.resolve(explicitGlobal);
    const explicitInfo = await lstat(resolvedExplicit).catch(() => undefined);
    mustStage = !isInsideDirectory(resolvedTempRoot, resolvedExplicit)
      || Boolean(explicitInfo?.isSymbolicLink());
    if (!mustStage) {
      const text = await readBoundedConfigFile(resolvedExplicit);
      if (!text || !await configRequiresStaging(text, home)) {
        return undefined;
      }
      mustStage = true;
    }
  } else {
    const xdgHome = env.XDG_CONFIG_HOME?.trim() || path.join(home, ".config");
    const xdgFile = path.join(xdgHome, "git", "config");
    const homeFile = path.join(home, ".gitconfig");

    if (await fileExistsForGit(xdgFile)) {
      sources.push(xdgFile);
      mustStage = true;
    }
    const homeInfo = await lstat(homeFile).catch(() => undefined);
    if (homeInfo) {
      sources.push(homeFile);
      if (homeInfo.isSymbolicLink()) {
        mustStage = true;
      } else if (!mustStage) {
        const text = await readBoundedConfigFile(homeFile);
        if (text && await configRequiresStaging(text, home)) {
          mustStage = true;
        }
      }
    }
  }

  if (sources.length === 0 || !mustStage) {
    return undefined;
  }

  const stageDir = await mkdtemp(path.join(resolvedTempRoot, STAGED_GIT_CONFIG_PREFIX));
  const context: StagingContext = {
    stageDir,
    home,
    stagedConfigs: new Map(),
    stagedAssets: new Map(),
    activeDestinations: new Map(),
    nextConfigIndex: 0,
    nextAssetIndex: 0,
  };

  try {
    const configPath = path.join(stageDir, "gitconfig");
    if (sources.length === 1) {
      const written = await rewriteAndStageConfigFile(sources[0]!, context, 0, configPath);
      if (!written) {
        await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
        return undefined;
      }
      return { directory: stageDir, configPath: written };
    }

    const stagedEntries: string[] = [];
    for (const source of sources) {
      const staged = await rewriteAndStageConfigFile(source, context, 0);
      if (staged) stagedEntries.push(staged);
    }
    if (stagedEntries.length === 0) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
      return undefined;
    }
    const includeLines = stagedEntries
      .map((entry) => formatGitConfigString(entry))
      .filter((entry): entry is string => entry !== undefined)
      .map((quoted) => `\tpath = ${quoted}`);
    await writeFile(configPath, `[include]\n${includeLines.join("\n")}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    return { directory: stageDir, configPath };
  } catch (error) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

/**
 * The Git config file Antigravity's sandbox kept Git from reading, if this
 * command output shows that failure. The `fatal:` line is Git's own, so the
 * command's shape (an `env` prefix, a subshell, a shell wrapper) does not
 * matter. A URL is a network failure, not a config read. A file inside the
 * PwrAgent root, or a system config generated under another one, is
 * PwrAgent's own, which no include in the operator's `~/.gitconfig` names.
 */
export function readSandboxedGitConfigFailure(output: string | undefined): string | undefined {
  if (!output) return undefined;
  const filePath = SANDBOXED_GIT_CONFIG_FAILURE.exec(output)?.[1];
  if (
    !filePath
    || filePath.length > MAX_REPORTED_PATH_LENGTH
    || /^[a-z][a-z0-9+.-]*:\/\//iu.test(filePath)
    || isInsideDirectory(resolvePwragentRoot(), filePath)
    || GENERATED_SYSTEM_CONFIG.test(filePath)
  ) {
    return undefined;
  }
  return filePath;
}

/** One open card per unreadable file; re-adding the key merges into it. */
export function sandboxedGitConfigTodoKey(filePath: string): string {
  return `antigravity-sandbox-git-config:${filePath}`;
}

export function buildSandboxedGitConfigTodo(filePath: string): AddThreadTodoInput {
  return {
    key: sandboxedGitConfigTodoKey(filePath),
    title: "Git can't run in Antigravity's sandbox",
    detail: [
      `Git stopped inside Antigravity's terminal sandbox: \`fatal: unable to access '${filePath}': Operation not permitted\`.`,
      "Your global Git config includes that file, and the sandbox cannot read it, so every git command fails there.",
      "Antigravity then asks to run git outside the sandbox. In reviews PwrAgent declines those requests, so the reviewer sees less history.",
    ].join(" "),
    items: [
      "Run `git config --global --show-origin --get-regexp '^include'` to find the include that names this file.",
      "An `includeIf \"hasconfig:remote.*.url:…\"` include is read in every repository. Prefer `includeIf \"gitdir:<folder>/\"`, which Git reads only inside that folder.",
      "Or copy the included settings into `~/.gitconfig`, which the sandbox can read.",
    ],
  };
}
