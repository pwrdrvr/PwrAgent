import type { AppServerSkillSummary } from "@pwragent/shared/contracts/normalized-app-server";
import {
  savedPromptScope,
  savedPromptSummary,
  type SavedPrompt,
  type SavedPromptScope,
} from "@pwragent/shared/saved-prompts";
import { formatSentAge, type RecentSentMessage } from "./recent-sent-messages";

/** One row of the composer's `/` picker. */
export type SlashCommandSuggestion = {
  aliases?: string[];
  argumentHint?: string;
  description: string;
  id: string;
  insertText: string;
  label: string;
  /**
   * Canonical Markdown that picking the row puts in the draft in place of
   * `/query`, for a saved prompt or a recent message. Such a row never runs
   * a command, whatever its name.
   */
  promptBody?: string;
  /** A saved prompt. */
  savedPrompt?: SavedPrompt;
  skill?: AppServerSkillSummary;
  source: "provider" | "pwragent" | "saved" | "recent";
  sourceLabel: string;
};

export function slashCommandMatchesText(
  command: SlashCommandSuggestion,
  normalizedText: string,
  match: "exact" | "prefix",
): boolean {
  const matches = (name: string): boolean => match === "exact"
    ? name.toLowerCase() === normalizedText
    : name.toLowerCase().startsWith(normalizedText);
  return matches(command.label) || (command.aliases ?? []).some((alias) => matches(`/${alias}`));
}

const SAVED_PROMPT_SCOPE_LABELS: Record<SavedPromptScope, string> = {
  everywhere: "All projects",
  project: "This project",
  repository: "Repository",
};

export function savedPromptToSlashSuggestion(prompt: SavedPrompt): SlashCommandSuggestion {
  return {
    id: `saved-prompt:${prompt.id}`,
    label: `/${prompt.name}`,
    insertText: `/${prompt.name}`,
    description: savedPromptSummary(prompt),
    promptBody: prompt.body,
    savedPrompt: prompt,
    source: "saved",
    sourceLabel: SAVED_PROMPT_SCOPE_LABELS[savedPromptScope(prompt)],
  };
}

/**
 * A Recent row: the message's first line as its title, the rest as its
 * summary, and its age where a command shows its source.
 */
export function recentMessageToSlashSuggestion(message: RecentSentMessage, now: number): SlashCommandSuggestion {
  const [firstLine = "", ...rest] = message.body.split("\n");
  return {
    id: `recent-message:${message.sentAt}:${message.body.length}:${firstLine.slice(0, 80)}`,
    label: savedPromptSummary({ body: firstLine }, 80),
    insertText: "",
    description: savedPromptSummary({ body: rest.join(" ") }),
    promptBody: message.body,
    source: "recent",
    sourceLabel: formatSentAge(message.sentAt, now),
  };
}

/** Exact name or alias first, then a name prefix, then a description hit. */
export function rankSlashCommandSuggestions(
  commands: readonly SlashCommandSuggestion[],
  rawQuery: string,
): SlashCommandSuggestion[] {
  const query = rawQuery.toLowerCase();
  const typed = `/${query}`;
  const exact: SlashCommandSuggestion[] = [];
  const prefixes: SlashCommandSuggestion[] = [];
  const descriptions: SlashCommandSuggestion[] = [];
  for (const command of commands) {
    if (slashCommandMatchesText(command, typed, "exact")) {
      exact.push(command);
    } else if (slashCommandMatchesText(command, typed, "prefix")) {
      prefixes.push(command);
    } else if (command.description.toLowerCase().includes(query)) {
      descriptions.push(command);
    }
  }
  return [...exact, ...prefixes, ...descriptions];
}

export type ComposerProjectSource = {
  directory?: { label?: string; path?: string };
  launchpad?: { directoryLabel?: string; directoryPath?: string };
  thread?: { linkedDirectories?: readonly { label?: string; path: string }[] };
};

/** The composer's project, named, for Save draft as prompt's Offer in. */
export function composerSavePromptProject(props: ComposerProjectSource): { label: string; path: string } | undefined {
  const path = composerProjectPath(props);
  if (!path) return undefined;
  const label = props.thread
    ? props.thread.linkedDirectories?.[0]?.label
    : props.launchpad?.directoryPath ? props.launchpad.directoryLabel : props.directory?.label;
  return { label: label || path, path };
}

/**
 * The project checkout whose prompts this composer offers: a thread's
 * linked repository (a worktree thread's `path` is already its repository
 * checkout), else the launchpad's or directory row's folder.
 */
export function composerProjectPath(props: ComposerProjectSource): string | undefined {
  return props.thread
    ? props.thread.linkedDirectories?.[0]?.path || undefined
    : props.launchpad?.directoryPath || props.directory?.path || undefined;
}
