import type { FactoryLinearScopeOptions } from "@pwragent/shared/factory-delivery-loop";
import type { SelectOption } from "../../components/Select";

/**
 * Past this many active projects the plain Select becomes a searchable
 * popover. Its listbox caps at about ten visible rows, so thirty is already
 * three pages of arrowing or typeahead guesses.
 */
export const LINEAR_PROJECT_SEARCH_THRESHOLD = 30;

/** The row that swaps the picker for a typed project field. */
export const LINEAR_PROJECT_MANUAL_VALUE = "\0manual";
/** The trigger value while a team change waits for its project choice. */
export const LINEAR_PROJECT_PENDING_VALUE = "\0pending";

export const LINEAR_PROJECT_SCOPE_GROUP = "Scope";

type LinearProject = NonNullable<FactoryLinearScopeOptions["projects"]>[number];

export type LinearProjectOption = SelectOption & {
  /** Linear's short project identifier. Matched by the search, never shown. */
  identifier?: string;
};

export function usesLinearProjectSearch(projects: readonly LinearProject[] | undefined): boolean {
  return (projects?.length ?? 0) > LINEAR_PROJECT_SEARCH_THRESHOLD;
}

export function linearProjectGroup(teamKey: string | null): string {
  return `Projects in ${teamKey}`;
}

/**
 * The project field's options, in display order: "Whole team" under Scope,
 * then the team's projects A→Z, a saved project the team no longer lists, and
 * the manual-entry row. Nothing here chooses a value; the field shows the
 * saved one or its placeholder until the operator picks a row.
 */
export function buildLinearProjectOptions(input: {
  teamKey: string | null;
  projects: readonly LinearProject[] | undefined;
  /** The saved project, as stored. Listed as not found when no project resolves it. */
  savedProjectId: string | null;
  /** The project `savedProjectId` resolved to, if any. */
  resolvedProjectId?: string;
  /** The one project whose name or identifier matches the repository. */
  repositoryMatchId?: string;
}): LinearProjectOption[] {
  const group = linearProjectGroup(input.teamKey);
  const projects = [...(input.projects ?? [])].sort((left, right) => left.name.localeCompare(right.name));
  const options: LinearProjectOption[] = [
    { value: "", label: "Whole team", group: LINEAR_PROJECT_SCOPE_GROUP },
    ...projects.map(({ id, name, identifier }) => ({
      value: id,
      label: name,
      group,
      ...(identifier ? { identifier } : {}),
      ...(input.repositoryMatchId === id ? { description: "Matches this repository" } : {}),
    })),
  ];
  if (input.savedProjectId && !input.resolvedProjectId) {
    options.push({
      value: input.savedProjectId,
      label: input.savedProjectId,
      group,
      description: `Not found in ${input.teamKey}`,
    });
  }
  options.push({ value: LINEAR_PROJECT_MANUAL_VALUE, label: "Enter project manually", group });
  return options;
}

/**
 * The options a search leaves, in their original order and groups. A query
 * matches a row's name or Linear identifier, ignoring case and surrounding
 * space. The manual-entry row always stays: a project the list does not hold
 * is exactly when it is needed.
 */
export function filterLinearProjectOptions(
  options: readonly LinearProjectOption[],
  query: string,
): LinearProjectOption[] {
  const needle = query.trim().toLocaleLowerCase();
  if (needle === "") return [...options];
  return options.filter((option) => (
    option.value === LINEAR_PROJECT_MANUAL_VALUE
    || option.label.toLocaleLowerCase().includes(needle)
    || (option.identifier?.toLocaleLowerCase().includes(needle) ?? false)
  ));
}
