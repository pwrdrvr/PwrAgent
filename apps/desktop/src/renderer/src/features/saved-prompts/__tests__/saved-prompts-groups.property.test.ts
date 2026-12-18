import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { SavedPrompt } from "@pwragent/shared/saved-prompts";
import { groupSavedPrompts } from "../saved-prompts-groups";

const projectPath = fc.constantFrom<string | undefined>(undefined, "/src/app", "/src/app/", "/src/lib", "/gone/old");
const prompt = fc.record({
  name: fc.constantFrom("review", "ship", "audit"),
  source: fc.constantFrom<SavedPrompt["source"]>("personal", "repository"),
  projectPath,
  file: fc.nat({ max: 99 }),
}).map(({ name, source, projectPath: owner, file }): SavedPrompt => ({
  id: `${source}:/p/${file}.md`,
  name,
  body: "x",
  source,
  filePath: `/p/${file}.md`,
  // A repository prompt always names its checkout.
  ...(owner ?? source === "repository" ? { projectPath: owner ?? "/src/app" } : {}),
}));
const projects = [{ label: "app", path: "/src/app" }, { label: "lib", path: "/src/lib" }, { label: "empty", path: "/src/empty" }];
const trim = (value: string | undefined) => value?.replace(/\/+$/, "");

describe("Settings' saved prompt groups", () => {
  it("shows every prompt once, under the project it is offered in", () => {
    fc.assert(fc.property(fc.uniqueArray(prompt, { selector: (each) => each.id, maxLength: 12 }), (prompts) => {
      const groups = groupSavedPrompts(prompts, projects);
      const shown = groups.flatMap((group) => group.prompts.map((each) => ({ id: each.id, path: group.path })));
      expect(shown.map((each) => each.id).sort()).toEqual(prompts.map((each) => each.id).sort());
      for (const each of shown) {
        const original = prompts.find((candidate) => candidate.id === each.id)!;
        expect(trim(each.path)).toBe(trim(original.projectPath));
      }
      expect(groups.every((group) => group.prompts.length > 0)).toBe(true);
      expect(new Set(groups.map((group) => trim(group.path) ?? "*")).size).toBe(groups.length);
    }));
  });

  it("puts All projects first, sidebar projects in order, and your prompts before a repository's", () => {
    fc.assert(fc.property(fc.uniqueArray(prompt, { selector: (each) => each.id, maxLength: 12 }), (prompts) => {
      const groups = groupSavedPrompts(prompts, projects);
      const everywhere = groups.findIndex((group) => group.path === undefined);
      if (everywhere >= 0) expect(everywhere).toBe(0);
      const known = groups.map((group) => projects.findIndex((project) => project.path === trim(group.path))).filter((index) => index >= 0);
      expect(known).toEqual([...known].sort((left, right) => left - right));
      // Projects only a prompt still names come after the sidebar's.
      const firstUnknown = groups.findIndex((group) => group.path !== undefined && !projects.some((project) => project.path === trim(group.path)));
      if (firstUnknown >= 0) expect(groups.slice(firstUnknown).every((group) => !projects.some((project) => project.path === trim(group.path)))).toBe(true);
      for (const group of groups) {
        const firstRepository = group.prompts.findIndex((each) => each.source === "repository");
        if (firstRepository >= 0) expect(group.prompts.slice(firstRepository).every((each) => each.source === "repository")).toBe(true);
      }
    }));
  });
});
