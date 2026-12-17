import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { factoryPrompts } from "@pwragent/shared/factory-prompts";
import { previewPromptTemplate } from "@pwragent/shared/prompt-template";
import type { SavedPrompt } from "@pwragent/shared/saved-prompts";
import { parseTurnRoutingRule, type StoredTurnRoutingRule } from "@pwragent/shared/turn-routing";
import {
  checkSelectorRule,
  groupSelectorRules,
  nextSelectorRuleId,
  selectorMatchDefaults,
  stockSelectors,
} from "../model-selectors";
import {
  choiceText,
  newVariableDraft,
  splitChoices,
  templateTokenNames,
  undeclaredTokenNames,
  variableDrafts,
  variablesFromDrafts,
} from "../prompt-variables";
import { isStockOverride, stockPromptRows, stockPrompts } from "../stock-prompts";

const stockName = fc.constantFrom(...factoryPrompts.map((prompt) => prompt.name));
const savedPrompt = fc.record({
  name: fc.oneof(stockName, fc.constantFrom("review", "ship")),
  source: fc.constantFrom<SavedPrompt["source"]>("personal", "repository"),
  projectPath: fc.constantFrom<string | undefined>(undefined, "/src/app"),
  file: fc.nat({ max: 99 }),
}).map(({ name, source, projectPath, file }): SavedPrompt => ({
  id: `${source}:/p/${file}.md`,
  name,
  body: "x",
  source,
  filePath: `/p/${file}.md`,
  ...(projectPath ?? source === "repository" ? { projectPath: projectPath ?? "/src/app" } : {}),
}));

describe("stock prompts", () => {
  it("lists every shipped prompt once, in shipped order", () => {
    expect(stockPrompts.map((prompt) => prompt.name)).toEqual(factoryPrompts.map((prompt) => prompt.name));
    for (const name of ["merge-resolve", "merge-judge", "merge-verify", "merge-classify"]) {
      expect(stockPrompts.some((prompt) => prompt.name === name)).toBe(true);
    }
  });

  it("lets only a global personal prompt replace a stock prompt", () => {
    fc.assert(fc.property(fc.array(savedPrompt, { maxLength: 12 }), (prompts) => {
      const rows = stockPromptRows(prompts);
      expect(rows.map((row) => row.stock.name)).toEqual(stockPrompts.map((prompt) => prompt.name));
      for (const row of rows) {
        const candidates = prompts.filter((prompt) => prompt.name === row.stock.name
          && prompt.source === "personal"
          && !prompt.projectPath);
        expect(row.override).toBe(candidates[0]);
      }
      for (const prompt of prompts) {
        expect(isStockOverride(prompt)).toBe(
          prompt.source === "personal"
          && !prompt.projectPath
          && stockPrompts.some((stock) => stock.name === prompt.name),
        );
      }
    }));
  });

  it("renders every stock prompt once its declared variables are filled", () => {
    for (const prompt of stockPrompts) {
      const values = Object.fromEntries(prompt.variables.map((variable) => [variable.name, variable.enum?.[0] ?? "x"]));
      const preview = previewPromptTemplate({ body: prompt.body, variables: prompt.variables }, values);
      expect(preview.errors).toEqual([]);
      const undeclared = templateTokenNames(prompt.body).filter((name) => !name.includes(".")
        && !prompt.variables.some((variable) => variable.name === name));
      expect(preview.missing.filter((name) => !name.includes("."))).toEqual(undeclared);
    }
  });
});

const variableName = fc.constantFrom("branch", "base", "risk", "tier", "notes");
const variable = fc.record({
  name: variableName,
  required: fc.boolean(),
  choices: fc.uniqueArray(fc.constantFrom("low", "high", "auto", "New York, NY", "", " padded "), { maxLength: 3 }),
  useDefault: fc.boolean(),
  description: fc.constantFrom("", "What to do."),
});

