/**
 * Saved prompts: text the operator sends often, kept as Markdown files and
 * offered on the composer's `/` picker under Prompts. Picking one puts its
 * text in the draft to edit; nothing is sent until the operator sends it.
 *
 * A prompt is either the operator's own (one file per prompt in the
 * PwrAgent root's `prompts/` folder, for every project or for one) or a
 * repository's (`.agents/prompts/*.md` in the project's checkout, read-only
 * here). The body is the composer's canonical Markdown, so `$skill`, `@`
 * and thread chips come back as chips when the prompt is used.
 *
 * File shape:
 *
 *     ---
 *     name: scaling-hunt
 *     description: Audit and fix scaling problems in this PR
 *     project: /Users/me/src/app
 *     ---
 *     Use [$pwragent-scaling-audit](...) to ...
 *
 * Every front-matter key is optional. A file without front matter is all
 * body, named after the file.
 */

import { parseDocument } from "yaml";
import { parsePromptVariables, type PromptMode, type PromptVariable } from "./prompt-template";

export type SavedPromptSource = "personal" | "repository";

export type SavedPrompt = {
  /** `<source>:<absolute file path>`; stable while the file keeps its name. */
  id: string;
  /** What follows `/` in the picker. */
  name: string;
  description?: string;
  /** Canonical composer Markdown. */
  body: string;
  variables?: PromptVariable[];
  mode?: PromptMode;
  source: SavedPromptSource;
  /**
   * The project checkout a personal prompt belongs to; absent for a prompt
   * offered in every project. A repository prompt always carries the
   * checkout it was read from.
   */
  projectPath?: string;
  filePath: string;
  updatedAt?: number;
  /** Opaque revision of the file as read by its owner. */
  version?: string;
};

export type SavedPromptsListRequest = {
  /** The project checkout of the thread or launchpad, if it has one. */
  projectPath?: string;
  /** Read the project's own `.agents/prompts` too. Off for remote threads. */
  includeRepository?: boolean;
  /**
   * Settings: every personal prompt, whatever its project, and the
   * repository prompts of each of `repositoryProjectPaths`.
   */
  allProjects?: boolean;
  repositoryProjectPaths?: string[];
};

export type SavedPromptsListResult = {
  prompts: SavedPrompt[];
  /** Files that could not be read, by path, so a hand edit is not silent. */
  errors?: { filePath: string; message: string }[];
};

export type SavedPromptSaveRequest = {
  name: string;
  description?: string;
  body: string;
  variables?: PromptVariable[];
  /** Absent saves for every project. */
  projectPath?: string;
  /** Replace this personal prompt's file instead of adding one. */
  id?: string;
  /** Reject a stale replacement. "new" requires an unused name in this scope. */
  expectedVersion?: string;
  /** Existing destination to replace during a guarded rename. */
  replace?: { id: string; expectedVersion: string };
};

export type SavedPromptDeleteRequest = { id: string; expectedVersion?: string };

/** Repository folders Settings reads at once; more is a typo or a loop. */
export const SAVED_PROMPT_REPOSITORY_PROJECTS_MAX = 64;
export const SAVED_PROMPT_NAME_MAX_LENGTH = 64;
export const SAVED_PROMPT_DESCRIPTION_MAX_LENGTH = 200;
/** A prompt is something you type; anything bigger is a document. */
export const SAVED_PROMPT_BODY_MAX_BYTES = 64 * 1024;
export const SAVED_PROMPT_FILE_EXTENSION = ".md";
export const REPOSITORY_PROMPTS_DIRECTORY = ".agents/prompts";

/** A name is valid when cleaning it changes nothing. */
export function isSavedPromptName(value: string): boolean {
  return value.length > 0 && toSavedPromptName(value) === value;
}

/**
 * Turn whatever the operator typed into a name the picker can match after
 * `/`: lowercase letters, digits, `.`, `_` and `-`, starting with a letter
 * or digit. Returns an empty string when nothing usable is left.
 */
export function toSavedPromptName(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[._-]+/, "")
    .slice(0, SAVED_PROMPT_NAME_MAX_LENGTH)
    .replace(/[._-]+$/, "");
}

type FrontMatter = { mode?: PromptMode; variables?: PromptVariable[] } & Partial<Record<"name" | "description" | "project", string>>;

const FRONT_MATTER_KEYS = new Set(["name", "description", "project"]);

function parseScalar(raw: string): string {
  const value = raw.trim();
  if (value.startsWith("\"")) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      // Not a JSON string: keep the text as written.
    }
    return value;
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  return value;
}

