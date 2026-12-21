import type {
  NavigationGitFilterKind,
  NavigationMachineFilter,
  NavigationThreadFilter,
} from "./contracts/navigation";
import type { LinkedDirectorySummary } from "./contracts/normalized-app-server";
import {
  normalizeNavigationThreadFilter,
  type NavigationDirectoryStateKind,
} from "./navigation-thread-filter";
import { normalizeTri } from "./navigation-tri-filter";

/** Machine descriptor used to match and serialize `on:<machine>` search tokens. */
export type ThreadSearchMachineOption = {
  instanceId: string;
  label: string;
  shortLabel?: string;
  isLocal?: boolean;
};

export type ParsedThreadSearchFilterQuery = {
  /** Free-text query with `@project`, `has:`, `is:`, and `on:` filter tokens removed. */
  query: string;
  /** Extracted `@project` / `in:@project` prefixes, lower-cased. */
  projects: string[];
  /** Extracted v2 thread filter (`states`, `git`), normalized. */
  threadFilter?: NavigationThreadFilter;
  /** Extracted `on:<machine>` filter (include/exclude). */
  machines?: NavigationMachineFilter & { exclude?: string[] };
  /** Unrecognized `has:` / `is:` / `on:` tokens left in `query` as literal text. */
  unknownTokens: string[];
};

const SEARCH_GIT_ALIASES: Record<string, NavigationGitFilterKind> = {
  uncommitted: "uncommitted",
  dirty: "uncommitted",
  changes: "uncommitted",
  unpushed: "unpushed",
  ahead: "unpushed",
};

const SEARCH_STATE_ALIASES: Record<string, NavigationDirectoryStateKind> = {
  active: "active",
  running: "active",
  "in-progress": "active",
  review: "review",
  unread: "review",
  approval: "approval",
  input: "input",
  held: "held",
  delivery: "delivery",
  blocked: "blocked",
  question: "question",
  failed: "failed",
  waiting: "waiting",
};

function compactMachineToken(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]+/g, "");
}

function resolveSearchMachine(
  value: string,
  machines: readonly ThreadSearchMachineOption[] | undefined,
): ThreadSearchMachineOption | undefined {
  if (!machines?.length) return undefined;
  const normalized = compactMachineToken(value);
  if (!normalized) return undefined;
  const isLocalAlias =
    normalized === "local" || normalized === "thismac" || normalized === "thismachine";
  return machines.find((machine) =>
    compactMachineToken(machine.instanceId) === normalized
    || (machine.shortLabel ? compactMachineToken(machine.shortLabel) === normalized : false)
    || compactMachineToken(machine.label) === normalized
    || (isLocalAlias && machine.isLocal === true),
  );
}

/**
 * Parse a full search query into free text, `@project` mentions, structured
 * `has:` / `is:` / `on:` filter tokens (with `-` negation), and any unknown
 * filter-shaped tokens (which remain in `query` as literal search text).
 */