describe("prompt variable drafts", () => {
  it("round-trips declarations through the editor's drafts", () => {
    fc.assert(fc.property(fc.uniqueArray(variable, { selector: (each) => each.name, maxLength: 5 }), (specs) => {
      const declared = specs.map((spec) => ({
        name: spec.name,
        required: spec.required,
        ...(spec.description ? { description: spec.description } : {}),
        ...(spec.choices.length ? { enum: spec.choices } : {}),
        ...(spec.useDefault ? { default: spec.choices[0] ?? "main" } : {}),
      }));
      const drafts = variableDrafts(declared);
      for (const draft of drafts) expect(splitChoices(choiceText(draft.choices))).toEqual(draft.choices);
      const checked = variablesFromDrafts(drafts);
      expect(checked.error).toBeUndefined();
      expect(checked.variables).toEqual(declared);
    }));
  });

  it("keeps comma-bearing choices and distinguishes an explicit empty default from no default", () => {
    const declared = [
      { name: "city", required: true, enum: ["New York, NY", "Paris"], default: "New York, NY" },
      { name: "notes", required: true, default: "" },
      { name: "other", required: true },
      { name: "branch", required: false, enum: [" padded "] },
    ];
    expect(variablesFromDrafts(variableDrafts(declared))).toEqual({ variables: declared });
  });

  it("refuses what saving would refuse", () => {
    const duplicate = [newVariableDraft("branch"), newVariableDraft("branch")];
    expect(variablesFromDrafts(duplicate).error).toBeDefined();
    const badDefault = { ...newVariableDraft("risk"), choices: "low, high", defaultValue: "medium" };
    expect(variablesFromDrafts([badDefault]).error).toBeDefined();
    const goodDefault = { ...badDefault, defaultValue: "high" };
    expect(variablesFromDrafts([goodDefault])).toEqual({
      variables: [{ name: "risk", required: true, default: "high", enum: ["low", "high"] }],
    });
  });

  it("treats an undeclared required flag as required", () => {
    expect(variableDrafts([{ name: "branch" }])[0].required).toBe(true);
    expect(variableDrafts([{ name: "branch", required: false }])[0].required).toBe(false);
  });

  it("does not treat quoted default contents as more inputs", () => {
    const body = '{{x | default: "{{other}}"}} {{actual}}';
    expect(templateTokenNames(body)).toEqual(["x", "actual"]);
    expect(undeclaredTokenNames(body, [])).toEqual(["x", "actual"]);
  });

  it("offers only undeclared, undotted, unescaped tokens", () => {
    const body = "Merge {{ branch }} into {{base | default:\"main\"}} in {{repo.name}}. \\{{literal}} {{branch}}";
    expect(templateTokenNames(body)).toEqual(["branch", "base", "repo.name"]);
    expect(undeclaredTokenNames(body, [newVariableDraft("base")])).toEqual(["branch"]);
  });
});

const selectorName = fc.constantFrom(...stockSelectors.map((each) => each.selector), "lint-fix", "docs/helper", "a b!");
const storedRule = fc.record({
  selector: fc.option(selectorName, { nil: undefined }),
  priority: fc.integer({ min: -5, max: 5 }),
  n: fc.nat({ max: 20 }),
}).map(({ selector, priority, n }): StoredTurnRoutingRule => ({
  id: `rule-${n}`,
  priority,
  enabled: true,
  match: selector ? { selector } : { callerKind: "script" },
  set: { model: "gpt-5.5" },
  version: 1,
}));

describe("model selectors", () => {
  it("lists stock selectors first and every selector rule once, by priority", () => {
    fc.assert(fc.property(fc.uniqueArray(storedRule, { selector: (rule) => rule.id, maxLength: 10 }), (rules) => {
      const groups = groupSelectorRules(rules);
      expect(groups.slice(0, stockSelectors.length).map((group) => group.selector))
        .toEqual(stockSelectors.map((each) => each.selector));
      const listed = groups.flatMap((group) => group.rules.map((rule) => [group.selector, rule.id]));
      expect(listed.map(([, id]) => id).sort()).toEqual(rules.filter((rule) => rule.match.selector).map((rule) => rule.id).sort());
      for (const group of groups) {
        for (const rule of group.rules) expect(rule.match.selector).toBe(group.selector);
        const priorities = group.rules.map((rule) => rule.priority);
        expect(priorities).toEqual([...priorities].sort((a, b) => b - a));
      }
    }));
  });

  it("gives a new rule an id no rule has and the routing parser accepts", () => {
    fc.assert(fc.property(selectorName, fc.uniqueArray(storedRule, { selector: (rule) => rule.id, maxLength: 10 }), (selector, rules) => {
      const id = nextSelectorRuleId(selector, rules);
      expect(rules.some((rule) => rule.id === id)).toBe(false);
      const rule = { id, priority: 0, enabled: true, match: { selector: "lint-fix" }, set: { model: "gpt-5.5" } };
      expect(parseTurnRoutingRule(rule).id).toBe(id);
    }));
  });

  it("matches merge selectors to Forge workflows and others to scripts", () => {
    for (const each of ["merge-low", "merge-high", "merge-judge", "merge-verify"]) {
      expect(selectorMatchDefaults(each)).toEqual({ callerKind: "workflow", provenance: "forge" });
    }
    expect(selectorMatchDefaults("lint-fix")).toEqual({ callerKind: "script" });
  });

  it("never passes a rule without a selector or with credentials", () => {
    const base = { id: "selector.x.1", priority: 0, enabled: true, set: { model: "gpt-5.5" } };
    expect(checkSelectorRule({ ...base, match: { callerKind: "script" } })).toBe("Choose a selector.");
    expect(checkSelectorRule({ ...base, match: { selector: "x" }, set: {} })).toBeDefined();
    expect(checkSelectorRule({ ...base, match: { selector: "x" }, set: { apiKeyId: "k" } })).toBeDefined();
    expect(checkSelectorRule({ ...base, match: { selector: "x", callerKind: "script" } })).toBeUndefined();
  });
});
