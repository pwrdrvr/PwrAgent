import Ajv2020 from "ajv/dist/2020.js";
import * as fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { validateJsonSchemaValue } from "../mcp-connections/mcp-gateway-catalog";

afterEach(() => { vi.restoreAllMocks(); });

// Compiled schemas outlive a test, so each run counts compiles of its own.
let run = 0;
const unique = (name: string) => `${name} ${++run}`;

const accepts = (schema: Record<string, unknown>, value: unknown) =>
  validateJsonSchemaValue(schema, value).then(() => true, () => false);

/** The rule without any reuse: a fresh validator for every call. */
function freshlyAccepts(schema: Record<string, unknown>, value: unknown): boolean {
  return new Ajv2020({ strict: false, validateFormats: false }).compile(structuredClone(schema))(value);
}

it("compiles a tool's schema once, however many calls use it", async () => {
  const compile = vi.spyOn(Ajv2020.prototype, "compile");
  const title = unique("reused");
  const schema = () => ({ title, type: "object", properties: { number: { type: "integer" } }, required: ["number"] });
  for (let number = 0; number < 5; number++) expect(await accepts(schema(), { number })).toBe(true);
  expect(await accepts(schema(), { number: "1" })).toBe(false);
  expect(compile).toHaveBeenCalledOnce();
});

it("compiles once for calls that start together", async () => {
  const compile = vi.spyOn(Ajv2020.prototype, "compile");
  const title = unique("concurrent");
  const calls = Array.from({ length: 10 }, (_, number) => accepts({ title, type: "integer" }, number % 2 ? number : "text"));
  expect(await Promise.all(calls)).toEqual(Array.from({ length: 10 }, (_, number) => number % 2 === 1));
  expect(compile).toHaveBeenCalledOnce();
});

it("keeps at most 64 compiled schemas and drops the least recently used", async () => {
  const compile = vi.spyOn(Ajv2020.prototype, "compile");
  const title = unique("bounded");
  const schema = (id: number) => ({ title: `${title}, ${id}`, type: "object" });
  for (let id = 0; id < 64; id++) await accepts(schema(id), {});
  await accepts(schema(0), {});
  await accepts(schema(64), {});
  expect(compile).toHaveBeenCalledTimes(65);
  await accepts(schema(0), {});
  expect(compile).toHaveBeenCalledTimes(65);
  await accepts(schema(1), {});
  expect(compile).toHaveBeenCalledTimes(66);
});

it("does not keep a schema over the size limit", async () => {
  const compile = vi.spyOn(Ajv2020.prototype, "compile");
  const schema = { type: "object", description: "x".repeat(65_536) };
  await accepts(schema, {});
  expect(await accepts(schema, 1)).toBe(false);
  expect(compile).toHaveBeenCalledTimes(2);
});

it("keeps answering for the original schema after its caller edits that object", async () => {
  // Ajv compares object values by reference to the schema it compiled.
  const schema = { title: "edited", const: { mode: "read" } };
  const original = structuredClone(schema);
  expect(await accepts(schema, { mode: "read" })).toBe(true);
  schema.const.mode = "write";
  expect(await accepts(schema, { mode: "write" })).toBe(true);
  expect(await accepts(original, { mode: "read" })).toBe(true);
  expect(await accepts(original, { mode: "write" })).toBe(false);
});

it("answers like a fresh validator across shared $ids and schemas edited in place", async () => {
  const scalar = fc.constantFrom("a", "b", 1, 2, true);
  // Servers may reuse one $id for different schemas, so draw it from two.
  const definition = fc.record({ id: fc.constantFrom("tool", "other"), allowed: fc.uniqueArray(scalar, { minLength: 1, maxLength: 3 }) });
  const call = fc.record({ server: fc.nat({ max: 2 }), edit: fc.option(definition, { nil: undefined }), value: scalar });
  await fc.assert(fc.asyncProperty(
    fc.tuple(definition, definition, definition), fc.array(call, { minLength: 1, maxLength: 12 }),
    async (definitions, calls) => {
      const build = ({ id, allowed }: { id: string; allowed: unknown[] }) => ({
        $id: "https://example.test/" + id, type: "object",
        properties: { value: { enum: [...allowed] } }, required: ["value"],
      });
      const schemas = definitions.map(build);
      for (const { server, edit, value } of calls) {
        const schema = schemas[server]!;
        if (edit) schema.properties.value.enum.splice(0, Infinity, ...edit.allowed);
        expect(await accepts(schema, { value })).toBe(freshlyAccepts(schema, { value }));
      }
    },
  ), { numRuns: 8 });
});