export function parseThreadSearchFilterQuery(
  input: string,
  machines?: readonly ThreadSearchMachineOption[],
): ParsedThreadSearchFilterQuery {
  const projects: string[] = [];
  const unknownTokens: string[] = [];
  const stateInclude: NavigationDirectoryStateKind[] = [];
  const stateExclude: NavigationDirectoryStateKind[] = [];
  const gitInclude: NavigationGitFilterKind[] = [];
  const gitExclude: NavigationGitFilterKind[] = [];
  const machineInclude: string[] = [];
  const machineExclude: string[] = [];

  const tokens = input.match(/(?:in:)?@"[^"]+"(?=\s|$)|-?(?:has|is|on):"[^"]+"(?=\s|$)|"[^"]*"(?=\s|$)|\S+/gi) ?? [];
  const text: string[] = [];

  for (const token of tokens) {
    const mention = /^(?:in:)?@(?:"([^"]+)"|([^\s"@]+))$/i.exec(token);
    if (mention) {
      projects.push((mention[1] ?? mention[2]!).toLowerCase());
      continue;
    }
    const filterMatch = /^(-?)(has|is|on):(?:"([^"]+)"|(.+))$/i.exec(token);
    if (!filterMatch) {
      text.push(token);
      continue;
    }
    const negate = filterMatch[1] === "-";
    const verb = filterMatch[2]!.toLowerCase();
    const rawValue = (filterMatch[3] ?? filterMatch[4] ?? "").trim();
    const value = rawValue.toLowerCase();
    if (verb === "has") {
      const gitKind = SEARCH_GIT_ALIASES[value];
      if (gitKind) {
        if (negate) {
          removeAll(gitInclude, gitKind);
          gitExclude.push(gitKind);
        } else {
          removeAll(gitExclude, gitKind);
          gitInclude.push(gitKind);
        }
        continue;
      }
    } else if (verb === "is") {
      const stateKind = SEARCH_STATE_ALIASES[value];
      if (stateKind) {
        if (negate) {
          removeAll(stateInclude, stateKind);
          stateExclude.push(stateKind);
        } else {
          removeAll(stateExclude, stateKind);
          stateInclude.push(stateKind);
        }
        continue;
      }
    } else if (verb === "on") {
      const machine = resolveSearchMachine(rawValue, machines);
      if (machine) {
        if (negate) {
          removeAll(machineInclude, machine.instanceId);
          machineExclude.push(machine.instanceId);
        } else {
          removeAll(machineExclude, machine.instanceId);
          machineInclude.push(machine.instanceId);
        }
        continue;
      }
    }
    unknownTokens.push(token);
    text.push(token);
  }

  const threadFilter = normalizeNavigationThreadFilter({
    ...(stateInclude.length || stateExclude.length
      ? { states: { include: stateInclude, exclude: stateExclude } }
      : {}),
    ...(gitInclude.length || gitExclude.length
      ? { git: { include: gitInclude, exclude: gitExclude } }
      : {}),
  });
  const normalizedMachines = normalizeTri({
    include: machineInclude,
    exclude: machineExclude,
  });

  return {
    query: projects.length || threadFilter || normalizedMachines || unknownTokens.length
      ? text.join(" ")
      : input.trim(),
    projects: [...new Set(projects)],
    ...(threadFilter ? { threadFilter } : {}),
    ...(normalizedMachines ? { machines: normalizedMachines } : {}),
    unknownTokens,
  };
}

function removeAll<T>(list: T[], value: T): void {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i] === value) list.splice(i, 1);
  }
}

/**
 * Serialize free text, `@project` mentions, and structured filters back into
 * canonical query text: free text, `@project`, `is:`, `has:`, `on:` (includes
 * before excludes). Idempotent with `parseThreadSearchFilterQuery`.
 */
export function serializeThreadSearchFilterQuery(params: {
  query?: string;
  projects?: readonly string[];
  threadFilter?: NavigationThreadFilter;
  machines?: { include?: readonly string[]; exclude?: readonly string[] };
  machineOptions?: readonly ThreadSearchMachineOption[];
}): string {
  const parts: string[] = [];
  const trimmedText = params.query?.trim();
  if (trimmedText) parts.push(trimmedText);
  for (const project of params.projects ?? []) {
    if (!project) continue;
    parts.push(/\s/.test(project) ? `@"${project}"` : `@${project}`);
  }
  const normalized = normalizeNavigationThreadFilter(params.threadFilter);
  if (normalized?.states) {
    for (const key of normalized.states.include ?? []) parts.push(`is:${key}`);
    for (const key of normalized.states.exclude ?? []) parts.push(`-is:${key}`);
  }
  if (normalized?.git) {
    for (const key of normalized.git.include ?? []) parts.push(`has:${key}`);
    for (const key of normalized.git.exclude ?? []) parts.push(`-has:${key}`);
  }
  const normalizedMachines = normalizeTri(
    params.machines
      ? {
        include: params.machines.include ? [...params.machines.include] : undefined,
        exclude: params.machines.exclude ? [...params.machines.exclude] : undefined,
      }
      : undefined,
  );
  const formatMachine = (instanceId: string): string => {
    const match = params.machineOptions?.find((m) => m.instanceId === instanceId);
    if (!match) return instanceId;
    return compactMachineToken(match.shortLabel ?? match.label) || instanceId;
  };
  if (normalizedMachines) {
    for (const id of normalizedMachines.include ?? []) parts.push(`on:${formatMachine(id)}`);
    for (const id of normalizedMachines.exclude ?? []) parts.push(`-on:${formatMachine(id)}`);
  }
  return parts.join(" ");
}