function splitFrontMatter(text: string): { frontMatter: FrontMatter; body: string } {
  const normalized = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { frontMatter: {}, body: normalized };
  }
  // The closing fence is the first line after the opening one that is
  // exactly `---`.
  let close = -1;
  for (let start = 3; start >= 0 && start < normalized.length;) {
    const end = normalized.indexOf("\n", start + 1);
    const line = normalized.slice(start + 1, end < 0 ? undefined : end);
    if (line === "---") {
      close = start;
      break;
    }
    start = end;
  }
  if (close < 0) {
    return { frontMatter: {}, body: normalized };
  }
  const closeEnd = close + 4;
  const frontMatter: FrontMatter = {};
  const header = normalized.slice(4, close);
  if (/^variables[ \t]*:/m.test(header)) {
    const document = parseDocument(header, { stringKeys: true });
    if (document.errors.length || document.warnings.length) {
      throw new Error("Invalid prompt front matter: " + (document.errors[0] ?? document.warnings[0]).message);
    }
    const metadata = document.toJS({ maxAliasCount: 0 }) as Record<string, unknown>;
    frontMatter.variables = parsePromptVariables(metadata.variables);
  }
  for (const line of header.split("\n")) {
    if (frontMatter.variables && /^\s/.test(line)) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    if (key === "promptMode") {
      const mode = line.slice(colon + 1).trim();
      if (mode === "fallback" || mode === "skip") frontMatter.mode = mode;
    }
    if (!FRONT_MATTER_KEYS.has(key)) continue;
    frontMatter[key as "name" | "description" | "project"] = parseScalar(line.slice(colon + 1));
  }
  return { frontMatter, body: normalized.slice(closeEnd + 1) };
}

function fileStem(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? filePath;
  return base.toLowerCase().endsWith(SAVED_PROMPT_FILE_EXTENSION)
    ? base.slice(0, -SAVED_PROMPT_FILE_EXTENSION.length)
    : base;
}

/**
 * Read one prompt file. The name falls back to the file's name, and a body
 * keeps its text exactly, except the single newline that ends the file.
 */
export function parseSavedPromptFile(params: {
  text: string;
  filePath: string;
  source: SavedPromptSource;
  /** Where a repository prompt was read from. */
  projectPath?: string;
  updatedAt?: number;
}): SavedPrompt {
  const { frontMatter, body } = splitFrontMatter(params.text);
  const rule = params.source === "personal" && frontMatter.name?.endsWith("*");
  const name = rule ? frontMatter.name! : toSavedPromptName(frontMatter.name ?? "") || toSavedPromptName(fileStem(params.filePath)) || "prompt";
  const description = frontMatter.description?.trim().slice(0, SAVED_PROMPT_DESCRIPTION_MAX_LENGTH);
  const projectPath = params.source === "repository"
    ? params.projectPath
    : frontMatter.project?.trim() || undefined;
  return {
    id: `${params.source}:${params.filePath}`,
    name,
    ...(description ? { description } : {}),
    body: body.endsWith("\n") ? body.slice(0, -1) : body,
    ...(params.source === "personal" && frontMatter.mode ? { mode: frontMatter.mode } : {}),
    ...(frontMatter.variables ? { variables: frontMatter.variables } : {}),
    source: params.source,
    ...(projectPath ? { projectPath } : {}),
    filePath: params.filePath,
    ...(params.updatedAt !== undefined ? { updatedAt: params.updatedAt } : {}),
  };
}

