import {
  sameSavedPromptProject,
  type SavedPrompt,
} from "@pwragent/shared/saved-prompts";

export type SavedPromptsProject = { label: string; path: string };

export type SavedPromptsGroup = {
  /** Stable across loads: `everywhere` or the project's path. */
  key: string;
  label: string;
  /** The checkout path, absent for prompts offered in every project. */
  path?: string;
  prompts: SavedPrompt[];
};

function projectBaseName(projectPath: string): string {
  return projectPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || projectPath;
}

/**
 * Settings' grouping: prompts for every project first, then each project in
 * sidebar order, then projects only a prompt still names. Within a project,
 * your own prompts come before its repository's, each by name. A project
 * with no prompts has no group.
 */
export function groupSavedPrompts(
  prompts: readonly SavedPrompt[],
  projects: readonly SavedPromptsProject[],
): SavedPromptsGroup[] {
  const everywhere: SavedPrompt[] = [];
  const byProject: SavedPromptsGroup[] = projects.map((project) => ({
    key: project.path,
    label: project.label,
    path: project.path,
    prompts: [],
  }));
  for (const prompt of prompts) {
    if (!prompt.projectPath) {
      everywhere.push(prompt);
      continue;
    }
    let group = byProject.find((candidate) => sameSavedPromptProject(candidate.path, prompt.projectPath));
    if (!group) {
      group = { key: prompt.projectPath, label: projectBaseName(prompt.projectPath), path: prompt.projectPath, prompts: [] };
      byProject.push(group);
    }
    group.prompts.push(prompt);
  }
  const order = (left: SavedPrompt, right: SavedPrompt) =>
    (left.source === right.source ? 0 : left.source === "personal" ? -1 : 1)
    || left.name.localeCompare(right.name)
    || left.filePath.localeCompare(right.filePath);
  return [
    ...(everywhere.length ? [{ key: "everywhere", label: "All projects", prompts: everywhere }] : []),
    ...byProject.filter((group) => group.prompts.length > 0),
  ].map((group) => ({ ...group, prompts: [...group.prompts].sort(order) }));
}
