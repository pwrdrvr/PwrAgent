import type { AppServerSkillSummary } from "@pwragent/shared/contracts/normalized-app-server";
import {
  savedPromptScope,
  savedPromptSummary,
  type SavedPrompt,
  type SavedPromptScope,
} from "@pwragent/shared/saved-prompts";

/** One row of the composer's `/` picker. */
export type SlashCommandSuggestion = {
  aliases?: string[];
  argumentHint?: string;
  description: string;
  id: string;
  insertText: string;
  label: string;
  /** A saved prompt: picking it puts the prompt's text in the draft. */
  savedPrompt?: SavedPrompt;
  skill?: AppServerSkillSummary;
  source: "provider" | "pwragent" | "saved";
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
    savedPrompt: prompt,
    source: "saved",
    sourceLabel: SAVED_PROMPT_SCOPE_LABELS[savedPromptScope(prompt)],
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
  directory?: { path?: string };
  launchpad?: { directoryPath?: string };
  thread?: { linkedDirectories?: readonly { path: string }[] };
};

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