/** Mentions are whitespace-delimited; quoted text stays literal. */
export function parseThreadSearchQuery(input: string): { query: string; projects: string[] } {
  const projects: string[] = [];
  const tokens = input.match(/(?:in:)?@"[^"]+"(?=\s|$)|"[^"]*"(?=\s|$)|\S+/gi) ?? [];
  const text = tokens.filter((token) => {
    const mention = /^(?:in:)?@(?:"([^"]+)"|([^\s"@]+))$/i.exec(token);
    if (!mention) return true;
    projects.push((mention[1] ?? mention[2]!).toLowerCase());
    return false;
  });
  return { query: projects.length ? text.join(" ") : input.trim(), projects: [...new Set(projects)] };
}

/** Case-insensitive prefixes of project names, directory labels or full paths. */
export function matchesThreadSearchProjects(
  thread: { projectKey?: string; linkedDirectories?: readonly LinkedDirectorySummary[] },
  projects: readonly string[],
): boolean {
  if (!projects.length) return true;
  const values = [thread.projectKey, ...(thread.linkedDirectories ?? []).flatMap(
    (directory) => [directory.label, directory.path, directory.worktreePath],
  )].filter((value): value is string => Boolean(value));
  return projects.some((project) => values.some((value) => {
    const path = value.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    const name = path.slice(path.lastIndexOf("/") + 1);
    return name.startsWith(project) || path.startsWith(project.replaceAll("\\", "/"));
  }));
}

/** Decode OR and | outside quoted phrases, with a bounded number of alternatives. */
export function threadSearchAlternatives(query: string): string[] {
  const alternatives: string[] = [];
  let start = 0;
  for (const separator of query.matchAll(/"[^"]*"|\||(?<=\s)or(?=\s)/gi)) {
    if (separator[0].startsWith('"')) continue;
    const alternative = query.slice(start, separator.index).trim();
    if (alternative) alternatives.push(alternative);
    if (alternatives.length === 12) return alternatives;
    start = separator.index + separator[0].length;
  }
  const last = query.slice(start).trim();
  if (last) alternatives.push(last);
  return alternatives;
}

/** Decode text only after project mentions have been extracted. Do not reparse
 * decoded literals as mentions: quoted "@disk" must remain searchable text.
 */
export function threadSearchTextTerms(query: string): { text: string; quoted: boolean }[] {
  return (query.match(/"[^"]*"|[^\s"]+/g) ?? []).map((token) => ({
    text: token.startsWith('"') ? token.slice(1, -1) : token,
    quoted: token.startsWith('"'),
  })).filter((term) => term.text.length > 0);
}

/**
 * Evaluate tri-state `on:<machine>` / `-on:<machine>` query tokens and explicit
 * `filters.machines` against a candidate instance (local or remote).
 *
 * Semantics:
 * - Explicit `allowedInstanceIds` (include-only) narrows to those IDs.
 * - Query `machines.exclude` vetoes any matching candidate.
 * - Query `machines.include` requires at least one matching alias.
 */
export function matchesThreadSearchMachineFilter(
  candidate: {
    instanceId: string;
    label?: string;
    shortLabel?: string;
    isLocal?: boolean;
  },
  filter: {
    allowedInstanceIds?: readonly string[];
    queryMachines?: { include?: readonly string[]; exclude?: readonly string[] };
  },
): boolean {
  if (filter.allowedInstanceIds?.length && !filter.allowedInstanceIds.includes(candidate.instanceId)) {
    return false;
  }
  const qm = filter.queryMachines;
  if (!qm?.include?.length && !qm?.exclude?.length) {
    return true;
  }
  const aliases = new Set<string>();
  const addAlias = (raw: string | undefined) => {
    const trimmed = raw?.trim().toLowerCase();
    if (!trimmed) return;
    aliases.add(trimmed);
    aliases.add(trimmed.replace(/\s+/g, "-"));
    aliases.add(trimmed.replace(/[\s-]+/g, ""));
  };
  addAlias(candidate.instanceId);
  addAlias(candidate.label);
  addAlias(candidate.shortLabel);
  if (candidate.isLocal) {
    aliases.add("local");
    aliases.add("this-mac");
    aliases.add("this-machine");
  }
  const matchesToken = (token: string): boolean => {
    const needle = token.trim().toLowerCase();
    if (!needle) return false;
    const dashed = needle.replace(/\s+/g, "-");
    for (const alias of aliases) {
      if (alias === needle || alias === dashed || alias.startsWith(needle) || alias.startsWith(dashed)) {
        return true;
      }
    }
    return false;
  };
  if (qm.exclude?.some(matchesToken)) {
    return false;
  }
  if (qm.include?.length && !qm.include.some(matchesToken)) {
    return false;
  }
  return true;
}
