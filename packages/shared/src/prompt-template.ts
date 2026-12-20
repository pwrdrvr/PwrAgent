export type PromptVariable = {
  name: string;
  required?: boolean;
  default?: string;
  description?: string;
  enum?: string[];
};

export type PromptTemplate = { body: string; variables?: PromptVariable[] };
type Binding = string | number | boolean | PromptValues | Binding[] | null;
export type PromptValues = { [key: string]: Binding };
export type PromptScope = "agent" | "repository" | "global";
export type PromptMode = "render" | "skip" | "fallback";
export type PromptInput =
  | { template: string; vars?: PromptValues; prompt?: never }
  | { prompt: string; template?: never; vars?: never };
export type PromptSelection = { project?: string; key: string; scope: PromptScope | "builtin"; version: string };
export type PromptReceipt = {
  selections: PromptSelection[];
  digest: string;
  skipped?: boolean;
  itemIndex?: number;
};

export function isPromptValues(value: unknown): value is PromptValues {
  function valid(item: unknown, depth: number): boolean {
    if (depth > 16) return false;
    if (item === null || typeof item !== "object") return item === null
      || typeof item === "string" || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item));
    return Object.values(item).every(child => valid(child, depth + 1));
  }
  return !!value && typeof value === "object" && !Array.isArray(value) && valid(value, 0);
}

// The first loop is specificity, the second is authority within one key.
export function selectPrompt<T extends { mode?: PromptMode }>(
  name: string, lookup: (key: string, scope: PromptScope) => T | undefined,
) {
  let key = name;
  for (;;) {
    for (const scope of ["agent", "repository", "global"] as const) {
      const item = lookup(key, scope);
      if (item && item.mode !== "fallback") return item;
    }
    if (key === "*") return;
    const dot = key.lastIndexOf(".", key.endsWith(".*") ? key.length - 3 : key.length);
    key = dot < 0 ? "*" : key.slice(0, dot) + ".*";
  }
}

function lookup(values: PromptValues, name: string) {
  if (Object.hasOwn(values, name)) return values[name];
  let value: PromptValues[string] = values;
  for (const key of name.split(".")) {
    if (typeof value !== "object" || !value || Array.isArray(value) || !Object.hasOwn(value, key)) return;
    value = value[key];
  }
  return value;
}

const fragment = /{{\s*>\s*([a-z0-9][a-z0-9._-]{0,63})\s*}}/y;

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

export function previewPromptTemplate(
  prompt: PromptTemplate, vars: PromptValues = {},
  fragmentFor?: (name: string) => PromptTemplate, context: PromptValues = {},
) {
  const path = new Set<string>();
  const errors: string[] = [];
  const missing = new Set<string>();
  const resolved = new Set<string>();
  let work = 0;
  let expansions = 0;
  function expand({ body, variables = [] }: PromptTemplate): string {
    work += body.length;
    if (work > 1_048_576 || ++expansions > 256) throw new Error("Prompt expansion limit exceeded.");
    const declarations = new Map(parsePromptVariables(variables).map((entry) => [
      entry.name,
      { ...entry, enum: entry.enum && new Set(entry.enum) },
    ] as const));
    const localMissing = new Set<string>();
    const localResolved = new Set<string>();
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
      const supplied = lookup(vars, name);
      const raw = supplied === undefined ? lookup(context, name) ?? fallback ?? spec?.default : supplied;
      // Whole-object bindings still render as JSON. Only serialize at a leaf.
      const value = typeof raw === "object" ? JSON.stringify(raw) : raw;
      if (value === undefined) {
        localMissing.add(name);
        return "";
      }
      if (!["string", "number", "boolean"].includes(typeof value)
        || (typeof value === "number" && !Number.isFinite(value))
        || (spec?.enum && !spec.enum.has(String(value)))) {
        invalid.add(name);
        return "";
      }
      localResolved.add(name);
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
      fragment.lastIndex = start;
      const include = fragment.exec(body);
      if (include) {
        const name = include[1];
        if (!fragmentFor) throw new Error("Unresolved prompt fragment: " + name);
        if (path.has(name)) throw new Error("Prompt fragment cycle: " + name);
        if (path.size >= 8) throw new Error("Prompt fragment depth exceeds 8.");
        append(body.slice(cursor, start));
        cursor = fragment.lastIndex;
        path.add(name);
        append(expand(fragmentFor(name)));
        path.delete(name);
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
        throw new Error("Invalid enum default for " + match[1]);
      }
      append(body.slice(cursor, start));
      append(resolve(match[1], fallback));
      cursor = token.lastIndex;
    }
    append(body.slice(cursor));
    for (const name of declarations.keys()) {
      if (!localResolved.has(name) && !localMissing.has(name) && !invalid.has(name)) resolve(name);
    }
    const required = [...localMissing].filter((name) => declarations.get(name)?.required !== false);
    if (required.length) errors.push("Missing required variables: " + required.join(", "));
    for (const name of invalid) errors.push("Invalid value for " + name);
    for (const name of localMissing) missing.add(name);
    for (const name of localResolved) resolved.add(name);
    return parts.join("");
  }

  const text = expand(prompt);
  return { text, missing: [...missing], resolved: [...resolved], errors };
}

export function renderPromptTemplate(prompt: PromptTemplate, vars?: PromptValues): string {
  const result = previewPromptTemplate(prompt, vars);
  if (result.errors.length) throw new Error(result.errors.join("\n"));
  return result.text;
}

export type PromptCommand = {
  action: "list" | "get" | "preview" | "upsert" | "delete" | "history" | "restore";
  args: Record<string, unknown>;
  actor?: { backend: import("./contracts/normalized-app-server").AppServerBackendKind; threadId: string };
  project?: string;
};

export type PromptDefinition = PromptTemplate & {
  name: string;
  version: string;
  description?: string;
  mode?: PromptMode;
  scope: PromptScope | "builtin";
  source: "personal" | "repository" | "builtin";
};

export type PromptRevision = {
  version: string;
  author: string;
  timestamp: number;
  reason: string;
  deleted?: boolean;
  restoredFrom?: string;
};

export type PromptCommandResult = PromptDefinition
  | { prompts: Omit<PromptDefinition, "body">[]; unreadable: number; projects?: string[] }
  | { history: PromptRevision[]; next?: string }
  | (PromptRevision & { snapshot?: PromptTemplate & { mode?: PromptMode; description?: string } })
  | { text: string; receipt: PromptReceipt; errors: string[]; missing: string[]; resolved: string[] }
  | { deleted: string };
