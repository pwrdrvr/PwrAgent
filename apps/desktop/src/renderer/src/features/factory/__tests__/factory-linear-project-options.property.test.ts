import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildLinearProjectOptions,
  filterLinearProjectOptions,
  LINEAR_PROJECT_MANUAL_VALUE,
  LINEAR_PROJECT_SCOPE_GROUP,
  LINEAR_PROJECT_SEARCH_THRESHOLD,
  usesLinearProjectSearch,
} from "../factory-linear-project-options";

type Project = { id: string; name: string; identifier?: string };

// Short alphabets so names, identifiers and queries collide often.
const textArb = fc.string({ unit: fc.constantFrom("a", "B", "c", "-", " ", "é"), minLength: 1, maxLength: 6 });
const projectsArb = fc.uniqueArray(
  fc.record({ id: textArb.map((id) => `id-${id}`), name: textArb, identifier: fc.option(textArb, { nil: undefined }) }),
  { selector: (project) => project.id, maxLength: 40, size: "medium" },
).map((projects) => projects.map(({ identifier, ...project }): Project => (
  identifier === undefined ? project : { ...project, identifier }
)));

/** The oracle: a project row survives a query when its name or identifier contains it. */
function oracleMatches(project: Project, query: string): boolean {
  const needle = query.trim().toLocaleLowerCase();
  return needle === ""
    || project.name.toLocaleLowerCase().includes(needle)
    || (project.identifier?.toLocaleLowerCase().includes(needle) ?? false);
}

describe("Linear project options", () => {
  it("lists Whole team under Scope, then the team's projects A→Z, then manual entry", () => {
    const options = buildLinearProjectOptions({
      teamKey: "PWR",
      projects: [
        { id: "p2", name: "Zephyr" },
        { id: "p1", name: "Aster Web", identifier: "AST" },
        { id: "p3", name: "Mesa" },
      ],
      savedProjectId: null,
      repositoryMatchId: "p3",
    });

    expect(options.map(({ value, label, group, description }) => ({ value, label, group, description }))).toEqual([
      { value: "", label: "Whole team", group: "Scope", description: undefined },
      { value: "p1", label: "Aster Web", group: "Projects in PWR", description: undefined },
      { value: "p3", label: "Mesa", group: "Projects in PWR", description: "Matches this repository" },
      { value: "p2", label: "Zephyr", group: "Projects in PWR", description: undefined },
      { value: LINEAR_PROJECT_MANUAL_VALUE, label: "Enter project manually", group: "Projects in PWR", description: undefined },
    ]);
  });

  it("keeps a saved project the team no longer lists, marked not found", () => {
    const options = buildLinearProjectOptions({
      teamKey: "PWR",
      projects: [{ id: "p1", name: "Aster Web" }],
      savedProjectId: "Retired",
    });

    expect(options.at(-2)).toEqual({
      value: "Retired", label: "Retired", group: "Projects in PWR", description: "Not found in PWR",
    });
  });

  it("matches a search against the project name and identifier, ignoring case", () => {
    const options = buildLinearProjectOptions({
      teamKey: "PWR",
      projects: [
        { id: "p1", name: "Aster Web", identifier: "AST" },
        { id: "p2", name: "Billing", identifier: "BIL" },
      ],
      savedProjectId: null,
    });

    expect(filterLinearProjectOptions(options, " aster ").map(({ value }) => value)).toEqual(["p1", LINEAR_PROJECT_MANUAL_VALUE]);
    expect(filterLinearProjectOptions(options, "bil").map(({ value }) => value)).toEqual(["p2", LINEAR_PROJECT_MANUAL_VALUE]);
    expect(filterLinearProjectOptions(options, "nothing").map(({ value }) => value)).toEqual([LINEAR_PROJECT_MANUAL_VALUE]);
    expect(filterLinearProjectOptions(options, "")).toEqual(options);
  });

  it("switches to the search popover only past the threshold", () => {
    const projects = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `p${index}`, name: `P${index}` }));
    expect(usesLinearProjectSearch(undefined)).toBe(false);
    expect(usesLinearProjectSearch(projects(LINEAR_PROJECT_SEARCH_THRESHOLD))).toBe(false);
    expect(usesLinearProjectSearch(projects(LINEAR_PROJECT_SEARCH_THRESHOLD + 1))).toBe(true);
  });

  it("groups, orders and filters every project list as the oracle says", () => {
    fc.assert(fc.property(
      projectsArb,
      fc.option(textArb, { nil: null }),
      fc.option(fc.nat(), { nil: undefined }),
      fc.option(textArb, { nil: "" }),
      (projects, savedName, matchPick, query) => {
        const resolved = savedName === null ? undefined : projects.find((project) => project.name === savedName);
        const repositoryMatchId = matchPick === undefined || projects.length === 0
          ? undefined
          : projects[matchPick % projects.length].id;
        const options = buildLinearProjectOptions({
          teamKey: "PWR",
          projects,
          savedProjectId: savedName,
          resolvedProjectId: resolved?.id,
          repositoryMatchId,
        });

        // Scope first, then one run of the team's projects, A→Z.
        expect(options[0]).toEqual({ value: "", label: "Whole team", group: LINEAR_PROJECT_SCOPE_GROUP });
        expect(options.slice(1).every((option) => option.group === "Projects in PWR")).toBe(true);
        const listed = options.slice(1, 1 + projects.length);
        expect(new Set(listed.map(({ value }) => value))).toEqual(new Set(projects.map(({ id }) => id)));
        for (let index = 1; index < listed.length; index += 1) {
          expect(listed[index - 1].label.localeCompare(listed[index].label)).toBeLessThanOrEqual(0);
        }
        // Descriptions say only "matches" or "not found", each where it is true.
        for (const option of options) {
          if (option.description === "Matches this repository") expect(option.value).toBe(repositoryMatchId);
          else if (option.description !== undefined) {
            expect(option.description).toBe("Not found in PWR");
            expect(option.value).toBe(savedName);
            expect(resolved).toBeUndefined();
          }
        }
        expect(options.at(-1)?.value).toBe(LINEAR_PROJECT_MANUAL_VALUE);

        // Filtering keeps a subsequence: the oracle's matches plus manual entry.
        const visible = filterLinearProjectOptions(options, query);
        const expected = options.filter((option) => (
          option.value === LINEAR_PROJECT_MANUAL_VALUE
          || oracleMatches({ id: option.value, name: option.label, identifier: option.identifier }, query)
        ));
        expect(visible).toEqual(expected);
        for (const option of visible) {
          const project = projects.find(({ id }) => id === option.value);
          if (project) expect(oracleMatches(project, query)).toBe(true);
        }
      },
    ), { numRuns: 100 });
  });
});
