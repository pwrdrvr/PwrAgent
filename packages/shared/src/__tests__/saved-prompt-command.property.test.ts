import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  resolveSavedPromptCommand,
  savedPromptSummary,
  type SavedPrompt,
  type SavedPromptSource,
} from "../saved-prompts";

const SCOPE_ORDER = { project: 0, everywhere: 1, repository: 2 } as const;

const prompt = fc.record({
  name: fc.constantFrom("review", "review-pr", "ship", "audit"),
  scope: fc.constantFrom<keyof typeof SCOPE_ORDER>("project", "everywhere", "repository"),
  body: fc.constantFrom("Review it.", "Compare {{branch}} with {{base}}.", "Ship {{ it }} now", "Line one\nline two", "{{}} is not a field"),
  file: fc.nat({ max: 50 }),
}).map(({ name, scope, body, file }): SavedPrompt => {
  const source: SavedPromptSource = scope === "repository" ? "repository" : "personal";
  return {
    id: `${source}:/p/${file}.md`,
    name,
    body,
    source,
    filePath: `/p/${file}.md`,
    ...(scope === "everywhere" ? {} : { projectPath: "/src/app" }),
  };
});

const typedName = fc.constantFrom<string | undefined>(undefined, "", "review", "/review", "REVIEW", "rev", "ship", "nothing", "audit");
const extra = fc.constantFrom("", "  ", "focus on auth", " for PR 12 ");

const scopeOf = (each: SavedPrompt) => each.source === "repository" ? "repository" : each.projectPath ? "project" : "everywhere";
const hasField = (body: string) => /\{\{[^{}\n]*[^{}\n\s][^{}\n]*\}\}/.test(body);

describe("/p <name> [extra text]", () => {
  it("expands the picker's choice for an exact name, with the extra text after it", () => {
    fc.assert(fc.property(fc.array(prompt, { maxLength: 8 }), typedName, extra, (prompts, raw, more) => {
      const result = resolveSavedPromptCommand(prompts, raw, more);
      const name = (raw ?? "").replace(/^\/+/, "").toLowerCase();
      if (!name) {
        expect(result.kind).toBe("list");
        return;
      }
      // Oracle: same name, the scope the picker prefers, then the file.
      const chosen = prompts
        .filter((each) => each.name === name)
        .sort((left, right) => SCOPE_ORDER[scopeOf(left)] - SCOPE_ORDER[scopeOf(right)] || left.filePath.localeCompare(right.filePath))[0];
      if (!chosen) {
        expect(result.kind).toBe("not-found");
        return;
      }
      if (hasField(chosen.body)) {
        expect(result).toMatchObject({ kind: "has-fields", prompt: chosen });
        return;
      }
      expect(result).toEqual({
        kind: "expanded",
        prompt: chosen,
        text: more.trim() ? `${chosen.body} ${more.trim()}` : chosen.body,
      });
    }));
  });

  it("offers names for a name it does not know, and lists each name once", () => {
    fc.assert(fc.property(fc.array(prompt, { maxLength: 8 }), fc.constantFrom("nothing", "rev", ""), (prompts, raw) => {
      const result = resolveSavedPromptCommand(prompts, raw, "");
      if (result.kind !== "list" && result.kind !== "not-found") return;
      const names = result.kind === "list" ? result.names : result.suggestions;
      expect(new Set(names).size).toBe(names.length);
      for (const name of names) expect(prompts.some((each) => each.name === name)).toBe(true);
      // An unknown name still shows what there is.
      if (prompts.length) expect(names.length).toBeGreaterThan(0);
    }));
  });
});

describe("a prompt's one-line summary", () => {
  it("reads a chip's Markdown link as its label", () => {
    expect(savedPromptSummary({ body: "Use [$scaling-audit](/Users/me/skills/scaling/SKILL.md) on\nthis PR." }))
      .toBe("Use $scaling-audit on this PR.");
    expect(savedPromptSummary({ body: "See [#12](https://github.com/o/r/pull/12) and [x]" })).toBe("See #12 and [x]");
  });
});