function needsQuoting(value: string): boolean {
  return value !== value.trim()
    || /[\n\r"'#:]/.test(value)
    || /^[-?!&*|>%@`[\]{},]/.test(value);
}

function formatScalar(value: string): string {
  return needsQuoting(value) ? JSON.stringify(value) : value;
}

/** Write one prompt file; `parseSavedPromptFile` reads back what was written. */
export function serializeSavedPromptFile(prompt: {
  name: string;
  description?: string;
  body: string;
  variables?: PromptVariable[];
  projectPath?: string;
}): string {
  const lines = ["---", `name: ${formatScalar(prompt.name)}`];
  const description = prompt.description?.trim();
  if (description) lines.push(`description: ${formatScalar(description)}`);
  if (prompt.projectPath) lines.push(`project: ${formatScalar(prompt.projectPath)}`);
  if (prompt.variables) lines.push("variables: " + JSON.stringify(parsePromptVariables(prompt.variables)));
  lines.push("---", prompt.body);
  return `${lines.join("\n")}\n`;
}

/** Whether two project checkout paths name the same checkout, ignoring a trailing separator. */
export function sameSavedPromptProject(left: string | undefined, right: string | undefined): boolean {
  if (left === undefined || right === undefined) return left === right;
  return sameProjectPath(left, right);
}

function sameProjectPath(left: string, right: string): boolean {
  const trim = (value: string) => value.length > 1 ? value.replace(/[\\/]+$/, "") : value;
  return trim(left) === trim(right);
}

/**
 * The prompts a composer in `projectPath` offers: personal prompts for every
 * project, personal prompts for this project, and this project's repository
 * prompts. Without a project, only the ones for every project.
 */
export function savedPromptsForProject(
  prompts: readonly SavedPrompt[],
  projectPath: string | undefined,
): SavedPrompt[] {
  return prompts.filter((prompt) => {
    if (!prompt.projectPath) return prompt.source === "personal";
    return projectPath !== undefined && sameProjectPath(prompt.projectPath, projectPath);
  });
}

export type SavedPromptScope = "project" | "everywhere" | "repository";

export function savedPromptScope(prompt: Pick<SavedPrompt, "source" | "projectPath">): SavedPromptScope {
  if (prompt.source === "repository") return "repository";
  return prompt.projectPath ? "project" : "everywhere";
}

const SCOPE_ORDER: Record<SavedPromptScope, number> = { project: 0, everywhere: 1, repository: 2 };

/**
 * One line for the picker: the description, else the body's start. A chip's
 * Markdown link (`[$skill](path)`) reads as its label.
 */
export function savedPromptSummary(prompt: Pick<SavedPrompt, "description" | "body">, maxLength = 120): string {
  const text = (prompt.description || prompt.body)
    .replace(/\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 1).trimEnd()}…` : text;
}

/**
 * Rank prompts for the text typed after `/`: an exact name, then a name
 * prefix, then any other name, description or body hit. Within a rank, a
 * project's own prompts come first, then prompts for every project, then
 * repository prompts, each by name. An empty query lists them all.
 */
export function rankSavedPrompts(prompts: readonly SavedPrompt[], query: string): SavedPrompt[] {
  const needle = query.trim().toLowerCase();
  const ranked: { prompt: SavedPrompt; rank: number }[] = [];
  for (const prompt of prompts) {
    const rank = !needle ? 1
      : prompt.name === needle ? 0
      : prompt.name.startsWith(needle) ? 1
      : prompt.name.includes(needle)
        || prompt.description?.toLowerCase().includes(needle)
        || prompt.body.toLowerCase().includes(needle) ? 2
      : -1;
    if (rank >= 0) ranked.push({ prompt, rank });
  }
  return ranked
    .sort((left, right) =>
      left.rank - right.rank
      || SCOPE_ORDER[savedPromptScope(left.prompt)] - SCOPE_ORDER[savedPromptScope(right.prompt)]
      || left.prompt.name.localeCompare(right.prompt.name)
      || left.prompt.filePath.localeCompare(right.prompt.filePath))
    .map(({ prompt }) => prompt);
}

export type SavedPromptField = { start: number; end: number; name: string };

/**
 * The `{{name}}` fields in a prompt's text: `{{`, a name on one line with
 * no braces, then `}}`. The composer selects them in turn; a surface that
 * cannot edit text first (a messaging `/p`) refuses a prompt that has them.
 */
export function savedPromptFields(text: string): SavedPromptField[] {
  const fields: SavedPromptField[] = [];
  for (const match of text.matchAll(/\{\{([^{}\n]{1,80})\}\}/g)) {
    const name = match[1]!.trim();
    if (name) fields.push({ start: match.index, end: match.index + match[0].length, name });
  }
  return fields;
}

export type SavedPromptCommandResult =
  | { kind: "expanded"; prompt: SavedPrompt; text: string }
  /** No name given: the names on offer, in picker order. */
  | { kind: "list"; names: string[] }
  | { kind: "not-found"; name: string; suggestions: string[] }
  | { kind: "has-fields"; prompt: SavedPrompt; fields: string[] };

/** Names listed when `/p` gets no name or an unknown one. */
export const SAVED_PROMPT_COMMAND_NAME_LIMIT = 20;

/**
 * `/p <name> [extra text]` on a surface without the composer: the prompt
 * the name picks among those offered here (a project's own before every
 * project's before the repository's, as in the picker), its text with the
 * extra text after it, as the composer would put a prompt before what
 * follows it. The name may carry a leading `/` and any case.
 */
export function resolveSavedPromptCommand(
  prompts: readonly SavedPrompt[],
  rawName: string | undefined,
  extra: string,
): SavedPromptCommandResult {
  const name = toSavedPromptName((rawName ?? "").replace(/^\/+/, ""));
  const ranked = rankSavedPrompts(prompts, name);
  const unique = (list: readonly SavedPrompt[]) =>
    [...new Set(list.map((prompt) => prompt.name))].slice(0, SAVED_PROMPT_COMMAND_NAME_LIMIT);
  if (!name) return { kind: "list", names: unique(ranked) };
  const prompt = ranked[0]?.name === name ? ranked[0] : undefined;
  // Nothing like the name: offer every name instead.
  if (!prompt) return { kind: "not-found", name, suggestions: unique(ranked.length ? ranked : rankSavedPrompts(prompts, "")) };
  const fields = savedPromptFields(prompt.body);
  if (fields.length) {
    return { kind: "has-fields", prompt, fields: [...new Set(fields.map((field) => field.name))] };
  }
  const after = extra.trim();
  return { kind: "expanded", prompt, text: after ? `${prompt.body} ${after}` : prompt.body };
}
