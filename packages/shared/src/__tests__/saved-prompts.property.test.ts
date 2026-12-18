import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  isSavedPromptName,
  parseSavedPromptFile,
  rankSavedPrompts,
  savedPromptsForProject,
  serializeSavedPromptFile,
  toSavedPromptName,
  type SavedPrompt,
} from "../saved-prompts";

// Characters that break naive front matter: fences, colons, quotes, comment
// marks and line ends, plus ordinary text and a non-ASCII letter.
const trickyText = (maxLength: number) => fc.string({
  unit: fc.constantFrom("a", "Z", "0", " ", "-", "\n", ":", "\"", "'", "#", "é", "/", "\\", "[", "$"),
  maxLength,
});

const promptName = fc.string({ unit: fc.constantFrom("a", "b", "0", "-", "_", "."), minLength: 1, maxLength: 70 })
  .map(toSavedPromptName)
  .filter((name) => name.length > 0);

const projectPath = fc.oneof(
  fc.constant("/Users/me/src/app"),
  fc.constant("C:\\src\\app"),
  trickyText(40).map((value) => `/${value.replace(/\n/g, "")}`.trim()),
).filter((value) => value.length > 0);

describe("saved prompt files", () => {
  it("reads back exactly what it writes", () => {
    fc.assert(fc.property(
      promptName,
      fc.option(trickyText(60).map((value) => value.trim()).filter(Boolean), { nil: undefined }),
      trickyText(200),
      fc.option(projectPath, { nil: undefined }),
      (name, description, body, project) => {
        const text = serializeSavedPromptFile({ name, description, body, projectPath: project });
        const parsed = parseSavedPromptFile({ text, filePath: "/root/prompts/x.md", source: "personal" });
        expect(parsed.name).toBe(name);
        expect(parsed.description).toBe(description);
        expect(parsed.body).toBe(body);
        expect(parsed.projectPath).toBe(project);
      },
    ));
  });

  it("cleans any text into a valid name or nothing", () => {
    fc.assert(fc.property(fc.string({ maxLength: 120 }), (value) => {
      const name = toSavedPromptName(value);
      expect(name === "" || isSavedPromptName(name)).toBe(true);
      expect(toSavedPromptName(name)).toBe(name);
    }));
  });

  it("treats a file without front matter as all body, named after the file", () => {
    expect(parseSavedPromptFile({
      text: "Review this PR.\n",
      filePath: "/repo/.agents/prompts/Quick Review.md",
      source: "repository",
      projectPath: "/repo",
    })).toEqual({
      id: "repository:/repo/.agents/prompts/Quick Review.md",
      name: "quick-review",
      body: "Review this PR.",
      source: "repository",
      projectPath: "/repo",
      filePath: "/repo/.agents/prompts/Quick Review.md",
    });
  });

  it("keeps an unclosed fence in the body", () => {
    const parsed = parseSavedPromptFile({ text: "---\nname: x\nno fence", filePath: "/p/a.md", source: "personal" });
    expect(parsed.name).toBe("a");
    expect(parsed.body).toBe("---\nname: x\nno fence");
  });

  it("closes front matter at a bare --- line, not a longer rule", () => {
    const parsed = parseSavedPromptFile({
      text: "---\nname: hunt\n----\n---\nbody\n",
      filePath: "/p/a.md",
      source: "personal",
    });
    expect(parsed.name).toBe("hunt");
    expect(parsed.body).toBe("body");
  });

  it("ignores a repository file's project key", () => {
    const parsed = parseSavedPromptFile({
      text: "---\nproject: /elsewhere\n---\nx",
      filePath: "/repo/.agents/prompts/a.md",
      source: "repository",
      projectPath: "/repo",
    });
    expect(parsed.projectPath).toBe("/repo");
  });
});

const PROJECTS = ["/a", "/a/", "/b", "/a/b"] as const;

const prompt = fc.record({
  name: promptName,
  description: fc.option(trickyText(20), { nil: undefined }),
  body: trickyText(40),
  source: fc.constantFrom("personal", "repository") as fc.Arbitrary<SavedPrompt["source"]>,
  projectPath: fc.option(fc.constantFrom(...PROJECTS), { nil: undefined }),
  file: fc.nat({ max: 999 }),
}).map(({ file, ...fields }): SavedPrompt => ({
  ...fields,
  // A repository prompt always knows its checkout.
  projectPath: fields.source === "repository" ? fields.projectPath ?? "/a" : fields.projectPath,
  filePath: `/prompts/${file}.md`,
  id: `${fields.source}:/prompts/${file}.md`,
}));

function trimSlash(value: string): string {
  return value.replace(/\/+$/, "") || "/";
}

describe("which prompts a project offers", () => {
  it("offers prompts for every project, and this project's own, and no other project's", () => {
    fc.assert(fc.property(fc.array(prompt, { maxLength: 12 }), fc.option(fc.constantFrom(...PROJECTS), { nil: undefined }), (prompts, current) => {
      const offered = savedPromptsForProject(prompts, current);
      for (const item of prompts) {
        const expected = item.projectPath === undefined
          ? item.source === "personal"
          : current !== undefined && trimSlash(item.projectPath) === trimSlash(current);
        expect(offered.includes(item)).toBe(expected);
      }
    }));
  });
});

describe("ranking prompts for a query", () => {
  const matches = (item: SavedPrompt, query: string) => {
    const needle = query.trim().toLowerCase();
    return !needle
      || item.name.includes(needle)
      || Boolean(item.description?.toLowerCase().includes(needle))
      || item.body.toLowerCase().includes(needle);
  };

  it("returns every match once, puts names before text hits, and nothing else", () => {
    fc.assert(fc.property(fc.array(prompt, { maxLength: 12 }), fc.oneof(promptName, trickyText(4)), (prompts, query) => {
      const ranked = rankSavedPrompts(prompts, query);
      expect(new Set(ranked).size).toBe(ranked.length);
      expect(ranked.length).toBe(prompts.filter((item) => matches(item, query)).length);
      const needle = query.trim().toLowerCase();
      if (!needle) return;
      const nameRank = (item: SavedPrompt) => item.name === needle ? 0 : item.name.startsWith(needle) ? 1 : 2;
      for (let index = 1; index < ranked.length; index += 1) {
        expect(nameRank(ranked[index - 1]!)).toBeLessThanOrEqual(nameRank(ranked[index]!));
      }
    }));
  });

  it("lists this project's prompts before ones for every project, then the repository's", () => {
    const base = { body: "x", filePath: "/p.md" };
    const everywhere: SavedPrompt = { ...base, id: "1", name: "a", source: "personal" };
    const repository: SavedPrompt = { ...base, id: "2", name: "a", source: "repository", projectPath: "/r" };
    const project: SavedPrompt = { ...base, id: "3", name: "b", source: "personal", projectPath: "/r" };
    expect(rankSavedPrompts([repository, everywhere, project], "").map((item) => item.id)).toEqual(["3", "1", "2"]);
  });
});
