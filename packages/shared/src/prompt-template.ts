export type PromptVariable = {
  name: string;
  required?: boolean;
  default?: string;
  description?: string;
  enum?: string[];
};

export type PromptTemplate = { body: string; variables?: PromptVariable[] };
export type PromptValues = Record<string, string | number | boolean>;

const identifier = "[a-zA-Z_][a-zA-Z_0-9-]*";
const path = identifier + "(?:\\." + identifier + ")*";
const validName = new RegExp("^" + path + "$");
const token = new RegExp(
  '{{\\s*(' + path + ')\\s*(?:\\|\\s*default:\\s*("(?:[^"\\\\]|\\\\.)*")\\s*)?}}', "y",
);

/** Capture complete tokens so quoted defaults cannot contribute extra editor fields. */
export function promptTemplateTokenNames(body: string): string[] {
  const names = new Set<string>();
  for (const match of body.matchAll(new RegExp(token.source, "g"))) {
    if (body[match.index - 1] !== "\\") names.add(match[1]);
  }
  return [...names];
}

export function parsePromptVariables(value: unknown): PromptVariable[] {
  if (!Array.isArray(value)) throw new Error("Expected a variables array.");
  const names = new Set<string>();
  return value.map((item: unknown) => {
    if (!item || typeof item !== "object") throw new Error("Expected a variable declaration.");
    const entry = item as Record<string, unknown>;
    const name = entry.name;
    if (typeof name !== "string" || !validName.test(name) || names.has(name)) {
      throw new Error("Invalid or duplicate variable name: " + String(name));
    }
    names.add(name);
    const choices = entry.enum;
    if (Object.keys(entry).some((key) => !["name", "required", "default", "description", "enum"].includes(key))
      || (entry.required !== undefined && typeof entry.required !== "boolean")
      || (entry.description !== undefined && typeof entry.description !== "string")
      || (entry.default !== undefined && typeof entry.default !== "string")
      || (choices !== undefined && (!Array.isArray(choices) || !choices.length
        || choices.some((choice) => typeof choice !== "string")
        || (entry.default !== undefined && !choices.includes(entry.default))))) {
      throw new Error("Invalid variable declaration or enum default for " + name);
    }
    return item as PromptVariable;
  });
}

export function previewPromptTemplate({ body, variables = [] }: PromptTemplate, vars: PromptValues = {}) {
  const declarations = new Map(parsePromptVariables(variables).map((entry) => [
    entry.name,
    { ...entry, enum: entry.enum && new Set(entry.enum) },
  ] as const));
  const missing = new Set<string>();
  const resolved = new Set<string>();
  const invalid = new Set<string>();
  const parts: string[] = [];
  let length = 0;
  function append(value: string) {
    length += value.length;
    if (length > 1_048_576) throw new Error("Rendered prompt exceeds 1 Mi characters.");
    parts.push(value);
  }

  function resolve(name: string, fallback?: string) {
    const spec = declarations.get(name);
    const value = Object.hasOwn(vars, name) ? vars[name] : fallback ?? spec?.default;
    if (value === undefined) {
      missing.add(name);
      return "";
    }
    if (!["string", "number", "boolean"].includes(typeof value)
      || (typeof value === "number" && !Number.isFinite(value))
      || (spec?.enum && !spec.enum.has(String(value)))) {
      invalid.add(name);
      return "";
    }
    resolved.add(name);
    return String(value);
  }

  // Only scan source offsets. Appended values and JSON defaults are opaque.
  let cursor = 0;
  for (;;) {
    const start = body.indexOf("{{", cursor);
    if (start < 0) break;
    if (body[start - 1] === "\\") {
      append(body.slice(cursor, start - 1));
      append("{{");
      cursor = start + 2;
      continue;
    }
    token.lastIndex = start;
    const match = token.exec(body);
    if (!match) throw new Error("Malformed prompt token at offset " + start);
    let fallback: string | undefined;
    if (match[2] !== undefined) {
      try {
        fallback = JSON.parse(match[2]) as string;
      } catch {
        throw new Error("Malformed prompt token at offset " + start);
      }
    }
    const spec = declarations.get(match[1]);
    if (fallback !== undefined && spec?.enum && !spec.enum.has(fallback)) {
      throw new Error("Invalid enum default for " + match[1] + ": " + fallback);
    }
    append(body.slice(cursor, start));
    append(resolve(match[1], fallback));
    cursor = token.lastIndex;
  }
  append(body.slice(cursor));
  for (const name of declarations.keys()) {
    if (!resolved.has(name) && !missing.has(name) && !invalid.has(name)) resolve(name);
  }
  const required = [...missing].filter((name) => declarations.get(name)?.required !== false);
  const errors: string[] = [];
  if (required.length) errors.push("Missing required variables: " + required.join(", "));
  for (const name of invalid) {
    const value = vars[name];
    const display = typeof value === "number" ? String(value) : JSON.stringify(value);
    errors.push("Invalid value for " + name + ": " + display);
  }
  return { text: parts.join(""), missing: [...missing], resolved: [...resolved], errors };
}

export function renderPromptTemplate(prompt: PromptTemplate, vars?: PromptValues): string {
  const result = previewPromptTemplate(prompt, vars);
  if (result.errors.length) throw new Error(result.errors.join("\n"));
  return result.text;
}
