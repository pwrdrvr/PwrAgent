import fc from "fast-check";
import { expect, it } from "vitest";
import { parseSavedPromptFile, serializeSavedPromptFile } from "../saved-prompts";
import { previewPromptTemplate, renderPromptTemplate, selectPrompt } from "../prompt-template";

const read = (text: string) => parseSavedPromptFile({ text, filePath: "test.md", source: "personal" });

it("substitutes each original token exactly once, even across replacement boundaries", () => {
  fc.assert(fc.property(fc.string(), fc.string(), (left, right) => {
    const value = left + "{{other}}" + right;
    expect(renderPromptTemplate({ body: "{{x}}{{other}}\\{{other}}" }, { x: value, other: "!" }))
      .toBe(value + "!{{other}}");
  }));
});

it("round trips variable metadata without changing the Markdown", () => {
  fc.assert(fc.property(fc.string(), fc.string(), fc.boolean(), (description, value, required) => {
    const variables = [{ name: "repo.name", default: value, description, required, enum: [value] }];
    const prompt = { name: "test", variables, body: "Hello {{repo.name}}" };
    expect(read(serializeSavedPromptFile(prompt))).toMatchObject(prompt);
    expect(renderPromptTemplate(read(serializeSavedPromptFile(prompt)))).toBe("Hello " + value);
  }));
});

it("rejects every missing required name and every out-of-domain value", () => {
  fc.assert(fc.property(fc.nat(), fc.string(), (id, value) => {
    const name = "v" + id;
    const prompt = { body: "{{" + name + "}}", variables: [{ name, required: true, enum: [value] }] };
    expect(() => renderPromptTemplate(prompt)).toThrow(name);
    expect(() => renderPromptTemplate(prompt, { [name]: value + "!" })).toThrow(name);
    expect(renderPromptTemplate(prompt, { [name]: value })).toBe(value);
  }));
});

it("leaves static saved prompts identical to the picker", () => {
  fc.assert(fc.property(fc.string().filter((s) => !s.includes("{{")), (body) => {
    const prompt = read(serializeSavedPromptFile({ name: "test", body }));
    expect(renderPromptTemplate(prompt)).toBe(prompt.body);
  }));
});

it("reads block YAML, reports unresolved context and keeps defaults literal", () => {
  const prompt = read('---\nvariables:\n  - name: base\n    enum: [main, dev]\n---\n{{base | default: "main"}} {{issue.key}}');
  expect(previewPromptTemplate(prompt)).toMatchObject({ missing: ["issue.key"], resolved: ["base"] });
  expect(renderPromptTemplate(prompt, { "issue.key": 5 })).toBe("main 5");
  expect(renderPromptTemplate({ body: '{{x | default: "{{other}}"}}' })).toBe("{{other}}");
});

it.each(["{{foo()", "{{x..y}}", "{{x | run}}", "{{a b}}", "{{constructor}}", "{{x | default: 42}}"])(
  "fails closed for %s", (body) => expect(() => renderPromptTemplate({ body })).toThrow(),
);

it("bounds enum reads independently of repeated substitutions and inline defaults", () => {
  let reads = 0;
  const choices = new Proxy(["a", "b", "{{other}}"], {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) reads++;
      return Reflect.get(target, key, receiver);
    },
  });
  const variables = [{ name: "x", enum: choices }];
  const body = '{{x | default: "{{other}}"}}'.repeat(12);
  expect(renderPromptTemplate({ body, variables })).toBe("{{other}}".repeat(12));
  // Allow one pass each for declaration validation, default checking and indexing.
  expect(reads).toBeLessThanOrEqual(3 * choices.length);
});

it("rejects non-finite numeric substitutions consistently with agent preview", () => {
  for (const x of [Infinity, -Infinity, NaN]) {
    expect(() => renderPromptTemplate({ body: "{{x}}" }, { x })).toThrow("Invalid value for x");
  }
});

it("reports the source offset for a malformed JSON escape in an inline default", () => {
  expect(() => renderPromptTemplate({ body: 'Edit {{x | default: "\\q"}}' }))
    .toThrow("Malformed prompt token at offset 5");
});

it("chooses the most specific decisive rule, breaking ties by owner scope", () => {
  const keys = ["pr.review.open", "pr.review.*", "pr.*", "*"];
  const scopes = ["agent", "repository", "global"];
  fc.assert(fc.property(fc.array(fc.constantFrom("render" as const, "fallback" as const, "skip" as const, undefined),
    { minLength: 12, maxLength: 12 }), modes => {
    const choices = modes.map((mode, i) => ({ mode, name: keys[Math.floor(i / 3)], scope: scopes[i % 3] }));
    const expected = choices.find(c => c.mode === "render" || c.mode === "skip");
    let checks = 0;
    const winner = selectPrompt("pr.review.open", (name, scope) => {
      checks++;
      const choice = choices.find(c => c.name === name && c.scope === scope);
      return choice?.mode ? choice : undefined;
    });
    expect(winner).toEqual(expected);
    expect(checks).toBe(expected ? choices.indexOf(expected) + 1 : 12);
  }));
});

it.each([8, 16, 32])("does one lookup per fragment for %i repeated uses, never rescanning substitutions", count => {
  let visits = 0;
  const result = previewPromptTemplate({ body: "{{> facts}}".repeat(count) }, { nested: { value: "{{> facts}}" } }, () => {
    visits++;
    return { body: "{{nested.value}}" };
  });
  expect(result.text).toBe("{{> facts}}".repeat(count));
  expect(visits).toBe(count);
});

it("rejects indirect cycles, explosive empty expansions, excessive depth and inherited values", () => {
  const input = { body: "{{> a}}" };
  expect(() => previewPromptTemplate(input, {}, name => ({ body: name === "a" ? "{{> b}}" : "{{> a}}" }))).toThrow("cycle");
  expect(() => previewPromptTemplate(input, {}, name => ({ body: "{{> " + name + "a}}" }))).toThrow("depth");
  expect(() => previewPromptTemplate({ body: input.body.repeat(257) }, {}, () => ({ body: "" }))).toThrow("limit");
  expect(() => renderPromptTemplate({ body: "{{nested.constructor.name}}" }, { nested: {} })).toThrow("Missing");
});
