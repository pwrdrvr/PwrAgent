import { parse } from "acorn";
import { createHash } from "node:crypto";
import { parseOpenAIDecisionInputSchema } from "@pwragent/shared/openai-decisions";
import type { ScriptDefinition } from "@pwragent/shared/scripts";

// Synchronous publication/binding validation only. The owner never compiles
// script source into a host executable. QuickJS evaluates one function expression.
export function compileScript({ source, manifest }: ScriptDefinition): string {
  if (Buffer.byteLength(source) > 131_072
    || createHash("sha256").update(source).digest("hex") !== manifest.sourceHash) {
    throw new Error("Invalid script source or digest");
  }
  if (Object.keys(manifest.inputSchema).length) {
    const schema = parseOpenAIDecisionInputSchema(manifest.inputSchema);
    if (!schema.ok) throw new Error(schema.message);
    if (schema.value.type !== "object") throw new Error("Expected an object input schema");
  }
  const { body } = parse(source, { ecmaVersion: "latest", sourceType: "module" });
  const entry = body[0];
  if (entry?.type !== "ExportDefaultDeclaration" || body.slice(1).some(node => node.type !== "EmptyStatement")
    || entry.declaration.type !== "FunctionDeclaration" || entry.declaration.generator
    || /\bimport\b/.test(source)) {
    throw new Error("Expected export default async function(ctx) without imports");
  }
  return "(" + source.slice(entry.declaration.start, entry.declaration.end) + "\n)";
}
